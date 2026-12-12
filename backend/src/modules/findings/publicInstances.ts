import type { Detector, Finding, FindingsGraph, StoredNode } from './types.js';

function asArray(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v)
    ? (v.filter((x) => typeof x === 'object' && x !== null) as Record<string, unknown>[])
    : [];
}

/**
 * Whether a route table sends traffic to an IGW attached to the given VPC.
 * Faithful chain: subnet → effective route table (explicit association, else
 * the VPC's main route table) → 0.0.0.0/0 (or ::/0) route → attached IGW.
 */
export async function isPublicSubnet(
  ctx: FindingsGraph,
  subnet: StoredNode,
): Promise<{ public: boolean; routeTableArn?: string }> {
  let rtArns = await ctx.incoming(subnet.arn, 'EXPLICIT_ASSOC');
  if (rtArns.length === 0) {
    const vpcArns = await ctx.outgoing(subnet.arn, 'IN_VPC');
    const vpc = vpcArns[0] ? await ctx.node(vpcArns[0]) : null;
    if (!vpc) return { public: false };
    rtArns = await ctx.incoming(vpc.arn, 'MAIN_ASSOC');
  }
  for (const rtArn of rtArns) {
    const rt = await ctx.node(rtArn);
    if (!rt) continue;
    for (const route of asArray(rt.attributes['Routes'])) {
      const dest = route['DestinationCidrBlock'] ?? route['DestinationIpv6CidrBlock'];
      const gw = route['GatewayId'];
      if (
        (dest === '0.0.0.0/0' || dest === '::/0') &&
        typeof gw === 'string' &&
        gw.startsWith('igw-')
      ) {
        const igw = await ctx.byId(gw, subnet.accountId);
        if (!igw || igw.type !== 'ec2:internet-gateway') continue;
        const attachedVpcs = await ctx.outgoing(igw.arn, 'ATTACHED_TO_VPC');
        const vpcArns = await ctx.outgoing(subnet.arn, 'IN_VPC');
        if (attachedVpcs.some((v) => vpcArns.includes(v))) {
          return { public: true, routeTableArn: rtArn };
        }
      }
    }
  }
  return { public: false };
}

/** EC2 instances in a public subnet (MapPublicIpOnLaunch alone is NOT enough). */
export const publicInstanceDetector: Detector = {
  kind: 'public-subnet-instance',

  async detect(ctx: FindingsGraph): Promise<Finding[]> {
    const out: Finding[] = [];
    for (const instance of await ctx.byType('ec2:instance')) {
      for (const subnetArn of await ctx.outgoing(instance.arn, 'IN_SUBNET')) {
        const subnet = await ctx.node(subnetArn);
        if (!subnet) continue;
        const { public: isPublic, routeTableArn } = await isPublicSubnet(ctx, subnet);
        if (isPublic) {
          out.push({
            kind: 'public-subnet-instance',
            arn: instance.arn,
            title: `EC2 instance ${instance.id} is in a public subnet`,
            detail: { subnetArn, routeTableArn },
          });
          break;
        }
      }
    }
    return out;
  },
};
