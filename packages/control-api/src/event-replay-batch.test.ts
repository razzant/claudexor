import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EVENT_REPLAY_BYTES,
  readEventReplayBatch,
  type EventReplayCursor,
  type EventReplayFrame,
} from "./event-replay-batch.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)
function log(text: string | Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), "claudexor-replay-"));
  dirs.push(dir);
  const path = join(dir, "events.jsonl");
  writeFileSync(path, text);
  return path;
}
function collect(path: string, lastEventId: number, initial?: EventReplayCursor) {
  const frames: EventReplayFrame[] = [];
  let cursor = initial;
  let batches = 0;
  let seekBatches = 0;
  for (;;) {
    if (cursor?.phase === "seek" || (!cursor && lastEventId > 0)) seekBatches += 1;
    const batch = readEventReplayBatch({ path, lastEventId, cursor });
    frames.push(...batch.frames);
    cursor = batch.cursor;
    batches += 1;
    if (!batch.progressed) return { frames, cursor, batches, seekBatches };
    if (batches > 10_000) throw new Error("replay did not finish");
  }
}
describe("finite event replay", () => {
  it("replays a one MiB event byte-for-byte with logarithmically many carry batches", () => {
    const text = JSON.stringify({ type: "text", seq: 1, text: "x".repeat(1024 * 1024) });
    const actual = collect(log(text + "\n"), 0);
    expect(actual.frames).toEqual([{ seq: 1, type: "text", data: text, terminal: false }]);
    // 64, 128, 256, 512, 1024 KiB of accumulated carry, then the end and quiet read.
    expect(actual.batches).toBeLessThanOrEqual(7);
  });

  it.each([
    { label: "ordinary", bytes: 256, maxSeekBatches: 1 },
    { label: "one MiB", bytes: 1024 * 1024, maxSeekBatches: 6 },
  ])(
    "resumes before a $label newest event with exact frames and growing seek batches",
    ({ bytes, maxSeekBatches }) => {
      const earlier = JSON.stringify({ type: "text", seq: 2, text: "replay before newest" });
      const newest = JSON.stringify({ type: "text", seq: 3, text: "x".repeat(bytes) });
      const path = log(
        [JSON.stringify({ type: "text", seq: 1, text: "already seen" }), earlier, newest, ""].join(
          "\n",
        ),
      );
      const actual = collect(path, 1);
      expect(actual.frames).toEqual([
        { seq: 2, type: "text", data: earlier, terminal: false },
        { seq: 3, type: "text", data: newest, terminal: false },
      ]);
      // Incomplete lines grow the next read with the carry instead of adding 64 KiB each time.
      expect(actual.seekBatches).toBeLessThanOrEqual(maxSeekBatches);
    },
  );

  it("resumes a large durable log from its tail without parsing its prefix", () => {
    const text =
      Array.from({ length: 4_000 }, (_, i) =>
        JSON.stringify({
          seq: i + 1,
          type: "text",
          text: `${i}:` + "x".repeat(256),
        }),
      ).join("\n") + "\n";
    const path = log(text);
    const parse = vi.spyOn(JSON, "parse");
    const actual = collect(path, 3_995);
    expect(actual.frames.map((frame) => frame.seq)).toEqual([3_996, 3_997, 3_998, 3_999, 4_000]);
    expect(actual.batches).toBeLessThanOrEqual(3);
    expect(parse.mock.calls.length).toBeLessThan(30);
    expect(parse.mock.calls.some(([raw]) => String(raw).includes('"text":"0:'))).toBe(false);
  });

  it("counts legacy positions and conservatively scans for a durable fence", () => {
    const text =
      Array.from({ length: 2_000 }, (_, i) =>
        JSON.stringify({
          type: "text",
          text: `${i}:` + "x".repeat(80),
        }),
      ).join("\n\n") + "\n";
    const path = log(text);
    const actual = collect(path, 1_995);
    expect(actual.frames.map((frame) => frame.seq)).toEqual([1_996, 1_997, 1_998, 1_999, 2_000]);
  });

  it.each([
    [0, 0],
    [1, 1],
    [2, 2],
    [5, 4],
    [6, 5],
    [7, 6],
    [10, 6],
  ])("resumes mixed legacy rows after cursor %i", (last, first) => {
    const frames: EventReplayFrame[] = [
      { seq: 1, type: "run.started", data: '{"type":"run.started"}', terminal: false },
      { seq: 2, type: "malformed", data: "malformed", terminal: false },
      { seq: 3, type: "malformed", data: " ", terminal: false },
      { seq: 5, type: "text", data: '{"type":"text","seq":5,"text":"hello"}', terminal: false },
      { seq: 6, type: "text", data: '{"type":"text","seq":6,"text":"world"}', terminal: false },
      { seq: 7, type: "run.completed", data: '{"type":"run.completed","seq":7}', terminal: true },
    ];
    const text = [frames[0]!.data, "", ...frames.slice(1).map((row) => row.data), "", "torn"].join(
      "\n",
    );
    expect(collect(log(text), last).frames).toEqual(frames.slice(first));
  });

  it("uses absolute legacy identity when a no-seq row is appended after a durable resume", () => {
    const text =
      `${JSON.stringify({ type: "text", seq: 1 })}\n` +
      `${JSON.stringify({ type: "text", seq: 10 })}\n`;
    const path = log(text);
    const first = collect(path, 1);
    appendFileSync(path, `${JSON.stringify({ type: "text", text: "legacy" })}\n`);
    const next = collect(path, 1, first.cursor);
    expect(next.frames.map((frame) => frame.seq)).toEqual([3]);
  });

  it.each(["seq", "\\u0073eq"])(
    "retains a durable %s above the cursor before a malformed legacy gap",
    (key) => {
      const text = `{"type":"text","${key}":100}\nmalformed\n`;
      expect(collect(log(text), 50).frames).toEqual([
        { seq: 100, type: "text", data: '{"type":"text","seq":100}', terminal: false },
      ]);
    },
  );

  it("preserves UTF-8 carry and delivers a complete event exactly across byte batches", () => {
    const secret = "sk-proj-" + "a".repeat(48);
    const prefix = '{"type":"text","seq":1,"text":"';
    const text =
      prefix + "x".repeat(EVENT_REPLAY_BYTES - Buffer.byteLength(prefix) - 1) + `😀 ${secret}"}\n`;
    const path = log(text);
    const actual = collect(path, 0);
    expect(actual.frames).toEqual([
      { seq: 1, type: "text", terminal: false, data: text.slice(0, -1) },
    ]);
    expect(actual.batches).toBeGreaterThan(2);
  });

  it("keeps an unfinished final event until appended bytes complete it", () => {
    const path = log('{"type":"text","seq":1,"text":"😀');
    const before = collect(path, 0);
    expect(before.frames).toEqual([]);
    appendFileSync(path, ' done"}\n');
    expect(collect(path, 0, before.cursor).frames[0]!.data).toContain("😀 done");
  });

  it("discards carry after truncation, and an absent file remains a wait", () => {
    const path = log('{"type":"text","seq":1,"text":"unfinished');
    const before = collect(path, 0);
    writeFileSync(path, '{"type":"text","seq":2}\n');
    expect(collect(path, 0, before.cursor).frames.map((frame) => frame.seq)).toEqual([2]);
    rmSync(path);
    expect(readEventReplayBatch({ path, lastEventId: 0 }).missing).toBe(true);
  });

  it("does not stamp newly appended terminal bytes with a resume cursor captured earlier", () => {
    const path = log('{"type":"run.started","seq":1}\n');
    const seek = readEventReplayBatch({ path, lastEventId: 1 });
    appendFileSync(path, '{"type":"run.completed","seq":2}\n');
    expect(collect(path, 1, seek.cursor).frames.map((frame) => frame.seq)).toEqual([2]);
  });
});
