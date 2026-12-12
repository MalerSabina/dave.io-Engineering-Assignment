import type { DerivedEdge } from '../graph/edges.js';
import { asArray, str, type Attrs } from './attrs.js';

/** RDS edge mapping: security groups + subnet-group members. */
export function mapRds(type: string, a: Attrs): DerivedEdge[] {
  if (type !== 'rds:db-instance') return [];
  const edges: DerivedEdge[] = [];
  for (const sg of asArray(a['VpcSecurityGroups'])) {
    const id = str(sg['VpcSecurityGroupId']);
    if (id) edges.push({ kind: 'USES_SG', ref: id, by: 'id' });
  }
  const group = a['DBSubnetGroup'];
  if (typeof group === 'object' && group !== null) {
    for (const s of asArray((group as Attrs)['Subnets'])) {
      const id = str(s['SubnetIdentifier']);
      if (id) edges.push({ kind: 'IN_SUBNET', ref: id, by: 'id' });
    }
  }
  return edges;
}
