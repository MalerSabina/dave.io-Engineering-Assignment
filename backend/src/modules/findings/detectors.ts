import { adminRoleDetector } from './adminRoles.js';
import { orphanedAttachmentDetector } from './orphans.js';
import { publicBucketDetector } from './publicBuckets.js';
import { publicInstanceDetector } from './publicInstances.js';
import type { Detector } from './types.js';

/**
 * Detector registry — the ONE place that lists problem kinds. Adding a kind:
 * write one detector file, add one line here. Nothing else changes.
 */
export const DETECTORS: Detector[] = [
  publicBucketDetector,
  adminRoleDetector,
  publicInstanceDetector,
  orphanedAttachmentDetector,
];
