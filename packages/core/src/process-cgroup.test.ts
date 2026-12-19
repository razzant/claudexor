import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CGROUP_ENTRY_FAILED_EXIT,
  enterScopeCgroup,
  registerScopeCgroup,
  unregisterScopeCgroup,
} from "./process-cgroup.js";

const MARKER = `CLAUDEXOR_RUN_SCOPE_${"d".repeat(32)}`;
const OTHER = `CLAUDEXOR_RUN_SCOPE_${"e".repeat(32)}`;
const invocation = { binary: "/usr/bin/git", args: ["status", "--short"], env: {} };

afterEach(() => {
  unregisterScopeCgroup(MARKER);
});

describe("enterScopeCgroup", () => {
  it("moves a launch carrying a registered run marker into its cgroup before exec (Linux)", () => {
    registerScopeCgroup(MARKER, "/sys/fs/cgroup/svc/claudexor-runs/job-1/cgroup.procs");
    const launch = enterScopeCgroup(invocation, { [MARKER]: "1", PATH: "/usr/bin" }, "linux");
    expect(launch.binary).toBe("/bin/sh");
    expect(launch.args).toEqual([
      "-c",
      `echo 0 > "$0" || exit ${CGROUP_ENTRY_FAILED_EXIT}; exec "$@"`,
      "/sys/fs/cgroup/svc/claudexor-runs/job-1/cgroup.procs",
      "/usr/bin/git",
      "status",
      "--short",
    ]);
    expect(launch.env).toBe(invocation.env);
    expect(CGROUP_ENTRY_FAILED_EXIT).toBe(125);
    if (process.platform === "win32") return;
    // A regular file stands in for cgroup.procs. The launched process must
    // see the write, and a failed write must prevent the launch altogether.
    const dir = mkdtempSync(join(tmpdir(), "entry with spaces-"));
    const execute = (procs: string) => {
      registerScopeCgroup(MARKER, procs);
      const cmd = enterScopeCgroup(
        {
          binary: process.execPath,
          args: [
            "-e",
            "process.stdout.write('started:');process.stdout.write(require('node:fs').readFileSync(process.argv[1]));console.log(JSON.stringify(process.argv.slice(2)))",
            procs,
            "two words",
            "",
          ],
        },
        { [MARKER]: "1" },
        "linux",
      );
      return spawnSync(cmd.binary, cmd.args, { encoding: "utf8" });
    };
    try {
      const started = execute(join(dir, "cgroup.procs"));
      expect(started.status).toBe(0);
      expect(started.stdout).toBe('started:0\n["two words",""]\n');
      const refused = execute(join(dir, "missing", "cgroup.procs"));
      expect(refused.status).toBe(125);
      expect(refused.stdout).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves every other launch untouched", () => {
    registerScopeCgroup(MARKER, "/sys/fs/cgroup/svc/claudexor-runs/job-1/cgroup.procs");
    const before = structuredClone(invocation);
    for (const [name, value, platform] of [
      [OTHER, "1", "linux"],
      [MARKER, "0", "linux"],
      [MARKER, "1", "darwin"],
      [MARKER, "1", "linux"],
    ] as const) {
      if (name === MARKER && value === "1" && platform === "linux") unregisterScopeCgroup(MARKER);
      expect(enterScopeCgroup(invocation, { [name]: value }, platform)).toBe(invocation);
      expect(invocation).toEqual(before);
    }
  });
});
