import type { GraphSnapshot } from '../graph/index.js';
import type { FindingsGraph, StoredNode } from './types.js';

/** FindingsGraph over an in-memory snapshot of the account model. */
export class SnapshotGraph implements FindingsGraph {
  private readonly byArn = new Map<string, StoredNode>();
  private readonly byTypeMap = new Map<string, StoredNode[]>();
  private readonly byAccountId = new Map<string, StoredNode>();
  private readonly out = new Map<string, string[]>();
  private readonly inc = new Map<string, string[]>();

  constructor(snapshot: GraphSnapshot) {
    for (const n of snapshot.nodes) {
      this.byArn.set(n.arn, n);
      const list = this.byTypeMap.get(n.type);
      if (list) list.push(n);
      else this.byTypeMap.set(n.type, [n]);
      const key = `${n.accountId}|${n.id}`;
      if (!this.byAccountId.has(key)) this.byAccountId.set(key, n);
    }
    for (const e of snapshot.edges) {
      push(this.out, `${e.from}|${e.kind}`, e.to);
      push(this.inc, `${e.to}|${e.kind}`, e.from);
    }
  }

  async byType(type: string): Promise<StoredNode[]> {
    return this.byTypeMap.get(type) ?? [];
  }
  async node(arn: string): Promise<StoredNode | null> {
    return this.byArn.get(arn) ?? null;
  }
  async byId(id: string, accountId: string): Promise<StoredNode | null> {
    return this.byAccountId.get(`${accountId}|${id}`) ?? null;
  }
  async outgoing(arn: string, kind: string): Promise<string[]> {
    return this.out.get(`${arn}|${kind}`) ?? [];
  }
  async incoming(arn: string, kind: string): Promise<string[]> {
    return this.inc.get(`${arn}|${kind}`) ?? [];
  }
}

function push(m: Map<string, string[]>, key: string, v: string): void {
  const l = m.get(key);
  if (l) l.push(v);
  else m.set(key, [v]);
}
