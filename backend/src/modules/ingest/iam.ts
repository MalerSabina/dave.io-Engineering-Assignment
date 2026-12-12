import type { DerivedEdge } from '../graph/edges.js';
import { asArray, str, type Attrs } from './attrs.js';

/** IAM-family edge mapping: instance profiles assume roles (ARN references). */
export function mapIam(type: string, a: Attrs): DerivedEdge[] {
  if (type !== 'iam:instance-profile') return [];
  const edges: DerivedEdge[] = [];
  for (const role of asArray(a['Roles'])) {
    const arn = str(role['Arn']);
    if (arn) edges.push({ kind: 'ASSUMES_ROLE', ref: arn, by: 'arn' });
  }
  return edges;
}
