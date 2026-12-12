import type { Detector, Finding, FindingsGraph } from './types.js';

function attachmentsOf(attributes: Record<string, unknown>): unknown[] {
  const a = attributes['Attachments'];
  return Array.isArray(a) ? a : [];
}

/**
 * EBS volumes attached to nothing (no attachments) and Elastic IPs attached
 * to nothing (no AssociationId/InstanceId). Decided from the resource's own
 * attachment state — never names or tags.
 */
export const orphanedAttachmentDetector: Detector = {
  kind: 'orphaned-attachment',

  async detect(ctx: FindingsGraph): Promise<Finding[]> {
    const out: Finding[] = [];
    for (const volume of await ctx.byType('ec2:volume')) {
      if (attachmentsOf(volume.attributes).length === 0) {
        out.push({
          kind: 'orphaned-attachment',
          arn: volume.arn,
          title: `EBS volume ${volume.id} is attached to nothing`,
          detail: { state: volume.attributes['State'] ?? 'unknown' },
        });
      }
    }
    for (const address of await ctx.byType('ec2:address')) {
      const a = address.attributes;
      if (a['AssociationId'] == null && a['InstanceId'] == null) {
        out.push({
          kind: 'orphaned-attachment',
          arn: address.arn,
          title: `Elastic IP ${address.id} is attached to nothing`,
          detail: { publicIp: a['PublicIp'] ?? 'unknown' },
        });
      }
    }
    return out;
  },
};
