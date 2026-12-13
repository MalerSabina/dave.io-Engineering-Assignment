import { singleFlight } from './singleFlight.js';

/** singleFlight that remembers whether the last run failed (work is owed). */
export function owedSingleFlight(
  fn: () => Promise<unknown>,
  onError: (err: unknown) => void,
): { run: () => Promise<void>; isOwed: () => boolean } {
  let owed = false;
  const run = singleFlight(async () => {
    try {
      await fn();
      owed = false;
    } catch (err) {
      owed = true;
      throw err; // singleFlight routes it to onError
    }
  }, onError);
  return { run, isOwed: () => owed };
}
