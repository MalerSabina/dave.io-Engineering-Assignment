import neo4j, { type Driver } from 'neo4j-driver';
import type { Env } from '../../config/env.js';
import type { SimResource } from '../inventory-client/index.js';
import { deriveEdges, type EdgeKind } from './edges.js';

export type UpsertResult = 'applied' | 'refreshed' | 'stale' | 'reset';
// - 'reset': history reset — incoming v1 over a newer stored version (sim
//   restarts versions at 1). Force-applied; callers must drop tombstones.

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

  async getVersion(arn: string): Promise<number | null> {
    const session = this.driver.session();
    try {
      const res = await session.executeRead((tx) =>
        tx.run('MATCH (n:Resource {arn: $arn}) RETURN n.version AS v', { arn }),
      );
      const v = res.records[0]?.get('v') ?? null;
      return typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : null;
    } finally {
      await session.close();
    }
  }

  /**
   * Insert or version-guarded update of one resource + full rebuild of its
   * outgoing edges. Missing targets (not yet scanned, denied slice) simply
   * yield no edge — later upserts of this node rebuild edges and converge.
   */
  async upsertResource(resource: SimResource): Promise<UpsertResult> {
    const stored = await this.getVersion(resource.arn);
    // History reset (sim restarts versions at 1): incoming v1 over a newer
    // stored version means a NEW history, not an old write — force-apply.
    if (stored !== null && stored > resource.version && resource.version !== 1) return 'stale';
    const result: UpsertResult =
      stored === null || stored < resource.version
        ? 'applied'
        : stored === resource.version
          ? 'refreshed'
          : 'reset';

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
    // lastSeen tracks "scan/event touched this node now" for the delete rule;
    // ISO strings compare chronologically. Always updated, even when the
    // version is unchanged (rescan refresh path).
    const now = new Date().toISOString();
    const session = this.driver.session();
    try {
      await session.executeWrite(async (tx) => {
        // Newer-or-new node (or history reset): store props. Refreshed nodes keep stored props
        // (identical version) but still get edges rebuilt below.
        if (result === 'applied' || result === 'reset') {
          await tx.run('MERGE (n:Resource {arn: $arn}) SET n += $props, n.lastSeen = $now', {
            arn: resource.arn,
            props,
            now,
          });
        } else {
          await tx.run('MERGE (n:Resource {arn: $arn}) SET n.lastSeen = $now', {
            arn: resource.arn,
            now,
          });
        }
        await tx.run('MATCH (n:Resource {arn: $arn})-[r]->() DELETE r', {
          arn: resource.arn,
        });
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
               CREATE (n)-[r:${kind}]->(t)`,
              { arn: resource.arn, refs: [...new Set(refs.arn)] },
            );
          }
        }
      });
    } finally {
      await session.close();
    }
    return result;
  }

  /** Delete a node + its edges. Returns true if a node was removed. */
  async deleteResource(arn: string): Promise<boolean> {
    return (await this.deleteMany([arn])) > 0;
  }

  /** Batch delete. Returns the number of nodes removed. */
  async deleteMany(arns: string[]): Promise<number> {
    if (arns.length === 0) return 0;
    const session = this.driver.session();
    try {
      const res = await session.executeWrite((tx) =>
        tx.run(
          'UNWIND $arns AS arn MATCH (n:Resource {arn: arn}) DETACH DELETE n RETURN count(n) AS c',
          { arns: [...new Set(arns)] },
        ),
      );
      return Number(res.records[0]?.get('c') ?? 0);
    } finally {
      await session.close();
    }
  }

  /**
   * ARNs whose last touch predates the cutoff — scan-reconcile delete
   * candidates. Callers only delete these after a fully-successful scan.
   */
  async listArnsOlderThan(cutoffIso: string): Promise<string[]> {
    const session = this.driver.session();
    try {
      const res = await session.executeRead((tx) =>
        tx.run('MATCH (n:Resource) WHERE n.lastSeen < $cutoff RETURN n.arn AS arn', {
          cutoff: cutoffIso,
        }),
      );
      return res.records.map((r) => r.get('arn') as string);
    } finally {
      await session.close();
    }
  }

  /** Versions for a batch of ARNs (missing ARNs absent) — tombstone recording. */
  async getVersions(arns: string[]): Promise<Record<string, number>> {
    if (arns.length === 0) return {};
    const session = this.driver.session();
    try {
      const res = await session.executeRead((tx) =>
        tx.run(
          'UNWIND $arns AS arn MATCH (n:Resource {arn: arn}) RETURN n.arn AS arn, n.version AS v',
          { arns: [...new Set(arns)] },
        ),
      );
      const out: Record<string, number> = {};
      for (const r of res.records) out[r.get('arn') as string] = Number(r.get('v'));
      return out;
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
        tx.run('MATCH (n:Resource {type: $type}) RETURN properties(n) AS p', { type }),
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
        tx.run('MATCH (t:Resource {id: $id, accountId: $accountId}) RETURN properties(t) AS p LIMIT 1', {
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
        tx.run(`MATCH (n:Resource {arn: $arn}) MATCH ${pattern} RETURN t.arn AS neighbor`, { arn }),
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
        tx.run('MATCH (n:Resource {arn: $arn}) RETURN properties(n) AS p', { arn }),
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
        tx.run('MATCH (n:Resource) RETURN count(n) AS c'),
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
}
