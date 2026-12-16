import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect } from "vitest";
import {
  runCliHarness,
  type CliRunLoopOptions,
  type HarnessAdapter,
  type spawnProcess,
} from "@claudexor/core";
import { readRunEventsWithIntegrity } from "../../control-api/src/run-timeline.js";
import { createCursorAdapter } from "../../harness-cursor/src/index.js";
import { Orchestrator } from "../src/orchestrator.js";

export const OUTCOMES = "command-outcomes";
export const COMPLETION = "background-completion";
export const FAILURES = "background-completion-failures";
export const linesOf = (fixture: string): string[] =>
  readFileSync(
    fileURLToPath(new URL(`../../harness-cursor/fixtures/shell/${fixture}.jsonl`, import.meta.url)),
    "utf8",
  )
    .split("\n")
    .filter(Boolean);
const temporaryDirectories: string[] = [];
function temporaryDirectory(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(path);
  return path;
}
afterAll(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
}, 0);

/** The vendor process, replaced: the fixture's stdout lines, then a clean exit. */
const fixtureProcess = (lines: string[]): typeof spawnProcess =>
  async function* () {
    for (const line of lines) yield { type: "stdout" as const, line };
    yield { type: "exit" as const, code: 0, signal: null };
  };

type FixtureRun = { lines?: string[]; mode?: "agent" | "ask" };

export async function runFixture(fixture: string, { lines, mode = "agent" }: FixtureRun = {}) {
  const repo = temporaryDirectory("claudexor-cursor-completion-");
  writeFileSync(join(repo, "README.md"), "fixture\n");
  const configDir = temporaryDirectory("claudexor-cursor-completion-config-");
  const profileHome = join(configDir, "profiles", "cursor-work");
  mkdirSync(profileHome, { recursive: true });
  writeFileSync(
    join(configDir, "config.yaml"),
    [
      "credential_profiles:",
      "  - profile_id: work",
      "    harness_id: cursor",
      "    display_name: Work",
      "    credential_kind: config_dir_login",
      `    isolation_locator: '${profileHome}'`,
      "",
    ].join("\n"),
  );
  const adapter = createCursorAdapter({
    detectVersion: async () => "cursor-test",
    nativeAuthOk: async () => ({ kind: "authenticated" }),
    cursorApiKey: () => null,
    listCursorModels: async () => [],
    smokeIsolatedApiKey: async () => ({ ok: false, detail: "not needed" }),
    runCliHarness: (opts: CliRunLoopOptions) =>
      runCliHarness({
        ...opts,
        bin: process.execPath,
        spawn: fixtureProcess(lines ?? linesOf(fixture)),
      }),
  });
  const previousConfig = process.env.CLAUDEXOR_CONFIG_DIR;
  process.env.CLAUDEXOR_CONFIG_DIR = configDir;
  try {
    return await new Orchestrator({
      registry: new Map<string, HarnessAdapter>([["cursor", adapter]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      workspaceKind: "directory",
      inPlace: true,
      prompt: fixture === OUTCOMES && mode === "agent" ? "Run the checks." : "Run both sleeps.",
      mode,
      harnesses: ["cursor"],
      credentialProfileId: "work",
      review: false,
    });
  } finally {
    if (previousConfig === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = previousConfig;
  }
}

const fixtureRuns = new Map<string, ReturnType<typeof runFixture>>();
export async function storedRun(fixture = COMPLETION) {
  const run = fixtureRuns.get(fixture) ?? runFixture(fixture);
  fixtureRuns.set(fixture, run);
  const result = await run;
  const read = readRunEventsWithIntegrity({ runDir: result.runDir });
  const harness = read.events
    .filter((row) => row["type"] === "harness.event")
    .map((row) => row["payload"] as Record<string, any>);
  return { result, read, harness };
}

const swiftRows = (fixture: string, target: string) => {
  const stored = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL(
          `../../../apps/macos/ClaudexorApp/Tests/ClaudexorAppTests/Fixtures/${target}.json`,
          import.meta.url,
        ),
      ),
      "utf8",
    ),
  ) as { source: string; rows: Array<{ payload: Record<string, any> }> };
  expect(stored.source).toBe(`packages/harness-cursor/fixtures/shell/${fixture}.jsonl`);
  return stored.rows.map((row) => row.payload);
};
const toolRows = (payloads: Array<Record<string, any>>) =>
  payloads
    .filter((p) => p["type"] === "tool_call" || p["type"] === "tool_result" || isRefinement(p))
    .map((p) => ({ type: p["type"], text: p["text"], tool: p["tool"], payload: p["payload"] }));

export const isRefinement = (payload: Record<string, any>): boolean =>
  payload["type"] === "status" && payload["payload"]?.["code"] === "command_outcome_refined";

export function expectTranscript(
  harness: Record<string, any>[],
  fixture: string,
  target: string,
  count: number,
) {
  const actual = toolRows(harness);
  expect(toolRows(swiftRows(fixture, target))).toEqual(actual);
  expect(actual).toHaveLength(count);
}
