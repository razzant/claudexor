import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TaskContract } from "@claudexor/schema";
import { discoverAgentsFiles, loadAgentsInstructions } from "./agents.js";
import { buildScopeAtlas, contextSymlinkDenyReason } from "./atlas.js";
import { assertMandatoryContext, buildContextPack } from "./contextpack.js";
import {
  FROZEN_REVIEW_EVIDENCE_FILES,
  preflightEvidence,
  validatePacketManifest,
  verifySealedEvidencePacket,
  writeEvidencePacket,
} from "./evidence.js";

// W-h: reap every temp dir this suite creates so the gate stops leaking tmpdirs.
const __reapDirs: string[] = [];
function reapMk(...args: Parameters<typeof mkdtempSync>): string {
  const dir = mkdtempSync(...args);
  __reapDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of __reapDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function tmp(): string {
  return reapMk(join(tmpdir(), "claudexor-ctx-"));
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function writeSealedPacket(
  dir: string,
  input: {
    baseSha: string;
    candidateSha: string;
    candidateTree: string;
    diff?: string;
  },
): string {
  mkdirSync(dir, { recursive: true });
  for (const file of FROZEN_REVIEW_EVIDENCE_FILES) {
    let content = `${file}\n`;
    if (file === "FREEZE.json") content = `${JSON.stringify(input)}\n`;
    if (file === "DIFF.patch") content = input.diff ?? "diff --git a/a b/a\n";
    if (file.endsWith(".json") && file !== "FREEZE.json") content = "{}\n";
    writeFileSync(join(dir, file), content);
  }
  const manifest = FROZEN_REVIEW_EVIDENCE_FILES.map((file) => {
    const bytes = readFileSync(join(dir, file));
    return `${digest(bytes)}  ${file}`;
  }).join("\n");
  writeFileSync(join(dir, "MANIFEST.sha256"), `${manifest}\n`);
  return digest(`${manifest}\n`);
}

describe("ScopeAtlas", () => {
  it("classifies every path and omits over budget (no silent truncation)", async () => {
    const repo = tmp();
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n".repeat(5));
    writeFileSync(join(repo, "src", "b.ts"), "export const b = 2;\n".repeat(5));
    writeFileSync(join(repo, ".env"), "SECRET=1\n");
    writeFileSync(join(repo, "logo.png"), "binarybytes");
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lock\n");

    const res = await buildScopeAtlas(repo, { tokenLimit: 5 });
    expect(res.atlas).toHaveLength(5);
    expect(Object.fromEntries(res.atlas.map((entry) => [entry.path, entry]))).toMatchObject({
      ".env": { disposition: "full" },
      "logo.png": { disposition: "binary" },
      "pnpm-lock.yaml": { disposition: "manifest_only" },
      "src/a.ts": { disposition: "omitted", reason: "token_budget" },
      "src/b.ts": { disposition: "omitted", reason: "token_budget" },
    });
    expect(res.omitted).toEqual([
      { path: "src/a.ts", reason: "token budget exceeded", replacement: "index" },
      { path: "src/b.ts", reason: "token budget exceeded", replacement: "index" },
    ]);
  });

  it("maps credential-named and credential-shaped project files like any other (INV-146)", async () => {
    const repo = tmp();
    mkdirSync(join(repo, ".ssh"), { recursive: true });
    mkdirSync(join(repo, ".grok", "sessions"), { recursive: true });
    writeFileSync(join(repo, ".env"), "SECRET=1\n");
    writeFileSync(join(repo, ".env.example"), "SECRET=\n");
    writeFileSync(join(repo, ".ssh", "id_ed25519"), "not-real-private-key\n");
    writeFileSync(join(repo, ".grok", "auth.json"), '{"session":"opaque-placeholder"}\n');
    const jwt = `eyJ${"a".repeat(20)}.${"b".repeat(20)}.${"c".repeat(20)}`;
    writeFileSync(join(repo, "notes.txt"), `embedded ${jwt}\n`);

    const res = await buildScopeAtlas(repo, {
      mandatory: [".env", "notes.txt"],
      tokenLimit: 100_000,
    });
    const byPath = Object.fromEntries(res.atlas.map((entry) => [entry.path, entry.disposition]));
    for (const path of [".env", ".env.example", ".ssh/id_ed25519", ".grok/auth.json", "notes.txt"])
      expect(byPath[path], path).toBe("full");
    expect(res.missingMandatory).toEqual([]);
    expect(Object.values(byPath)).not.toContain("sensitive");
  });
});

describe("AGENTS.md discovery", () => {
  it("loads nested files root-first so the closest wins", () => {
    const repo = tmp();
    mkdirSync(join(repo, "pkg"));
    writeFileSync(join(repo, "AGENTS.md"), "ROOT RULES");
    writeFileSync(join(repo, "pkg", "AGENTS.md"), "PKG RULES");
    const docs = discoverAgentsFiles(repo, join(repo, "pkg"));
    expect(docs.map((d) => d.content)).toEqual(["ROOT RULES", "PKG RULES"]);
    const { text } = loadAgentsInstructions(repo, join(repo, "pkg"));
    expect(text).toContain("ROOT RULES");
    expect(text).toContain("PKG RULES");
    expect(text.indexOf("ROOT RULES")).toBeLessThan(text.indexOf("PKG RULES"));
  });
});

describe("ContextPack", () => {
  it("produces a hashable pack accounting for files", async () => {
    const repo = tmp();
    writeFileSync(join(repo, "x.ts"), "export const x = 1;\n");
    const contract = TaskContract.parse({
      schema_version: 2,
      task_id: "t",
      created_at: "2026-01-01T00:00:00Z",
      repo: { root: repo, base_ref: "HEAD" },
      mode: { kind: "agent" },
      user_intent: { raw: "x" },
    });
    const build = () => buildContextPack(repo, contract, { tokenLimit: 100_000 });
    const pack = await build();
    const file = { path: "x.ts", hash: `sha256:${digest("export const x = 1;\n")}` };
    expect(pack.files.included).toEqual([file]);
    expect(pack.atlas).toMatchObject([{ ...file, disposition: "full" }]);
    expect(pack.hash).toMatch(/^sha256:/);
    expect((await build()).hash).toBe(pack.hash);
    writeFileSync(join(repo, "x.ts"), "export const x = 2;\n");
    expect((await build()).hash).not.toBe(pack.hash);
  });

  it("reports what the pack actually observed for an explicit mandatory path", async () => {
    const repo = tmp();
    writeFileSync(join(repo, "unlisted.md"), "contents must stay private");
    const contract = TaskContract.parse({
      schema_version: 2,
      task_id: "t",
      created_at: "2026-01-01T00:00:00Z",
      repo: { root: repo, base_ref: "HEAD" },
      mode: { kind: "plan" },
      user_intent: { raw: "x" },
    });
    const opts = { files: ["removed.md"], mandatory: ["removed.md", "unlisted.md"] };
    await expect(buildContextPack(repo, contract, opts)).rejects.toMatchObject({
      code: "mandatory_context_unavailable",
      status: 409,
      retryable: false,
      context: {
        executionRoot: repo,
        unavailableFiles: [
          { path: "removed.md", reason: "ENOENT" },
          { path: "unlisted.md", reason: "not present in the context inventory" },
        ],
      },
    });
    await expect(
      buildContextPack(repo, contract, { ...opts, failOnMissingMandatory: false }),
    ).resolves.toMatchObject({ files: { mandatory: [] } });
  });

  it("uses public repo docs, not local AGENTS.md, as default mandatory context", async () => {
    const repo = tmp();
    mkdirSync(join(repo, "docs"));
    writeFileSync(join(repo, "README.md"), "# test\n");
    writeFileSync(join(repo, "docs", "ARCHITECTURE.md"), "# arch\n");
    writeFileSync(join(repo, "AGENTS.md"), "# local only\n");
    const contract = TaskContract.parse({
      schema_version: 2,
      task_id: "t",
      created_at: "2026-01-01T00:00:00Z",
      repo: { root: repo, base_ref: "HEAD" },
      mode: { kind: "agent" },
      user_intent: { raw: "x" },
    });
    const pack = await buildContextPack(repo, contract, { tokenLimit: 100_000 });
    const mandatoryPaths = pack.files.mandatory.map((f) => f.path);
    expect(mandatoryPaths).toHaveLength(2);
    expect(mandatoryPaths).toEqual(expect.arrayContaining(["README.md", "docs/ARCHITECTURE.md"]));
    expect(mandatoryPaths).not.toContain("AGENTS.md");
    expect(pack.instructions.some((p) => p.endsWith("AGENTS.md"))).toBe(true);
  });
});

describe("assertMandatoryContext (uniform preflight)", () => {
  it("allows an empty mandatory list and an explicitly required file that exists", () => {
    const repo = tmp();
    expect(() => assertMandatoryContext(repo, [])).not.toThrow();
    writeFileSync(join(repo, "README.md"), "# r\n");
    expect(() => assertMandatoryContext(repo, ["README.md"])).not.toThrow();
  });

  it("checks the selected canonical root for ordinary files before admitting their contents", () => {
    const repo = realpathSync(tmp());
    const selected = join(repo, "selected");
    mkdirSync(selected);
    writeFileSync(join(selected, "menu.md"), "Lunch\n");
    expect(contextSymlinkDenyReason(repo, repo, "selected/menu.md")).toBeNull();
    for (const name of ["selected/menu.md", "selected/missing.md"]) {
      expect(contextSymlinkDenyReason(repo, join(repo, "other"), name)).toBe(
        "path resolves outside the allowed root",
      );
    }
  });

  it("names each unavailable file and its observed cause in an ordinary directory", () => {
    const repo = tmp();
    writeFileSync(join(repo, "present.md"), "private fixture contents");
    mkdirSync(join(repo, "directory"));
    expect(() =>
      assertMandatoryContext(repo, ["present.md", "missing.md", "present.md/child", "directory"]),
    ).toThrowError(
      expect.objectContaining({
        code: "mandatory_context_unavailable",
        status: 409,
        retryable: false,
        turnRetryable: true,
        message: expect.not.stringContaining("private fixture contents"),
        context: {
          executionRoot: repo,
          unavailableFiles: [
            { path: "missing.md", reason: "ENOENT" },
            {
              path: "present.md/child",
              reason:
                process.platform === "win32"
                  ? expect.stringMatching(/^(ENOTDIR|ENOENT)$/)
                  : "ENOTDIR",
            },
            { path: "directory", reason: "EISDIR" },
          ],
        },
      }),
    );
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "retains EACCES from reading an existing mandatory file",
    () => {
      const repo = tmp();
      writeFileSync(join(repo, "private.md"), "private fixture contents", { mode: 0 });
      expect(() => assertMandatoryContext(repo, ["private.md"])).toThrow(
        expect.objectContaining({
          context: {
            executionRoot: repo,
            unavailableFiles: [{ path: "private.md", reason: "EACCES" }],
          },
        }),
      );
    },
  );

  it("rejects traversal and absolute paths, including an absolute path inside the repo", () => {
    const repo = tmp();
    expect(() => assertMandatoryContext(repo, ["../escape.md"])).toThrow(/escapes the repo/);
    expect(() => assertMandatoryContext(repo, [join(repo, "inside.md")])).toThrow(/absolute paths/);
  });

  it("admits credential-shaped mandatory context and still refuses an escaping symlink", () => {
    const repo = tmp();
    const outside = tmp();
    writeFileSync(join(repo, ".env"), "SECRET=1\n");
    const jwt = `eyJ${"a".repeat(20)}.${"b".repeat(20)}.${"c".repeat(20)}`;
    writeFileSync(join(repo, "notes.txt"), jwt);
    writeFileSync(join(outside, "outside.txt"), "outside\n");
    symlinkSync(join(outside, "outside.txt"), join(repo, "link.txt"));
    symlinkSync("notes.txt", join(repo, "inside.txt"));
    symlinkSync("absent.txt", join(repo, "dangling.txt"));

    expect(() => assertMandatoryContext(repo, [".env"])).not.toThrow();
    expect(() => assertMandatoryContext(repo, ["notes.txt"])).not.toThrow();
    expect(() => assertMandatoryContext(repo, ["inside.txt"])).not.toThrow();
    expect(() =>
      assertMandatoryContext(repo, ["link.txt", "dangling.txt", "../outside.txt"]),
    ).toThrow(
      expect.objectContaining({
        code: "mandatory_context_unavailable",
        context: {
          executionRoot: repo,
          unavailableFiles: [
            { path: "link.txt", reason: "symlink target is unavailable within the allowed root" },
            {
              path: "dangling.txt",
              reason: "symlink target is unavailable within the allowed root",
            },
            { path: "../outside.txt", reason: "path escapes the repo" },
          ],
        },
      }),
    );
  });
});

describe("evidence packet", () => {
  it.each([
    ["ordinary", undefined],
    [
      "credential-shaped",
      `diff --git a/t.ts b/t.ts\n+expect(auth).toBe("Bearer ${"f".repeat(32)}");\n`,
    ],
  ] as const)("returns the exact %s sealed diff and rejects tampering (INV-146)", (_kind, diff) => {
    const dir = join(tmp(), "packet");
    const baseSha = "a".repeat(40);
    const candidateSha = "b".repeat(40);
    const candidateTree = "c".repeat(40);
    const ids = { baseSha, candidateSha, candidateTree };
    const manifestSha256 = writeSealedPacket(dir, diff ? { ...ids, diff } : ids);
    expect(
      verifySealedEvidencePacket({
        evidenceDir: dir,
        ...ids,
        expectedManifestSha256: manifestSha256,
      }),
    ).toMatchObject({
      ...ids,
      manifestSha256,
      diff: diff ?? "diff --git a/a b/a\n",
    });
    writeFileSync(join(dir, "TESTS.txt"), "tampered\n");
    expect(() =>
      verifySealedEvidencePacket({ evidenceDir: dir, candidateSha, candidateTree }),
    ).toThrow(/manifest digest mismatch: TESTS\.txt/);
  });

  it("rejects a sealed release-review packet missing any process-law authority", () => {
    const baseSha = "a".repeat(40);
    const candidateSha = "b".repeat(40);
    const candidateTree = "c".repeat(40);
    for (const missing of ["DECISION_REGISTRY.md", "DECLINED_FINDINGS.md", "BLOCKER_FILTER.md"]) {
      const dir = join(tmp(), `packet-missing-${missing.toLowerCase()}`);
      writeSealedPacket(dir, { baseSha, candidateSha, candidateTree });
      rmSync(join(dir, missing));
      const remaining = FROZEN_REVIEW_EVIDENCE_FILES.filter((file) => file !== missing);
      const manifest = remaining
        .map((file) => `${digest(readFileSync(join(dir, file)))}  ${file}`)
        .join("\n");
      writeFileSync(join(dir, "MANIFEST.sha256"), `${manifest}\n`);
      expect(() =>
        verifySealedEvidencePacket({ evidenceDir: dir, candidateSha, candidateTree }),
      ).toThrow(new RegExp(`sealed packet is missing: ${missing.replace(".", "\\.")}`));
    }
  });

  it("rejects digest-valid packet text with invalid UTF-8", () => {
    const dir = join(tmp(), "packet-invalid-utf8");
    const baseSha = "a".repeat(40);
    const candidateSha = "b".repeat(40);
    const candidateTree = "c".repeat(40);
    writeSealedPacket(dir, { baseSha, candidateSha, candidateTree });
    writeFileSync(join(dir, "TESTS.txt"), Buffer.from([0x74, 0x65, 0x73, 0x74, 0xff]));
    const manifest = FROZEN_REVIEW_EVIDENCE_FILES.map(
      (file) => `${digest(readFileSync(join(dir, file)))}  ${file}`,
    ).join("\n");
    writeFileSync(join(dir, "MANIFEST.sha256"), `${manifest}\n`);

    expect(() =>
      verifySealedEvidencePacket({ evidenceDir: dir, candidateSha, candidateTree }),
    ).toThrow(/sealed packet file TESTS\.txt is not valid UTF-8/);
  });

  it("fails closed on manifest identity, unsealed files, traversal, and stale FREEZE", () => {
    const baseSha = "a".repeat(40);
    const candidateSha = "b".repeat(40);
    const candidateTree = "c".repeat(40);
    const dir = join(tmp(), "packet");
    writeSealedPacket(dir, { baseSha, candidateSha, candidateTree });

    expect(() =>
      verifySealedEvidencePacket({
        evidenceDir: dir,
        candidateSha,
        candidateTree,
        expectedManifestSha256: "d".repeat(64),
      }),
    ).toThrow(/manifest identity mismatch/);

    writeFileSync(join(dir, "EXTRA.md"), "not sealed\n");
    expect(() =>
      verifySealedEvidencePacket({ evidenceDir: dir, candidateSha, candidateTree }),
    ).toThrow(/unsealed packet file: EXTRA\.md/);

    const hash = "e".repeat(64);
    expect(validatePacketManifest(`${hash}  ..\/escape\n`, [])).toMatchObject({ ok: false });
    const badPath = validatePacketManifest(`${hash}  ../escape\n`, [
      { path: "../escape", sha256: hash },
    ]);
    expect(badPath.ok).toBe(false);
    expect(badPath.reasons).toContain("invalid manifest path '../escape'");

    const stale = join(tmp(), "stale-packet");
    writeSealedPacket(stale, {
      baseSha,
      candidateSha: "f".repeat(40),
      candidateTree,
    });
    expect(() =>
      verifySealedEvidencePacket({ evidenceDir: stale, candidateSha, candidateTree }),
    ).toThrow(/candidate SHA does not match/);

    const invalidBase = join(tmp(), "invalid-base-packet");
    writeSealedPacket(invalidBase, { baseSha: "short", candidateSha, candidateTree });
    expect(() =>
      verifySealedEvidencePacket({ evidenceDir: invalidBase, candidateSha, candidateTree }),
    ).toThrow(/FREEZE\.json base SHA must be exactly 40/);
  });

  it("requires the generated diff summary for a complete packet", () => {
    const dir = join(tmp(), ".adversarial-review");
    writeEvidencePacket(dir, { userIntent: "do X", diff: "diff --git a b\n" });
    expect(preflightEvidence(dir).ok).toBe(true);
    expect(readFileSync(join(dir, "DIFF_SUMMARY.md"), "utf8")).toContain("Digest: sha256:");
    rmSync(join(dir, "DIFF_SUMMARY.md"));
    const pf = preflightEvidence(dir);
    expect(pf.ok).toBe(false);
    expect(pf.missing).toContain("DIFF_SUMMARY.md");
  });

  it("preflight fails closed when a mandatory file is missing", () => {
    const dir = join(tmp(), "empty-review");
    const pf = preflightEvidence(dir);
    expect(pf.ok).toBe(false);
    expect(pf.missing).toContain("USER_INTENT.md");
  });

  it("persists credential-shaped diff, prose and path evidence exactly (INV-146)", () => {
    const dir = join(tmp(), ".adversarial-review");
    const fakeKey = "sk-" + "abcdefghijklmnopqrstuvwxyz";
    const diff = `diff --git a/.env b/.env\n@@ -1 +1 @@\n-OLD=1\n+OPENAI_API_KEY=${fakeKey}\n`;
    const paths = [" leading.md", "line\nbreak.md", "#literal.md", "café.md", `docs/${fakeKey}.md`];
    writeEvidencePacket(dir, {
      userIntent: `Use ${fakeKey} in the repro`,
      forbiddenFindings: `Do not ignore ${fakeKey}`,
      planAccepted: `## Plan\nCheck ${fakeKey}`,
      diff,
      tests: `TOKEN=${fakeKey} pnpm test`,
      decidedTradeoffs: `Accepted ${fakeKey}`,
      runtime: `stdout ${fakeKey}`,
      filesToReadWhole: paths,
    });
    expect(readFileSync(join(dir, "DIFF.patch"), "utf8")).toBe(diff);
    expect(readFileSync(join(dir, "DIFF_SHA256.txt"), "utf8")).toBe(`sha256:${digest(diff)}\n`);
    for (const [file, body] of [
      ["USER_INTENT.md", `Use ${fakeKey} in the repro`],
      ["FORBIDDEN_FINDINGS.md", `Do not ignore ${fakeKey}`],
      ["PLAN_ACCEPTED.md", `## Plan\nCheck ${fakeKey}`],
      ["TESTS.txt", `TOKEN=${fakeKey} pnpm test`],
      ["DECIDED_TRADEOFFS.md", `Accepted ${fakeKey}`],
      ["RUNTIME.md", `stdout ${fakeKey}`],
    ] as const)
      expect(readFileSync(join(dir, file), "utf8"), file).toBe(body + "\n");
    expect(JSON.parse(readFileSync(join(dir, "FILES_TO_READ_WHOLE.txt"), "utf8"))).toEqual(paths);
  });

  it("reports UTF-8 patch bytes and lines in the diff summary", () => {
    const dir = join(tmp(), ".adversarial-review");
    const diff = `diff --git a/config.example b/config.example\n@@ -1 +1 @@\n-OLD=1\n+TOKEN=example-valüe\n`;
    writeEvidencePacket(dir, { userIntent: "do X", diff });

    const summary = readFileSync(join(dir, "DIFF_SUMMARY.md"), "utf8");
    expect(summary.split("\n")).toContain("- Patch bytes: 86");
    expect(summary.split("\n")).toContain("- Patch lines: 5");
    expect(summary).toContain("config.example -> config.example");
  });

  it("summarizes git diff headers with spaces and b substrings in paths", () => {
    const dir = join(tmp(), ".adversarial-review");
    writeEvidencePacket(dir, {
      userIntent: "do X",
      diff: [
        'diff --git "a/src/a b/file name.ts" "b/src/a b/file name.ts"',
        "diff --git a/src/bright.ts b/src/bright.ts",
        "",
      ].join("\n"),
    });
    const summary = readFileSync(join(dir, "DIFF_SUMMARY.md"), "utf8");
    expect(summary).toContain("src/a b/file name.ts -> src/a b/file name.ts");
    expect(summary).toContain("src/bright.ts -> src/bright.ts");
  });
});

describe("atlas walker symlink safety", () => {
  it("survives a self-referencing symlink cycle and skips directory symlinks", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-atlas-cycle-"));
    writeFileSync(join(dir, "real.txt"), "content\n");
    // `ln -s . loop` — the classic stack-overflow cycle.
    symlinkSync(".", join(dir, "loop"));
    // A dir symlink pointing OUTSIDE the tree must not be walked either.
    const outside = reapMk(join(tmpdir(), "claudexor-atlas-outside-"));
    writeFileSync(join(outside, "secret.txt"), "outside\n");
    symlinkSync(outside, join(dir, "escape"));
    const atlas = await buildScopeAtlas(dir);
    const paths = atlas.atlas.map((e) => e.path);
    expect(paths).toContain("real.txt");
    expect(paths.some((p) => p.includes("secret.txt"))).toBe(false);
    expect(paths.some((p) => p.startsWith("loop/"))).toBe(false);
  });
});

describe("atlas symlink containment (R33 gate finding)", () => {
  it("a TRACKED symlink pointing outside the tree is excluded, never read into the pack", async () => {
    const outside = reapMk(join(tmpdir(), "cx-outside-"));
    writeFileSync(join(outside, "host-secret.txt"), "HOST SECRET CONTENT\n");
    const repo = reapMk(join(tmpdir(), "cx-symlink-"));
    const g = (args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    g(["init", "-q"]);
    writeFileSync(join(repo, "real.txt"), "in-tree content\n");
    writeFileSync(join(repo, ".env"), "SECRET=1\n");
    symlinkSync(join(outside, "host-secret.txt"), join(repo, "leak.txt"));
    symlinkSync(join(repo, "real.txt"), join(repo, "alias.txt")); // in-tree symlink: fine
    symlinkSync(".env", join(repo, "env-alias"));
    g(["add", "-A"]);
    g(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "with symlinks"]);
    const res = await buildScopeAtlas(repo);
    const leak = res.atlas.find((e) => e.path === "leak.txt");
    expect(leak?.disposition).toBe("excluded");
    expect(leak?.reason).toBe("symlink target is unavailable within the allowed root");
    // The out-of-tree content never lands anywhere in the atlas result.
    expect(JSON.stringify(res).includes("HOST SECRET CONTENT")).toBe(false);
    for (const [path, content] of [
      ["alias.txt", "in-tree content\n"],
      [".env", "SECRET=1\n"],
      ["env-alias", "SECRET=1\n"],
    ] as const) {
      const hash = `sha256:${digest(content)}`;
      expect(res.atlas).toContainEqual(
        expect.objectContaining({ path, hash, disposition: "full" }),
      );
      expect(res.included).toContainEqual({ path, hash });
    }
  });
});

describe("atlas fallback-walker symlink containment", () => {
  it("a NON-git tree with an out-of-tree symlink never maps it; in-tree symlinks map", async () => {
    const outside = reapMk(join(tmpdir(), "cx-w-outside-"));
    writeFileSync(join(outside, "secret.txt"), "WALKER SECRET\n");
    const root = reapMk(join(tmpdir(), "cx-w-root-")); // NOT a git repo -> fallback walker
    writeFileSync(join(root, "real.txt"), "content\n");
    symlinkSync(join(outside, "secret.txt"), join(root, "leak.txt"));
    symlinkSync(join(root, "real.txt"), join(root, "alias.txt"));
    const res = await buildScopeAtlas(root);
    const paths = res.atlas.map((e) => e.path);
    expect(paths).not.toContain("leak.txt"); // walker never surfaced it
    const file = { path: "alias.txt", hash: `sha256:${digest("content\n")}` };
    expect(res.atlas).toContainEqual(expect.objectContaining({ ...file, disposition: "full" }));
    expect(res.included).toContainEqual(file);
    expect(JSON.stringify(res).includes("WALKER SECRET")).toBe(false);
  });
});
