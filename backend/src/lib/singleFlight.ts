/**
 * Coalesce concurrent calls: at most one run of `fn` at a time. A call made
 * while a run is in flight marks it dirty, so exactly one more run follows;
 * the returned promise resolves after the run that covers the caller's change.
 * Never rejects — errors go to `onError`.
 */
export function singleFlight(
  fn: () => Promise<unknown>,
  onError: (err: unknown) => void,
): () => Promise<void> {
  let running: Promise<void> | null = null;
  let dirty = false;

  const loop = async (): Promise<void> => {
    try {
      do {
        dirty = false;
        try {
          await fn();
        } catch (err) {
          onError(err);
        }
      } while (dirty);
    } finally {
      running = null;
    }
  };

  return () => {
    if (running) {
      dirty = true;
      return running;
    }
    running = loop();
    return running;
  };
}
