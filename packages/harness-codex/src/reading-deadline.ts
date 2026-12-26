const TICK_MS = 100;

/**
 * A deadline on time in which this process could read. One process serves every
 * run, and its event loop can stand still for seconds. After such a stop Node runs
 * the expired timers before it reads the pipes, so a plain `setTimeout` beats an
 * answer that arrived meanwhile. Here a stretch in which the loop was blocked
 * counts as one tick, and each tick ends after the loop has polled its I/O once:
 * what had arrived is read before `expire` can run. `wallMs` also bounds the wait by
 * the clock, or a silent peer could hold a loop whose every turn is slow for minutes.
 * One more tick follows it, so a long stop still leaves time to read what it queued.
 * Returns the function that disarms it.
 */
export function readingDeadline(ms: number, expire: () => void, wallMs = 2 * ms): () => void {
  const startedAt = performance.now();
  let left = Math.ceil(ms / TICK_MS);
  let timer: NodeJS.Timeout | undefined;
  let polled: NodeJS.Immediate | undefined;
  const arm = (): void => {
    left -= 1;
    const last = left <= 0 || performance.now() - startedAt >= wallMs;
    // Timers run before the poll phase and immediates right after it.
    timer = setTimeout(() => (polled = setImmediate(last ? expire : arm)), TICK_MS);
  };
  arm();
  return () => {
    clearTimeout(timer);
    clearImmediate(polled);
  };
}
