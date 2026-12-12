/** Public surface of the inventory-client module. */
export { InventoryClient, type ClientOptions, type FetchImpl } from './client.js';
export {
  AccessDeniedError,
  FatalSimError,
  RetryableError,
} from './errors.js';
export {
  buildPartitions,
  partitionKey,
  type Catalog,
  type ResourcesPage,
  type ScanPartition,
  type Scope,
  type SimResource,
} from './types.js';
