/**
 * #837 through the real orchestrator: a file a run saves through the Browser outlives the
 * workspace it was saved in, and its reader can find and fetch it. A scripted harness stands
 * in for the vendor and the Browser server: no model, browser or network is involved.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import type { HarnessAdapter } from "@claudexor/core";
import { revertInPlaceFromAnchor } from "@claudexor/delivery";
import { readRunEvents } from "@claudexor/event-log";
import { createFakeHarness } from "@claudexor/harness-fake";
import type { ReviewerSpec } from "@claudexor/review";
import { ConformanceReport, HarnessManifest, type ProviderFamily } from "@claudexor/schema";
import {
  retainedEnvelopeBase,
  retainedEnvelopeOfRun,
  retainedSourcesOfRun,
} from "@claudexor/workspace";
import { readArtifact } from "../../control-api/src/artifact-read.js";
import { discardRunResult } from "../../control-api/src/run-discard.js";
import { git } from "../../workspace/test-support/git.js";
import { Orchestrator, type RunInput } from "./orchestrator.js";
import type { ProducedOmission } from "./producedOmissions.js";

const TIME = "2026-12-20T10-20-30-400Z";
const PDF = `page-${TIME}.pdf`;
/** A PDF saved without a name and a finished download, as the pinned Browser MCP leaves them. */
const SAVED: Record<string, Buffer> = {
  [PDF]: Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]),
  "report.csv": Buffer.from("name,total\nalpha,1\n"),
};
const SERVICE = { [`page-${TIME}.yml`]: "- generic\n", [`console-${TIME}.log`]: "[LOG] ready\n" };
const answerFor = (dir: string) => `The report is ready: [PDF](${dir}/${PDF}).`;

const directory: Partial<RunInput> = { workspaceKind: "directory", scopePaths: ["."] };
/** A check that runs `source` in the workspace. */
const check = (source: string): Partial<RunInput> => ({
  tests: [{ program: process.execPath, args: ["-e", source], envAllowlist: [] }],
});
const ONCE_DONE = "if (!require('node:fs').existsSync('done.txt')) process.exit(1);";
/** The files are saved in the first round; the check passes, and the answer is given, in the second. */
const twoRounds: Partial<RunInput> = { attempts: 2, ...check(ONCE_DONE) };
/** Rewrites one saved file and deletes the other. */
const SPOIL = `const fs = require("node:fs");
  for (const id of fs.readdirSync(".claudexor-artifacts")) {
    const browser = ".claudexor-artifacts/" + id + "/browser/";
    fs.writeFileSync(browser + "${PDF}", "rewritten by a check");
    fs.utimesSync(browser + "${PDF}", 1.7e9, 1.7e9);
    fs.rmSync(browser + "report.csv");
  }`;
/** The check fails after the first round and does that to its files, then it passes. */
const spoilFirst: Partial<RunInput> = {
  attempts: 2,
  ...check(`if (!require("node:fs").existsSync("done.txt")) { ${SPOIL} process.exit(1); }`),
};

/** One turn of the scripted harness: it leaves its files and returns its answer. */
interface Turn {
  cwd: string;
  /** The Browser's folder; empty without the Browser. */
  folder: string;
  /** The same folder as an answer links it. */
  dir: string;
  /** Which turn of this workspace it is, from 1. */
  round: number;
}
const save = (folder: string, files: Record<string, string | Buffer>) => {
  mkdirSync(folder, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(folder, name), bytes);
};
const saveThenFinish = ({ cwd, folder, dir, round }: Turn): string => {
  if (round === 1) save(folder, { ...SAVED, ...SERVICE });
  else writeFileSync(join(cwd, "done.txt"), "done\n");
  return answerFor(dir);
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function project(options: Partial<RunInput> = {}): string {
  const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), "cx-browser-outputs-")));
  roots.push(repoRoot);
  writeFileSync(join(repoRoot, "input.txt"), "source\n");
  if (options.workspaceKind !== "directory") {
    git(repoRoot, ["init", "-q", "-b", "main"]);
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-qm", "base"]);
  }
  return repoRoot;
}

/** A reviewer with nothing to report. */
function reviewer(id: string, providerFamily: ProviderFamily): ReviewerSpec {
  const model = `${id}-model`;
  return {
    providerFamily,
    requestedModel: model,
    adapter: {
      id,
      async discover() {
        return HarnessManifest.parse({
          id,
          display_name: id,
          kind: "local_cli",
          provider_family: providerFamily,
          access_profiles_supported: ["readonly"],
          capabilities: { review: true, read_files: true, known_models: [model] },
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: id,
          status: "ok",
          enabled_intents: ["review"],
        });
      },
      async *run(spec) {
        const at = { session_id: spec.session_id, ts: new Date().toISOString() };
        const route = { credential_route: "managed_api_key" as const };
        yield { ...at, ...route, type: "started", observed_model: model };
        yield { ...at, type: "message", text: "```json\n[]\n```" };
        yield { ...at, type: "completed" };
      },
    },
  };
}

/** How a harness reports that its context ran out. */
const exhausted = {
  kind: "capacity_exhausted",
  cause: "repeated_refill",
  native_code: null,
  trigger: null,
  pre_tokens: null,
} as const;

/** Takes the name of the first attempt's folder for saved files, so none can be copied there. */
const blockCopies = (runDir: string) => {
  mkdirSync(join(runDir, "attempts/a01"), { recursive: true });
  writeFileSync(join(runDir, "attempts/a01/produced"), "in the way\n");
};

async function browserRun(
  options: Partial<RunInput>,
  {
    repoRoot = project(options),
    turn = saveThenFinish,
    obstruct = () => {},
    reviewers = [],
    lifecycle = "succeeded",
  }: {
    repoRoot?: string;
    /** The turn's answer, or the error it ends with. */
    turn?: (at: Turn) => string | Error;
    /** Runs once the first turn has left its files. */
    obstruct?: (runDir: string) => void;
    reviewers?: ReviewerSpec[];
    lifecycle?: "succeeded" | "failed" | "cancelled" | "interrupted";
  } = {},
) {
  let runDir = "";
  const folders = new Set<string>();
  const rounds = new Map<string, number>();
  const base = createFakeHarness("fake-success");
  const adapter: HarnessAdapter = {
    ...base,
    async discover() {
      const manifest = await base.discover();
      const capabilities = { ...manifest.capabilities, browser_tool: true };
      // A run that may be continued can report its work as unfinished.
      if (options.continuation) capabilities.work_report_transport = "validated";
      return { ...manifest, capabilities };
    },
    async *run(spec) {
      const at = { session_id: spec.session_id, ts: new Date().toISOString() };
      const { cwd } = spec;
      const folder = spec.browser?.output_dir ?? "";
      if (folder) folders.add(folder);
      const round = (rounds.get(cwd) ?? 0) + 1;
      rounds.set(cwd, round);
      yield { ...at, type: "started" };
      const dir = folder && relative(cwd, folder).split(sep).join("/");
      const text = turn({ cwd, folder, dir, round });
      if (round === 1) obstruct(runDir);
      if (text instanceof Error) yield { ...at, type: "error", error: text.message };
      else yield { ...at, type: "message", text, final: true };
      yield { ...at, type: "usage", usage: { cost_usd: 0.125 } };
      if (lifecycle === "interrupted") yield { ...at, type: "context", context: exhausted };
      yield { ...at, type: "completed", exit_code: 0 };
    },
  };
  const result = await new Orchestrator({
    registry: new Map([[adapter.id, adapter]]),
    reviewers,
  }).run({
    repoRoot,
    mode: "agent",
    prompt: "Save the report as a PDF",
    harnesses: [adapter.id],
    browser: true,
    web: "auto",
    review: false,
    onRunStart: (started) => {
      runDir = started.runDir;
    },
    ...options,
  });
  expect(result.lifecycle, result.summary).toBe(lifecycle);
  const store = new ArtifactStore(repoRoot);
  return {
    repoRoot,
    result,
    runDir,
    folders: [...folders],
    copies: `attempts/${result.winner}/produced`,
    text: (path: string) => readFileSync(join(runDir, path), "utf8"),
    yaml: (path: string) => store.readYaml<Record<string, any>>(join(runDir, path))!,
    /** What `/v2/runs/:id/artifacts` answers for one file and for the list of files. */
    fetch: (path: string) => {
      const read = readArtifact({ kind: "fetch", root: runDir, relative: path, runArtifact: true });
      if (read.kind !== "body") throw new Error(`${path}: ${JSON.stringify(read)}`);
      return { bytes: Buffer.from(read.body), download: read.download };
    },
    files: () => {
      const owner = { kind: "run", id: result.runId } as const;
      const read = readArtifact({ kind: "list", root: runDir, owner, runArtifact: true });
      if (read.kind !== "body") throw new Error(JSON.stringify(read));
      const { artifacts } = JSON.parse(Buffer.from(read.body).toString("utf8")) as {
        artifacts: { path: string; kind: string }[];
      };
      return artifacts.filter(({ kind }) => kind === "file").map(({ path }) => path);
    },
  };
}

describe("files saved through the Browser (#837)", () => {
  it.each<{ shape: string; options: Partial<RunInput> }>([
    { shape: "an isolated Git run", options: {} },
    { shape: "a live Git convergence", options: { inPlace: true, ...twoRounds } },
    { shape: "an isolated directory run", options: directory },
    { shape: "a live directory run", options: { ...directory, inPlace: true } },
    { shape: "an isolated directory convergence", options: { ...directory, ...twoRounds } },
  ])("delivers them with the result of $shape", async ({ options }) => {
    const f = await browserRun(options);
    const attempt = f.yaml(`attempts/${f.result.winner}/attempt.yaml`);
    const saved = attempt.produced_files as string[];
    const folder = dirname(saved[0]!);
    expect(saved).toEqual(Object.keys(SAVED).map((name) => `${folder}/${name}`));
    expect(attempt).not.toHaveProperty("produced_omitted");

    // The answer is the harness's own, and its link leads to the file under the run.
    expect(f.text("final/answer.md").trimEnd()).toBe(answerFor(folder));
    for (const path of saved) {
      const name = basename(path);
      for (const place of [path, `${f.copies}/${path}`])
        expect(f.fetch(place)).toEqual({ bytes: SAVED[name], download: name });
      expect(f.text("final/retained-output.md")).toContain(`${f.copies}/${path}`);
    }
    // The run lists the delivered attempt's files alone, without the Browser's own.
    const listed = f.files();
    expect(listed.filter((path) => path.startsWith(".claudexor-artifacts/"))).toEqual(saved);
    expect(listed.filter((path) => basename(path) in SERVICE)).toEqual([]);

    // The workspace folder is gone, and it never counted as a change to the project.
    expect(f.folders.filter((path) => existsSync(path))).toEqual([]);
    expect(existsSync(join(f.repoRoot, ".claudexor-artifacts"))).toBe(false);
    expect(f.result.facts.noChanges).toBe(options.attempts === undefined);
    const product = options.workspaceKind
      ? (f.yaml("final/work_product.yaml").files.manifest as string)
      : "final/patch.diff";
    expect(f.text(product)).not.toContain(".claudexor-artifacts");
  });

  it("lists the winner's file alone after a best-of; the other candidate's stays with its attempt", async () => {
    const saved = new Map<string, string>(); // What each candidate left in its own folder.
    const f = await browserRun(
      { n: 2, synthesis: "never", review: true },
      {
        reviewers: [reviewer("rev-o", "openai"), reviewer("rev-g", "google")],
        turn: ({ cwd, folder, dir }) => {
          const own = `candidate ${saved.size + 1}\n`;
          saved.set(`${dir}/${PDF}`, own);
          save(folder, { [PDF]: own });
          writeFileSync(join(cwd, "work.txt"), own);
          return answerFor(dir);
        },
      },
    );
    const files = (attempt: string): string[] =>
      f.yaml(`attempts/${attempt}/attempt.yaml`).produced_files;
    expect([...files("a01"), ...files("a02")].sort()).toEqual([...saved.keys()].sort());
    for (const attempt of ["a01", "a02"])
      for (const path of files(attempt))
        expect(f.fetch(`attempts/${attempt}/produced/${path}`).bytes.toString()).toBe(
          saved.get(path),
        );
    const listed = f.files().filter((path) => path.startsWith(".claudexor-artifacts/"));
    expect(listed).toEqual(files(f.result.winner!));
    const won = listed[0]!;
    expect(f.fetch(won).bytes.toString()).toBe(saved.get(won));
    expect(f.text("final/answer.md").trimEnd()).toBe(answerFor(dirname(won)));
  });

  it.each<{ shape: string; options: Partial<RunInput> }>([
    { shape: "an isolated Git run", options: check(SPOIL) },
    {
      shape: "a live Git convergence",
      options: { inPlace: true, attempts: 2, ...check(`${ONCE_DONE} ${SPOIL}`) },
    },
    // Here the check has done it before the attempt that is delivered, which saves none anew.
    { shape: "an isolated Git convergence", options: spoilFirst },
    {
      shape: "a live directory convergence",
      options: { ...directory, inPlace: true, ...spoilFirst },
    },
  ])("saves the files of $shape before its check rewrites or deletes them", async ({ options }) => {
    const f = await browserRun(options);
    const attempt = f.yaml(`attempts/${f.result.winner}/attempt.yaml`);
    expect(attempt.gates).toMatchObject([{ status: "passed" }]);
    const saved = attempt.produced_files as string[];
    expect(saved.map((path) => [basename(path), f.fetch(path).bytes])).toEqual(
      Object.entries(SAVED),
    );
    expect(attempt).not.toHaveProperty("produced_omitted");
  });

  it("saves a file again that a later attempt itself writes over what a check left", async () => {
    const rewritten = "rewritten by the bot"; // As long as the check's bytes, and dated alike.
    const f = await browserRun(
      { inPlace: true, ...spoilFirst },
      {
        turn: (at) => {
          const answer = saveThenFinish(at);
          if (at.round === 2) {
            save(at.folder, { [PDF]: rewritten });
            utimesSync(join(at.folder, PDF), 1.7e9, 1.7e9);
          }
          return answer;
        },
      },
    );
    const saved = (attempt: string) => {
      const files = f.yaml(`attempts/${attempt}/attempt.yaml`).produced_files as string[];
      return files.map((path) => [
        basename(path),
        f.fetch(`attempts/${attempt}/produced/${path}`).bytes,
      ]);
    };
    expect(saved("a01")).toEqual(Object.entries(SAVED));
    // The file that the check deleted is still the first attempt's.
    const delivered = { ...SAVED, [PDF]: Buffer.from(rewritten) };
    expect(saved(f.result.winner!)).toEqual(Object.entries(delivered));
  });

  it.each<{ shape: string; options: Partial<RunInput>; lifecycle: "succeeded" | "failed" }>([
    { shape: "an isolated Git run", options: {}, lifecycle: "failed" },
    {
      shape: "a live Git convergence",
      options: { inPlace: true, ...twoRounds },
      lifecycle: "succeeded", // By its second attempt.
    },
  ])(
    "$shape records the saved files and the cost of an attempt whose answer could not be written",
    async ({ options, lifecycle }) => {
      const f = await browserRun(options, {
        lifecycle,
        obstruct: (runDir) =>
          mkdirSync(join(runDir, "attempts/a01/answer.md"), { recursive: true }),
      });
      const attempt = f.yaml("attempts/a01/attempt.yaml");
      expect(attempt).toMatchObject({ errored: true, cost_usd: 0.125 });
      const saved = attempt.produced_files as string[];
      expect(
        saved.map((path) => [basename(path), f.fetch(`attempts/a01/produced/${path}`).bytes]),
      ).toEqual(Object.entries(SAVED));
    },
  );

  it("a continued run answers only for new and changed files; earlier ones stay with their run", async () => {
    const repoRoot = project();
    const report = { work_report: { state: "incomplete", required_inputs: [] } };
    const unfinished = `\n\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``;
    type Run = Awaited<ReturnType<typeof browserRun>>;
    const next = (prior: Run | null, turn: (at: Turn) => string, browser = true) => {
      if (prior) {
        // What an earlier release leaves too: whose folder it is, and nothing about its files.
        const marker = join(retainedEnvelopeBase(prior.runDir)!, "artifact-created.json");
        const facts = ["version", "envelope_id", "relative_path", "root_created"];
        expect(Object.keys(JSON.parse(readFileSync(marker, "utf8")))).toEqual(facts);
      }
      const adopt = prior && retainedEnvelopeOfRun(prior.runDir, prior.result.runId);
      const options = { browser, continuation: { retain: true, adopt } };
      return browserRun(options, { repoRoot, turn });
    };
    let link = "";
    const changed = "name,total\nalpha,2\n"; // As long as the first run's, and dated alike.
    const dated = (folder: string) => utimesSync(join(folder, "report.csv"), 1.7e9, 1.7e9);
    const first = await next(null, (at) => {
      writeFileSync(join(at.cwd, "work.txt"), "begun\n");
      link = saveThenFinish(at);
      dated(at.folder);
      return link + unfinished;
    });
    const second = await next(first, ({ folder }) => {
      save(folder, { "report.csv": changed, "notes.txt": "new\n" });
      dated(folder);
      return link + unfinished; // An old file again: its link does not make it this run's.
    });
    const [folder] = first.folders;
    let present: string[] = [];
    const third = await next(
      second,
      () => {
        present = readdirSync(folder!);
        return link;
      },
      false,
    );
    expect(second.folders).toEqual(first.folders);
    expect(present).toEqual(expect.arrayContaining([...Object.keys(SAVED), "notes.txt"]));
    expect(existsSync(folder!)).toBe(false);

    const saved = (run: Run) => {
      const attempt = run.yaml("attempts/a01/attempt.yaml");
      expect(attempt).not.toHaveProperty("produced_omitted");
      const files = attempt.produced_files as string[];
      const listed = run.files().filter((path) => path.startsWith(".claudexor-artifacts/"));
      expect(listed).toEqual(files);
      return files.map((path) => [basename(path), run.fetch(path).bytes]);
    };
    expect(saved(first)).toEqual(Object.entries(SAVED));
    expect(saved(second)).toEqual([
      ["notes.txt", Buffer.from("new\n")],
      ["report.csv", Buffer.from(changed)],
    ]);
    expect(saved(third)).toEqual([]);
  });

  it.each<{ shape: string; options: Partial<RunInput> }>([
    { shape: "an isolated Git run", options: {} },
    {
      shape: "a live directory convergence",
      options: { ...directory, inPlace: true, ...twoRounds },
    },
  ])(
    "names the attempt's copies when the run root of $shape cannot take them",
    async ({ options }) => {
      const files = { ...SAVED };
      for (const name of "abcde") files[`${name}.txt`] = Buffer.from(name);
      const f = await browserRun(options, {
        turn: (at) => {
          if (at.round === 1) save(at.folder, files);
          return saveThenFinish(at);
        },
        obstruct: (runDir) => writeFileSync(join(runDir, ".claudexor-artifacts"), "in the way\n"),
      });
      const attempt = f.yaml(`attempts/${f.result.winner}/attempt.yaml`);
      const saved = attempt.produced_files as string[];
      expect(saved.map((path) => basename(path)).sort()).toEqual(Object.keys(files).sort());
      const named = saved.map((path) => {
        const bytes = files[basename(path)]!;
        const copy = `${f.copies}/${path}`;
        expect(f.fetch(copy).bytes).toEqual(bytes);
        expect(f.text("final/retained-output.md")).toContain(copy);
        return `${path}: could not be copied, ${bytes.length} bytes, kept at ${join(f.runDir, copy)}`;
      });
      // The attempt saved them all, so only the run's result can have the rest.
      expect(attempt).not.toHaveProperty("produced_omitted");
      const record = "final/work_product.yaml";
      expect(f.text("final/summary.md")).toContain(
        `\n- Files not saved: 7 (${named.slice(0, 5).join("; ")}; +2 more: see ${record})\n`,
      );
      const { produced_omitted } = f.yaml(record).meta;
      expect(produced_omitted.map(({ path }: ProducedOmission) => path)).toEqual(saved);
      // What had the name is untouched, and no event announces a file that is not there.
      expect(f.text(".claudexor-artifacts")).toBe("in the way\n");
      const announced = readRunEvents(join(f.runDir, "events.jsonl")).events.filter(
        ({ type, payload }) => type === "output.ready" && saved.includes(String(payload["path"])),
      );
      expect(announced).toEqual([]);
    },
  );

  it.each<{ shape: string; options: Partial<RunInput> }>([
    { shape: "an isolated Git run", options: {} },
    { shape: "an isolated directory run", options: directory },
    { shape: "a live directory run", options: { ...directory, inPlace: true } },
  ])("keeps the only copy when $shape cannot save one", async ({ options }) => {
    const f = await browserRun(options, { obstruct: blockCopies });
    const attempt = f.yaml("attempts/a01/attempt.yaml");
    const omitted = attempt.produced_omitted as ProducedOmission[];
    expect(attempt.produced_files).toEqual([]);
    expect(omitted.map(({ path }) => basename(path))).toEqual(Object.keys(SAVED));
    for (const { path, reason, bytes, kept_at } of omitted) {
      expect({ reason, bytes }).toEqual({
        reason: "copy_failed",
        bytes: SAVED[basename(path)]!.length,
      });
      expect(readFileSync(kept_at!)).toEqual(SAVED[basename(path)]);
      expect(f.text("final/summary.md")).toContain(
        `${path}: could not be copied, ${bytes} bytes, kept at ${kept_at}`,
      );
    }
    const held = retainedSourcesOfRun(f.runDir, f.result.runId);
    if (options.inPlace) {
      // The run's own folder stays where the harness wrote it.
      expect(omitted.map((file) => file.kept_at)).toEqual(
        omitted.map(({ path }) => join(f.repoRoot, path)),
      );
      expect(held).toEqual([]);
      return;
    }
    // Held to be read, never offered as unfinished work, until the run is discarded.
    expect(held).toMatchObject([{ state: "retained", continuation_eligible: false }]);
    expect(retainedEnvelopeBase(f.runDir)).toBeNull();
    const { runId, lifecycle } = f.result;
    await discardRunResult({ id: runId, runId, state: lifecycle, runDir: f.runDir });
    expect(retainedSourcesOfRun(f.runDir, runId)).toEqual([]);
    expect(omitted.filter((file) => existsSync(file.kept_at!))).toEqual([]);
  });

  it.each<{
    shape: string;
    options: Partial<RunInput>;
    lifecycle: "failed" | "cancelled" | "interrupted";
  }>([
    { shape: "a failed isolated Git run", options: {}, lifecycle: "failed" },
    { shape: "a stopped isolated Git run", options: {}, lifecycle: "cancelled" },
    {
      shape: "an interrupted isolated Git convergence",
      options: { attempts: 2 },
      lifecycle: "interrupted",
    },
  ])("names the only copies in the summary of $shape", async ({ options, lifecycle }) => {
    const stop = new AbortController();
    const f = await browserRun(
      { ...options, signal: stop.signal },
      {
        lifecycle,
        obstruct: (runDir) => {
          blockCopies(runDir);
          // The answer cannot be written either.
          if (lifecycle === "failed") mkdirSync(join(runDir, "attempts/a01/answer.md"));
          if (lifecycle === "cancelled") stop.abort();
        },
      },
    );
    const omitted = f.yaml("attempts/a01/attempt.yaml").produced_omitted as ProducedOmission[];
    expect(omitted.map(({ path }) => basename(path))).toEqual(Object.keys(SAVED));
    const named = omitted.map(({ path, bytes, kept_at }) => {
      expect(readFileSync(kept_at!)).toEqual(SAVED[basename(path)]);
      return `${path}: could not be copied, ${bytes} bytes, kept at ${kept_at}`;
    });
    expect(f.text("final/summary.md")).toContain(
      `\n- Files not saved by a01: 2 (${named.join("; ")})\n`,
    );
  });

  it.each(["ends with an error", "cannot write its answer"])(
    "names in the summary what an automatic continuation did not save when it %s",
    async (failure) => {
      const files = { "extra.txt": Buffer.from("extra\n"), ...SAVED };
      const f = await browserRun(
        {},
        {
          lifecycle: "interrupted", // The first attempt runs out of context, and leads the result.
          turn: (at) => {
            const answer = saveThenFinish(at);
            if (at.round === 1) return answer;
            save(at.folder, { "extra.txt": files["extra.txt"] });
            return failure === "ends with an error" ? new Error("crashed") : answer;
          },
          obstruct: (runDir) => {
            const attempt = join(runDir, "attempts/a01c");
            save(attempt, { produced: "in the way\n" });
            if (failure === "cannot write its answer") mkdirSync(join(attempt, "answer.md"));
          },
        },
      );
      expect(f.yaml("attempts/a01/attempt.yaml")).not.toHaveProperty("produced_omitted");
      const attempt = f.yaml("attempts/a01c/attempt.yaml");
      expect(attempt).toMatchObject({ errored: true, cost_usd: 0.125, produced_files: [] });
      const omitted = attempt.produced_omitted as ProducedOmission[];
      expect(omitted.map(({ path }) => basename(path))).toEqual(Object.keys(files));
      // Its own file where the bot saved it, the first attempt's in the copy that one has.
      const bytes = omitted.map(({ kept_at }) => readFileSync(kept_at!));
      expect(bytes).toEqual(Object.values(files));
      const named = omitted.map(
        (file) => `${file.path}: could not be copied, ${file.bytes} bytes, kept at ${file.kept_at}`,
      );
      expect(f.text("final/summary.md")).toContain(
        `\n- Files not saved by a01c: 3 (${named.join("; ")})\n`,
      );
    },
  );

  it("says what a check did to an unsaved file: it changed one and deleted the other", async () => {
    const f = await browserRun(check(SPOIL), { obstruct: blockCopies });
    const omitted = f.yaml("attempts/a01/attempt.yaml").produced_omitted as ProducedOmission[];
    const [changed, deleted] = omitted.map(({ path }) => path);
    const left_at = omitted[0]!.left_at!;
    expect(readFileSync(left_at, "utf8")).toBe("rewritten by a check");
    const [pdf, csv] = Object.values(SAVED).map((bytes) => bytes.length);
    const reason = "copy_failed";
    const hold_failure = "changed since it was left out";
    expect(omitted).toEqual([
      { path: changed, reason, bytes: pdf, left_at, hold_failure },
      { path: deleted, reason, bytes: csv },
    ]);
    expect(f.yaml("final/work_product.yaml").meta.produced_omitted).toEqual(omitted);
    expect(f.text("final/summary.md")).toContain(
      `${changed}: could not be copied, ${pdf} bytes, left at ${left_at}, ${hold_failure}; ` +
        `${deleted}: could not be copied, ${csv} bytes)`,
    );
  });

  it.each([{ shape: "a live Git run" }, { shape: "a live Git convergence", attempts: 2 }])(
    "a Revert of $shape takes back its changes and leaves the files that were not saved",
    async ({ attempts }) => {
      const repoRoot = project();
      const earlier = join(repoRoot, ".claudexor-artifacts/env-0123456789ab/browser");
      save(earlier, { "old.csv": "kept by an earlier run\n" });
      const files: Record<string, Buffer> = { ...SAVED, ".gitignore": Buffer.from("dist/\n") };
      const wrote = "require('node:fs').writeFileSync('checked.txt', 'by the check');";
      const f = await browserRun(
        { inPlace: true, ...(attempts && { attempts }), ...check(`${wrote} ${ONCE_DONE}`) },
        {
          repoRoot,
          obstruct: blockCopies,
          turn: ({ cwd, folder, dir, round }) => {
            if (round === 1) save(folder, files);
            writeFileSync(join(cwd, "input.txt"), `edited in turn ${round}\n`);
            if (round === (attempts ?? 1)) writeFileSync(join(cwd, "done.txt"), "done\n");
            return answerFor(dir);
          },
        },
      );
      const omitted = f.yaml("attempts/a01/attempt.yaml").produced_omitted as ProducedOmission[];
      const held = omitted.map(({ path, kept_at }) => [basename(path), kept_at!] as const);
      expect(held.map(([name]) => name).sort()).toEqual(Object.keys(files).sort());

      const { revert_anchor_id } = f.yaml("final/work_product.yaml").meta;
      expect(await revertInPlaceFromAnchor(repoRoot, revert_anchor_id)).toMatchObject({
        reverted: true,
      });
      expect(readFileSync(join(repoRoot, "input.txt"), "utf8")).toBe("source\n");
      for (const name of ["done.txt", "checked.txt"])
        expect(existsSync(join(repoRoot, name))).toBe(false);
      for (const [name, at] of held) expect(readFileSync(at)).toEqual(files[name]);
      expect(readdirSync(earlier)).toEqual(["old.csv"]);
    },
  );
});
