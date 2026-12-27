/** `eventRowsWith`: the rows of a log that hold a text, read piece by piece without parsing the
 * rest. `terminalInTail`: what a finished run's terminal states, from the end of its log. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { eventRowsWith, terminalInTail } from "./event-file.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

function logOf(text: string): string {
  const root = mkdtempSync(join(tmpdir(), "cx-event-file-"));
  roots.push(root);
  const path = join(root, "events.jsonl");
  writeFileSync(path, text);
  return path;
}
const row = (seq: number, type: string, payload: Record<string, unknown> = {}) =>
  JSON.stringify({ seq, type, payload });
const ASKED = '"type":"interaction.';

it("returns the matching rows in file order, each once, and parses no other line", async () => {
  const path = logOf(
    [
      row(1, "run.created"),
      row(2, "interaction.requested", { interaction_id: "i1" }),
      row(3, "harness.event", { tool: { name: "Read" } }),
      row(4, "interaction.answered", { interaction_id: "i1", note: '{"name":"Read"}' }),
      "",
    ].join("\n"),
  );
  const parse = vi.spyOn(JSON, "parse");
  const rows = await eventRowsWith(path, ['"name":"Read"', ASKED]);
  expect(rows.map(({ seq }) => seq)).toEqual([2, 3, 4]);
  expect(parse).toHaveBeenCalledTimes(3);
});

it("takes the words of a message for no row of theirs", async () => {
  const quoted = row(2, "interaction.answered");
  const path = logOf(`${row(1, "harness.event", { text: `it logged ${quoted}` })}\n${quoted}\n`);
  expect((await eventRowsWith(path, [ASKED])).map(({ seq }) => seq)).toEqual([2]);
});

// The second row starts in the first piece and spans three more. With one of the two paddings,
// a piece ends inside a character.
it.each([0, 1])("joins a row that is longer than a piece (padding %i)", async (padding) => {
  const rows = [
    row(1, "harness.event", { text: "x".repeat(262_000 + padding) }),
    row(2, "interaction.answered", { text: "é".repeat(400_000) }),
    row(3, "interaction.requested", { text: "ж" }),
  ];
  expect(Buffer.byteLength(rows[0]!)).toBeLessThan(256 * 1024 - 60);
  const read = await eventRowsWith(logOf(rows.join("\n")), [ASKED]);
  expect(read).toEqual(rows.slice(1).map((line) => JSON.parse(line)));
});

it("reads the row after a piece that ends exactly at a newline", async () => {
  const empty = row(1, "harness.event", { text: "" });
  const first = row(1, "harness.event", { text: "x".repeat(256 * 1024 - 1 - empty.length) });
  expect(Buffer.byteLength(`${first}\n`)).toBe(256 * 1024);
  const path = logOf(`${first}\n${row(2, "interaction.answered")}\n`);
  expect((await eventRowsWith(path, [ASKED])).map(({ seq }) => seq)).toEqual([2]);
});

it("leaves out a torn line and reads a last line without a newline", async () => {
  const path = logOf(`${ASKED.slice(0, -1)}\n${row(2, "interaction.timeout")}`);
  expect((await eventRowsWith(path, [ASKED.slice(0, -1)])).map(({ seq }) => seq)).toEqual([2]);
});

it("tells an absent log, which has no rows, from one that cannot be read", async () => {
  const folder = join(logOf(""), "..");
  expect(await eventRowsWith(join(folder, "none.jsonl"), [ASKED])).toEqual([]);
  await expect(eventRowsWith(folder, [ASKED])).rejects.toThrow();
});

const LONG = "x".repeat(70_000);

it("ignores a parseable terminal fragment at the start of a partial window", () => {
  const terminal = row(1, "run.completed", { asked_user: false });
  const window = terminal.padEnd(64 * 1024 - 1) + "\n";
  expect(terminalInTail(logOf(window))).toEqual({ asked_user: false });
  expect(terminalInTail(logOf(`broken${window}`))).toBeNull();
});

it("reads what a terminal states from the end of a log, above the rows that follow it", () => {
  const quoted = row(9, "run.failed", { asked_user: true });
  const rows = [
    row(1, "harness.event", { text: LONG }),
    row(2, "run.completed", { asked_user: false }),
    row(3, "message.refused", { text: `it logged ${quoted}` }),
  ];
  const path = logOf(`${rows.join("\n")}\n`);
  const parse = vi.spyOn(JSON, "parse");
  expect(terminalInTail(path)).toEqual({ asked_user: false });
  expect(parse.mock.calls.every(([text]) => text.length < 1_000)).toBe(true);
});

it.each([
  ["a run that goes on", row(1, "run.created")],
  ["a torn terminal", row(1, "run.completed").slice(0, -1)],
  ["a terminal longer than that end", row(1, "run.completed", { error: LONG })],
  ["a terminal before that end", `${row(1, "run.completed")}\n${row(2, "x", { text: LONG })}`],
])("states nothing for %s", (_log, text) => {
  expect(terminalInTail(logOf(`${text}\n`))).toBeNull();
});

it("states nothing for a log that is absent or cannot be read", () => {
  const folder = join(logOf(""), "..");
  expect(terminalInTail(join(folder, "none.jsonl"))).toBeNull();
  expect(terminalInTail(folder)).toBeNull();
});
