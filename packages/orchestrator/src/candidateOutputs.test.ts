import {
  appendFileSync,
  existsSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import type { WorkspaceEnvelope } from "@claudexor/schema";
import { WorkspaceManager } from "@claudexor/workspace";
import {
  buildFileBackedSynthesisInput,
  collectCandidateOutputs,
  persistCandidateOutputs,
  publishWinnerOutputs,
  stageFileBackedContext,
  writeCandidateAttemptArtifacts,
} from "./candidateOutputs.js";
import type { SourceHold } from "./captureRefusal.js";
import { openOwnedFolder, ownedFiles, type OwnedFolder } from "./ownedOutputs.js";
import {
  omittedRecord,
  producedOmissionSummaryLine,
  producedRecord,
  unsavedOutputLines,
} from "./producedOmissions.js";

type Step = "look" | "resolve" | "open" | "read" | "write" | "name";
/** While full, a write to an open file lands half its bytes, then fails as a full disk does,
 * and no file can be copied. Without links, the filesystem has no hard links. `during` runs
 * before a name is looked at, resolved or opened, when an open file has been read, when half of
 * one has been written, and before a file is linked to its name. */
const disk = vi.hoisted(() => ({
  full: false,
  links: true,
  during: undefined as ((step: Step, name?: string) => void) | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const failure = (code: string, text: string) =>
    Object.assign(new Error(`${code}: ${text}`), { code });
  const openSync: typeof actual.openSync = (name, flags, mode) => {
    disk.during?.("open", String(name));
    return actual.openSync(name, flags, mode);
  };
  const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) => {
    disk.during?.("look", String(args[0]));
    return actual.lstatSync(...args);
  }) as typeof actual.lstatSync;
  const native = ((...args: Parameters<typeof actual.realpathSync.native>) => {
    disk.during?.("resolve", String(args[0]));
    return actual.realpathSync.native(...args);
  }) as typeof actual.realpathSync.native;
  const realpathSync = Object.assign(actual.realpathSync.bind(null), { native });
  const linkSync: typeof actual.linkSync = (file, name) => {
    disk.during?.("name", String(name));
    if (!disk.links) throw failure("ENOTSUP", "operation not supported, link");
    actual.linkSync(file, name);
  };
  const copyFileSync: typeof actual.copyFileSync = (file, name, mode) => {
    if (disk.full) throw failure("ENOSPC", "no space left on device, copyfile");
    actual.copyFileSync(file, name, mode);
  };
  const readFileSync = ((file: number | string, options?: BufferEncoding) => {
    const read = actual.readFileSync(file, options);
    if (typeof file === "number") disk.during?.("read");
    return read;
  }) as typeof actual.readFileSync;
  const writeFileSync: typeof actual.writeFileSync = (file, data, options) => {
    if (typeof file !== "number" || (!disk.full && !disk.during))
      return actual.writeFileSync(file, data, options);
    const bytes = data as Buffer;
    actual.writeFileSync(file, bytes.subarray(0, bytes.length / 2));
    if (disk.full) throw failure("ENOSPC", "no space left on device, write");
    disk.during?.("write");
    actual.writeFileSync(file, bytes.subarray(bytes.length / 2));
  };
  const patched = {
    ...actual,
    copyFileSync,
    linkSync,
    lstatSync,
    openSync,
    readFileSync,
    realpathSync,
    writeFileSync,
  };
  return { ...patched, default: patched };
});

const roots: string[] = [];
const artifactRelativeDir = ".claudexor-artifacts/env_test";
const root = (prefix: string) => {
  const value = mkdtempSync(join(tmpdir(), prefix));
  roots.push(value);
  return value;
};

afterEach(() => {
  Object.assign(disk, { full: false, links: true, during: undefined });
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

/** An attempt as the orchestrator ends one: its files are saved first, its record follows. */
async function writeAttempt(
  input: Omit<
    Parameters<typeof writeCandidateAttemptArtifacts>[0],
    "store" | "attemptDir" | "outputs"
  > & { worktreePath: string; artifactRelativeDir: string | null; workspaceMedia?: boolean },
) {
  const { worktreePath, diff, answerText, workspaceMedia = true } = input;
  const store = new ArtifactStore(worktreePath, { claudexorDir: root("claudexor-output-store-") });
  const paths = store.createRun("run-1");
  const attemptDir = join(paths.attemptsDir, "a01");
  const outputs = collectCandidateOutputs({
    ...{ attemptDir, answerText, captured: { diff } },
    wsm: {
      ownedArtifactRelativeDirectory: () => input.artifactRelativeDir,
      handOverArtifacts: () => {},
    } as unknown as WorkspaceManager,
    envelope: {
      worktree_path: worktreePath,
      repo_root: "/project",
      workspace_kind: workspaceMedia ? "git" : "directory",
    } as WorkspaceEnvelope,
    holder: { runId: "run-1", runDir: paths.root },
  });
  await writeCandidateAttemptArtifacts({ ...input, store, attemptDir, outputs });
  const record = store.readYaml<Record<string, unknown>>(join(attemptDir, "attempt.yaml"));
  const result = { produced: outputs.producedFiles, omitted: outputs.producedOmitted ?? [] };
  return { attemptDir, result, record };
}

/** Attempts that follow one another in one live folder. A call starts one; what it returns ends
 * it with its answer, and one that is never ended was cut off. Another `attemptsIn` with the same
 * `marker` is a run that continues there. */
function attemptsIn(
  worktree: string,
  runDir = root("claudexor-attempts-run-"),
  keepArtifactDirectory = (): Error | null => null,
  marker = { handover: "{}" },
) {
  const wsm = {
    ownedArtifactRelativeDirectory: () => artifactRelativeDir,
    artifactHandover: () => JSON.parse(marker.handover),
    handOverArtifacts: (...handed: unknown[]) => {
      marker.handover = JSON.stringify(handed[1]);
    },
    keepArtifactDirectory,
  } as unknown as WorkspaceManager;
  const envelope = { worktree_path: worktree, repo_root: worktree } as WorkspaceEnvelope;
  const holder = { runId: "run-1", runDir };
  let started = 0;
  return () => {
    started += 1;
    const attemptDir = join(runDir, "attempts", `a0${started}`);
    openOwnedFolder(wsm, envelope, false, attemptDir);
    return (answerText: string) =>
      collectCandidateOutputs({
        ...{ wsm, envelope, holder, attemptDir, answerText },
        captured: { diff: "" },
      });
  };
}

/** Does one part of an attempt while every look at these places fails, or another `step` there,
 * or only the first `times` of them. Inside another call, what that one fails still fails. */
function withoutLooks<T>(
  places: readonly string[],
  part: () => T,
  { step = "look", times = Infinity }: { step?: Step; times?: number } = {},
): T {
  let failed = 0;
  const outer = disk.during;
  disk.during = (at, name) => {
    outer?.(at, name);
    if (at !== step || !places.includes(name!) || ++failed > times) return;
    throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
  };
  const result = part();
  disk.during = outer;
  return result;
}

describe("candidate produced-output persistence", () => {
  it("collects images from the owned artifact directory, never through a link (F4)", async () => {
    const worktree = root("claudexor-art-wt-");
    const input = { worktreePath: worktree, artifactRelativeDir };
    const write = () => writeAttempt({ ...input, diff: "", record: { attempt_id: "a01" } });
    const empty = await write();
    expect(empty.result).toEqual({ produced: [], omitted: [] });
    expect(empty.record?.["produced_files"]).toEqual([]);

    const relative = `${artifactRelativeDir}/browser/shot.png`;
    const shot = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    mkdirSync(join(worktree, artifactRelativeDir, "browser"), { recursive: true });
    writeFileSync(join(worktree, relative), shot);
    // A symlink inside the artifact dir must never be followed into the host.
    const secret = join(root("claudexor-art-secret-"), "secret.png");
    writeFileSync(secret, "host-bytes");
    symlinkSync(secret, join(worktree, artifactRelativeDir, "evil.png"));
    // Outside the Browser's own folder only images are outputs.
    writeFileSync(join(worktree, artifactRelativeDir, "notes.txt"), "not media");

    const large = `${artifactRelativeDir}/large.png`;
    const bytes = 16 * 1024 * 1024 + 1;
    writeFileSync(join(worktree, large), Buffer.alloc(bytes));

    const { attemptDir, result, record } = await write();
    const omitted = [{ path: large, reason: "over_file_cap", bytes }];
    expect(result).toEqual({ produced: [relative], omitted });
    expect(record).toMatchObject({ produced_files: [relative], produced_omitted: omitted });
    const produced = join(attemptDir, "produced");
    expect(readFileSync(join(produced, relative))).toEqual(shot);
    for (const name of ["evil.png", "notes.txt", "large.png"])
      expect(existsSync(join(produced, artifactRelativeDir, name)), name).toBe(false);
  });

  it.each([
    [true, ".claudexor-artifacts"],
    [false, ".Claudexor-Artifacts"],
  ])(
    "keeps every file saved through the Browser and none of its own (workspace media: %s, folder there as %s, #837)",
    async (workspaceMedia, existing) => {
      const worktree = root("claudexor-browser-files-");
      mkdirSync(join(worktree, existing));
      const browser = `${artifactRelativeDir}/browser`;
      const time = "2026-12-20T10-20-30-400Z";
      const saved = [`page-${time}.pdf`, "report.csv", "report.txt", "saved/page.html", "shot.png"];
      const service = [`console-${time}.log`, `page-${time}.yml`];
      mkdirSync(join(worktree, browser, "saved"), { recursive: true });
      for (const name of [...saved, ...service])
        writeFileSync(join(worktree, browser, name), `bytes of ${name}`);
      writeFileSync(join(worktree, "report.pdf"), "an ordinary change");
      writeFileSync(join(worktree, "chart.png"), "an ordinary image");
      const answerText =
        `[page](${browser}/page-${time}.pdf) [snapshot](${browser}/page-${time}.yml) ` +
        "[report](report.pdf) ![chart](chart.png)";

      const { attemptDir, result } = await writeAttempt({
        worktreePath: worktree,
        artifactRelativeDir,
        diff: "",
        answerText,
        workspaceMedia,
        record: { attempt_id: "a01" },
      });

      const kept = saved.map((name) => `${browser}/${name}`);
      expect(result.omitted).toEqual([]);
      expect([...result.produced].sort()).toEqual(
        [...kept, ...(workspaceMedia ? ["chart.png"] : [])].sort(),
      );
      for (const path of kept)
        expect(readFileSync(join(attemptDir, "produced", path))).toEqual(
          readFileSync(join(worktree, path)),
        );
      expect(readFileSync(join(attemptDir, "answer.md"), "utf8")).toBe(answerText);
    },
  );

  it("names a file it could not copy and where it is, without a partial copy (#837)", () => {
    const worktree = root("claudexor-copy-failed-");
    const attemptDir = root("claudexor-copy-failed-attempt-");
    const [first, second] = ["report.csv", "report.pdf"].map(
      (name) => `${artifactRelativeDir}/browser/${name}`,
    ) as [string, string];
    mkdirSync(join(worktree, artifactRelativeDir, "browser"), { recursive: true });
    writeFileSync(join(worktree, first), "a,b\n");
    writeFileSync(join(worktree, second), "%PDF");
    disk.full = true;
    const at = (path: string) => join(worktree, path);
    const hold_failure = "held by this process only: disk full";
    const holdSource = vi.fn((path: string): SourceHold =>
      path === first ? { kept_at: at(path) } : { left_at: at(path), hold_failure },
    );

    const { preserved, omitted } = persistCandidateOutputs({
      ...{ worktreePath: worktree, attemptDir, changedPaths: [], artifactRelativeDir },
      holdSource,
    });

    const failed = { reason: "copy_failed", bytes: 4 };
    const held = { path: second, ...failed, left_at: at(second), hold_failure };
    expect(preserved).toEqual([]);
    expect(omittedRecord(omitted)).toEqual({
      produced_omitted: [{ path: first, ...failed, kept_at: at(first) }, held],
    });
    expect(holdSource.mock.calls).toEqual([[first], [second]]);
    expect(readdirSync(attemptDir)).toEqual(["produced"]);
    expect(readdirSync(dirname(join(attemptDir, "produced", first)))).toEqual([]);
    expect(producedOmissionSummaryLine(omitted, "a01")).toBe(
      `- Files not saved: 2 (${first}: could not be copied, 4 bytes, kept at ${at(first)}; ` +
        `${second}: could not be copied, 4 bytes, left at ${at(second)}, ${hold_failure})`,
    );

    // A check has rewritten one since: what is there now is not the file that was left out.
    writeFileSync(at(first), "a,b,c\n");
    const changed = { left_at: at(first), hold_failure: "changed since it was left out" };
    expect(omittedRecord(omitted)).toEqual({
      produced_omitted: [{ path: first, ...failed, ...changed }, held],
    });
    // A check or a later attempt has removed them: nothing states an address for them.
    for (const path of [first, second]) rmSync(at(path));
    expect(omittedRecord(omitted)).toEqual({
      produced_omitted: [first, second].map((path) => ({ path, ...failed })),
    });
    expect(producedOmissionSummaryLine(omitted, "a01")).toBe(
      `- Files not saved: 2 (${first}: could not be copied, 4 bytes; ` +
        `${second}: could not be copied, 4 bytes)`,
    );
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names what it could not look at, holds what the Browser's folder has, and saves the rest (#837)",
    () => {
      const worktree = root("claudexor-closed-folder-");
      const attemptDir = root("claudexor-closed-folder-attempt-");
      const browser = `${artifactRelativeDir}/browser`;
      const [closed, listed, open] = ["closed/a.pdf", "listed/b.pdf", "report.csv"].map(
        (name) => `${browser}/${name}`,
      ) as [string, string, string];
      // Elsewhere in the workspace, only its link says that it is there.
      const linked = "closed/chart.png";
      for (const path of [closed, listed, open, linked]) {
        mkdirSync(dirname(join(worktree, path)), { recursive: true });
        writeFileSync(join(worktree, path), "bytes");
      }
      // The second folder gives its names and nothing else, the others not even those.
      for (const path of [closed, linked]) chmodSync(join(worktree, dirname(path)), 0o000);
      chmodSync(join(worktree, dirname(listed)), 0o400);
      try {
        const result = persistCandidateOutputs({
          ...{ worktreePath: worktree, attemptDir, changedPaths: [linked], artifactRelativeDir },
          holdSource: (path) => ({ kept_at: join(worktree, path) }),
        });
        const unreadable = { reason: "unreadable", bytes: null };
        expect(result.preserved).toEqual([open]);
        expect(omittedRecord(result.omitted)).toEqual({
          produced_omitted: [
            { path: dirname(closed), ...unreadable, kept_at: join(worktree, dirname(closed)) },
            { path: listed, ...unreadable, kept_at: join(worktree, listed) },
            { path: linked, ...unreadable },
          ],
        });
      } finally {
        for (const path of [closed, listed, linked])
          chmodSync(join(worktree, dirname(path)), 0o700);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "never reads a backslash in a name as a folder, and says why the file is not saved (#837)",
    () => {
      const worktree = root("claudexor-backslash-");
      const attemptDir = root("claudexor-backslash-attempt-");
      const [nested, named] = ["a/b.pdf", "a\\b.pdf"].map(
        (name) => `${artifactRelativeDir}/browser/${name}`,
      ) as [string, string];
      mkdirSync(dirname(join(worktree, nested)), { recursive: true });
      writeFileSync(join(worktree, nested), "in a folder");
      writeFileSync(join(worktree, named), "one name");

      const result = persistCandidateOutputs({
        ...{ worktreePath: worktree, attemptDir, changedPaths: [], artifactRelativeDir },
        holdSource: (path) => ({ kept_at: join(worktree, path) }),
      });
      const kept_at = join(worktree, named);
      expect(result.preserved).toEqual([nested]);
      expect(omittedRecord(result.omitted)).toEqual({
        produced_omitted: [{ path: named, reason: "unsupported_name", bytes: 8, kept_at }],
      });
      expect(readFileSync(join(attemptDir, "produced", nested), "utf8")).toBe("in a folder");
    },
  );

  it.each([
    ["final", true],
    ["final", false],
    ["temporary", true],
  ] as const)(
    "leaves a %s name that another writer takes first to that writer (hard links: %s, #837)",
    (kind, links) => {
      const worktree = root("claudexor-taken-name-");
      const attemptDir = root("claudexor-taken-name-attempt-");
      const path = `${artifactRelativeDir}/browser/report.csv`;
      const source = join(worktree, path);
      mkdirSync(dirname(source), { recursive: true });
      writeFileSync(source, "a,b\n");
      const saved = join(attemptDir, "produced", path);
      let taken = "";
      disk.links = links;
      disk.during = (step, name) => {
        if (step !== (kind === "final" ? "name" : "open") || name === source) return;
        taken = name!;
        writeFileSync(taken, "another writer's");
      };

      const result = persistCandidateOutputs({
        ...{ worktreePath: worktree, attemptDir, changedPaths: [], artifactRelativeDir },
      });
      expect(result.preserved).toEqual([]);
      expect(omittedRecord(result.omitted)).toEqual({
        produced_omitted: [{ path, reason: "copy_failed", bytes: 4 }],
      });
      expect(taken === saved).toBe(kind === "final");
      expect(readFileSync(taken, "utf8")).toBe("another writer's");
      // Nothing else is left, and the temporary name is in the attempt's own folder.
      const beside = kind === "temporary" ? [basename(taken)] : [];
      expect(readdirSync(attemptDir).sort()).toEqual([...beside, "produced"]);
      expect(readdirSync(dirname(saved))).toEqual(kind === "final" ? ["report.csv"] : []);
    },
  );

  it("saves an attempt's own files first; what it found keeps the answer it had (#837)", () => {
    const worktree = root("claudexor-found-files-");
    const attempts = root("claudexor-found-files-attempts-");
    const [before, attemptDir] = [join(attempts, "a01"), join(attempts, "a02")];
    const at = (name: string) => `${artifactRelativeDir}/browser/${name}`;
    const put = (folder: string, name: string, bytes: string | Buffer) => {
      const file = join(folder, at(name));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, bytes);
      return file;
    };
    // Two files of this size take the whole combined budget.
    const full = Buffer.alloc(16 * 1024 * 1024);
    // An earlier run's file, two that the attempt before saved, and one nobody could save.
    for (const name of ["earlier.pdf", "large.pdf", "owed.pdf"]) put(worktree, name, full);
    put(worktree, "report.csv", "rewritten by a check");
    const saved = put(join(before, "produced"), "large.pdf", full);
    put(join(before, "produced"), "report.csv", "a,b\n");
    const found = ownedFiles(worktree, artifactRelativeDir);
    put(worktree, "new.pdf", full);
    put(worktree, "new.txt", "1");
    const gone = { path: at("gone.pdf"), reason: "copy_failed", bytes: 4 } as const;

    const { preserved, omitted } = persistCandidateOutputs({
      ...{ worktreePath: worktree, attemptDir, artifactRelativeDir },
      changedPaths: [at("earlier.pdf")], // The new answer links it.
      folder: {
        found,
        owed: new Set([at("owed.pdf")]),
        last: {
          attemptDir: before,
          outputs: {
            producedFiles: [at("large.pdf"), at("report.csv")],
            producedOmitted: [{ ...gone, kept_at: join(worktree, gone.path) }],
          },
        },
        left: {},
      },
    });
    expect(preserved).toEqual([at("new.pdf"), at("new.txt"), at("report.csv")]);
    const copy = join(attemptDir, "produced", at("report.csv"));
    expect(readFileSync(copy, "utf8")).toBe("a,b\n");
    const over = { reason: "over_total_cap", bytes: full.length };
    expect(omittedRecord(omitted)).toEqual({
      produced_omitted: [
        { path: at("owed.pdf"), ...over },
        { path: at("large.pdf"), ...over, kept_at: saved },
        gone,
      ],
    });
  });

  it.each([
    { end: "could not record its end", ended: true, saved: ["new.csv"] },
    { end: "was cut off", ended: false, saved: ["new.csv", "report.csv"] },
  ])(
    "a continued run saves only what the attempt before it did not, when that one $end (#837)",
    ({ ended, saved }) => {
      const runtimeRoot = root("claudexor-handover-");
      const base = join(runtimeRoot, "workspaces/task-1/a01");
      const place = {
        ...{ id: "env-0123456789ab", task_id: "task-1", attempt_id: "a01", repo_root: "/project" },
        ...{ home_dir: join(base, "home"), worktree_path: join(base, "tree") },
      };
      mkdirSync(place.worktree_path, { recursive: true });
      /** Another run's attempt starts there: all it knows of the one before is on disk. */
      const start = () => {
        const wsm = new WorkspaceManager(place.repo_root, { runtimeRoot });
        const envelope = { ...place } as WorkspaceEnvelope;
        const runDir = root("claudexor-handover-run-");
        const attemptDir = join(runDir, "attempts/a01");
        const folder = openOwnedFolder(wsm, envelope, true, attemptDir);
        mkdirSync(folder, { recursive: true });
        const holder = { runId: "run-1", runDir };
        return {
          write: (name: string, text: string) => writeFileSync(join(folder, name), text),
          finish: () => {
            const outputs = collectCandidateOutputs({
              ...{ wsm, envelope, holder, attemptDir, captured: { diff: "" } },
            });
            expect(outputs).not.toHaveProperty("producedOmitted");
            return outputs.producedFiles.map((path) => basename(path));
          },
        };
      };

      // Nothing is in a folder made just now, also when it cannot be looked at.
      const made = join(place.worktree_path, ".claudexor-artifacts", place.id);
      const first = withoutLooks([made], start);
      first.write("report.csv", "a,b\n");
      if (ended) {
        const next = join(base, `artifact-created.json.${process.pid}.tmp`);
        mkdirSync(next); // The marker cannot be replaced.
        expect(first.finish()).toEqual(["report.csv"]);
        rmSync(next, { recursive: true });
        first.write("report.csv", "rewritten by a check");
      }
      const second = start();
      second.write("new.csv", "c,d\n");
      expect(second.finish()).toEqual(saved);
    },
  );

  it.each([
    ["look", true, true],
    ["resolve", true, true],
    ["open", true, true],
    ["open", false, true],
    ["open", true, false],
  ] as const)(
    "the next attempt saves a file that could not be read, unless a check rewrote it (fails at: %s, seen by the listing: %s, and at the next start: %s, #837)",
    (failing, seen, seenNext) => {
      const worktree = root("claudexor-unread-files-");
      const [kept, spoiled] = ["report.csv", "report.pdf"].map(
        (name) => `${artifactRelativeDir}/browser/${name}`,
      ) as [string, string];
      const at = (path: string) => join(worktree, path);
      mkdirSync(dirname(at(kept)), { recursive: true });
      // A link may spell its path with the system's own separator.
      const answer = [spoiled, kept].map((path) => `[file](${join(path)})`).join(" ");
      const start = attemptsIn(worktree);
      /** Ends an attempt that can read neither file. The folder's listing looks at each first: it
       * sees the file, or its look fails. */
      const finishUnread = (finish: ReturnType<typeof start>) => {
        const looks = new Map<string | undefined, number>();
        disk.during = (step, name) => {
          if (![kept, spoiled].some((path) => at(path) === name)) return;
          if (step === "look") looks.set(name, (looks.get(name) ?? 0) + 1);
          const listing = step === "look" && looks.get(name) === 1;
          if (listing ? seen : step !== failing) return;
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        };
        const outputs = finish(answer);
        disk.during = undefined;
        return outputs;
      };

      const first = start();
      for (const path of [kept, spoiled]) writeFileSync(at(path), "as the agent saved it");
      const left = finishUnread(first);
      const unread = { reason: "unreadable", bytes: null };
      expect(left.producedFiles).toEqual([]);
      expect(omittedRecord(left.producedOmitted)).toEqual({
        produced_omitted: [spoiled, kept].map((path) => ({ path, ...unread, kept_at: at(path) })),
      });

      writeFileSync(at(spoiled), "rewritten by a check");
      const began = seenNext ? start() : withoutLooks([at(kept), at(spoiled)], start);
      const next = began(answer);
      const hold_failure = "changed since it was left out";
      expect(next.producedFiles).toEqual([kept]);
      expect(omittedRecord(next.producedOmitted)).toEqual({
        produced_omitted: [{ path: spoiled, ...unread, left_at: at(spoiled), hold_failure }],
      });

      // Now both have their answer. An attempt that cannot look at them again repeats it.
      writeFileSync(at(kept), "rewritten by a check");
      expect(finishUnread(start())).toEqual(next);
      // So does one that cannot look at the second at all: its state was known before.
      expect(withoutLooks([at(spoiled)], () => start()(answer))).toEqual(next);
    },
  );

  it.each<[target: string, atEnd: number[]]>([
    ["the file", [1]],
    ["the file", [2]],
    ["the file", [3]],
    ["its folder", [1]],
  ])(
    "a saved file stays as the agent left it when one look at %s fails at each end (%j, #837)",
    (target, atEnd) => {
      const worktree = root("claudexor-failed-look-");
      const runDir = root("claudexor-failed-look-run-");
      const folder = `${artifactRelativeDir}/browser/saved`;
      const path = `${folder}/report.pdf`;
      const at = (name: string) => join(worktree, name);
      const unseen = at(target === "the file" ? path : folder);
      /** Does one part of an attempt. The looks at `unseen` with these numbers fail in it. */
      const failLooks = <T>(looks: number[], part: () => T): T => {
        let look = 0;
        disk.during = (step, name) => {
          if (step !== "look" || name !== unseen || !looks.includes(++look)) return;
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        };
        const result = part();
        disk.during = undefined;
        return result;
      };
      mkdirSync(at(folder), { recursive: true });
      const keep = vi.fn(() => null);
      const start = attemptsIn(worktree, runDir, keep);

      // At an end the folder's listing looks first. Then the link's path is looked at, and the
      // path from the listing.
      const answer = `[report](${path})`;
      const first = start();
      writeFileSync(at(path), "as the agent saved it");
      const saved = failLooks(atEnd, () => first(answer));
      writeFileSync(at(path), "rewritten by a check");
      const second = start();
      const next = failLooks(atEnd, () => second(answer));
      const copy = join(runDir, "attempts/a02/produced", path);
      expect(readFileSync(copy, "utf8")).toBe("as the agent saved it");

      // Other files may be in a folder that could not be listed: it is named, and held.
      const unlisted = { path: folder, reason: "unreadable", bytes: null, kept_at: at(folder) };
      const omitted = target === "the file" ? {} : { produced_omitted: [unlisted] };
      for (const outputs of [saved, next]) {
        expect(outputs.producedFiles).toEqual([path]);
        expect(omittedRecord(outputs.producedOmitted)).toEqual(omitted);
      }
      expect(keep).toHaveBeenCalledTimes(target === "the file" ? 0 : 2);
    },
  );

  it.each([
    ["start", "the file", true],
    ["start", "its folder", false],
    ["cut-off start", "the file", false],
    ["end", "the file", true],
    ["end", "the file", false],
    ["end", "its folder", false],
  ] as const)(
    "a saved file stays as the agent left it when an attempt's %s cannot look at %s (linked: %s, #837)",
    (when, target, linked) => {
      const worktree = root("claudexor-unseen-file-");
      const runDir = root("claudexor-unseen-file-run-");
      const folder = `${artifactRelativeDir}/browser/saved`;
      const path = `${folder}/report.pdf`;
      const unseen = target === "the file" ? path : folder;
      const at = (name: string) => join(worktree, name);
      const blindly = <T>(part: () => T): T => withoutLooks([at(unseen)], part);
      mkdirSync(at(folder), { recursive: true });
      const keep = vi.fn(() => null);
      const start = attemptsIn(worktree, runDir, keep);
      const first = start();
      writeFileSync(at(path), "as the agent saved it");
      expect(first("")).toEqual({ producedFiles: [path] });
      writeFileSync(at(path), "rewritten by a check");

      if (when === "cut-off start") blindly(start); // Nothing ends it.
      const second = when === "start" ? blindly(start) : start();
      const answer = linked ? `[report](${path})` : "Done.";
      const next = when === "end" ? blindly(() => second(answer)) : second(answer);
      // The attempt after it sees everything, and still cannot tell who wrote what is there.
      const later = start()(answer);

      const left = when === "end" ? unseen : path;
      const unknown = { path: left, reason: "unreadable", bytes: null, kept_at: at(left) };
      for (const outputs of [next, later]) {
        expect(outputs.producedFiles).toEqual([path]);
        expect(omittedRecord(outputs.producedOmitted)).toEqual({ produced_omitted: [unknown] });
      }
      const attempts = readdirSync(join(runDir, "attempts"));
      expect(attempts).toHaveLength(3);
      for (const attempt of attempts) {
        const copy = join(runDir, "attempts", attempt, "produced", path);
        expect(readFileSync(copy, "utf8")).toBe("as the agent saved it");
      }
      expect(keep).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["the file", "attempt"],
    ["the file", "run"],
    ["its folder", "attempt"],
    ["its folder", "run"],
  ] as const)(
    "an earlier run's file is never saved as new once a start could not look at %s (then each time another %s, #837)",
    (target, next) => {
      const worktree = root("claudexor-earlier-file-");
      const folder = `${artifactRelativeDir}/browser/saved`;
      const path = `${folder}/report.pdf`;
      const at = (name: string) => join(worktree, name);
      const unseen = [at(target === "the file" ? path : folder)];
      mkdirSync(at(folder), { recursive: true });
      writeFileSync(at(path), "the earlier run's");
      const log = "console-2026-12-20T10-20-30-400Z.log"; // The Browser's own, no output.
      writeFileSync(at(`${folder}/${log}`), "[LOG] ready\n");
      const marker = { handover: "{}" }; // It says nothing of these files.
      const run = () =>
        attemptsIn(worktree, root("claudexor-earlier-file-run-"), () => null, marker);

      let start = run();
      // What each attempt cannot look at when it starts, and when it ends.
      const attempts: [atStart: string[], atEnd: string[]][] = [
        [unseen, []],
        [unseen, []],
        [unseen, unseen],
        [[], []],
      ];
      for (const [atStart, atEnd] of attempts) {
        const finish = withoutLooks(atStart, start);
        const outputs = withoutLooks(atEnd, () => finish(`[report](${path})`));
        expect(outputs.producedFiles).toEqual([]);
        // The file, or the folder that could not be listed, is named and held.
        const named = outputs.producedOmitted?.filter((omission) => omission.kept_at) ?? [];
        expect(named.some((omission) => `${path}/`.startsWith(`${omission.path}/`))).toBe(true);
        expect(JSON.stringify(named)).not.toContain(log);
        if (next === "run") start = run();
      }

      // What an attempt writes there itself is its own, and no later run names it.
      const finish = start();
      writeFileSync(at(path), "as the agent saved it");
      expect(finish("Done.").producedFiles).toEqual([path]);
      expect(run()()("Done.")).toEqual({ producedFiles: [] });
    },
  );

  it.each<[unseen: string, next: string, left: string[]]>([
    ["saved/old.pdf", "attempt", ["old.pdf"]],
    ["saved/old.pdf", "run", ["old.pdf"]],
    ["saved/new.pdf", "attempt", ["new.pdf"]],
    ["saved/new.pdf", "run", ["new.pdf"]],
    ["saved", "attempt", ["new.pdf", "old.pdf"]],
    ["saved", "run", ["new.pdf", "old.pdf"]],
  ])(
    "once an end could not look at %s, each later %s names and holds what is there and saves none of it (%j, #837)",
    (unseen, next, left) => {
      const worktree = root("claudexor-unseen-end-");
      const browser = `${artifactRelativeDir}/browser`;
      const at = (name: string) => join(worktree, browser, name);
      const made = at("saved/new.pdf");
      mkdirSync(dirname(made), { recursive: true });
      writeFileSync(at("saved/old.pdf"), "the earlier run's");
      const marker = { handover: "{}" }; // It says nothing of that file.
      const run = () => attemptsIn(worktree, root("claudexor-end-run-"), () => null, marker);

      let start = run();
      const saved = new Set<string>();
      for (const atEnd of [[at(unseen)], [at(unseen)], []]) {
        const finish = start();
        if (!existsSync(made)) writeFileSync(made, "as the agent saved it");
        const outputs = withoutLooks(atEnd, () => finish("Done."));
        for (const path of outputs.producedFiles) saved.add(basename(path));
        expect(outputs).toHaveProperty("producedOmitted");
        writeFileSync(made, "rewritten by a check");
        if (next === "run") start = run();
      }
      // The new file is saved only if its own attempt's end sees it: later it may be a check's.
      expect([...saved]).toEqual(left.includes("new.pdf") ? [] : ["new.pdf"]);

      const later = run()()("Done.");
      expect(later.producedFiles).toEqual([]);
      const unknown = { reason: "unreadable", bytes: null };
      expect(omittedRecord(later.producedOmitted)).toEqual({
        produced_omitted: left.map((name) => ({
          path: `${browser}/saved/${name}`,
          ...unknown,
          kept_at: at(`saved/${name}`),
        })),
      });
    },
  );

  it("an earlier run's file that only a link still finds at an end is not saved as new later (#837)", () => {
    const worktree = root("claudexor-linked-earlier-");
    const folder = `${artifactRelativeDir}/browser/saved`;
    const old = join(worktree, folder, "old.pdf");
    mkdirSync(dirname(old), { recursive: true });
    writeFileSync(old, "the earlier run's");
    const start = attemptsIn(worktree);
    const finish = start();
    // The listing cannot look at the folder. The link's own look at it comes after that.
    const end = () => finish(`[old](${folder}/old.pdf)`);
    const ended = withoutLooks([dirname(old)], end, { times: 1 });
    writeFileSync(old, "rewritten by a check");
    const producedOmitted = [expect.objectContaining({ path: folder, reason: "unreadable" })];
    for (const outputs of [ended, start()("Done.")])
      expect(outputs).toEqual({ producedFiles: [], producedOmitted });
  });

  it("tells a file nobody can place from what a check made of it (#837)", () => {
    const worktree = root("claudexor-unknown-rewritten-");
    const path = `${artifactRelativeDir}/browser/saved/new.pdf`;
    const file = join(worktree, path);
    mkdirSync(dirname(file), { recursive: true });
    const finish = withoutLooks([dirname(file)], attemptsIn(worktree));
    writeFileSync(file, "as the agent saved it");
    const { producedFiles, producedOmitted } = finish("Done.");
    expect(producedFiles).toEqual([]);
    const unknown = { path, reason: "unreadable", bytes: null };
    expect(omittedRecord(producedOmitted)).toEqual({
      produced_omitted: [{ ...unknown, kept_at: file }],
    });
    writeFileSync(file, "rewritten by a check");
    const changed = { left_at: file, hold_failure: "changed since it was left out" };
    expect(omittedRecord(producedOmitted)).toEqual({
      produced_omitted: [{ ...unknown, ...changed }],
    });
  });

  it("tells a file seen again from what a check then made of it (#837)", () => {
    const worktree = root("claudexor-seen-again-");
    const path = `${artifactRelativeDir}/browser/new.pdf`;
    const file = join(worktree, path);
    mkdirSync(dirname(file), { recursive: true });
    const start = attemptsIn(worktree);
    const first = start();
    writeFileSync(file, "as the agent saved it");
    withoutLooks([file], () => first("Done."));
    const second = start()("Done.");
    const record = (hold: object) => ({
      produced_files: [],
      produced_omitted: [{ path, reason: "unreadable", bytes: null, ...hold }],
    });
    expect(producedRecord(second)).toEqual(record({ kept_at: file }));
    writeFileSync(file, "rewritten by a check");
    const changed = { left_at: file, hold_failure: "changed since it was left out" };
    // The next attempt repeats it as it was seen first, not as the check left it.
    for (const outputs of [second, start()("Done.")])
      expect(producedRecord(outputs)).toEqual(record(changed));
  });

  it("a copy named by a link is not repeated once an attempt rewrote its file (#837)", (context) => {
    const worktree = root("claudexor-case-alias-rewritten-");
    const [image, alias] = ["shot.png", "SHOT.png"].map(
      (name) => `${artifactRelativeDir}/browser/${name}`,
    ) as [string, string];
    const file = join(worktree, image);
    mkdirSync(dirname(file), { recursive: true });
    const start = attemptsIn(worktree);
    const first = start();
    writeFileSync(file, "as the agent saved it");
    if (!existsSync(join(worktree, alias))) context.skip("case-sensitive filesystem");
    expect(first(`![shot](${alias})`)).toEqual({ producedFiles: [alias] });
    const second = start();
    writeFileSync(file, "saved again");
    // The folder's name cannot be resolved, so the copy's name does not lead to the file.
    const unresolved = [join(worktree, artifactRelativeDir)];
    const next = withoutLooks(unresolved, () => second("Done."), { step: "resolve" });
    expect(next).toEqual({ producedFiles: [image] });
  });

  it("saves a new file in a folder that only the cut-off attempt before could look at (#837)", () => {
    const worktree = root("claudexor-seen-before-");
    const folder = join(worktree, artifactRelativeDir, "browser/saved");
    const path = `${artifactRelativeDir}/browser/saved/report.pdf`;
    mkdirSync(folder, { recursive: true });
    const start = attemptsIn(worktree);
    start(); // It is cut off, and the file was not there yet.
    const finish = withoutLooks([folder], start);
    writeFileSync(join(worktree, path), "as the agent saved it");
    expect(finish("Done.")).toEqual({ producedFiles: [path] });
  });

  it("a continued run still holds a file saved again that an end could not look at (#837)", () => {
    const worktree = root("claudexor-saved-again-");
    const path = `${artifactRelativeDir}/browser/report.pdf`;
    const file = join(worktree, path);
    mkdirSync(dirname(file), { recursive: true });
    const marker = { handover: "{}" };
    const run = () => attemptsIn(worktree, root("claudexor-saved-again-run-"), () => null, marker);
    const start = run();
    const first = start();
    writeFileSync(file, "as the agent saved it");
    expect(first("Done.")).toEqual({ producedFiles: [path] });

    rmSync(file); // By a check.
    const second = start();
    writeFileSync(file, "saved again");
    const ended = withoutLooks([file], () => second("Done."));
    const continued = run()()("Done.");
    // The first copy stays the second attempt's answer. What is there now has no other copy.
    expect([ended, continued].map((outputs) => outputs.producedFiles)).toEqual([[path], []]);
    const unknown = { path, reason: "unreadable", bytes: null, kept_at: file };
    for (const { producedOmitted } of [ended, continued])
      expect(omittedRecord(producedOmitted)).toEqual({ produced_omitted: [unknown] });
  });

  it("a saved file linked in other letter case keeps its copy when its own name cannot be looked at (#837)", (context) => {
    const worktree = root("claudexor-case-alias-unseen-");
    const runDir = root("claudexor-case-alias-unseen-run-");
    const [image, alias] = ["shot.png", "SHOT.png"].map(
      (name) => `${artifactRelativeDir}/browser/${name}`,
    ) as [string, string];
    const file = join(worktree, image);
    mkdirSync(dirname(file), { recursive: true });
    const keep = vi.fn(() => null);
    const start = attemptsIn(worktree, runDir, keep);
    const end = (finish: ReturnType<typeof start>) => finish(`![shot](${alias})`);

    const first = start();
    writeFileSync(file, "as the agent saved it");
    if (!existsSync(join(worktree, alias))) context.skip("case-sensitive filesystem");
    // At an end the listing cannot look at the file, and the link finds it.
    expect(withoutLooks([file], () => end(first))).toEqual({ producedFiles: [alias] });
    writeFileSync(file, "rewritten by a check");
    const second = start();
    expect(withoutLooks([file], () => end(second))).toEqual({ producedFiles: [alias] });
    expect(keep).not.toHaveBeenCalled();
    // At a start nothing finds it.
    const third = withoutLooks([file], start);
    expect(end(third)).toEqual({
      producedFiles: [alias],
      producedOmitted: [expect.objectContaining({ path: image, reason: "unreadable" })],
    });
    // An end that cannot resolve the folder tells the file by its own resolved name, also where
    // its first look at the folder failed.
    const folder = [join(worktree, artifactRelativeDir)];
    for (const times of [0, 1]) {
      const finish = start();
      const ended = () => withoutLooks(folder, () => end(finish), { times });
      expect(withoutLooks(folder, ended, { step: "resolve" }).producedFiles).toEqual([alias]);
    }
    for (const attempt of ["a01", "a02", "a03", "a04", "a05"]) {
      const copy = join(runDir, "attempts", attempt, "produced", alias);
      expect(readFileSync(copy, "utf8")).toBe("as the agent saved it");
    }
  });

  it.each(["the file", "its folder"])(
    "names a saved copy that no longer fits beside what an end could not look at (%s, #837)",
    (target) => {
      const worktree = root("claudexor-unseen-no-room-");
      const runDir = root("claudexor-unseen-no-room-run-");
      const [made, other, path] = ["a.pdf", "b.pdf", "saved/report.pdf"].map(
        (name) => `${artifactRelativeDir}/browser/${name}`,
      ) as [string, string, string];
      const unseen = target === "the file" ? path : dirname(path);
      const at = (name: string) => join(worktree, name);
      const saved = "as the agent saved it";
      mkdirSync(dirname(at(path)), { recursive: true });
      const start = attemptsIn(worktree, runDir);
      const first = start();
      writeFileSync(at(path), saved);
      expect(first("")).toEqual({ producedFiles: [path] });
      writeFileSync(at(path), "rewritten by a check");

      const second = start();
      // Two files of this size take the whole combined budget.
      for (const name of [made, other]) writeFileSync(at(name), Buffer.alloc(16 * 1024 * 1024));
      const next = withoutLooks([at(unseen)], () => second(""));
      const kept_at = join(runDir, "attempts/a01/produced", path);
      expect(next.producedFiles).toEqual([made, other]);
      expect(omittedRecord(next.producedOmitted)).toEqual({
        produced_omitted: [
          { path: unseen, reason: "unreadable", bytes: null, kept_at: at(unseen) },
          { path, reason: "over_total_cap", bytes: saved.length, kept_at },
        ],
      });
      // The attempt after it does not take what the check left for the answer.
      expect(producedRecord(start()(""))).toEqual(producedRecord(next));
    },
  );

  it("saves what an attempt made or changed before what a cut-off one left, linked or not (#837)", () => {
    const worktree = root("claudexor-cut-off-files-");
    const [untouched, rewritten, made] = ["a.pdf", "b.pdf", "c.pdf"].map(
      (name) => `${artifactRelativeDir}/browser/${name}`,
    ) as [string, string, string];
    const put = (path: string, bytes: number) =>
      writeFileSync(join(worktree, path), Buffer.alloc(bytes));
    mkdirSync(dirname(join(worktree, made)), { recursive: true });
    const start = attemptsIn(worktree);
    const full = 16 * 1024 * 1024; // Two files of this size take the whole combined budget.

    start(); // It is cut off, and nobody has saved what it leaves.
    for (const path of [untouched, rewritten]) put(path, full);
    const finish = start();
    put(rewritten, full - 1);
    put(made, 4);
    const answer = [untouched, rewritten, made].map((path) => `[file](${path})`).join(" ");
    expect(finish(answer)).toEqual({
      producedFiles: [rewritten, made],
      producedOmitted: [{ path: untouched, reason: "over_total_cap", bytes: full }],
    });
  });

  it.each([true, false])(
    "gives a copy its name once all its bytes are there, and one more in the run root (hard links: %s, #837)",
    (links) => {
      const worktree = root("claudexor-whole-copy-");
      const runRoot = root("claudexor-whole-copy-run-");
      const attemptsDir = join(runRoot, "attempts");
      const path = `${artifactRelativeDir}/browser/report.pdf`;
      mkdirSync(dirname(join(worktree, path)), { recursive: true });
      writeFileSync(join(worktree, path), "%PDF-1.7");
      const saved = join(attemptsDir, "a01", "produced", path);
      const named: boolean[] = [];
      disk.links = links;
      disk.during = (step) => step === "write" && named.push(existsSync(saved));

      const result = persistCandidateOutputs({
        worktreePath: worktree,
        attemptDir: join(attemptsDir, "a01"),
        changedPaths: [],
        artifactRelativeDir,
      });
      expect(result).toEqual({ preserved: [path], omitted: [] });
      expect(named).toEqual([false]);

      const emit = vi.fn();
      const winner = { attemptId: "a01", producedFiles: result.preserved };
      publishWinnerOutputs({ root: runRoot, attemptsDir }, winner, { emit });
      expect(emit.mock.calls).toEqual([["output.ready", { kind: "artifact", path }]]);
      for (const copy of [saved, join(runRoot, path)]) {
        expect(readFileSync(copy, "utf8")).toBe("%PDF-1.7");
        expect(readdirSync(dirname(copy))).toEqual(["report.pdf"]);
      }
    },
  );

  it("saves no part of a file that is still being written, and says where it stays (#837)", () => {
    const worktree = root("claudexor-growing-file-");
    const attemptDir = root("claudexor-growing-file-attempt-");
    const path = `${artifactRelativeDir}/browser/report.csv`;
    const source = join(worktree, path);
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, "a,b\n");
    disk.during = (step) => step === "read" && appendFileSync(source, "1,2\n");

    const result = persistCandidateOutputs({
      worktreePath: worktree,
      attemptDir,
      changedPaths: [],
      artifactRelativeDir,
      holdSource: () => ({ kept_at: source }),
    });
    const left = { path, reason: "unreadable", bytes: 4 };
    expect(result.preserved).toEqual([]);
    expect(omittedRecord(result.omitted)).toEqual({
      produced_omitted: [{ ...left, kept_at: source }],
    });
    // What a check makes of it later is not the file that was left out.
    writeFileSync(source, "rewritten by a check");
    const changed = { left_at: source, hold_failure: "changed since it was left out" };
    expect(omittedRecord(result.omitted)).toEqual({ produced_omitted: [{ ...left, ...changed }] });
    expect(existsSync(join(attemptDir, "produced"))).toBe(false);
  });

  it("keeps no file of another envelope's Browser, even one the answer links (#837)", async () => {
    const worktree = root("claudexor-other-browser-");
    const own = `${artifactRelativeDir}/browser/own.png`;
    const other = ".claudexor-artifacts/env-0123456789ab/browser/x.png";
    // The project's own folders, one of them laid out alike.
    const ordinary = [
      ".claudexor-artifacts/notes/chart.png",
      ".claudexor-artifacts/design/browser/x.png",
      "env-0123456789ab/browser/x.png",
    ];
    for (const path of [own, other, ...ordinary]) {
      mkdirSync(dirname(join(worktree, path)), { recursive: true });
      writeFileSync(join(worktree, path), "image");
    }
    // The same file under another spelling, where the filesystem ignores case.
    const alias = ".Claudexor-Artifacts/ENV-0123456789AB/Browser/x.png";
    const foreign = existsSync(join(worktree, alias)) ? [other, alias] : [other];

    // With this envelope's own marker, and for a run that has none.
    for (const owned of [artifactRelativeDir, null]) {
      const { attemptDir, result } = await writeAttempt({
        worktreePath: worktree,
        artifactRelativeDir: owned,
        workspaceMedia: true,
        diff: `diff --git a/${other} b/${other}\n`,
        answerText: [...foreign, ...ordinary].map((path) => `![image](${path})`).join(" "),
        record: { attempt_id: "a01" },
      });
      expect(result.produced).toEqual([...ordinary, ...(owned ? [own] : [])]);
      expect(result.omitted).toEqual(
        foreign.map((path) => ({ path, reason: "not_owned", bytes: 5 })),
      );
      expect(existsSync(join(attemptDir, "produced", other))).toBe(false);
    }
  });

  it("rejects raster paths through a symlinked parent directory", () => {
    const worktree = root("claudexor-art-linked-parent-");
    const attemptDir = root("claudexor-art-linked-parent-attempt-");
    const outside = root("claudexor-art-linked-parent-outside-");
    writeFileSync(join(outside, "private.png"), Buffer.from("outside-private-bytes"));
    symlinkSync(outside, join(worktree, "screens"));

    expect(
      persistCandidateOutputs({
        worktreePath: worktree,
        attemptDir,
        changedPaths: ["screens/private.png"],
      }),
    ).toEqual({
      preserved: [],
      omitted: [{ path: "screens/private.png", reason: "unsafe_path", bytes: null }],
    });
    expect(existsSync(join(attemptDir, "produced"))).toBe(false);
  });

  it("rejects a symlinked claudexor artifact root", async () => {
    const worktree = root("claudexor-art-linked-root-");
    const outside = root("claudexor-art-linked-root-outside-");
    mkdirSync(join(outside, "env_test"));
    writeFileSync(join(outside, "env_test", "private.png"), "outside-private-bytes");
    symlinkSync(outside, join(worktree, ".claudexor-artifacts"));

    const saved = await writeAttempt({
      worktreePath: worktree,
      artifactRelativeDir,
      diff: "",
      record: { attempt_id: "a01" },
    });
    expect(saved.result.produced).toEqual([]);
    expect(existsSync(join(saved.attemptDir, "produced"))).toBe(false);
  });

  it("keeps giant candidate diffs out of the argv prompt without truncation", () => {
    const huge = "diff-line\n".repeat(100_000);
    const packet = buildFileBackedSynthesisInput({
      instructions: "Combine the candidates.",
      findings: ["fix the blocker"],
      candidates: [{ label: "Candidate A", attemptId: "a01", diff: huge }],
    });
    expect(packet.prompt.length).toBeLessThan(500);
    expect(packet.content).toContain(huge);
    expect(packet.content).toContain("fix the blocker");
  });

  it("carries complete directory manifest references into synthesis content", () => {
    const manifest = {
      entries: [
        {
          path: "out.bin",
          before: null,
          after: { kind: "file", sizeBytes: 7, mode: 0o640, sha256: "sha256:" + "1".repeat(64) },
        },
      ],
    };
    const expected = structuredClone(manifest);
    const manifestSha256 = "sha256:" + "2".repeat(64);
    const packet = buildFileBackedSynthesisInput({
      instructions: "Combine files.",
      findings: [],
      candidates: [
        {
          label: "Files A",
          attemptId: "a01",
          diff: "",
          files: {
            manifestPath: "attempts/a01/files/manifest.json",
            manifestSha256,
            artifactRoot: "/tmp/attempt-a01",
            manifest,
          },
        },
      ],
    });
    expect(packet.content).toContain("attempts/a01/files/manifest.json");
    expect(packet.content).toContain("/tmp/attempt-a01");
    expect(packet.content).toContain(manifestSha256);
    expect(JSON.parse(packet.content.slice(packet.content.indexOf("{")))).toEqual(expected);
  });

  it("stages the complete synthesis input and tolerates repeated cleanup", () => {
    const worktree = root("claudexor-synthesis-tree-");
    const path = join(worktree, ".claudexor-synthesis-input.md");
    const cleanup = stageFileBackedContext(worktree, "full evidence");
    expect(readFileSync(path, "utf8")).toBe("full evidence");
    cleanup();
    cleanup();
    expect(existsSync(path)).toBe(false);
  });

  it("restores a pre-existing synthesis sentinel byte- and mode-identically", () => {
    const worktree = root("claudexor-synthesis-sentinel-");
    const path = join(worktree, ".claudexor-synthesis-input.md");
    const sentinel = Buffer.from([0, 1, 2, 0xfe, 0xff]);
    writeFileSync(path, sentinel);
    chmodSync(path, 0o640);
    const cleanup = stageFileBackedContext(worktree, "temporary evidence");
    expect(readFileSync(path, "utf8")).toBe("temporary evidence");
    cleanup();
    expect(readFileSync(path)).toEqual(sentinel);
    expect(statSync(path).mode & 0o777).toBe(0o640);
  });

  it("refuses a pre-existing synthesis symlink instead of writing through it", () => {
    const worktree = root("claudexor-synthesis-symlink-");
    const outside = join(root("claudexor-synthesis-host-"), "host.md");
    writeFileSync(outside, "host sentinel");
    symlinkSync(outside, join(worktree, ".claudexor-synthesis-input.md"));
    expect(() => stageFileBackedContext(worktree, "must not escape")).toThrow(/not a regular file/);
    expect(readFileSync(outside, "utf8")).toBe("host sentinel");
  });

  it("refuses a dangling synthesis symlink without creating its outside target", () => {
    const worktree = root("claudexor-synthesis-dangling-");
    const outside = join(root("claudexor-synthesis-missing-host-"), "missing.md");
    symlinkSync(outside, join(worktree, ".claudexor-synthesis-input.md"));
    expect(() => stageFileBackedContext(worktree, "must not escape")).toThrow(/not a regular file/);
    expect(existsSync(outside)).toBe(false);
  });

  it("preserves raster outputs only and materializes winner-relative links", () => {
    const worktree = join(root("claudexor-output-tree-"), "work");
    const runRoot = root("claudexor-output-run-");
    const attemptDir = join(runRoot, "attempts", "a03");
    mkdirSync(join(worktree, "screenshots"), { recursive: true });
    writeFileSync(join(worktree, "screenshots", "race.png"), Buffer.from([0x89, 0x50, 0x4e]));
    writeFileSync(join(worktree, "game.js"), "source");
    const outside = join(worktree, "..", "outside.png");
    writeFileSync(outside, "must not copy");
    symlinkSync(outside, join(worktree, "screenshots", "host-link.png"));

    const { preserved: paths, omitted } = persistCandidateOutputs({
      worktreePath: worktree,
      attemptDir,
      changedPaths: [
        "screenshots/race.png",
        "screenshots/host-link.png",
        "game.js",
        "../outside.png",
      ],
    });
    expect(paths).toEqual(["screenshots/race.png"]);
    expect(omitted).toEqual([
      { path: "screenshots/host-link.png", reason: "symlink", bytes: null },
      { path: "../outside.png", reason: "unsafe_path", bytes: null },
    ]);
    expect(existsSync(join(attemptDir, "produced", "screenshots", "race.png"))).toBe(true);
    expect(existsSync(join(attemptDir, "produced", "game.js"))).toBe(false);

    const emit = vi.fn();
    const winner = { attemptId: "a03", producedFiles: paths };
    publishWinnerOutputs({ root: runRoot, attemptsDir: join(runRoot, "attempts") }, winner, {
      emit,
    });
    expect(readFileSync(join(runRoot, "screenshots", "race.png"))).toEqual(
      Buffer.from([0x89, 0x50, 0x4e]),
    );
    expect(emit.mock.calls).toEqual([
      ["output.ready", { kind: "artifact", path: "screenshots/race.png" }],
    ]);
    expect(winner).toEqual({ attemptId: "a03", producedFiles: paths });
  });

  it.each([
    ["taken", true],
    ["taken", false],
    ["full", false],
  ] as const)(
    "names the attempt's copy when the run root cannot have one (%s, hard links: %s, #837)",
    (failure, links) => {
      const runRoot = root("claudexor-publish-run-");
      const attemptsDir = join(runRoot, "attempts");
      const path = `${artifactRelativeDir}/browser/report.csv`;
      const saved = join(attemptsDir, "a01", "produced", path);
      for (const file of [saved, join(runRoot, path)])
        mkdirSync(dirname(file), { recursive: true });
      writeFileSync(saved, "a,b\n");
      if (failure === "taken") writeFileSync(join(runRoot, path), "already here");
      Object.assign(disk, { links, full: failure === "full" });
      const winner: Parameters<typeof publishWinnerOutputs>[1] = {
        attemptId: "a01",
        producedFiles: [path],
      };
      const emit = vi.fn();

      publishWinnerOutputs({ root: runRoot, attemptsDir }, winner, { emit });

      expect(emit).not.toHaveBeenCalled();
      expect(winner.producedOmitted).toEqual([
        { path, reason: "copy_failed", bytes: 4, kept_at: saved },
      ]);
      expect(readFileSync(saved, "utf8")).toBe("a,b\n");
      const left = readdirSync(dirname(join(runRoot, path)));
      expect(left).toEqual(failure === "full" ? [] : ["report.csv"]);
      if (failure === "taken")
        expect(readFileSync(join(runRoot, path), "utf8")).toBe("already here");
    },
  );

  it.each(["missing", "a folder", "a link"])(
    "gives no address for an attempt's copy that is %s (#837)",
    (state) => {
      const runRoot = root("claudexor-publish-no-copy-");
      const attemptsDir = join(runRoot, "attempts");
      const saved = join(attemptsDir, "a01", "produced", "report.csv");
      mkdirSync(state === "a folder" ? saved : dirname(saved), { recursive: true });
      const other = join(runRoot, "other.csv");
      writeFileSync(other, "not the attempt's");
      if (state === "a link") symlinkSync(other, saved);
      const winner: Parameters<typeof publishWinnerOutputs>[1] = {
        attemptId: "a01",
        producedFiles: ["report.csv"],
      };
      const emit = vi.fn();

      publishWinnerOutputs({ root: runRoot, attemptsDir }, winner, { emit });

      expect(emit).not.toHaveBeenCalled();
      expect(winner.producedOmitted).toEqual([
        { path: "report.csv", reason: "copy_failed", bytes: null },
      ]);
      expect(existsSync(join(runRoot, "report.csv"))).toBe(false);
    },
  );

  it("preserves a screenshot linked only from the answer", async () => {
    const worktree = root("claudexor-linked-output-tree-");
    mkdirSync(join(worktree, "screenshots"), { recursive: true });
    writeFileSync(join(worktree, "screenshots", "ignored.png"), Buffer.from([0x89, 0x50]));
    const {
      attemptDir,
      record,
      result: { produced },
    } = await writeAttempt({
      worktreePath: worktree,
      artifactRelativeDir: null,
      diff: "diff --git a/game.js b/game.js\n",
      answerText: "Result: ![race](screenshots/ignored.png)",
      record: { attempt_id: "a01" },
    });
    expect(produced).toEqual(["screenshots/ignored.png"]);
    expect(existsSync(join(attemptDir, "produced", "screenshots", "ignored.png"))).toBe(true);
    expect(record?.["produced_files"]).toEqual(["screenshots/ignored.png"]);
  });

  it("copies an owned raster linked from markdown exactly once", async () => {
    const worktree = root("claudexor-linked-owned-tree-");
    const relative = `${artifactRelativeDir}/browser/shot.png`;
    mkdirSync(join(worktree, artifactRelativeDir, "browser"), { recursive: true });
    writeFileSync(join(worktree, relative), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const {
      attemptDir,
      result: { produced },
    } = await writeAttempt({
      worktreePath: worktree,
      artifactRelativeDir,
      diff: "",
      answerText: `![shot](./${relative})`,
      record: { attempt_id: "a01" },
    });

    expect(produced).toEqual([relative]);
    expect(readFileSync(join(attemptDir, "produced", relative))).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
  });

  it.for([
    [`${artifactRelativeDir}/browser/SHOT.png`, `${artifactRelativeDir}/browser/SHOT.png`],
    // A reader of the run knows the Browser's folder by its own name (#837).
    [".Claudexor-Artifacts/env_test/Browser/shot.png", `${artifactRelativeDir}/browser/shot.png`],
  ] as const)(
    "saves an image linked as %s once, as %s, on case-insensitive filesystems",
    async ([alias, saved], context) => {
      const worktree = root("claudexor-case-alias-tree-");
      const relative = `${artifactRelativeDir}/browser/shot.png`;
      mkdirSync(join(worktree, artifactRelativeDir, "browser"), { recursive: true });
      writeFileSync(join(worktree, relative), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // Linux CI commonly uses a case-sensitive filesystem; the production
      // regression is macOS/APFS-specific and is exercised wherever the alias
      // resolves to the owned file.
      if (!existsSync(join(worktree, alias))) context.skip("case-sensitive filesystem");
      const {
        attemptDir,
        result: { produced },
      } = await writeAttempt({
        worktreePath: worktree,
        artifactRelativeDir,
        diff: "",
        answerText: `![shot](${alias})`,
        record: { attempt_id: "a01" },
      });

      expect(produced).toEqual([saved]);
      expect(readFileSync(join(attemptDir, "produced", saved))).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      );
    },
  );

  it("saves an image linked in other letter case again only once an attempt changed it (#837)", (context) => {
    const worktreePath = root("claudexor-case-alias-attempts-");
    const [image, alias] = ["shot.png", "SHOT.png"].map(
      (name) => `${artifactRelativeDir}/browser/${name}`,
    ) as [string, string];
    const write = (text: string) => writeFileSync(join(worktreePath, image), text);
    mkdirSync(dirname(join(worktreePath, image)), { recursive: true });
    write("old");
    if (!existsSync(join(worktreePath, alias))) context.skip("case-sensitive filesystem");
    let last: OwnedFolder["last"];
    const attempt = (change = () => {}) => {
      const attemptDir = root("claudexor-case-alias-attempt-");
      const found = ownedFiles(worktreePath, artifactRelativeDir);
      change();
      const result = persistCandidateOutputs({
        ...{ worktreePath, attemptDir, artifactRelativeDir, changedPaths: [alias] },
        folder: { found, owed: new Set(), last, left: {} },
      });
      expect(result).toEqual({ preserved: [alias], omitted: [] });
      last = { attemptDir, outputs: { producedFiles: result.preserved } };
      return readFileSync(join(attemptDir, "produced", alias), "utf8");
    };
    expect(attempt(() => write("first"))).toBe("first");
    expect(attempt()).toBe("first");
    expect(attempt(() => write("second"))).toBe("second");
  });

  it("enforces one combined byte ceiling across linked and owned rasters", async () => {
    const worktree = root("claudexor-combined-cap-tree-");
    mkdirSync(join(worktree, "linked"), { recursive: true });
    mkdirSync(join(worktree, artifactRelativeDir), { recursive: true });
    const bytes = Buffer.alloc(12 * 1024 * 1024);
    writeFileSync(join(worktree, "linked", "first.png"), bytes);
    writeFileSync(join(worktree, artifactRelativeDir, "second.png"), bytes);
    writeFileSync(join(worktree, artifactRelativeDir, "third.png"), bytes);

    const {
      attemptDir,
      result: { produced, omitted },
    } = await writeAttempt({
      worktreePath: worktree,
      artifactRelativeDir,
      diff: "",
      answerText: "![first](linked/first.png)",
      record: { attempt_id: "a01" },
    });

    expect(produced).toEqual(["linked/first.png", `${artifactRelativeDir}/second.png`]);
    const third = `${artifactRelativeDir}/third.png`;
    expect(omitted).toEqual([{ path: third, reason: "over_total_cap", bytes: bytes.length }]);
    expect(existsSync(join(attemptDir, "produced", artifactRelativeDir, "third.png"))).toBe(false);
  });

  it("keeps the answer without a separate gallery or patch on a refused directory capture", async () => {
    const worktree = root("claudexor-refused-output-tree-");
    mkdirSync(join(worktree, artifactRelativeDir), { recursive: true });
    writeFileSync(join(worktree, "clean.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(
      join(worktree, artifactRelativeDir, "clean.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
    const { attemptDir, result, record } = await writeAttempt({
      worktreePath: worktree,
      artifactRelativeDir,
      diff: "",
      answerText: "![clean](clean.png)",
      persistPatch: false,
      workspaceMedia: false,
      record: { attempt_id: "a01", capture_refusal: { disposition: "manual_cleanup" } },
    });
    expect(result).toEqual({ produced: [], omitted: [] });
    expect(existsSync(join(attemptDir, "produced"))).toBe(false);
    expect(existsSync(join(attemptDir, "patch.diff"))).toBe(false);
    expect(readFileSync(join(attemptDir, "answer.md"), "utf8")).toBe("![clean](clean.png)");
    expect(record).toMatchObject({
      produced_files: [],
      capture_refusal: { disposition: "manual_cleanup" },
    });
    expect(record).not.toHaveProperty("diffstat");
  });

  it("writes the exact diff to patch.diff, credential-shaped lines included (#555)", async () => {
    const worktree = root("claudexor-copy-output-tree-");
    // Assembled at runtime so no secret-shaped literal lives in this file.
    const token = ["sk", "o".repeat(24)].join("-");
    const exact =
      "diff --git a/LEAK.txt b/LEAK.txt\nnew file mode 100644\n--- /dev/null\n+++ b/LEAK.txt\n" +
      `@@ -0,0 +1,2 @@\n+${token}\n+second line\n`;
    const { attemptDir, record } = await writeAttempt({
      worktreePath: worktree,
      artifactRelativeDir: null,
      diff: exact,
      answerText: `answer quoting ${token}`,
      record: { attempt_id: "a01" },
    });
    expect(readFileSync(join(attemptDir, "patch.diff"), "utf8")).toBe(exact);
    expect(readFileSync(join(attemptDir, "answer.md"), "utf8")).toBe(`answer quoting ${token}`);
    expect(record?.["diffstat"]).toEqual({ files: 1, additions: 2, deletions: 0 });
  });

  it("saves a raster whose bytes look credential-shaped like any other image (#555)", async () => {
    const worktree = root("claudexor-mixed-output-tree-");
    const token = ["sk", "m".repeat(24)].join("-");
    writeFileSync(join(worktree, "clean.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const fixture = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]), Buffer.from(token)]);
    writeFileSync(join(worktree, "leak.png"), fixture);
    const {
      attemptDir,
      result: { produced },
    } = await writeAttempt({
      worktreePath: worktree,
      artifactRelativeDir: null,
      diff: "",
      answerText: "![a](clean.png) ![b](leak.png)",
      record: { attempt_id: "a01" },
    });
    expect(produced.sort()).toEqual(["clean.png", "leak.png"]);
    expect(readFileSync(join(attemptDir, "produced", "leak.png")).equals(fixture)).toBe(true);
  });

  it("records a file it did not save with its size and reason, and names it in the summary line", async () => {
    const worktree = root("claudexor-oversized-output-tree-");
    const bytes = 16 * 1024 * 1024 + 1;
    writeFileSync(join(worktree, "big.png"), Buffer.alloc(bytes));
    writeFileSync(join(worktree, "small.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const { result, record } = await writeAttempt({
      worktreePath: worktree,
      artifactRelativeDir: null,
      diff: "",
      answerText: "![big](big.png) ![small](small.png) ![gone](missing.png)",
      record: { attempt_id: "a01" },
    });
    const omission = { path: "big.png", reason: "over_file_cap", bytes } as const;
    expect(result).toEqual({ produced: ["small.png"], omitted: [omission] });
    expect(record?.["produced_files"]).toEqual(["small.png"]);
    // A link to a file that does not exist names nothing the run produced.
    expect(record?.["produced_omitted"]).toEqual([omission]);
    expect(producedOmissionSummaryLine(result.omitted, "a01")).toBe(
      "- Files not saved: 1 (big.png: over the 16 MiB per-file cap, 16777217 bytes)",
    );
    expect(producedOmissionSummaryLine([], "a01")).toBeNull();
    // Past five, the line leads to the record that lists them all: the run's result, or the
    // attempt's folder in a run that wrote none.
    const seven = Array.from({ length: 7 }, () => omission);
    const runDir = root("claudexor-omission-run-");
    const line = () => producedOmissionSummaryLine(seven, "a01", runDir);
    expect(line()).toMatch(
      /^- Files not saved: 7 \((?:big\.png: [^;]+; ){5}\+2 more: see attempts\/a01\)$/,
    );
    mkdirSync(join(runDir, "final"));
    writeFileSync(join(runDir, "final/work_product.yaml"), "");
    expect(line()).toMatch(/; \+2 more: see final\/work_product\.yaml\)$/);
    // A run that delivers no attempt says it for each one that left files out, and for its
    // failed continuation.
    const one = { producedOmitted: result.omitted };
    const lines = unsavedOutputLines([
      { attemptId: "a01", ...one },
      { attemptId: "a02", failedContinuation: { attemptId: "a02c", ...one } },
      { attemptId: "a03", producedOmitted: seven },
    ]).split("\n");
    expect(lines.map((text) => text.split(" (")[0])).toEqual([
      "",
      "- Files not saved by a01: 1",
      "- Files not saved by a02c: 1",
      "- Files not saved by a03: 7",
    ]);
    expect(lines[3]).toMatch(/; \+2 more: see attempts\/a03\)$/);
    expect(unsavedOutputLines([{ attemptId: "a01", producedOmitted: [] }, {}])).toBe("");
  });
});
