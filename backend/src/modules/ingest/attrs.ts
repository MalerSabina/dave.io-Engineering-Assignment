/** Shared attribute helpers for per-type ingest mappers. */

export type Attrs = Record<string, unknown>;

export function asArray(v: unknown): Attrs[] {
  if (Array.isArray(v)) {
    return v.filter((x): x is Attrs => typeof x === 'object' && x !== null);
  }
  return [];
}

export function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}
