/** Public surface of the discovery module (scan orchestration). */
export { PgScanJobStore, clearScans, migrate } from './db.js';
export {
  runScan,
  type AccountSink,
  type PartitionLister,
  type PartitionOutcome,
  type PartitionStatus,
  type ScanJobStore,
  type ScanOptions,
  type ScanSummary,
} from './scanner.js';
export { startScheduler, type Scheduled } from './scheduler.js';
