/** Public surface of the graph module — the only module importing neo4j-driver. */
export { deriveEdges, type DerivedEdge, type EdgeKind } from './edges.js';
export { decideDelete, decideUpsert } from './guard.js';
export {
  GraphRepo,
  type DeleteResult,
  type GraphSnapshot,
  type StoredNode,
  type UpsertResult,
} from './repo.js';
