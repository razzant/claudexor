import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  DurableJournal,
  journalPartitionDirectory,
} from "./test-support/fixtures/legacy/journal/index.js";
import { readLogicalFixture, writeLogicalFixture } from "./test-support/fixture-loader.js";
import { importLegacyInWorker } from "./import-worker.js";
import { discoverLegacyPartitions } from "./import-discovery.js";

// The maintenance worker has its own module graph. Observe only opens in this thread.
const opened = vi.hoisted(() => vi.fn());
vi.mock("node:sqlite", async (original) => {
  const sqlite = await original<typeof import("node:sqlite")>();
  return {
    ...sqlite,
    DatabaseSync: class extends sqlite.DatabaseSync {
      constructor(...args: ConstructorParameters<typeof sqlite.DatabaseSync>) {
        super(...args);
        opened(args[0]);
      }
    },
  };
});
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "import-worker-")));
  roots.push(root);
  const source = join(root, "source");
  const logical = readLogicalFixture(
    resolve(import.meta.dirname, "test-support/fixtures/global.json"),
  );
  writeLogicalFixture(source, logical);
  const journalRoot = join(source, "journal");
  return {
    input: {
      databasePath: join(root, "engine.sqlite.import"),
      journalRoot,
      resourceStoreDir: join(root, "resource-store"),
      partitions: [{ name: "global", directory: journalPartitionDirectory(journalRoot, "global") }],
    },
    workerEntry: resolve(import.meta.dirname, "../../dist/store/maintenance-worker.js"),
  };
}

describe("maintenance worker legacy import role", () => {
  it("discovers original identities including empty projects and nonstandard framed names", async () => {
    const f = fixture();
    const projectName = "project:prj-empty";
    mkdirSync(journalPartitionDirectory(f.input.journalRoot, projectName));
    writeFileSync(
      join(journalPartitionDirectory(f.input.journalRoot, projectName), "journal.bin"),
      "",
    );
    const custom = "another:original/name",
      journal = new DurableJournal({ rootDir: f.input.journalRoot, partition: custom });
    journal.append("custom.evidence", { kept: true });
    journal.close();
    const sources = discoverLegacyPartitions(f.input.journalRoot);
    expect(sources.map((row) => row.name).sort()).toEqual([custom, "global", projectName].sort());
    const { partitions: _explicit, ...input } = f.input;
    const receipt = await importLegacyInWorker(input, { workerEntry: f.workerEntry });
    expect(receipt.partitions.map((row) => row.name).sort()).toEqual(
      [custom, "global", projectName].sort(),
    );
    expect(receipt.unclassified).toBe(1); // Unknown evidence is retained, not silently discarded.
  });

  it("keeps a damaged known partition addressable and refuses an unverifiable unknown name", () => {
    const f = fixture(),
      name = "project:prj-damaged";
    const directory = journalPartitionDirectory(f.input.journalRoot, name);
    mkdirSync(directory);
    const bytes = Buffer.from("damaged original journal");
    writeFileSync(join(directory, "journal.bin"), bytes);
    expect(discoverLegacyPartitions(f.input.journalRoot)).toContainEqual({ name, directory });
    const unknown = join(f.input.journalRoot, "unrecoverable-name");
    mkdirSync(unknown);
    writeFileSync(join(unknown, "journal.bin"), bytes);
    expect(() => discoverLegacyPartitions(f.input.journalRoot)).toThrow(
      expect.objectContaining({ code: "store_import_partition_identity" }),
    );
    expect(readFileSync(join(directory, "journal.bin"))).toEqual(bytes);
    expect(readFileSync(join(unknown, "journal.bin"))).toEqual(bytes);
  });
  it("delivers progress and a closed verified database without a main-thread reader", async () => {
    const f = fixture(),
      phases: string[] = [];
    opened.mockClear();
    const receipt = await importLegacyInWorker(f.input, {
      workerEntry: f.workerEntry,
      onProgress: (p) => phases.push(p.phase),
    });
    expect(phases).toContain("importing");
    expect(phases.at(-1)).toBe("complete");
    expect(receipt.partitions).toHaveLength(1);
    expect(receipt.compared).toBeGreaterThan(0);
    expect(existsSync(f.input.databasePath + "-wal")).toBe(false);
    expect(opened).not.toHaveBeenCalled();
    const db = new DatabaseSync(f.input.databasePath, { readOnly: true });
    try {
      expect(opened).toHaveBeenCalledExactlyOnceWith(f.input.databasePath);
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally {
      db.close();
    }
  });
  it.each(["reading", "verifying"] as const)(
    "waits for worker exit on cancellation during %s, then resumes the same import",
    async (phase) => {
      const f = fixture();
      const controller = new AbortController();
      let exited = false;
      let exit: Promise<void> | undefined;
      function observe(worker: Worker) {
        exit = new Promise((resolve) =>
          worker.once("exit", () => {
            exited = true;
            resolve();
          }),
        );
      }
      process.once("worker", observe);
      try {
        const failure = await importLegacyInWorker(f.input, {
          workerEntry: f.workerEntry,
          signal: controller.signal,
          onProgress(p) {
            if (p.phase === phase) controller.abort();
          },
        }).catch((error: unknown) => ({ error, exited }));
        expect(controller.signal.aborted).toBe(true);
        expect(failure).toMatchObject({
          error: { code: "store_import_interrupted" },
          exited: true,
        });
      } finally {
        process.off("worker", observe);
        await exit;
      }
      const receipt = await importLegacyInWorker(f.input, { workerEntry: f.workerEntry });
      // Only verification guarantees a committed partition before cancellation.
      expect(receipt.partitions).toMatchObject([
        { name: "global", ...(phase === "verifying" ? { reused: true } : {}) },
      ]);
      expect(receipt.unclassified).toBe(0);
      expect(existsSync(f.input.databasePath + "-wal")).toBe(false);
    },
  );
});
