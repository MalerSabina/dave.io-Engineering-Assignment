import neo4j, { type Driver, type ManagedTransaction } from 'neo4j-driver';
import type { Env } from '../../config/env.js';
import type { SimResource } from '../inventory-client/index.js';
import { deriveEdges, type EdgeKind } from './edges.js';
import { decideDelete, decideUpsert } from './guard.js';

export type UpsertResult = 'applied' | 'refreshed' | 'stale';
export type DeleteResult = 'deleted' | 'stale';

const LIVE = 'coalesce(n.deleted, false) = false';

/** Whole live account model in memory — what detectors run on. */
export interface GraphSnapshot {
  nodes: StoredNode[];
  edges: { from: string; kind: string; to: string }[];
}

/** Detector-friendly node record with parsed attributes. */
export interface StoredNode {
  arn: string;
  id: string;
  type: string;
  region: string;
  accountId: string;
  version: number;
  attributes: Record<string, unknown>;
}
// - 'applied': stored a newer version (or first sight of the node).
// - 'refreshed': same version re-applied — node props untouched, outgoing
//   edges rebuilt so references to since-arrived targets now resolve. This is
//   what makes rescans converge without version bumps.
// - 'stale': incoming version older than stored — ignored (out-of-order event).

const EDGE_KINDS: EdgeKind[] = [
  'IN_SUBNET',
  'USES_SG',
  'USES_PROFILE',
  'ASSUMES_ROLE',
  'USES_ROLE',
  'ATTACHED_TO',
  'ASSOCIATED_WITH',
  'IN_VPC',
  'EXPLICIT_ASSOC',
  'MAIN_ASSOC',
  'ATTACHED_TO_VPC',
];

/**
 * The ONLY place that talks to Neo4j. Everything else (scans, events,
 * findings) goes through this typed repository — no inline Cypher elsewhere.
 */
export class GraphRepo {
  private readonly driver: Driver;

  constructor(uri: string, user: string, password: string) {
    this.driver = neo4j.driver(uri, neo4j.auth.basic(user, password));
  }

  static fromEnv(env: Env): GraphRepo {
    return new GraphRepo(env.NEO4J_URI, env.NEO4J_USER, env.NEO4J_PASSWORD);
  }

  async close(): Promise<void> {
    await this.driver.close();
  }

  /** Liveness probe for readiness checks (no data touched). */
  async ping(): Promise<void> {
    await this.driver.verifyConnectivity();
  }

  /** Constraints + indexes. Safe to run on every boot (IF NOT EXISTS). */
  async ensureSchema(): Promise<void> {
    const session = this.driver.session();
    try {
      await session.run(
        'CREATE CONSTRAINT resource_arn IF NOT EXISTS FOR (n:Resource) REQUIRE n.arn IS UNIQUE',
      );
      await session.run(
        'CREATE INDEX resource_id IF NOT EXISTS FOR (n:Resource) ON (n.id)',
      );
      await session.run(
        'CREATE INDEX resource_type_region IF NOT EXISTS FOR (n:Resource) ON (n.type, n.region)',
      );
    } finally {
      await session.close();
    }
  }

  /** Version of a LIVE node (tombstones read as absent). Kept for smoke scripts. */
  async getVersion(arn: string): Promise<number | null> {
    const session = this.driver.session();
    try {
      const res = await session.executeRead((tx) =>
        tx.run(`MATCH (n:Resource {arn: $arn}) WHERE ${LIVE} RETURN n.version AS v`, { arn }),
      );
      return toNum(res.records[0]?.get('v'));
    } finally {
      await session.close();
    }
  }

  /**
   * Version-guarded insert/update of one resource + full rebuild of its
   * outgoing edges, atomic per node: the node lock, the version read and the
   * write all happen in ONE transaction, so concurrent event workers and
   * scans cannot interleave between guard and write. Missing targets yield no
   * edge — later upserts of this node rebuild edges and converge.
   */
  async upsertResource(
    resource: SimResource,
    { onEqual = 'refresh' }: { onEqual?: 'refresh' | 'stale' } = {},
  ): Promise<UpsertResult> {
    const props = {
      id: resource.id,
      type: resource.type,
      region: resource.region,
      accountId: resource.accountId,
      version: resource.version,
      lastModified: resource.lastModified,
      // Neo4j has no map-typed properties: both objects go in as JSON strings.
      tagsJson: JSON.stringify(resource.tags),
      attributesJson: JSON.stringify(resource.attributes),
    };
    const edges = deriveEdges(resource);
    const session = this.driver.session();
    try {
      // `now` is computed inside the callback so a transient-error retry recomputes it.
      return await session.executeWrite(async (tx): Promise<UpsertResult> => {
        const now = new Date().toISOString();
        const { prev, deleted } = await lockAndRead(tx, resource.arn);
        const result = decideUpsert(prev, deleted, resource.version, onEqual);
        if (result === 'stale') {
          // A scan that returned this live node still SAW it, even at an older
          // version: mark it seen so deleteUnseen doesn't soft-delete it.
          if (onEqual === 'refresh' && !deleted && prev !== null) {
            await tx.run('MATCH (n:Resource {arn: $arn}) SET n.lastSeen = $now', { arn: resource.arn, now });
          }
          return result;
        }
        if (result === 'applied') {
          await tx.run('MATCH (n:Resource {arn: $arn}) SET n += $props, n.deleted = false, n.lastSeen = $now', {
            arn: resource.arn,
            props,
            now,
          });
        } else {
          await tx.run('MATCH (n:Resource {arn: $arn}) SET n.lastSeen = $now', {
            arn: resource.arn,
            now,
          });
        }
        await tx.run('MATCH (n:Resource {arn: $arn})-[r]->() DELETE r', { arn: resource.arn });
        const byKind = new Map<EdgeKind, { id: string[]; arn: string[] }>();
        for (const e of edges) {
          let g = byKind.get(e.kind);
          if (!g) {
            g = { id: [], arn: [] };
            byKind.set(e.kind, g);
          }
          g[e.by].push(e.ref);
        }
        for (const [kind, refs] of byKind) {
          if (!EDGE_KINDS.includes(kind)) continue; // never interpolate caller input
          if (refs.id.length > 0) {
            await tx.run(
              `MATCH (n:Resource {arn: $arn})
               UNWIND $refs AS ref
               MATCH (t:Resource)
               WHERE t.id = ref AND t.accountId = $accountId
                 AND coalesce(t.deleted, false) = false
                 AND (t.region = $region OR t.region = 'global')
               CREATE (n)-[r:${kind}]->(t)`,
              {
                arn: resource.arn,
                refs: [...new Set(refs.id)],
                accountId: resource.accountId,
                region: resource.region,
              },
            );
          }
          if (refs.arn.length > 0) {
            await tx.run(
              `MATCH (n:Resource {arn: $arn})
               UNWIND $refs AS ref
               MATCH (t:Resource {arn: ref})
               WHERE coalesce(t.deleted, false) = false
               CREATE (n)-[r:${kind}]->(t)`,
              { arn: resource.arn, refs: [...new Set(refs.arn)] },
            );
          }
        }
        return result;
      });
    } finally {
      await session.close();
    }
  }

  /**
   * Version-guarded soft delete: the node stays as a tombstone
   * {arn, deleted, version} so later writes at-or-below `version` are stale.
   * All relationships (both directions) are removed. An unknown ARN gets a
   * bare tombstone.
   */
  async deleteResource(arn: string, version: number): Promise<DeleteResult> {
    const session = this.driver.session();
    try {
      return await session.executeWrite(async (tx): Promise<DeleteResult> => {
        const { prev, deleted } = await lockAndRead(tx, arn);
        const result = decideDelete(prev, deleted, version);
        if (result === 'stale') return result;
        await tx.run('MATCH (n:Resource {arn: $arn})-[r]-() DELETE r', { arn });
        await tx.run('MATCH (n:Resource {arn: $arn}) SET n.deleted = true, n.version = $version', {
          arn,
          version,
        });
        return result;
      });
    } finally {
      await session.close();
    }
  }

  /**
   * Scan-reconcile delete (callers only invoke it after a fully-successful
   * scan): soft-delete every live node not touched since the cutoff. Candidate
   * listing, locking and deleting happen in ONE transaction, and the cutoff
   * condition is re-checked under the locks, so a node an event refreshed in
   * between is not deleted. The stored version is kept (tombstone).
   */
  async deleteUnseen(cutoffIso: string): Promise<string[]> {
    const session = this.driver.session();
    try {
      return await session.executeWrite(async (tx): Promise<string[]> => {
        const cand = await tx.run(
          `MATCH (n:Resource) WHERE ${LIVE} AND n.lastSeen < $cutoff RETURN n.arn AS arn`,
          { cutoff: cutoffIso },
        );
        const arns = cand.records.map((r) => r.get('arn') as string);
        if (arns.length === 0) return [];
        await tx.run('UNWIND $arns AS a MATCH (n:Resource {arn: a}) SET n._lock = true REMOVE n._lock', { arns });
        const res = await tx.run(
          `UNWIND $arns AS a
           MATCH (n:Resource {arn: a})
           WHERE ${LIVE} AND n.lastSeen < $cutoff
           OPTIONAL MATCH (n)-[r]-()
           WITH collect(DISTINCT n) AS ns, collect(DISTINCT r) AS rs
           FOREACH (x IN rs | DELETE x)
           FOREACH (m IN ns | SET m.deleted = true)
           RETURN [m IN ns | m.arn] AS arns`,
          { arns, cutoff: cutoffIso },
        );
        return (res.records[0]?.get('arns') as string[] | undefined) ?? [];
      });
    } finally {
      await session.close();
    }
  }

  /** Tooling only: hard-delete specific nodes (tombstones included). */
  async purge(arns: string[]): Promise<number> {
    if (arns.length === 0) return 0;
    const session = this.driver.session();
    try {
      const res = await session.executeWrite((tx) =>
        tx.run('UNWIND $arns AS a MATCH (n:Resource {arn: a}) DETACH DELETE n RETURN count(n) AS c', {
          arns: [...new Set(arns)],
        }),
      );
      return Number(res.records[0]?.get('c') ?? 0);
    } finally {
      await session.close();
    }
  }

  /** Tooling only: hard-delete every Resource node. */
  async purgeAll(): Promise<number> {
    const session = this.driver.session();
    try {
      const res = await session.executeWrite((tx) =>
        tx.run('MATCH (n:Resource) DETACH DELETE n RETURN count(n) AS c'),
      );
      return Number(res.records[0]?.get('c') ?? 0);
    } finally {
      await session.close();
    }
  }

  /** Parse raw node properties into a detector-friendly record. */
  private toStoredNode(props: Record<string, unknown>): StoredNode {
    let attributes: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(props['attributesJson'] as string);
      if (typeof parsed === 'object' && parsed !== null) {
        attributes = parsed as Record<string, unknown>;
      }
    } catch {
      /* corrupt payload — detectors see empty attributes, never crash */
    }
    return {
      arn: props['arn'] as string,
      id: props['id'] as string,
      type: props['type'] as string,
      region: props['region'] as string,
      accountId: props['accountId'] as string,
      version: Number(props['version'] ?? 0),
      attributes,
    };
  }

  /** All nodes of a type — detector reads. */
  async byType(type: string): Promise<StoredNode[]> {
    const session = this.driver.session();
    try {
      const res = await session.executeRead((tx) =>
        tx.run(`MATCH (n:Resource {type: $type}) WHERE ${LIVE} RETURN properties(n) AS p`, { type }),
      );
      return res.records.map((r) => this.toStoredNode(r.get('p') as Record<string, unknown>));
    } finally {
      await session.close();
    }
  }

  /** Single node with parsed attributes (null when absent). */
  async node(arn: string): Promise<StoredNode | null> {
    const props = await this.getNode(arn);
    if (!props) return null;
    return this.toStoredNode({ arn, ...props });
  }

  /** First node with this AWS id in the account (ids are reference keys). */
  async byId(id: string, accountId: string): Promise<StoredNode | null> {
    const session = this.driver.session();
    try {
      const res = await session.executeRead((tx) =>
        tx.run('MATCH (t:Resource {id: $id, accountId: $accountId}) WHERE coalesce(t.deleted, false) = false RETURN properties(t) AS p LIMIT 1', {
          id,
          accountId,
        }),
      );
      const p = res.records[0]?.get('p') as Record<string, unknown> | undefined;
      if (!p || typeof p['arn'] !== 'string') return null;
      return this.toStoredNode(p);
    } finally {
      await session.close();
    }
  }

  /** Neighbor ARNs via one edge kind (outgoing). */
  async outgoing(arn: string, kind: EdgeKind): Promise<string[]> {
    return this.related(arn, 'out', kind);
  }

  /** Neighbor ARNs via one edge kind (incoming). */
  async incoming(arn: string, kind: EdgeKind): Promise<string[]> {
    return this.related(arn, 'in', kind);
  }

  /** Neighbor ARNs via one edge kind. Callers pass literals; validated here. */
  private async related(arn: string, direction: 'out' | 'in', kind: EdgeKind): Promise<string[]> {
    if (!EDGE_KINDS.includes(kind)) return [];
    const pattern =
      direction === 'out' ? `(n)-[r:${kind}]->(t)` : `(n)<-[r:${kind}]-(t)`;
    const session = this.driver.session();
    try {
      const res = await session.executeRead((tx) =>
        tx.run(
          `MATCH (n:Resource {arn: $arn}) WHERE ${LIVE} MATCH ${pattern} WHERE coalesce(t.deleted, false) = false RETURN t.arn AS neighbor`,
          { arn },
        ),
      );
      return res.records.map((r) => r.get('neighbor') as string);
    } finally {
      await session.close();
    }
  }

  /** Raw node properties (attributesJson is a JSON string) — for findings. */
  async getNode(arn: string): Promise<Record<string, unknown> | null> {
    const session = this.driver.session();
    try {
      const res = await session.executeRead((tx) =>
        tx.run(`MATCH (n:Resource {arn: $arn}) WHERE ${LIVE} RETURN properties(n) AS p`, { arn }),
      );
      const p = res.records[0]?.get('p') as Record<string, unknown> | undefined;
      return p ? { arn, ...p } : null;
    } finally {
      await session.close();
    }
  }

  async countNodes(): Promise<number> {
    const session = this.driver.session();
    try {
      const res = await session.executeRead((tx) =>
        tx.run(`MATCH (n:Resource) WHERE ${LIVE} RETURN count(n) AS c`),
      );
      return Number(res.records[0]?.get('c') ?? 0);
    } finally {
      await session.close();
    }
  }

  async countEdges(kind?: EdgeKind): Promise<number> {
    const session = this.driver.session();
    try {
      const res = await session.executeRead((tx) =>
        tx.run(
          kind && EDGE_KINDS.includes(kind)
            ? `MATCH ()-[r:${kind}]->() RETURN count(r) AS c`
            : 'MATCH ()-[r]->() RETURN count(r) AS c',
        ),
      );
      return Number(res.records[0]?.get('c') ?? 0);
    } finally {
      await session.close();
    }
  }

  /**
   * Whole live model in two reads — detectors then run in memory (no N+1).
   * Neo4j is READ COMMITTED, so the two reads are not one snapshot: edges
   * whose endpoints are not in the node set are dropped.
   */
  async snapshot(): Promise<GraphSnapshot> {
    const session = this.driver.session();
    try {
      return await session.executeRead(async (tx) => {
        const nodesRes = await tx.run(`MATCH (n:Resource) WHERE ${LIVE} RETURN properties(n) AS p`);
        const nodes = nodesRes.records.map((r) => this.toStoredNode(r.get('p') as Record<string, unknown>));
        const known = new Set(nodes.map((n) => n.arn));
        const edgesRes = await tx.run(
          `MATCH (a:Resource)-[r]->(b:Resource)
           WHERE coalesce(a.deleted, false) = false AND coalesce(b.deleted, false) = false
           RETURN a.arn AS from, type(r) AS kind, b.arn AS to`,
        );
        const edges = edgesRes.records
          .map((r) => ({ from: r.get('from') as string, kind: r.get('kind') as string, to: r.get('to') as string }))
          .filter((e) => known.has(e.from) && known.has(e.to));
        return { nodes, edges };
      });
    } finally {
      await session.close();
    }
  }
}

function toNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (neo4j.isInt(v)) return v.toNumber();
  return Number(v);
}

/** Take the node lock (held until commit) and read its version + tombstone flag. */
async function lockAndRead(
  tx: ManagedTransaction,
  arn: string,
): Promise<{ prev: number | null; deleted: boolean }> {
  await tx.run('MERGE (n:Resource {arn: $arn}) SET n._lock = true REMOVE n._lock', { arn });
  const res = await tx.run(
    'MATCH (n:Resource {arn: $arn}) RETURN n.version AS prev, coalesce(n.deleted, false) AS deleted',
    { arn },
  );
  const rec = res.records[0];
  return { prev: toNum(rec?.get('prev')), deleted: Boolean(rec?.get('deleted')) };
}
