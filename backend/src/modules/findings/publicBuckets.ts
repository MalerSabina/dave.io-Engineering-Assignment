import type { Detector, Finding, FindingsGraph } from './types.js';

type Stmt = Record<string, unknown>;

function asArray(v: unknown): Stmt[] {
  if (Array.isArray(v)) return v.filter((x): x is Stmt => typeof x === 'object' && x !== null);
  return typeof v === 'object' && v !== null ? [v as Stmt] : [];
}

/** Public principal forms: "*" or {"AWS": "*" | ["*", ...]}. */
function isPublicPrincipal(principal: unknown): boolean {
  if (principal === '*') return true;
  if (typeof principal !== 'object' || principal === null) return false;
  const values = Object.values(principal as Record<string, unknown>);
  return values.some((v) => v === '*' || (Array.isArray(v) && v.includes('*')));
}

function coversBucket(resource: unknown, bucketArn: string): boolean {
  const list = Array.isArray(resource) ? resource : [resource];
  return list.some((r) => r === '*' || r === bucketArn || r === `${bucketArn}/*`);
}

/**
 * AWS-style bucket publicity: an Allow statement with a public principal on
 * the bucket — unless PublicAccessBlock neutralises policy-based publicity.
 * RestrictPublicBuckets restricts access granted by a public policy;
 * BlockPublicPolicy alone does not (it only blocks attaching new ones). (ACL-based publicity is not
 * represented in the sim attributes, so policies are the whole signal. Policy
 * Conditions are not evaluated — an Allow to "*" is reported public.)
 */
export function isPublicBucketPolicy(
  policyJson: string,
  bucketArn: string,
  publicAccessBlock: unknown,
): boolean {
  // Only RestrictPublicBuckets limits access granted by an *existing* public
  // policy. BlockPublicPolicy only stops new public policies being attached.
  if (
    typeof publicAccessBlock === 'object' &&
    publicAccessBlock !== null &&
    (publicAccessBlock as Record<string, unknown>)['RestrictPublicBuckets'] === true
  ) {
    return false;
  }
  let policy: Stmt;
  try {
    const parsed: unknown = JSON.parse(policyJson);
    if (typeof parsed !== 'object' || parsed === null) return false;
    policy = parsed as Stmt;
  } catch {
    return false;
  }
  return asArray(policy['Statement']).some(
    (s) =>
      s['Effect'] === 'Allow' &&
      isPublicPrincipal(s['Principal']) &&
      coversBucket(s['Resource'], bucketArn),
  );
}

export const publicBucketDetector: Detector = {
  kind: 'public-s3-bucket',

  async detect(ctx: FindingsGraph): Promise<Finding[]> {
    const out: Finding[] = [];
    for (const bucket of await ctx.byType('s3:bucket')) {
      const policy = bucket.attributes['Policy'];
      if (typeof policy !== 'string') continue;
      if (!isPublicBucketPolicy(policy, bucket.arn, bucket.attributes['PublicAccessBlock'])) {
        continue;
      }
      const name =
        typeof bucket.attributes['Name'] === 'string' ? bucket.attributes['Name'] : bucket.id;
      out.push({
        kind: 'public-s3-bucket',
        arn: bucket.arn,
        title: `S3 bucket ${name} is public`,
        detail: { via: 'bucket-policy' },
      });
    }
    return out;
  },
};
