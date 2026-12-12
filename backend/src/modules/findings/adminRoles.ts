import type { Detector, Finding, FindingsGraph } from './types.js';

type Stmt = Record<string, unknown>;

function asArray(v: unknown): Stmt[] {
  if (Array.isArray(v)) return v.filter((x): x is Stmt => typeof x === 'object' && x !== null);
  return typeof v === 'object' && v !== null ? [v as Stmt] : [];
}

function isStar(v: unknown): boolean {
  return v === '*' || (Array.isArray(v) && v.includes('*'));
}

const ADMIN_POLICY_ARN = 'arn:aws:iam::aws:policy/AdministratorAccess';

/** Allow + Action "*" + Resource "*" in any statement of a policy document. */
function documentGrantsAdmin(doc: unknown): boolean {
  if (typeof doc !== 'object' || doc === null) return false;
  const d = doc as Stmt;
  const stmts = asArray(d['Statement'] ?? d['Document']);
  const flat = stmts.flatMap((s) => {
    const inner = s['Statement'];
    return inner !== undefined ? asArray(inner) : [s];
  });
  return flat.some((s) => s['Effect'] === 'Allow' && isStar(s['Action']) && isStar(s['Resource']));
}

/** Attached managed policies (AWS or customer) whose stored document grants admin. */
async function attachedAdminPolicies(
  ctx: FindingsGraph,
  attributes: Record<string, unknown>,
): Promise<string[]> {
  const out: string[] = [];
  for (const p of asArray(attributes['AttachedPolicies'])) {
    const arn = typeof p['PolicyArn'] === 'string' ? p['PolicyArn'] : undefined;
    const policy = arn ? await ctx.node(arn) : null;
    const admin = policy
      ? documentGrantsAdmin(policy.attributes['Document'])
      : arn === ADMIN_POLICY_ARN; // policy not stored (yet): fall back to the well-known ARN
    if (admin) out.push(arn ?? 'unknown');
  }
  return out;
}

/** Inline admin = same evaluation applied to the role's inline policy documents. */
function hasAdminInline(attributes: Record<string, unknown>): boolean {
  return asArray(attributes['RolePolicyList']).some(documentGrantsAdmin);
}

/**
 * IAM roles with admin access, and what uses them: instances reach the role
 * via instance-profile (instance -USES_PROFILE-> profile -ASSUMES_ROLE-> role),
 * Lambdas directly (lambda -USES_ROLE-> role).
 */
export const adminRoleDetector: Detector = {
  kind: 'admin-iam-role',

  async detect(ctx: FindingsGraph): Promise<Finding[]> {
    const out: Finding[] = [];
    for (const role of await ctx.byType('iam:role')) {
      const attached = await attachedAdminPolicies(ctx, role.attributes);
      const inline = hasAdminInline(role.attributes);
      if (attached.length === 0 && !inline) continue;

      const users = new Set<string>();
      for (const profileArn of await ctx.incoming(role.arn, 'ASSUMES_ROLE')) {
        for (const user of await ctx.incoming(profileArn, 'USES_PROFILE')) users.add(user);
      }
      for (const user of await ctx.incoming(role.arn, 'USES_ROLE')) users.add(user);

      const name =
        typeof role.attributes['RoleName'] === 'string' ? role.attributes['RoleName'] : role.id;
      out.push({
        kind: 'admin-iam-role',
        arn: role.arn,
        title: `IAM role ${name} has admin access`,
        detail: {
          attachedPolicies: attached,
          inlineAdmin: inline,
          usedBy: [...users].sort(),
        },
      });
    }
    return out;
  },
};
