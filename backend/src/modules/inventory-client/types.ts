/**
 * Simulator resource + API shapes. Field names mirror the sim (which mirrors
 * AWS API names in `attributes`): relationships are IDs inside `attributes`
 * (instance subnet/SGs/profile, Lambda role, route-table associations…).
 */

export interface SimResource {
  arn: string;
  id: string;
  type: string;
  region: string;
  accountId: string;
  tags: Record<string, string>;
  version: number;
  lastModified: string;
  attributes: Record<string, unknown>;
}

export type Scope = 'regional' | 'global';

export interface ResourceTypeEntry {
  type: string;
  scope: Scope;
}

export interface Catalog {
  regions: string[];
  resourceTypes: ResourceTypeEntry[];
}

/** One partition of a full scan: a type in a region, or a global type once. */
export interface ScanPartition {
  type: string;
  /** Omitted for global types — the sim rejects `region` on those. */
  region?: string;
}

export interface ResourcesPage {
  resources: SimResource[];
  nextCursor: string | null;
}

export function isGlobal(entry: ResourceTypeEntry): boolean {
  return entry.scope === 'global';
}

/**
 * Expand a catalog into the 34 scan partitions (30 regional + 4 global).
 * Never hardcode types/regions — the catalog is the source of truth, so a new
 * resource type is picked up without code changes.
 */
export function buildPartitions(catalog: Catalog): ScanPartition[] {
  const partitions: ScanPartition[] = [];
  for (const entry of catalog.resourceTypes) {
    if (isGlobal(entry)) {
      partitions.push({ type: entry.type });
    } else {
      for (const region of catalog.regions) {
        partitions.push({ type: entry.type, region });
      }
    }
  }
  return partitions;
}

export function partitionKey(p: ScanPartition): string {
  return p.region ? `${p.type} @ ${p.region}` : `${p.type} @ global`;
}
