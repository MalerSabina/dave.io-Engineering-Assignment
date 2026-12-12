import type { DerivedEdge } from '../graph/edges.js';

/** S3 buckets hold no references to other resources — still listed so the
 * registry is exhaustive and a future reference has an obvious home. */
export function mapS3(_type: string, _a: Record<string, unknown>): DerivedEdge[] {
  return [];
}
