import { createHistogram } from "node:perf_hooks";

const roundedMs = (value: number): number => Math.round(value * 1_000) / 1_000;

/** Fixed-capacity HDR histogram: no samples or caller data are retained. */
export class LatencyHistogram {
  private readonly histogram = createHistogram({ figures: 2 });
  private maximum: number | null = null;

  record(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    this.histogram.record(
      Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.round(durationMs * 1_000))),
    );
    this.maximum = Math.max(this.maximum ?? 0, durationMs);
  }

  facts() {
    const maxMs = this.maximum === null ? null : roundedMs(this.maximum);
    return {
      count: this.histogram.count,
      p50Ms: maxMs === null ? null : Math.min(maxMs, this.histogram.percentile(50) / 1_000),
      p99Ms: maxMs === null ? null : Math.min(maxMs, this.histogram.percentile(99) / 1_000),
      maxMs,
    };
  }

  reset(): void {
    this.histogram.reset();
    this.maximum = null;
  }
}

export type SyncOperation =
  | "store.begin_immediate"
  | "store.commit"
  | "store.external_write"
  | "control.run_detail"
  | "control.run_summary"
  | "scope.persist"
  // Synchronous work that deliberately stays on the main thread (#688):
  | "process.identity_capture"
  | "run.telemetry_write"
  | "metrics.harness_write"
  | "file.write_text"
  | "file.capture_write"
  | "daemon.log_line"
  | "retention.inventory"
  | "retention.candidate"
  | "prune.terminal";
/** I/O overlaps work. A disk call carries a fixed site label, never its arguments. */
export const IO_WORK_CLASSES = [
  "store.sqlite_read",
  "store.sqlite_exec",
  "store.unlink",
  "store.rename",
  "process.sync",
  "file.fsync",
  "file.walk",
] as const;
type IoWorkClass = (typeof IO_WORK_CLASSES)[number];
export type FsyncSite = "directory" | "patch" | "patchCopy" | "claim";
type DiskCall =
  | {
      operation: "store.unlink";
      site:
        | "anchor"
        | "unowned"
        | "maintenance"
        | "terminal"
        | "duplicate"
        | "writeFailed"
        | "stageFailed"
        | "rollout"
        | "patch"
        | "deadline";
    }
  | { operation: "store.rename"; site: "external" | "staged" }
  | { operation: "file.fsync"; site: FsyncSite };
type ProcessCall = {
  operation: "process.sync";
  site: "identity" | "processTable" | "taskkill" | "startTime" | "version" | "keychain";
};
type IoTotals = WorkTotals & { site?: ProcessCall["site"] };
type CodexFrame = {
  method: string;
  itemType: string | null;
  fileChanges: number | null;
};
type CodexMessage = CodexFrame & {
  bytes: number;
  checkedFilePaths: number | null;
  quotaWindows: number | null;
  phasesMs: Record<string, number>;
};
type MaintenanceSample = { kind: string; durationMs: number };
const emptySections = () => ({
  longestCodexMessage: null as (CodexMessage & { durationMs: number }) | null,
  longestCodexMapping: null as (CodexFrame & { durationMs: number }) | null,
  longestMaintenance: null as MaintenanceSample | null,
  activeMaintenance: null as { kind: string; ageMs: number } | null,
  longest: [] as (SyncSample & PruneDetail)[],
  disk: [] as (Pick<DiskCall, "operation" | "site"> & { durationMs: number; at: string })[],
  io: new Map<IoWorkClass, IoTotals>(),
});
type PruneDetail = {
  phase?: "uploads";
  phasesMs?: Readonly<Record<"product" | "receipts" | "uploads" | "events" | "claims", number>>;
};

/** Classes of main-thread work the daemon attributes (`timing.work`). */
export type WorkClass =
  | "control.handler"
  | "run.stream"
  | "journal.append"
  | "store.commit"
  | "catalog.read"
  | "process.launch"
  | "retention.inventory"
  | "retention.candidate"
  | "prune.terminal";
type WorkTotals = { count: number; totalMs: number; maxMs: number };
const noWork = (): WorkTotals => ({ count: 0, totalMs: 0, maxMs: 0 });
function addWork(totals: WorkTotals, ms: number): void {
  totals.count++;
  totals.totalMs += ms;
  totals.maxMs = Math.max(totals.maxMs, ms);
}
const roundedWork = (totals: WorkTotals): WorkTotals => ({
  count: totals.count,
  totalMs: roundedMs(totals.totalMs),
  maxMs: roundedMs(totals.maxMs),
});
type LatencyFacts = ReturnType<LatencyHistogram["facts"]>;
type SyncSample = { operation: SyncOperation; durationMs: number; at: string };
export type RequestOutcome =
  "served" | "not_found" | "disconnected_at_entry" | "disconnected" | "failed";
const empty = (): LatencyFacts => ({ count: 0, p50Ms: null, p99Ms: null, maxMs: null });

/** Insert by duration, the later sample first on a tie; false when `limit` longer ones stand. */
function keepLongest<T extends { durationMs: number }>(
  list: T[],
  sample: T,
  limit: number,
): boolean {
  if (list.length === limit && sample.durationMs < list[limit - 1]!.durationMs) return false;
  const index = list.findIndex((kept) => kept.durationMs <= sample.durationMs);
  list.splice(index < 0 ? list.length : index, 0, sample);
  list.length = Math.min(list.length, limit);
  return true;
}

/** Shared by the in-process HTTP and daemon owners, without a dependency cycle. */
export class ProcessTiming {
  private readonly routes = new Map<
    string,
    {
      method: string;
      route: string;
      outcomes: Map<
        RequestOutcome,
        { lifetime: LatencyHistogram; current: LatencyHistogram; window: LatencyFacts | null }
      >;
      lifetime: LatencyHistogram;
      current: LatencyHistogram;
      window: LatencyFacts | null;
    }
  >();
  private readonly worst: SyncSample[] = [];
  /** The same samples for the open and the last completed window: after the first busy
   * hour the lifetime list no longer takes an ordinary one-second section. */
  private current = emptySections();
  private window = emptySections();
  private readonly bulk = new Map<
    string,
    { queue: LatencyHistogram; projection: LatencyHistogram }
  >();
  private readonly work = new Map<
    string,
    {
      kind: WorkClass;
      harness: string | null;
      lifetime: WorkTotals;
      current: WorkTotals;
      window: WorkTotals | null;
    }
  >();
  private windowMs: number | null = null;
  private windowEndedAt: string | null = null;
  private readonly maintenance = new Map<BigInt64Array, string>();

  /** Project only a new maximum. Never retain the frame or its reader. */
  recordCodexMessage(durationMs: number, describe: () => CodexMessage): void {
    if (durationMs < (this.current.longestCodexMessage?.durationMs ?? 0)) return;
    this.current.longestCodexMessage = { durationMs, ...describe() };
  }

  recordCodexMapping(durationMs: number, describe: () => CodexFrame): void {
    if (durationMs < (this.current.longestCodexMapping?.durationMs ?? 0)) return;
    this.current.longestCodexMapping = { durationMs, ...describe() };
  }

  /** One reusable pair of hrtime stamps per serial worker. The worker writes
   * both, so startup and waiting for the main loop to read a reply don't count. */
  trackMaintenance(clock: BigInt64Array, kind: string): void {
    clock.fill(0n);
    this.maintenance.set(clock, kind);
  }

  finishMaintenance(clock: BigInt64Array): void {
    const kind = this.maintenance.get(clock);
    this.maintenance.delete(clock);
    const start = Atomics.load(clock, 0);
    const end = Atomics.load(clock, 1);
    if (!kind || !start || !end) return;
    const durationMs = Number(end - start) / 1e6;
    if (durationMs >= (this.current.longestMaintenance?.durationMs ?? 0))
      this.current.longestMaintenance = { kind, durationMs };
  }

  private sampleMaintenance(now: bigint): void {
    for (const [clock, kind] of this.maintenance) {
      const start = Atomics.load(clock, 0);
      if (!start || start > now) continue;
      const end = Atomics.load(clock, 1);
      // A reply may still be queued. Consume its completed sample only once.
      if (end && end <= now) this.finishMaintenance(clock);
      else {
        const ageMs = Number(now - start) / 1e6;
        if (ageMs >= (this.current.activeMaintenance?.ageMs ?? 0))
          this.current.activeMaintenance = { kind, ageMs };
      }
    }
  }

  /** Main-thread time of one section of `kind`, by harness for run streams. Past
   * 54 keys a new harness folds into `other`, so with the nine classes the facts
   * never exceed 64 keys. In memory only. */
  recordWork(kind: WorkClass, durationMs: number, harness: string | null = null): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    if (harness !== null && this.work.size >= 54 && !this.work.has(`${kind}\0${harness}`))
      harness = "other";
    const key = `${kind}\0${harness ?? ""}`;
    let entry = this.work.get(key);
    if (!entry) {
      const window = this.windowEndedAt === null ? null : noWork();
      entry = { kind, harness, lifetime: noWork(), current: noWork(), window };
      this.work.set(key, entry);
    }
    addWork(entry.lifetime, durationMs);
    addWork(entry.current, durationMs);
  }

  recordIo(call: IoWorkClass | DiskCall | ProcessCall, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const kind = typeof call === "string" ? call : call.operation;
    let totals = this.current.io.get(kind);
    if (!totals) this.current.io.set(kind, (totals = noWork()));
    addWork(totals, durationMs);
    if (typeof call === "string") return;
    if (call.operation === "process.sync") {
      if (durationMs === totals.maxMs) totals.site = call.site;
      return;
    }
    const ms = roundedMs(durationMs);
    const disk = this.current.disk;
    if (disk.length === 3 && ms < disk[2]!.durationMs) return;
    keepLongest(
      disk,
      { operation: call.operation, site: call.site, durationMs: ms, at: new Date().toISOString() },
      3,
    );
  }

  recordRequest(method: string, route: string, durationMs: number, outcome?: RequestOutcome): void {
    let key = `${method} ${route}`;
    // Reserve one slot for unknown methods/routes and future catalog growth.
    if (!this.routes.has(key) && this.routes.size >= 255) {
      method = "OTHER";
      route = "<unmatched>";
      key = `${method} ${route}`;
    }
    let entry = this.routes.get(key);
    if (!entry) {
      entry = {
        method,
        route,
        outcomes: new Map(),
        lifetime: new LatencyHistogram(),
        current: new LatencyHistogram(),
        window: this.windowEndedAt === null ? null : empty(),
      };
      this.routes.set(key, entry);
    }
    entry.lifetime.record(durationMs);
    entry.current.record(durationMs);
    if (outcome) {
      let split = entry.outcomes.get(outcome);
      if (!split) {
        split = {
          lifetime: new LatencyHistogram(),
          current: new LatencyHistogram(),
          window: this.windowEndedAt === null ? null : empty(),
        };
        entry.outcomes.set(outcome, split);
      }
      split.lifetime.record(durationMs);
      split.current.record(durationMs);
    }
  }

  /** Queue residence and worker execution are wall time, never main-thread sync spans. */
  recordBulk(
    kind: "cursor" | "detail" | "summary" | "event-replay" | "artifact",
    queueMs: number,
    projectionMs: number,
  ): void {
    let entry = this.bulk.get(kind);
    if (!entry)
      this.bulk.set(
        kind,
        (entry = { queue: new LatencyHistogram(), projection: new LatencyHistogram() }),
      );
    entry.queue.record(queueMs);
    entry.projection.record(projectionMs);
  }

  /** True when the sample is now one of the 32 worst sections (`worstSync`). */
  recordSync(operation: SyncOperation, durationMs: number, detail?: PruneDetail): boolean {
    if (!Number.isFinite(durationMs) || durationMs < 0) return false;
    const sample = {
      operation,
      durationMs: roundedMs(durationMs),
      at: new Date().toISOString(),
    };
    const windowSample: SyncSample & PruneDetail = detail ? { ...sample } : sample;
    if (detail?.phase === "uploads") windowSample.phase = "uploads";
    if (detail?.phasesMs) {
      const { product, receipts, uploads, events, claims } = detail.phasesMs;
      windowSample.phasesMs = Object.freeze({
        product: roundedMs(product),
        receipts: roundedMs(receipts),
        uploads: roundedMs(uploads),
        events: roundedMs(events),
        claims: roundedMs(claims),
      });
    }
    keepLongest(this.current.longest, windowSample, 3);
    return keepLongest(this.worst, sample, 32);
  }

  /** With no completed window, discard startup activity but keep lifetime counters. */
  roll(
    windowMs: number | null,
    windowEndedAt: string | null,
    endNs = process.hrtime.bigint(),
  ): void {
    this.sampleMaintenance(endNs);
    for (const entry of this.routes.values()) {
      entry.window = windowMs === null ? null : entry.current.facts();
      entry.current.reset();
      for (const split of entry.outcomes.values()) {
        split.window = windowMs === null ? null : split.current.facts();
        split.current.reset();
      }
    }
    for (const entry of this.work.values()) {
      entry.window = windowMs === null ? null : entry.current;
      entry.current = noWork();
    }
    this.window = windowMs === null ? emptySections() : this.current;
    this.current = emptySections();
    this.windowMs = windowMs;
    this.windowEndedAt = windowEndedAt;
  }

  /** The last completed window. Only the log omits classes below one millisecond. */
  windowSections(minTotalMs = 0) {
    const work = [...this.work.values()].flatMap(({ kind, harness, window }) =>
      window?.count && window.totalMs >= minTotalMs
        ? [{ key: harness === null ? kind : `${kind}:${harness}`, window }]
        : [],
    );
    work.sort((a, b) => b.window.totalMs - a.window.totalMs);
    const ioWork: Record<string, IoTotals> = {};
    for (const [kind, totals] of this.window.io)
      if (totals.totalMs >= minTotalMs)
        ioWork[kind] = totals.site
          ? { ...roundedWork(totals), site: totals.site }
          : roundedWork(totals);
    const { longestCodexMessage, longestCodexMapping, longestMaintenance, activeMaintenance } =
      this.window;
    return {
      longestCodexMessage: longestCodexMessage && {
        ...longestCodexMessage,
        durationMs: roundedMs(longestCodexMessage.durationMs),
        phasesMs: Object.fromEntries(
          Object.entries(longestCodexMessage.phasesMs).map(([phase, ms]) => [phase, roundedMs(ms)]),
        ),
      },
      longestCodexMapping: longestCodexMapping && {
        ...longestCodexMapping,
        durationMs: roundedMs(longestCodexMapping.durationMs),
      },
      longestMaintenance: longestMaintenance && {
        ...longestMaintenance,
        durationMs: roundedMs(longestMaintenance.durationMs),
      },
      activeMaintenance: activeMaintenance && {
        ...activeMaintenance,
        ageMs: roundedMs(activeMaintenance.ageMs),
      },
      ioWork,
      longestDisk: this.window.disk.filter((s) => ioWork[s.operation]).map((s) => ({ ...s })),
      longest: this.window.longest.map((sample) => ({ ...sample })),
      work: Object.fromEntries(work.slice(0, 8).map((row) => [row.key, roundedWork(row.window)])),
    };
  }

  worstSync(): SyncSample[] {
    return this.worst.map((sample) => ({ ...sample }));
  }

  facts() {
    return {
      windowMs: this.windowMs,
      windowEndedAt: this.windowEndedAt,
      routes: [...this.routes.values()].map((entry) => ({
        method: entry.method,
        route: entry.route,
        ...(entry.outcomes.size
          ? {
              outcomes: [...entry.outcomes].map(([outcome, split]) => ({
                outcome,
                lifetime: split.lifetime.facts(),
                window: split.window && { ...split.window },
              })),
            }
          : {}),
        lifetime: entry.lifetime.facts(),
        window: entry.window && { ...entry.window },
      })),
      worstSync: this.worstSync(),
      work: [...this.work.values()].map(({ kind, harness, lifetime, window }) => ({
        kind,
        ...(harness === null ? {} : { harness }),
        lifetime: roundedWork(lifetime),
        window: window && roundedWork(window),
      })),
      bulk: [...this.bulk].map(([kind, entry]) => ({
        kind,
        queue: entry.queue.facts(),
        projection: entry.projection.facts(),
      })),
    };
  }
}

export const processTiming = new ProcessTiming();

const isIoWork = (kind: WorkClass | IoWorkClass): kind is IoWorkClass =>
  (IO_WORK_CLASSES as readonly string[]).includes(kind);

/** Open work sections, innermost last: each excludes the sections nested in it. */
const openWork: Array<{ nestedMs: number }> = [];

/** Attribute a synchronous section measured elsewhere (a store commit, a child
 * launch) to `kind`, excluding it from the section it ran inside. */
export function recordWorkSection(kind: WorkClass, durationMs: number, harness?: string): void {
  processTiming.recordWork(kind, durationMs, harness ?? null);
  const parent = openWork.at(-1);
  if (parent && Number.isFinite(durationMs) && durationMs > 0) parent.nestedMs += durationMs;
}

/** Time a synchronous section as main-thread work of `kind`, net of nested
 * work sections. I/O overlaps that time and is counted separately. Never wrap an await:
 * a returned promise ends the section (its continuations are not counted). */
export function measureWork<T>(
  kind: WorkClass | IoWorkClass | DiskCall | ProcessCall,
  body: () => T,
  harness?: string | null,
): T {
  if (typeof kind !== "string" || isIoWork(kind)) {
    const start = performance.now();
    try {
      return body();
    } finally {
      processTiming.recordIo(kind, performance.now() - start);
    }
  }
  const frame = { nestedMs: 0 };
  openWork.push(frame);
  const started = performance.now();
  try {
    return body();
  } finally {
    openWork.pop();
    const elapsed = performance.now() - started;
    processTiming.recordWork(kind, Math.max(0, elapsed - frame.nestedMs), harness ?? null);
    const parent = openWork.at(-1);
    if (parent) parent.nestedMs += elapsed;
  }
}

/** A section counted as work of its class and offered to the longest-section lists. */
export function measureSection<T>(kind: WorkClass & SyncOperation, body: () => T): T {
  return measureWork(kind, () => measureSync(kind, body));
}

/** Only wrap synchronous work: including an await would mislabel wall time. */
export function measureSync<T>(operation: SyncOperation, body: () => T, detail?: PruneDetail): T {
  const started = performance.now();
  try {
    return body();
  } finally {
    processTiming.recordSync(operation, performance.now() - started, detail);
  }
}
