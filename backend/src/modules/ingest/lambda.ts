import type { DerivedEdge } from '../graph/edges.js';
import { str, type Attrs } from './attrs.js';

/** Lambda edge mapping: execution role (ARN) + optional VPC config. */
export function mapLambda(type: string, a: Attrs): DerivedEdge[] {
  if (type !== 'lambda:function') return [];
  const edges: DerivedEdge[] = [];
  const role = str(a['Role']);
  if (role) edges.push({ kind: 'USES_ROLE', ref: role, by: 'arn' });
  const vpc = a['VpcConfig'];
  if (typeof vpc === 'object' && vpc !== null) {
    const v = vpc as Attrs;
    if (Array.isArray(v['SubnetIds'])) {
      for (const id of v['SubnetIds']) {
        const s = str(id);
        if (s) edges.push({ kind: 'IN_SUBNET', ref: s, by: 'id' });
      }
    }
    if (Array.isArray(v['SecurityGroupIds'])) {
      for (const id of v['SecurityGroupIds']) {
        const s = str(id);
        if (s) edges.push({ kind: 'USES_SG', ref: s, by: 'id' });
      }
    }
  }
  return edges;
}
