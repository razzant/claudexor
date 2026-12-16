import type { NativeWait } from "@claudexor/schema";

/**
 * The inactivity pause a stream's typed native waits (`HarnessEvent.native_wait`)
 * have proven. Each wait pauses from its start, as received on the watchdog's
 * monotonic clock, until its completion or its declared expiry, whichever comes
 * first. A repeated start or completion, a completion without its start and a
 * start after its completion (even one claimed later) change nothing, so no
 * event can widen or renew a pause, and none is progress.
 */
export class NativeWaitWindow {
  private readonly ends = new Map<string, number>();
  private readonly seen = new Set<string>();
  private accountedUntil = 0;
  private pausedMs = 0;
  private pauseUntil = -Infinity;

  /** Credit to the current window, including the remaining declared pause. */
  get credit(): number {
    return this.pausedMs + Math.max(0, this.pauseUntil - this.accountedUntil);
  }

  /** A fresh window inherits only the part of an open pause still ahead. */
  reset(now: number): void {
    this.advance(now);
    this.pausedMs = 0;
  }

  /** Record a wait at monotonically increasing observation times, after the
   * watchdog checked the old deadline. Return whether the owed delay changed. */
  observe({ item_id: id, phase, duration_ms }: NativeWait, now: number): boolean {
    this.advance(now);
    if (phase === "started") {
      if (this.seen.has(id)) return false;
      this.seen.add(id);
      const end = now + duration_ms;
      this.ends.set(id, end);
      if (end <= this.pauseUntil) return false;
      this.pauseUntil = end;
      return true;
    }

    this.seen.add(id); // A completion received first bars a later start too.
    const end = this.ends.get(id);
    if (end === undefined) return false;
    this.ends.delete(id);
    if (end !== this.pauseUntil) return false;
    this.pauseUntil = -Infinity;
    for (const [other, expiry] of this.ends) {
      if (expiry <= now) this.ends.delete(other);
      else this.pauseUntil = Math.max(this.pauseUntil, expiry);
    }
    return this.pauseUntil !== end;
  }

  private advance(now: number): void {
    // All stored waits began by accountedUntil. Through their furthest end
    // they cover one contiguous union, even when individual waits overlap.
    this.pausedMs += Math.max(0, Math.min(now, this.pauseUntil) - this.accountedUntil);
    this.accountedUntil = now;
    if (this.pauseUntil <= now && this.ends.size > 0) {
      this.ends.clear();
      this.pauseUntil = -Infinity;
    }
  }
}
