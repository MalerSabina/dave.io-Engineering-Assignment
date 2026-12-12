import type { Logger } from 'pino';

export interface Scheduled {
  stop(): void;
}

/**
 * Interval rescan loop. Skips overlapping runs (a slow scan never stacks).
 * The boot scan is triggered by the caller; this only schedules repeats.
 */
export function startScheduler(
  intervalMs: number,
  run: () => Promise<unknown>,
  log?: Logger,
): Scheduled {
  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = async () => {
    if (stopped) return;
    if (running) {
      log?.warn('scheduled scan skipped — previous scan still running');
    } else {
      running = true;
      try {
        await run();
      } catch (err) {
        log?.error({ err }, 'scheduled scan failed');
      } finally {
        running = false;
      }
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };

  timer = setTimeout(tick, intervalMs);
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
