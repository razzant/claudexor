import {
  existsSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import {
  buildFileBackedSynthesisInput,
  producedOmissionSummaryLine,
  collectArtifactDirMedia,
  materializeWinnerOutputs,
  persistCandidateOutputs,
  stageFileBackedContext,
  writeCandidateAttemptArtifacts,
} from "./candidateOutputs.js";

const roots: string[] = [];
const artifactRelativeDir = ".claudexor-artifacts/env_test";
const root = (prefix: string) => {
  const value = mkdtempSync(join(tmpdir(), prefix));
  roots.push(value);
  return value;
};

afterEach(() => {
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

async function writeAttempt(
  input: Omit<Parameters<typeof writeCandidateAttemptArtifacts>[0], "store" | "attemptDir">,
) {
  const store = new ArtifactStore(input.worktreePath, {
    claudexorDir: root("claudexor-output-store-"),
  });
  const attemptDir = join(store.createRun("run-1").attemptsDir, "a01");
  const result = await writeCandidateAttemptArtifacts({ ...input, store, attemptDir });
  const record = store.readYaml<Record<string, unknown>>(join(attemptDir, "attempt.yaml"));
  return { attemptDir, result, record };
}

describe("candidate produced-output persistence", () => {
  it("collects only eligible rasters from the owned artifact directory (F4)", async () => {
    const worktree = root("claudexor-art-wt-");
    const input = { worktreePath: worktree, artifactRelativeDir };
    const write = () => writeAttempt({ ...input, diff: "", record: { attempt_id: "a01" } });
    expect(collectArtifactDirMedia({ ...input, attemptDir: root("claudexor-empty-") })).toEqual([]);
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
    // A non-media file is left out (only declared raster media is collected).
    writeFileSync(join(worktree, artifactRelativeDir, "notes.txt"), "not media");

    const large = `${artifactRelativeDir}/large.png`;
    const bytes = 16 * 1024 * 1024 + 1;
    writeFileSync(join(worktree, large), Buffer.alloc(bytes));

    const legacy = root("claudexor-art-attempt-");
    expect(collectArtifactDirMedia({ ...input, attemptDir: legacy })).toEqual([relative]);
    const { attemptDir, result, record } = await write();
    const omitted = [{ path: large, reason: "over_file_cap", bytes }];
    expect(result).toEqual({ produced: [relative], omitted });
    expect(record).toMatchObject({ produced_files: [relative], produced_omitted: omitted });
    for (const dir of [legacy, attemptDir]) {
      const produced = join(dir, "produced");
      expect(readFileSync(join(produced, relative))).toEqual(shot);
      for (const name of ["evil.png", "notes.txt", "large.png"])
        expect(existsSync(join(produced, artifactRelativeDir, name)), name).toBe(false);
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
    const attemptDir = root("claudexor-art-linked-root-attempt-");
    const outside = root("claudexor-art-linked-root-outside-");
    mkdirSync(join(outside, "env_test"));
    writeFileSync(join(outside, "env_test", "private.png"), "outside-private-bytes");
    symlinkSync(outside, join(worktree, ".claudexor-artifacts"));

    expect(
      collectArtifactDirMedia({ worktreePath: worktree, attemptDir, artifactRelativeDir }),
    ).toEqual([]);
    expect(existsSync(join(attemptDir, "produced"))).toBe(false);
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

    materializeWinnerOutputs({ attemptDir, runRoot, paths });
    expect(readFileSync(join(runRoot, "screenshots", "race.png"))).toEqual(
      Buffer.from([0x89, 0x50, 0x4e]),
    );
  });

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

  it("deduplicates a markdown case alias before writing on case-insensitive filesystems", async (context) => {
    const worktree = root("claudexor-case-alias-tree-");
    const relative = `${artifactRelativeDir}/browser/shot.png`;
    const alias = `${artifactRelativeDir}/browser/SHOT.png`;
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

    expect(produced).toEqual([alias]);
    expect(readFileSync(join(attemptDir, "produced", alias))).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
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
      result: { produced },
    } = await writeAttempt({
      worktreePath: worktree,
      artifactRelativeDir,
      diff: "",
      answerText: "![first](linked/first.png)",
      record: { attempt_id: "a01" },
    });

    expect(produced).toEqual(["linked/first.png", `${artifactRelativeDir}/second.png`]);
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
      persistProducedMedia: false,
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

  it("records an image it did not save with its size and reason, and names it in the summary line", async () => {
    const worktree = root("claudexor-oversized-output-tree-");
    writeFileSync(join(worktree, "big.png"), Buffer.alloc(16 * 1024 * 1024 + 1));
    writeFileSync(join(worktree, "small.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const { result, record } = await writeAttempt({
      worktreePath: worktree,
      artifactRelativeDir: null,
      diff: "",
      answerText: "![big](big.png) ![small](small.png) ![gone](missing.png)",
      record: { attempt_id: "a01" },
    });
    const omission = { path: "big.png", reason: "over_file_cap", bytes: 16 * 1024 * 1024 + 1 };
    expect(result).toEqual({ produced: ["small.png"], omitted: [omission] });
    expect(record?.["produced_files"]).toEqual(["small.png"]);
    // A link to a file that does not exist names nothing the run produced.
    expect(record?.["produced_omitted"]).toEqual([omission]);
    expect(producedOmissionSummaryLine(result.omitted)).toBe(
      "- Images not saved: 1 (big.png: over the 16 MiB per-image cap, 16777217 bytes)",
    );
    expect(producedOmissionSummaryLine([])).toBeNull();
  });
});
