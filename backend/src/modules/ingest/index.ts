import type { DerivedEdge } from '../graph/edges.js';
import type { Attrs } from './attrs.js';
import { mapEc2 } from './ec2.js';
import { mapIam } from './iam.js';
import { mapLambda } from './lambda.js';
import { mapRds } from './rds.js';
import { mapS3 } from './s3.js';

export type TypeMapper = (type: string, attrs: Attrs) => DerivedEdge[];

/**
 * Per-service mappers keyed by type prefix. A new resource type lands in the
 * file for its service (a new service adds one file + one line here) —
 * deriveEdges itself never grows a switch.
 */
const MAPPERS: Record<string, TypeMapper> = {
  'ec2:': mapEc2,
  'iam:': mapIam,
  's3:': mapS3,
  'rds:': mapRds,
  'lambda:': mapLambda,
};

export function mapForType(type: string, attrs: Attrs): DerivedEdge[] {
  const prefix = Object.keys(MAPPERS).find((p) => type.startsWith(p));
  const mapper = prefix ? MAPPERS[prefix] : undefined;
  return mapper ? mapper(type, attrs) : [];
}
