import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { missingCodexRollout } from "./missing-rollout.js";

const id = "0199dddd-eeee-7fff-8000-111122223333";
const roots: string[] = [];
function home() {
  const root = mkdtempSync(join(tmpdir(), "cx-missing-rollout-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);
const live = () => false;

it.each([
  ["sessions/2026/10/28", `rollout-fixture-${id}.jsonl`],
  ["sessions/2026/10/28", `rollout-fixture-${id}_other.jsonl.zst`],
  ["archived_sessions", `${id}.jsonl.zst`],
  ["archived_sessions/imported/day/old", `copy-${id.toUpperCase()}.jsonl`],
])("retains a possible part in %s named %s without decoding it", async (dir, name) => {
  const root = home();
  mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, dir, name), "not a transcript");
  expect(await missingCodexRollout(root, id, live)).toBe(false);
  expect(await missingCodexRollout(home(), id, live)).toBe(true);
});

it("rejects an unknown id or home, unreadable layout, stopped or incomplete walk", async () => {
  const root = home();
  expect(await missingCodexRollout(root, "invalid", live)).toBe(false);
  expect(await missingCodexRollout(join(root, "gone"), id, live)).toBe(false);
  mkdirSync(join(root, "sessions", "2026"), { recursive: true });
  expect(await missingCodexRollout(root, id, live)).toBe(true);
  expect(await missingCodexRollout(root, id, live, 0)).toBe(false);
  expect(await missingCodexRollout(root, id, () => true)).toBe(false);
  writeFileSync(join(root, "archived_sessions"), "invalid directory");
  expect(await missingCodexRollout(root, id, live)).toBe(false);
});

it.runIf(process.platform !== "win32")("does not follow a linked date directory", async () => {
  const root = home();
  mkdirSync(join(root, "sessions"));
  symlinkSync(home(), join(root, "sessions", "2026"), "dir");
  expect(await missingCodexRollout(root, id, live)).toBe(false);
});

it("does not infer absence through a deeper store or a cancelled scan", async () => {
  const root = home();
  mkdirSync(join(root, "sessions", "2026", "10", "28"), { recursive: true });
  let checks = 0;
  expect(await missingCodexRollout(root, id, () => ++checks > 2)).toBe(false);
  mkdirSync(join(root, "sessions", "2026", "10", "28", "extra"));
  expect(await missingCodexRollout(root, id, live)).toBe(false);
});
