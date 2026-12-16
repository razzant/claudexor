import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { acquireHarnessInstallLease } from "./harness-install-lease.js";

it("reclaims a lease after its recorded owner exited, then excludes a second owner", () => {
  const home = mkdtempSync(join(tmpdir(), "claudexor-dead-install-lease-"));
  const owner = spawnSync(process.execPath, ["-e", ""], { env: {}, timeout: 10_000 });
  expect(owner.status).toBe(0);
  const lock = join(home, ".claudexor", "harness-install.lock");
  mkdirSync(lock, { recursive: true });
  writeFileSync(
    join(lock, "owner.json"),
    JSON.stringify({ pid: owner.pid, token: "exited-owner" }),
  );
  let lease: ReturnType<typeof acquireHarnessInstallLease> | undefined;
  try {
    lease = acquireHarnessInstallLease(home, 0);
    expect(JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")).pid).toBe(process.pid);
    expect(() => acquireHarnessInstallLease(home, 0)).toThrow(/another claudexor harness install/);
    lease.release();
    lease = acquireHarnessInstallLease(home, 0);
    expect(() => acquireHarnessInstallLease(home, 0)).toThrow(
      /if this persists after that installer exits, verify no installer is running, remove that exact directory, and retry/,
    );
  } finally {
    lease?.release();
    rmSync(home, { recursive: true, force: true });
  }
});
