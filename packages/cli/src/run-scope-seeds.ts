/** The terminal budget includes only this marker's seed refinements. */
export class ScopeSeeds {
  private readonly seeding = new Map<string, Set<Promise<void>>>();
  private readonly expiredSeeds = new Set<string>();
  waiting(marker: string): boolean {
    return !this.expiredSeeds.has(marker);
  }
  track(marker: string | undefined, job: Promise<void>): void {
    if (marker) {
      const jobs = this.seeding.get(marker) ?? new Set<Promise<void>>();
      jobs.add(job);
      this.seeding.set(marker, jobs);
      void job.finally(() => {
        jobs.delete(job);
        if (jobs.size === 0 && this.seeding.get(marker) === jobs) {
          this.seeding.delete(marker);
          this.expiredSeeds.delete(marker);
        }
      });
    }
  }
  /**
   * Awaited by settle so THIS run's seed refinement in flight (the optional
   * birth/identity read that follows the synchronous group record) is never
   * raced by the reap — for at most the budget remainder: a refinement hung
   * on a `ps -p` or identity read (bounded by their own longer timeouts) must
   * not extend the cancel path, and the reap then runs on what is recorded;
   * a refinement still pending then starts no read and records nothing more.
   * Another run's seeds are never awaited (Astra R3).
   */
  async wait(marker: string, deadlineMs: number): Promise<void> {
    const jobs = this.seeding.get(marker);
    if (!jobs || jobs.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, deadlineMs);
      timer.unref?.();
    });
    try {
      await Promise.race([Promise.allSettled([...jobs]), expiry]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    // Settlement waits no longer: what of this run still refines is cut off
    // (`seeding` keeps a marker only while one of its refinements is pending).
    if (this.seeding.has(marker)) this.expiredSeeds.add(marker);
  }
}
