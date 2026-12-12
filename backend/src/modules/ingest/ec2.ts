import type { DerivedEdge } from '../graph/edges.js';
import { asArray, str, type Attrs } from './attrs.js';

/**
 * EC2-family edge mapping. One function per resource type so a new EC2 type
 * is a new function here, not an edit scattered across the codebase.
 * Field names mirror AWS API shapes (verified live against the sim).
 */
export function mapEc2(type: string, a: Attrs): DerivedEdge[] {
  const edges: DerivedEdge[] = [];
  const push = (kind: DerivedEdge['kind'], ref: string | null, by: 'id' | 'arn' = 'id') => {
    if (ref) edges.push({ kind, ref, by });
  };
  switch (type) {
    case 'ec2:instance': {
      push('IN_SUBNET', str(a['SubnetId']));
      for (const sg of asArray(a['SecurityGroups'])) push('USES_SG', str(sg['GroupId']));
      const profile = a['IamInstanceProfile'];
      if (typeof profile === 'object' && profile !== null) {
        push('USES_PROFILE', str((profile as Attrs)['Arn']), 'arn');
      }
      break;
    }
    case 'ec2:volume': {
      for (const att of asArray(a['Attachments'])) push('ATTACHED_TO', str(att['InstanceId']));
      break;
    }
    case 'ec2:address': {
      // No AssociationId/InstanceId → orphaned EIP (a finding); no edge.
      push('ASSOCIATED_WITH', str(a['InstanceId']));
      break;
    }
    case 'ec2:subnet': {
      push('IN_VPC', str(a['VpcId']));
      break;
    }
    case 'ec2:route-table': {
      const vpcId = str(a['VpcId']);
      push('IN_VPC', vpcId);
      for (const assoc of asArray(a['Associations'])) {
        push('EXPLICIT_ASSOC', str(assoc['SubnetId']));
        if (assoc['Main'] === true) push('MAIN_ASSOC', vpcId);
      }
      break;
    }
    case 'ec2:internet-gateway': {
      for (const att of asArray(a['Attachments'])) push('ATTACHED_TO_VPC', str(att['VpcId']));
      break;
    }
    default:
      break; // ec2:vpc, ec2:security-group: referenced, never referencing
  }
  return edges;
}
