import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runCapture, type HarnessAdapter } from "@claudexor/core";
import { ConformanceReport, HarnessManifest } from "@claudexor/schema";
import { ArtifactStore } from "@claudexor/artifact-store";
import { processTiming } from "@claudexor/util";
import { Orchestrator } from "./orchestrator.js";

const reapDirs: string[] = [];
afterAll(() => {
  for (const dir of reapDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

async function initRepo(): Promise<string> {
  const repo = mkdtempSync(join(tmpdir(), "claudexor-run-end-writes-"));
  reapDirs.push(repo);
  await runCapture("git", ["-C", repo, "init", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  await runCapture("git", ["-C", repo, "add", "-A"]);
  await runCapture("git", [
    "-C",
    repo,
    "-c",
    "user.email=t@t.dev",
    "-c",
    "user.name=t",
    "commit",
    "-m",
    "init",
  ]);
  return repo;
}

const implementer: HarnessAdapter = {
  id: "impl",
  async discover() {
    return HarnessManifest.parse({
      id: "impl",
      display_name: "impl",
      kind: "local_cli",
      provider_family: "local",
      capabilities: { implement: true },
      access_profiles_supported: ["workspace_write", "full"],
    });
  },
  async doctor() {
    return ConformanceReport.parse({
      harness_id: "impl",
      status: "ok",
      enabled_intents: ["implement"],
    });
  },
  async *run(spec) {
    const ts = new Date().toISOString();
    yield { type: "started", session_id: spec.session_id, ts, credential_route: "managed_api_key" };
    writeFileSync(join(spec.cwd, "CHANGED.txt"), "real change\n");
    yield { type: "message", session_id: spec.session_id, ts, text: "Implemented." };
    yield { type: "completed", session_id: spec.session_id, ts };
  },
};

describe("run-end artifact writes (#688)", () => {
  it("waits for run artifacts before publication and labels synchronous telemetry", async () => {
    const repo = await initRepo();
    const sync = {
      yaml: vi.spyOn(ArtifactStore.prototype, "writeYaml"),
      text: vi.spyOn(ArtifactStore.prototype, "writeText"),
      patch: vi.spyOn(ArtifactStore.prototype, "writePatch"),
    };
    const pending: Promise<void>[] = [];
    const completed: [string, string][] = [];
    const atEvent = new Map<string, typeof completed>();
    // The disk can be faster than the rest of the run. Record completion as it
    // reaches the caller, not just when the writer is invoked or the file appears.
    function observe<T>(kind: string, write: (path: string, value: T) => Promise<void>) {
      return function (this: ArtifactStore, path: string, value: T): Promise<void> {
        const operation = write.call(this, path, value);
        pending.push(operation);
        return {
          then: (ok, fail) =>
            operation
              .then(() => {
                completed.push([kind, path]);
              })
              .then(ok, fail),
          catch: operation.catch.bind(operation),
          finally: operation.finally.bind(operation),
          [Symbol.toStringTag]: "Promise",
        };
      };
    }
    const store = ArtifactStore.prototype;
    const { writeYamlAsync, writeTextAsync, writePatchAsync } = store;
    const awaited = {
      yaml: vi.spyOn(store, "writeYamlAsync").mockImplementation(observe("yaml", writeYamlAsync)),
      text: vi.spyOn(store, "writeTextAsync").mockImplementation(observe("text", writeTextAsync)),
      patch: vi
        .spyOn(store, "writePatchAsync")
        .mockImplementation(observe("patch", writePatchAsync)),
    };
    const recorded = vi.spyOn(processTiming, "recordSync");
    try {
      const res = await new Orchestrator({
        registry: new Map([["impl", implementer]]),
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: ["impl"],
        n: 1,
        onEvent({ type, payload }) {
          if (
            type === "harness.completed" ||
            type === "run.completed" ||
            (type === "output.ready" && payload["path"] === "final/summary.md")
          )
            atEvent.set(type, [...completed]);
        },
      });
      expect(res.lifecycle).toBe("succeeded");
      const local = (path: string) => relative(res.runDir, path).replaceAll(sep, "/");
      const paths = (spy: { mock: { calls: unknown[][] } }) =>
        spy.mock.calls.map(([path]) => local(String(path)));
      const published = (event: string) =>
        atEvent.get(event)?.map(([kind, path]) => [kind, local(path)]);
      // Run-end artifacts use the asynchronous writers, unlike telemetry.
      for (const path of [...paths(sync.yaml), ...paths(sync.text), ...paths(sync.patch)])
        expect(path).not.toMatch(
          /attempt\.yaml$|patch\.diff$|process_scope\.yaml$|work_product\.yaml$|summary\.md$|answer\.md$/,
        );
      expect(published("harness.completed")).toEqual(
        expect.arrayContaining([
          ["text", "attempts/a01/answer.md"],
          ["patch", "attempts/a01/patch.diff"],
          ["yaml", "attempts/a01/attempt.yaml"],
        ]),
      );
      expect(published("output.ready")).toEqual(
        expect.arrayContaining([
          ["text", "final/answer.md"],
          ["patch", "final/patch.diff"],
          ["yaml", "final/work_product.yaml"],
          ["text", "final/summary.md"],
        ]),
      );
      expect(published("run.completed")).toContainEqual(["yaml", "final/process_scope.yaml"]);
      // The telemetry artifact deliberately stays synchronous, and
      // its section names itself in worstSync; the files read back whole.
      expect(paths(sync.yaml)).toContain("final/telemetry.yaml");
      expect(recorded.mock.calls.some(([op]) => op === "run.telemetry_write")).toBe(true);
      expect(readFileSync(join(res.runDir, "final", "patch.diff"), "utf8")).toContain(
        "CHANGED.txt",
      );
      expect(readFileSync(join(res.runDir, "final", "process_scope.yaml"), "utf8")).toContain(
        "marker:",
      );
    } finally {
      for (const spy of [...Object.values(sync), ...Object.values(awaited), recorded])
        spy.mockRestore();
      await Promise.allSettled(pending);
    }
  });
});
