/** Error taxonomy for the sim API. Only this module raises these. */

/** 403 AccessDenied — the unreadable slice. NOT retryable: skip, record, finish rest. */
export class AccessDeniedError extends Error {
  readonly partition: string;
  constructor(partition: string) {
    super(`AccessDenied reading ${partition}`);
    this.name = 'AccessDeniedError';
    this.partition = partition;
  }
}

/**
 * 429 / 5xx / network failure — retryable. `retryAfterMs` carries the
 * `Retry-After` header (seconds → ms) when the sim sent one.
 */
export class RetryableError extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;
  constructor(message: string, opts: { status?: number; retryAfterMs?: number } = {}) {
    super(message);
    this.name = 'RetryableError';
    this.status = opts.status;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

/** 400 validation, 404, or anything else unexpected — do not retry. */
export class FatalSimError extends Error {
  readonly status?: number;
  constructor(message: string, opts: { status?: number } = {}) {
    super(message);
    this.name = 'FatalSimError';
    this.status = opts.status;
  }
}
