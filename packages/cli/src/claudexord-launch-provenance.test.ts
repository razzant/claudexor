import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { CLAUDEXOR_VERSION } from "@claudexor/util";
import { describe, expect, it } from "vitest";
import { afterEachClosed } from "./test-support/after-each-closed.js";

/**
 * C8 (sol SCOPE-06 + grok G-DIAG-01): claudexord owns the private
 * post-authority diagnostic file. A started daemon must write structured
 * records with full launch provenance (launch source, runtime version, build
 * sha, entry path, pid, data root) into the canonical claudexord.log —
 * that is what `claudexor daemon logs` and incident forensics read.
 */

const daemonEntry = resolve(import.meta.dirname, "../dist/claudexord.js");
const cleanups: Array<() => void | Promise<void>> = [];
const removals: Array<() => void> = [];

// Dispose in REVERSE registration order so a spawned daemon is killed and
// REAPED before its root is removed: a SIGTERMed daemon still writes during
// shutdown, and a recursive rm racing those writes fails ENOTEMPTY on Linux.
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});

function freshRoot(): string {
  const root = realpathSync(mkdtempSync(join(realpathSync("/tmp"), "cx-prov-")));
  removals.push(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  );
  return join(root, "config");
}

function spawnDaemon(config: string, extraEnv: Record<string, string> = {}): ChildProcess {
  const child = spawn(process.execPath, [daemonEntry], {
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      HOME: process.env.HOME ?? "/tmp",
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      CLAUDEXOR_CONFIG_DIR: config,
      ...extraEnv,
    },
  });
  cleanups.push(async () => {
    if (child.exitCode !== null) return;
    child.kill("SIGKILL");
    await waitFor(
      () => (child.exitCode === null && child.signalCode === null ? null : true),
      "the daemon to be reaped",
    );
  });
  return child;
}

async function waitFor<T>(probe: () => T | null, what: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function diagnosticRecords(config: string): Array<Record<string, unknown>> {
  const path = join(config, "daemon", "claudexord.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        const value = JSON.parse(line) as Record<string, unknown>;
        return value && typeof value === "object" ? [value] : [];
      } catch {
        return []; // human logLine rows interleave with the structured records
      }
    });
}

describe("daemon startup diagnostics ownership (C8)", () => {
  it.each(["cli_ensure_daemon", undefined])(
    "a started daemon records full launch provenance (source: %s)",
    async (source) => {
      const config = freshRoot();
      const buildSha = "b".repeat(40);
      const daemon = spawnDaemon(config, {
        CLAUDEXOR_BUILD_SHA: buildSha,
        ...(source ? { CLAUDEXOR_DAEMON_LAUNCH_SOURCE: source } : {}),
      });
      await waitFor(
        () =>
          daemon.exitCode === null && existsSync(join(config, "daemon", "control-api.json"))
            ? true
            : null,
        "the daemon to come up",
      );
      const records = await waitFor(() => {
        const found = diagnosticRecords(config);
        return found.length > 0 ? found : null;
      }, "structured diagnostic records in claudexord.log");
      expect(records[0]!.stage).toBe("root_authority_won");
      for (const record of records)
        expect(record).toMatchObject({
          launchSource: source ?? "unknown",
          pid: daemon.pid,
          runtimeVersion: CLAUDEXOR_VERSION,
          buildSha,
          entryPath: daemonEntry,
          dataRoot: join(config, "daemon"),
          stage: expect.stringMatching(/^[a-z0-9][a-z0-9._-]*$/),
        });
      daemon.kill("SIGTERM");
    },
    40_000,
  );
});
