import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  dropRepeatedRequests,
  readRepeatedRequests,
  STORED_EVENTS_SQL,
  type StoredEventCursor,
} from "./accepted-copies.js";
import { readJournalEvents } from "./cursors.js";
import { sourceSqlFixture } from "./test-support/source-sql-fixture.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";

const cleanup: Array<() => void | Promise<void>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) await fn();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});

const prompt = (id: string) => `${id} «всё целиком» \u2028`.padEnd(80_000, "p");
const never = () => new AbortController().signal;

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cx-accepted-copies-")));
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  const logs: string[] = [];
  const f = await sourceSqlFixture(root, undefined, (line) => logs.push(line));
  cleanup.push(() => f.close());
  const { store, graph } = f;
  const commands = graph.commands.current();
  const accept = (id: string, params: unknown = { mode: "ask", prompt: prompt(id) }) =>
    commands.accept({ id, params, clientId: "test", idempotencyKey: id }).record;
  const event = (id: string) =>
    store
      .prepare("SELECT pid,seq,payload,payload_sha FROM event WHERE group_key=?")
      .get(`c:${id}:a`) as {
      pid: number;
      seq: number;
      payload: Uint8Array;
      payload_sha: string | null;
    };
  const stored = (id: string) => JSON.parse(Buffer.from(event(id).payload).toString("utf8"));
  const paramsFile = (id: string) =>
    join(
      store.paths.blobs,
      (
        store.prepare("SELECT params_sha FROM command WHERE id=?").get(id) as {
          params_sha: string;
        }
      ).params_sha,
    );
  /** The row an engine before this change left: the whole request again beside the command. */
  const storeWhole = (id: string, change: (params: object) => object = (params) => params) => {
    const { pid, seq } = event(id);
    const { record, paramsSha256: _sha, paramsBytes: _bytes, ...binding } = stored(id);
    const { id: job, state, createdAt } = record;
    const params = change(commands.get(id)!.params as object);
    const body = graph.blobs.prepareBody(
      Buffer.from(JSON.stringify({ record: { id: job, state, params, createdAt }, ...binding })),
    );
    store.transaction(() => {
      graph.blobs.insertRow(body);
      store
        .prepare("UPDATE event SET payload=?, payload_sha=? WHERE pid=? AND seq=?")
        .run(Buffer.from("null"), body.sha256, pid, seq);
    });
    return body.file!;
  };
  const files = () => readdirSync(store.paths.blobs).length;
  const reclaim = (signal = never()) =>
    dropRepeatedRequests(store, graph.blobs, graph.maintenance.repeatedRequests, signal);
  return { ...f, logs, commands, accept, event, stored, paramsFile, storeWhole, files, reclaim };
}

describe("an accepted request is stored once", () => {
  it("keeps the exact request with the command and names it by digest and size in the stream", async () => {
    const f = await fixture();
    const params = { mode: "ask", prompt: prompt("job-1") };
    f.accept("job-1", params);
    expect(f.files()).toBe(1);
    expect(f.commands.get("job-1")?.params).toEqual(params);
    const [accepted] = readJournalEvents(f.store, "global", undefined, f.graph.blobs);
    expect(accepted).toMatchObject({
      type: "command.accepted",
      payload: {
        record: { id: "job-1", state: "queued" },
        requestDigest: expect.any(String),
        paramsSha256: f.paramsFile("job-1").slice(-64),
        paramsBytes: Buffer.byteLength(JSON.stringify(params)),
      },
    });
    expect(JSON.stringify(accepted)).not.toContain("prompt");
  });

  it("replaces whole copies left by an earlier engine and frees their files, in place", async () => {
    const f = await fixture();
    const ids = Array.from({ length: 4 }, (_, i) => `job-${i}`);
    for (const id of ids) f.accept(id);
    const written = ids.map(f.stored);
    const before = readJournalEvents(f.store, "global", undefined, f.graph.blobs);
    const copies = ids.map((id) => f.storeWhole(id));
    expect(f.files()).toBe(8);
    const sizes = copies.length * 80_000;

    const report = await f.reclaim();

    expect(report).toMatchObject({ dropped: 4, kept: 0 });
    expect(report.freedBytes).toBeGreaterThan(sizes);
    expect(copies.some(existsSync)).toBe(false);
    expect(f.files()).toBe(4);
    // The same rows a new acceptance writes, at the same places in the stream.
    expect(ids.map(f.stored)).toEqual(written);
    expect(readJournalEvents(f.store, "global", undefined, f.graph.blobs)).toEqual(before);
    for (const id of ids)
      expect(f.commands.get(id)?.params).toEqual({ mode: "ask", prompt: prompt(id) });
    expect(await f.reclaim()).toEqual({ dropped: 0, freedBytes: 0, kept: 0 });
  });

  it("frees a replaced copy only behind the barrier of its own replacement", async () => {
    const f = await fixture();
    f.accept("job-1");
    const copy = f.storeWhole("job-1");
    // An owner change of the same file, durable before the walk. Were it the one awaited,
    // a power cut could bring back the row that names the file after the file is gone.
    const earlier = f.graph.blobs.noteOwnerChange(basename(copy));
    await f.store.synced(earlier);
    const awaited = vi.spyOn(f.store, "synced");

    expect(await f.reclaim()).toMatchObject({ dropped: 1 });

    expect(existsSync(copy)).toBe(false);
    expect(awaited).toHaveBeenCalled();
    for (const [generation] of awaited.mock.calls) expect(generation).toBeGreaterThan(earlier);
  });

  it("keeps a whole copy that is the last good one or not the command's request", async () => {
    const f = await fixture();
    for (const id of ["lost", "torn", "other", "orphan", "moved"]) f.accept(id);
    const lost = f.storeWhole("lost");
    rmSync(f.paramsFile("lost"));
    const torn = f.storeWhole("torn");
    writeFileSync(f.paramsFile("torn"), "torn");
    const other = f.storeWhole("other", (params) => ({ ...params, prompt: prompt("changed") }));
    const orphan = f.storeWhole("orphan");
    f.store.prepare("DELETE FROM command WHERE id='orphan'").run();
    // A command of another partition does not leave together with this copy.
    const moved = f.storeWhole("moved");
    f.store.prepare("UPDATE command SET pid=pid+1 WHERE id='moved'").run();

    expect(await f.reclaim()).toEqual({ dropped: 0, freedBytes: 0, kept: 5 });

    for (const file of [lost, torn, other, orphan, moved]) expect(existsSync(file)).toBe(true);
    const whole = readJournalEvents(f.store, "global", undefined, f.graph.blobs);
    expect(whole.map((event) => (event.payload as any).record.params.prompt.length)).toEqual([
      80_000, 80_000, 80_000, 80_000, 80_000,
    ]);
  });

  it("leaves a row that was pruned or replaced after its page was read", async () => {
    const f = await fixture();
    for (const id of ["job-a", "job-b"]) f.accept(id);
    const replaced = f.stored("job-b");
    f.storeWhole("job-a");
    f.storeWhole("job-b");
    const read = async (after: StoredEventCursor) => {
      const page = await f.graph.maintenance.repeatedRequests(after);
      expect(page.repeated).toHaveLength(2);
      // While the page travels, one command is pruned and another walk takes the other copy.
      f.commands.prune(["job-a"]);
      expect(await f.reclaim()).toMatchObject({ dropped: 1 });
      return page;
    };
    const report = await dropRepeatedRequests(f.store, f.graph.blobs, read, never());
    expect(report).toEqual({ dropped: 0, freedBytes: 0, kept: 0 });
    expect(f.event("job-a")).toBeUndefined();
    expect(f.stored("job-b")).toEqual(replaced);
  });

  it("writes nothing once its start is stopping, and the next start does the work", async () => {
    const f = await fixture();
    const ids = ["job-a", "job-b", "job-c"];
    for (const id of ids) f.accept(id);
    const copies = ids.map((id) => f.storeWhole(id));
    const stop = new AbortController();
    const read = vi.fn(async (after: StoredEventCursor) => {
      const page = await f.graph.maintenance.repeatedRequests(after);
      stop.abort();
      return page;
    });
    const stopped = await dropRepeatedRequests(f.store, f.graph.blobs, read, stop.signal);
    expect(stopped).toEqual({ dropped: 0, freedBytes: 0, kept: 0 });
    expect(copies.every(existsSync)).toBe(true);
    expect(await f.reclaim()).toMatchObject({ dropped: 3, kept: 0 });
    expect(copies.some(existsSync)).toBe(false);
  });

  it("starts no read and frees no further file once its start is stopping", async () => {
    const f = await fixture();
    const ids = ["job-a", "job-b", "job-c"];
    for (const id of ids) f.accept(id);
    const copies = ids.map((id) => f.storeWhole(id));
    const early = vi.fn(f.graph.maintenance.repeatedRequests);
    const stopped = AbortSignal.abort();
    expect(await dropRepeatedRequests(f.store, f.graph.blobs, early, stopped)).toEqual({
      dropped: 0,
      freedBytes: 0,
      kept: 0,
    });
    expect(early).not.toHaveBeenCalled();

    const stop = new AbortController();
    const collect = f.graph.blobs.gc.bind(f.graph.blobs);
    const gc = vi.spyOn(f.graph.blobs, "gc").mockImplementation((sha256) => {
      stop.abort();
      return collect(sha256);
    });
    // One page whatever the machine: read without a limit of time.
    const read = async (after: StoredEventCursor) =>
      readRepeatedRequests(f.store, f.store.paths.blobs, after, Infinity);
    const walk = dropRepeatedRequests(f.store, f.graph.blobs, read, stop.signal);
    expect(await walk).toMatchObject({ dropped: 3, kept: 0 });
    expect(gc).toHaveBeenCalledTimes(1);
    // Unowned files without a row, as after a crash: what the sweep of a start is for.
    expect(copies.filter(existsSync)).toHaveLength(2);
    for (const id of ids) expect(f.commands.get(id)?.params).toMatchObject({ prompt: prompt(id) });
  });

  it("lets the file rows of a page go in its one write, and a file taken again stay", async () => {
    const f = await fixture();
    const ids = ["job-a", "job-b", "job-c"];
    for (const id of ids) f.accept(id);
    const copies = ids.map((id) => f.storeWhole(id));
    const rows = f.store.prepare("SELECT count(*) AS n FROM blob WHERE inline IS NULL");
    const gc = vi.spyOn(f.graph.blobs, "gc").mockResolvedValue("owned");
    expect(await f.reclaim()).toMatchObject({ dropped: 3, freedBytes: 0 });
    // Before any file went: the rows left are the commands' own.
    expect(rows.get()).toEqual({ n: 3 });
    expect(copies.every(existsSync)).toBe(true);
    gc.mockRestore();

    // The same bytes get an owner again before the collector comes.
    const again = f.storeWhole("job-a");
    expect(again).toBe(copies[0]);
    expect(await f.graph.blobs.gc(basename(again))).toBe("owned");
    expect(existsSync(again)).toBe(true);
    expect(await f.graph.blobs.gc(basename(copies[1]!))).toBe("removed");
  });

  it("keeps the row and the file that an event outside the page still names", async () => {
    const f = await fixture();
    f.accept("job-1");
    const copy = f.storeWhole("job-1");
    f.store
      .prepare(
        "INSERT INTO event(pid,seq,time,type,payload,payload_sha) SELECT pid,seq+1000,time,'run.event',payload,payload_sha FROM event WHERE payload_sha=?",
      )
      .run(basename(copy));
    expect(await f.reclaim()).toEqual({ dropped: 1, freedBytes: 0, kept: 0 });
    expect(existsSync(copy)).toBe(true);
    const row = f.store.prepare("SELECT count(*) AS n FROM blob WHERE sha256=?");
    expect(row.get(basename(copy))).toEqual({ n: 1 });
  });

  it("counts a file that two copies share once", async () => {
    const f = await fixture();
    f.accept("job-1");
    const copy = f.storeWhole("job-1");
    const { size } = statSync(copy);
    f.store
      .prepare(
        "INSERT INTO event(pid,seq,time,type,payload,payload_sha) SELECT pid,seq+1000,time,type,payload,payload_sha FROM event WHERE payload_sha=?",
      )
      .run(basename(copy));
    expect(await f.reclaim()).toEqual({ dropped: 2, freedBytes: size, kept: 0 });
    expect(existsSync(copy)).toBe(false);
  });

  it("rests between pages, and a stop ends the rest at once", async () => {
    const f = await fixture();
    f.accept("job-1");
    f.storeWhole("job-1");
    const stop = new AbortController();
    const read = vi.fn(async (after: StoredEventCursor) => ({
      ...(await f.graph.maintenance.repeatedRequests(after)),
      next: ["f".repeat(64), 0, 0] as const,
    }));
    // A rest far longer than the test: no machine is slow enough to reach the second read.
    const walk = dropRepeatedRequests(f.store, f.graph.blobs, read, stop.signal, 600_000);
    const replaced = () => expect(f.event("job-1").payload_sha).toBeNull();
    await vi.waitFor(replaced, { timeout: 30_000 });
    await f.store.flushed();
    await new Promise((resolve) => setTimeout(resolve, 50));
    stop.abort();
    expect(await walk).toMatchObject({ dropped: 1 });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("hands a page over when its time is up, and the next one goes on from there", async () => {
    const f = await fixture();
    const ids = ["job-a", "job-b", "job-c"];
    for (const id of ids) f.accept(id);
    for (const id of ids) f.storeWhole(id);
    const seen: number[] = [];
    let after: StoredEventCursor | null = ["", 0, 0];
    while (after) {
      const page = readRepeatedRequests(f.store, f.store.paths.blobs, after, 0);
      expect(page.repeated).toHaveLength(1);
      seen.push(...page.repeated.map((copy) => copy.seq));
      after = page.next;
    }
    expect(seen.sort()).toEqual(ids.map((id) => f.event(id).seq).sort());
  });

  it("walks only events stored outside their row, past other types and full pages", async () => {
    const f = await fixture();
    const plan = f.store.prepare(`EXPLAIN QUERY PLAN ${STORED_EVENTS_SQL}`).all("", 0, 0) as Array<{
      detail: string;
    }>;
    expect(plan.map((row) => row.detail).join("\n")).toMatch(
      /SEARCH event USING INDEX event_payload/,
    );
    expect(plan.map((row) => row.detail).join("\n")).not.toContain("TEMP B-TREE");
    f.accept("job-1");
    const copy = f.storeWhole("job-1");
    const ledger = f.graph.globalEvents;
    f.store.transaction(() => {
      const insert = f.store.prepare(
        "INSERT INTO event(pid,seq,time,type,payload,payload_sha) VALUES(?,?,'t','run.event',x'6e756c6c',?)",
      );
      for (let i = 0; i < 60; i += 1)
        insert.run(ledger.generation.pid, 1_000 + i, i.toString(16).padStart(64, "0"));
    });
    const read = vi.fn(f.graph.maintenance.repeatedRequests);
    const report = await dropRepeatedRequests(f.store, f.graph.blobs, read, never());
    expect(report).toMatchObject({ dropped: 1, kept: 0 });
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(existsSync(copy)).toBe(false);
  });

  it("runs after the orphan sweep of a start and says what it freed", async () => {
    const f = await fixture();
    f.accept("job-1");
    const copy = f.storeWhole("job-1");
    const sweep = vi.spyOn(f.graph.maintenance, "sweepOrphans");
    const walk = vi.spyOn(f.graph.maintenance, "repeatedRequests");
    await f.graph.reclaimAfterStartup(never());
    expect(sweep.mock.invocationCallOrder[0]).toBeLessThan(walk.mock.invocationCallOrder[0]!);
    expect(f.logs).toEqual([
      expect.stringMatching(/1 accepted requests now stored once \(\d{5,} bytes freed\); 0 kept/),
    ]);
    expect(existsSync(copy)).toBe(false);
    expect(f.commands.get("job-1")?.params).toMatchObject({ prompt: prompt("job-1") });
  });
});
