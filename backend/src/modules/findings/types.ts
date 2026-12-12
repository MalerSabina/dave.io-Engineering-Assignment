/** Free-form slug, owned by the detector that emits it — adding a kind needs no change here. */
export type FindingKind = string;

export interface Finding {
  kind: FindingKind;
  /** The resource the problem is on. */
  arn: string;
  title: string;
  detail: Record<string, unknown>;
}

/** StoredNode lives in the graph module (single owner); re-exported here. */
import type { StoredNode } from '../graph/index.js';
export type { StoredNode };

/** Narrow read surface detectors need (GraphRepo satisfies it). */
export interface FindingsGraph {
  byType(type: string): Promise<StoredNode[]>;
  node(arn: string): Promise<StoredNode | null>;
  byId(id: string, accountId: string): Promise<StoredNode | null>;
  outgoing(arn: string, kind: string): Promise<string[]>;
  incoming(arn: string, kind: string): Promise<string[]>;
}

/**
 * One detector per problem kind. Adding a kind = one file implementing this
 * + one line in detectors.ts. Detectors never write — they only read.
 */
export interface Detector {
  kind: FindingKind;
  detect(ctx: FindingsGraph): Promise<Finding[]>;
}

export interface FindingEvent {
  kind: 'finding.opened' | 'finding.resolved';
  finding: Finding;
  at: string;
}
