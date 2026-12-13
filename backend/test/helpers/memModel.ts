import { decideDelete, decideUpsert, type DeleteResult, type UpsertResult } from '../../src/modules/graph/index.js';
import type { SimResource } from '../../src/modules/inventory-client/index.js';

export interface MemNode {
  version: number;
  deleted: boolean;
  lastSeen: string;
}

/** In-memory account model using the SAME guard functions as GraphRepo. */
export class MemModel {
  nodes = new Map<string, MemNode>();
  upserts: SimResource[] = [];
  deletes: string[] = [];

  async upsertResource(r: SimResource, opts: { onEqual?: 'refresh' | 'stale' } = {}): Promise<UpsertResult> {
    const cur = this.nodes.get(r.arn);
    const result = decideUpsert(cur?.version ?? null, cur?.deleted ?? false, r.version, opts.onEqual ?? 'refresh');
    if (result === 'stale') {
      if ((opts.onEqual ?? 'refresh') === 'refresh' && cur && !cur.deleted) cur.lastSeen = new Date().toISOString();
      return result;
    }
    this.nodes.set(r.arn, { version: r.version, deleted: false, lastSeen: new Date().toISOString() });
    this.upserts.push(r);
    return result;
  }

  async deleteResource(arn: string, version: number): Promise<DeleteResult> {
    const cur = this.nodes.get(arn);
    const result = decideDelete(cur?.version ?? null, cur?.deleted ?? false, version);
    if (result === 'stale') return result;
    this.nodes.set(arn, { version, deleted: true, lastSeen: cur?.lastSeen ?? new Date().toISOString() });
    this.deletes.push(arn);
    return result;
  }

  async deleteUnseen(cutoff: string): Promise<string[]> {
    const gone: string[] = [];
    for (const [arn, n] of this.nodes) {
      if (!n.deleted && n.lastSeen < cutoff) {
        n.deleted = true;
        gone.push(arn);
      }
    }
    return gone;
  }

  live(arn: string): boolean {
    const n = this.nodes.get(arn);
    return !!n && !n.deleted;
  }
}
