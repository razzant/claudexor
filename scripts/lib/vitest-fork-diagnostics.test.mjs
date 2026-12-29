import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { composeSpawnEnv } from "../../packages/core/src/env-scope.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));

it(
  "reports premature Vitest exits, including code zero, and keeps cleanup progress",
  { timeout: 60_000 },
  ({ onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), "cx-863-"));
    let keepScratch = false;
    onTestFinished(() => {
      if (!keepScratch) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }, 0);
    const home = join(root, "home");
    mkdirSync(home);
    const tests = join(root, "scripts", "lib");
    mkdirSync(tests, { recursive: true });
    writeFileSync(
      join(tests, "loss.test.mjs"),
      `import { spawnSync } from "node:child_process";
       import { writeFileSync } from "node:fs";
       it("runtime skip", (ctx) => ctx.skip());
       it("POST /v2/" + process.cwd(), () => {
         expect(spawnSync(process.execPath, ["-e", "process.exit(17)"]).status).toBe(17);
         writeFileSync("worker.pid", String(process.pid));
       });
       it.skip("ignored", () => {});
       const ready = Promise.withResolvers();
       it.concurrent("neighbor " + "n".repeat(600), () => {
         ready.resolve();
         return new Promise(() => {});
       });
       it.concurrent("POST /v2/other", async ({ onTestFinished }) => {
         await ready.promise;
         onTestFinished(() => {
           if (!process.send) throw new Error("expected an isolated fork");
           process.kill(process.pid, "SIGKILL");
         });
       });`,
    );
    writeFileSync(
      join(tests, "normal.test.mjs"),
      `import { writeFileSync } from "node:fs";
       it("normal", () => writeFileSync("normal.done", "ok"));`,
    );
    writeFileSync(
      join(tests, "zero.test.mjs"),
      `it("early", () => {
         if (!process.send) throw new Error("expected an isolated fork");
         // Vitest turns process.exit() into a thrown error during tests.
         process.reallyExit(0);
       });`,
    );
    const args = [
      join(repo, "node_modules/vitest/vitest.mjs"),
      "run",
      "--root",
      root,
      "--config",
      join(repo, "vitest.config.ts"),
      "--configLoader=native",
      "--globals",
      "--maxWorkers=1",
      "--no-cache",
    ];
    const run = spawnSync(process.execPath, args, {
      cwd: root,
      encoding: "utf8",
      timeout: 45_000,
      killSignal: "SIGKILL",
      env: composeSpawnEnv("clean", {
        HOME: home,
        USERPROFILE: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        XDG_CONFIG_HOME: home,
        XDG_CACHE_HOME: home,
        XDG_DATA_HOME: home,
        TMPDIR: root,
        TEMP: root,
        TMP: root,
        CLAUDEXOR_CONFIG_DIR: home,
        CLAUDEXOR_VITEST_FORK_DIAGNOSTICS: "1",
      }),
    });
    // A hard stop can leave nested workers behind, even with a null signal on Windows.
    keepScratch = Boolean(run.error) || run.signal !== null || run.status === null;
    if (run.error) throw run.error;
    expect(run.signal).toBeNull();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Worker exited unexpectedly");
    expect(run.stderr).not.toContain("vitest/runners");
    expect(readFileSync(join(root, "normal.done"), "utf8")).toBe("ok");
    const reports = [...run.stderr.matchAll(/\[vitest-fork-exit\] (.+)/g)].map((m) =>
      JSON.parse(m[1]),
    );
    expect(reports).toHaveLength(2);
    expect(reports.find((r) => r.file === "scripts/lib/zero.test.mjs")).toMatchObject({
      code: 0,
      active: ["early"],
      totals: "possibly_incomplete",
    });
    const report = reports.find((r) => r.file === "scripts/lib/loss.test.mjs");
    const redacted = expect.stringMatching(/^POST <path> \[.+\]$/);
    expect(report).toMatchObject({
      pid: Number(readFileSync(join(root, "worker.pid"), "utf8")),
      active: [expect.stringMatching(/^neighbor n+… \[.+\]$/), redacted],
      lastFinished: redacted,
      totals: "possibly_incomplete",
    });
    expect(report.active[0].length).toBeLessThanOrEqual(512);
    expect(report.lastStarted).toBe(report.active[1]);
    expect(report.lastStarted).not.toBe(report.lastFinished);
    if (process.platform === "win32") {
      expect(report.code).toBeTypeOf("number");
      expect(report.hex).toBe(`0x${(report.code >>> 0).toString(16).padStart(8, "0")}`);
    } else {
      expect(report).toMatchObject({ signal: "SIGKILL", code: null });
    }
  },
);
