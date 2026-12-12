import type { SimResource } from '../inventory-client/index.js';
import { mapForType } from '../ingest/index.js';

/**
 * Relationship kinds in the account model. All edges point from the resource
 * that holds the reference to the resource it references.
 */
export type EdgeKind =
  | 'IN_SUBNET' // instance/lambda/RDS → subnet
  | 'USES_SG' // instance/lambda/RDS → security group
  | 'USES_PROFILE' // instance → instance-profile (by ARN)
  | 'ASSUMES_ROLE' // instance-profile → role (by ARN)
  | 'USES_ROLE' // lambda → role (by ARN)
  | 'ATTACHED_TO' // volume → instance
  | 'ASSOCIATED_WITH' // address → instance
  | 'IN_VPC' // subnet/route-table → vpc
  | 'EXPLICIT_ASSOC' // route-table → subnet (per-subnet association)
  | 'MAIN_ASSOC' // route-table → vpc (the VPC's main route table)
  | 'ATTACHED_TO_VPC'; // internet-gateway → vpc

export interface DerivedEdge {
  kind: EdgeKind;
  /** Referenced ID (subnet-…, i-…, sg-…, vpc-…) or full ARN. */
  ref: string;
  /** 'id' matches target by id (+account/region); 'arn' matches by ARN. */
  by: 'id' | 'arn';
}

/**
 * Derive outgoing edges from a resource's AWS attributes. Pure function —
 * no Neo4j needed, fully unit-tested. Per-type mapping lives in
 * `modules/ingest/` (one file per service); this is the registry that picks
 * the mapper, so graph/ never grows a type switch.
 */
export function deriveEdges(resource: SimResource): DerivedEdge[] {
  const attrs = resource.attributes as Record<string, unknown>;
  const edges = mapForType(resource.type, attrs);

  // Dedupe (e.g. repeated subnet IDs) — edges are rebuilt wholesale per upsert.
  const seen = new Set<string>();
  return edges.filter((e) => {
    const key = `${e.kind}|${e.by}|${e.ref}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
