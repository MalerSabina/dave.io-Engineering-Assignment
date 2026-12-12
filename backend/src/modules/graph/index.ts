/** Public surface of the graph module — the only module importing neo4j-driver. */
export { deriveEdges, type DerivedEdge, type EdgeKind } from './edges.js';
export { GraphRepo, type StoredNode, type UpsertResult } from './repo.js';
