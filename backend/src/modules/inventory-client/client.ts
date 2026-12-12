import { jitter, sleep } from '../../lib/logger.js';
import { AccessDeniedError, FatalSimError, RetryableError } from './errors.js';
import {
  buildPartitions,
  partitionKey,
  type Catalog,
  type ResourcesPage,
  type ScanPartition,
  type SimResource,
} from './types.js';

export type FetchImpl = typeof fetch;

export interface ClientOptions {
  /** Retries for retryable (429/5xx/network) failures. Default 5. */
  maxRetries?: number;
  /** Base backoff in ms, doubled per attempt. Default 500. */
  baseDelayMs?: number;
  /** Backoff ceiling in ms. Default 10_000. */
  maxDelayMs?: number;
  fetchImpl?: FetchImpl;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

/**
 * Sole HTTP caller for the sim. Owns paging, retries, `Retry-After`, and
 * error mapping. Nothing else in the codebase touches the sim.
 *
 * Contract (inventory-sim/README.md):
 * - `region` required for regional types, forbidden for global ones (400 otherwise)
 * - cursor opaque + type/region-scoped; `nextCursor: null` = last page
 * - 429 → wait `Retry-After` seconds; 403 AccessDenied → skip partition;
 *   single-get 404 → null (resource gone, useful to confirm deletes)
 */
export class InventoryClient {
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly fetchImpl: FetchImpl;

  constructor(baseUrl: string, opts: ClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.maxRetries = opts.maxRetries ?? 5;
    this.baseDelayMs = opts.baseDelayMs ?? 500;
    this.maxDelayMs = opts.maxDelayMs ?? 10_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  // -- catalog / partitions -------------------------------------------------

  async getCatalog(): Promise<Catalog> {
    const res = await this.withRetry('GET /v1/catalog', () =>
      this.fetchImpl(`${this.baseUrl}/v1/catalog`),
    );
    if (!res.ok) throw await this.toError(res, 'GET /v1/catalog');
    const body = (await res.json()) as Catalog;
    if (!Array.isArray(body.regions) || !Array.isArray(body.resourceTypes)) {
      throw new FatalSimError('Malformed catalog response');
    }
    return body;
  }

  /** Full scan matrix — regional × regions plus globals once. */
  async listPartitions(): Promise<ScanPartition[]> {
    return buildPartitions(await this.getCatalog());
  }

  // -- paging ---------------------------------------------------------------

  async listPage(
    partition: ScanPartition,
    cursor?: string,
    limit: number = DEFAULT_LIMIT,
  ): Promise<ResourcesPage> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new FatalSimError(`limit must be 1..${MAX_LIMIT}, got ${limit}`);
    }
    const params = new URLSearchParams({ type: partition.type, limit: String(limit) });
    if (partition.region) params.set('region', partition.region);
    if (cursor) params.set('cursor', cursor);
    const label = `GET /v1/resources ${partitionKey(partition)}`;

    const res = await this.withRetry(label, () =>
      this.fetchImpl(`${this.baseUrl}/v1/resources?${params}`),
    );
    if (!res.ok) throw await this.toError(res, label);
    const body = (await res.json()) as ResourcesPage;
    if (!Array.isArray(body.resources)) {
      throw new FatalSimError(`Malformed page response for ${label}`);
    }
    return { resources: body.resources, nextCursor: body.nextCursor ?? null };
  }

  /**
   * Drain one partition to the last page. Throws AccessDeniedError (skip +
   * record, don't retry) or FatalSimError (caller decides). Optional onPage
   * lets discovery persist streaming instead of buffering 2k resources.
   */
  async listAll(
    partition: ScanPartition,
    opts: { limit?: number; onPage?: (page: ResourcesPage) => void | Promise<void> } = {},
  ): Promise<SimResource[]> {
    const all: SimResource[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.listPage(partition, cursor, opts.limit);
      all.push(...page.resources);
      if (opts.onPage) await opts.onPage(page);
      if (page.nextCursor === null) return all;
      cursor = page.nextCursor;
    }
  }

  // -- single get -----------------------------------------------------------

  /** Fetch one resource by ARN. Returns null on 404 (gone — confirms deletes). */
  async getResource(arn: string): Promise<SimResource | null> {
    const label = 'GET /v1/resources/{arn}';
    const res = await this.withRetry(label, () =>
      this.fetchImpl(`${this.baseUrl}/v1/resources/${encodeURIComponent(arn)}`),
    );
    if (res.status === 404) return null;
    if (!res.ok) throw await this.toError(res, label);
    return (await res.json()) as SimResource;
  }

  // -- internals ------------------------------------------------------------

  private async withRetry(label: string, fn: () => Promise<Response>): Promise<Response> {
    let attempt = 0;
    for (;;) {
      let res: Response;
      try {
        res = await fn();
      } catch (err) {
        if (attempt >= this.maxRetries) throw err;
        await sleep(this.backoff(attempt));
        attempt += 1;
        continue;
      }
      if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
        if (attempt >= this.maxRetries) return res;
        await sleep(this.retryDelay(res, attempt));
        attempt += 1;
        continue;
      }
      void label;
      return res;
    }
  }

  /** Honor `Retry-After` (seconds) on 429; else exp backoff + full jitter. */
  private retryDelay(res: Response, attempt: number): number {
    if (res.status === 429) {
      const header = res.headers.get('retry-after');
      const seconds = header !== null ? Number(header) : NaN;
      if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(seconds * 1000, this.maxDelayMs) + jitter(100);
      }
    }
    return this.backoff(attempt);
  }

  private backoff(attempt: number): number {
    return Math.min(this.baseDelayMs * 2 ** attempt, this.maxDelayMs) + jitter(100);
  }

  private async toError(
    res: Response,
    label: string,
  ): Promise<AccessDeniedError | FatalSimError | RetryableError> {
    let detail = '';
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      detail = body.message ?? body.error ?? '';
    } catch {
      /* non-JSON body — fall through to status text */
    }
    const where = `${label} → HTTP ${res.status}${detail ? `: ${detail}` : ''}`;
    if (res.status === 403) return new AccessDeniedError(where);
    if (res.status === 429 || (res.status >= 500 && res.status < 600)) {
      const header = res.headers.get('retry-after');
      const seconds = header !== null ? Number(header) : NaN;
      return new RetryableError(where, {
        status: res.status,
        retryAfterMs:
          Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined,
      });
    }
    return new FatalSimError(where, { status: res.status });
  }
}
