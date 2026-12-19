/** Benchmark-only, constant-space synchronous maxima for each loop window. */
export class SyncWindowObserver {
  sections = new Map();

  record(operation, durationMs, endedAt = Date.now()) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const previous = this.sections.get(operation);
    const count = (previous?.count ?? 0) + 1;
    if (previous && previous.durationMs > durationMs) {
      previous.count = count;
      return;
    }
    this.sections.set(operation, {
      operation,
      count,
      durationMs: Math.round(durationMs * 1_000) / 1_000,
      startedAt: new Date(endedAt - durationMs).toISOString(),
      at: new Date(endedAt).toISOString(),
    });
  }

  reset() {
    this.sections.clear();
  }

  roll(loopWindow) {
    const syncSections = [...this.sections.values()].sort((a, b) => b.durationMs - a.durationMs);
    this.reset();
    return { ...loopWindow, worstSync: syncSections[0] ?? null, syncSections };
  }
}

// A worker can report after the main loop rolled. Use the end of the actual
// work, never its arrival time, and keep it out of the main thread's worstSync.
export function withWorkerSections(loops, measurements) {
  const ends = loops.map((loop) => Date.parse(loop.windowEndedAt));
  const workers = loops.map(() => new SyncWindowObserver());
  for (const { operation, durationMs, endedAt } of measurements) {
    const index = ends.findIndex((end) => endedAt <= end);
    if (index < 0) throw new Error("worker measurement outside the completed loop windows");
    workers[index].record(operation, durationMs, endedAt);
  }
  return loops.map((loop, index) => ({
    ...loop,
    workerSections: workers[index].roll({}).syncSections,
  }));
}

export const syncWindows = new SyncWindowObserver();

export function measureSyncSection(operation, body) {
  const began = performance.now();
  try {
    return body();
  } finally {
    syncWindows.record(operation, performance.now() - began);
  }
}
