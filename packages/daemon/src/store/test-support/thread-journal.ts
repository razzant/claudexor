import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { DurableJournal } from "./fixtures/legacy/journal/index.js";

const roots: string[] = [];
const journals: DurableJournal[] = [];
afterEach(() => {
  const owned = roots.splice(0);
  for (const journal of journals.splice(0)) journal.close();
  for (const root of owned) rmSync(root, { recursive: true, force: true });
}, 0);

export function threadJournal({
  root,
  partition = "global",
}: { root?: string; partition?: string } = {}) {
  if (!root) {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-thread-journal-")));
    roots.push(root);
  }
  const journal = new DurableJournal({ rootDir: root, partition });
  journals.push(journal);
  return { root, journal };
}
