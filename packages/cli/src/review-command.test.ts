import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { updateGlobalConfig } from "@claudexor/config";
import { FROZEN_REVIEW_EVIDENCE_FILES } from "../../context/src/evidence.js";
import type { HarnessAdapter } from "@claudexor/core";
import { daemonDir, globalGeneration, setGlobalGenerationInTx } from "@claudexor/daemon";
import { AccountRules, Orchestrator, selectFromAccountPool } from "@claudexor/orchestrator";
import {
  ConformanceReport,
  GlobalConfig,
  HarnessManifest,
  observedResourceFacet,
} from "@claudexor/schema";
import { insertPartitionInTx } from "../../daemon/src/store/partitions.js";
import { appendEvent } from "../../daemon/src/store/retention.js";
import { ensureSchema } from "../../daemon/src/store/schema.js";
import { parseClaudeOauthUsage } from "./claude-oauth-codec.js";
import { reviewQuota } from "./review-command.js";
import { committed, git, ownedDir, removeOwnedDirs } from "./test-support/raw-api-loopback.js";

const database = () => join(daemonDir(), "engine.sqlite");

function append(...events: [string, object][]) {
  mkdirSync(daemonDir(), { recursive: true });
  const db = new DatabaseSync(database());
  try {
    ensureSchema(db);
    db.exec("BEGIN IMMEDIATE");
    const tx = {
      prepare: db.prepare.bind(db),
      inTransaction: db.isTransaction,
      now: () => new Date(),
    };
    if (!globalGeneration(db)) {
      const { pid } = insertPartitionInTx(tx, {
        name: "global",
        epoch: "fixture",
        createdAt: tx.now().toISOString(),
      });
      setGlobalGenerationInTx(tx, pid);
    }
    const { pid } = globalGeneration(db)!;
    for (const [type, payload] of events) appendEvent(tx, pid, { type, payload });
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function extraUsage() {
  const spending = observedResourceFacet(
    [
      {
        id: "extra_usage",
        label: "Extra usage",
        enabled: true,
        used: null,
        limit: null,
        unit: "credits",
        currency: null,
        decimal_places: null,
        resets_at: null,
        reason: null,
      },
    ],
    "claude_oauth_usage",
    new Date(),
  );
  append([
    "quota.resources.observed",
    { version: 1, observation: { target: { harness: "claude", profile_id: "d" }, spending } },
  ]);
}

beforeEach(() => {
  vi.stubEnv("CLAUDEXOR_CONFIG_DIR", ownedDir("cx-review-config-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeOwnedDirs();
}, 0);

const profile = (harness_id: string, id: string) => ({
  profile_id: id,
  display_name: id,
  harness_id,
  credential_kind: "config_dir_login",
  isolation_locator: join(daemonDir(), id),
});

it("standalone review keeps manual, shared and paid-extra holds from retained facts", async () => {
  const config = GlobalConfig.parse({
    credential_profiles: ["a", "b", "c", "d", "e"].map((id) =>
      profile(id < "d" ? "codex" : "claude", id),
    ),
    harnesses: {
      codex: { profile_policy: { accounts: { a: { role: "manual" } } } },
      claude: { profile_policy: { skip_extra_usage: true } },
    },
  });
  updateGlobalConfig(() => config);
  const choose = await reviewPicker(config);
  expect(choose("codex")).toBe("b"); // no journal yet
  const observed_at = new Date().toISOString();
  const report = (harness: string, profile_id: string, facts: object) =>
    append([
      "quota.policy.poll",
      { version: 1, target: { harness, profile_id }, observed_at, ...facts },
    ]);
  for (const id of ["a", "b"]) report("codex", id, { binding: "sha256:" + "a".repeat(64) });
  expect(choose("codex")).toBe("c");
  expect(choose("claude")).toBe("d");
  report("claude", "d", { extra: true });
  expect(choose("claude")).toBe("e");
});

it("standalone review uses journaled weekly resets with or without skip_extra_usage", async () => {
  for (const [id, utilization, seconds] of [
    ["alpha", 12, 6200],
    ["beta", 65, 1100],
  ] as const) {
    const resets_at = new Date(Date.now() + seconds * 1000).toISOString();
    append([
      "quota.snapshot.upserted",
      parseClaudeOauthUsage({ seven_day: { utilization, resets_at } }, id, null)!,
    ]);
  }
  for (const extra of [{}, { skip_extra_usage: true }]) {
    const config = GlobalConfig.parse({
      credential_profiles: [profile("claude", "alpha"), profile("claude", "beta")],
      harnesses: { claude: { profile_policy: { order: "weekly_reset_first", ...extra } } },
    });
    updateGlobalConfig(() => config);
    expect((await reviewPicker(config))("claude")).toBe("beta");
  }
});

async function reviewPicker(config: GlobalConfig) {
  const source = await reviewQuota();
  return (harnessId: string) => {
    const policy = config.harnesses[harnessId]!.profile_policy;
    const rows = config.credential_profiles;
    const rules = new AccountRules({
      registry: rows,
      harnessId,
      policy,
      facts: source.accountFacts(),
    });
    const choice = selectFromAccountPool({
      registry: rows,
      harnessId,
      rules,
      order: policy.order,
      snapshots: source.quotaSnapshots(),
      headroomThreshold: 1,
      readyProfileIds: new Set(rows.map((row) => row.profile_id)),
    });
    return choice.outcome === "selected" ? choice.candidate.profile.profile_id : null;
  };
}

function reviewerSeat(
  id: "claude" | "codex",
  family: "anthropic" | "openai",
  onDispatchPrepare?: () => void,
) {
  const prepared: Array<string | null> = [];
  const sent: Array<string | null> = [];
  const adapter: HarnessAdapter = {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: family,
        auth_modes: ["local_session"],
        access_profiles_supported: ["readonly"],
        capabilities: {
          review: true,
          read_files: true,
          known_models: [`${id}-review`],
          model_inventory_absence: "advisory",
        },
      });
    },
    async doctor() {
      return ConformanceReport.parse({ harness_id: id, status: "ok", enabled_intents: ["review"] });
    },
    async probeCredentialProfile(row) {
      return {
        profile_id: row.profile_id,
        harness_id: id,
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        last_verified_at: new Date().toISOString(),
      };
    },
    async prepareProcessing(spec) {
      prepared.push(spec.credentialProfile?.profile_id ?? null);
      if (prepared.length === 2) onDispatchPrepare?.();
      return {
        model: spec.model,
        receipt: {
          requested: spec.preference ?? null,
          submitted: null,
          submittedNative: spec.model,
          observed: "unknown",
          observedNative: [],
          reason: null,
          source: "fixture",
        },
        costBasis: { nativeMode: null, kind: "unknown", source: "fixture" },
      };
    },
    async *run(spec) {
      sent.push(spec.credential_profile?.profile_id ?? null);
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: spec.session_id,
        ts,
        observed_model: `${id}-review`,
        credential_route: "vendor_native",
        ...(spec.credential_profile
          ? { credential_profile_id: spec.credential_profile.profile_id }
          : {}),
      };
      yield { type: "message", session_id: spec.session_id, ts, text: "```json\n[]\n```" };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
  return { adapter, prepared, sent };
}

function sealedReview() {
  vi.stubEnv("CLAUDEXOR_REVIEW_WAVE_ID", "00000000-0000-4000-8000-000000000001");
  const repoRoot = committed({ "value.txt": "base\n" });
  const baseSha = git(repoRoot, "rev-parse", "HEAD");
  writeFileSync(join(repoRoot, "value.txt"), "candidate\n");
  git(repoRoot, "commit", "-qam", "candidate");
  const candidateSha = git(repoRoot, "rev-parse", "HEAD");
  const candidateTree = git(repoRoot, "rev-parse", "HEAD^{tree}");
  const diff = git(repoRoot, "diff", "--binary", `${baseSha}..${candidateSha}`) + "\n";
  const ext = ownedDir("cx-review-sealed-");
  const evidenceDir = join(ext, "packet");
  mkdirSync(evidenceDir);
  const sha = (v: string) => createHash("sha256").update(v).digest("hex");
  let manifest = "";
  for (const file of FROZEN_REVIEW_EVIDENCE_FILES) {
    let body = file.endsWith(".json") ? "{}\n" : file + "\n";
    if (file === "FREEZE.json") body = JSON.stringify({ baseSha, candidateSha, candidateTree });
    if (file === "DIFF.patch") body = diff;
    writeFileSync(join(evidenceDir, file), body);
    manifest += `${sha(body)}  ${file}\n`;
  }
  writeFileSync(join(evidenceDir, "MANIFEST.sha256"), manifest);
  return {
    repoRoot,
    frozen: {
      evidenceDir,
      artifactsDir: join(ext, "artifacts"),
      candidateSha,
      candidateTree,
      packetManifestSha256: sha(manifest),
    },
  };
}

it.each(["diff", "sealed"] as const)(
  "standalone %s review rechecks extra usage enabled during seat preparation",
  async (mode) => {
    const config = { credential_profiles: [profile("claude", "d"), profile("codex", "c")] };
    updateGlobalConfig(() => GlobalConfig.parse(config));
    if (mode === "diff") extraUsage();
    const quota = await reviewQuota();
    const claude = reviewerSeat("claude", "anthropic", () => {
      if (mode === "sealed") extraUsage(); // first journal appeared after selection
      updateGlobalConfig(() =>
        GlobalConfig.parse({
          ...config,
          harnesses: { claude: { profile_policy: { skip_extra_usage: true } } },
        }),
      );
    });
    const codex = reviewerSeat("codex", "openai");
    const orch = new Orchestrator({
      registry: new Map([
        ["claude", claude.adapter],
        ["codex", codex.adapter],
      ]),
      reviewerPanel: [
        { harness: "claude", model: "claude-review" },
        { harness: "codex", model: "codex-review" },
      ],
      ...quota,
    });
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    const result = await orch.reviewDiff({
      ...(mode === "sealed"
        ? sealedReview()
        : {
            repoRoot: ownedDir("cx-review-diff-"),
            diff: "--- a/value.txt\n+++ b/value.txt\n@@ -1 +1 @@\n-base\n+candidate\n",
          }),
      onReviewerEvent: (e) => events.push(e),
    });
    expect([claude.prepared, claude.sent, codex.sent]).toEqual([["d", "d"], [], ["c"]]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "reviewer.failed",
        harness_id: "claude",
        message: expect.stringMatching(/paid extra usage/i),
      }),
    );
    expect(result.findings).toContainEqual(
      expect.objectContaining({ severity: "INSUFFICIENT_EVIDENCE" }),
    );
  },
);

it("tracks enabled Codex sharers and skips the journal when no rule needs it", async () => {
  const binding = "sha256:" + "b".repeat(64);
  const now = new Date();
  const observed_at = now.toISOString();
  for (const id of ["a", "b"]) {
    append(
      [
        "quota.policy.poll",
        { version: 1, target: { harness: "codex", profile_id: id }, observed_at, binding },
      ],
      [
        "quota.snapshot.upserted",
        {
          subject: {
            harness: "codex",
            subject_id: id,
            credential_route: "vendor_native",
            plan_label: null,
          },
          source: "codex_app_server",
          observed_at,
          freshness: "fresh",
          constraints: [
            {
              id: "codex:primary",
              label: "5h",
              window_seconds: 18000,
              used_ratio: 0.4,
              resets_at: new Date(now.getTime() + 3600_000).toISOString(),
              cooldown_until: null,
            },
          ],
        },
      ],
    );
  }
  const enablePeer = (enabled: boolean) =>
    updateGlobalConfig(() =>
      GlobalConfig.parse({
        credential_profiles: [profile("codex", "a"), { ...profile("codex", "b"), enabled }],
      }),
    );
  enablePeer(false);
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  const source = await reviewQuota();
  expect([source.quotaSnapshots(), source.accountFacts()]).toEqual([[], []]);
  expect(prepare).not.toHaveBeenCalled();
  enablePeer(true);
  expect(
    source
      .quotaSnapshots()
      .map((s) => s.subject.subject_id)
      .sort(),
  ).toEqual(["a", "b"]);
  enablePeer(false);
  prepare.mockClear();
  expect(source.quotaSnapshots()).toEqual([]);
  expect(prepare).not.toHaveBeenCalled();
});

it("uses indexed tail reads, invalidates legacy facts, and never shares them with a copy", async () => {
  extraUsage();
  updateGlobalConfig(() =>
    GlobalConfig.parse({
      credential_profiles: [profile("claude", "d")],
      harnesses: { claude: { profile_policy: { skip_extra_usage: true } } },
    }),
  );
  const source = await reviewQuota();
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  const expected = [{ harness_id: "claude", profile_id: "d", extra_usage_enabled: true }];
  expect(source.accountFacts()).toEqual(expected);
  append(
    ["command.updated", { record: { id: "cmd" } }],
    ["setup.job.log", { jobId: "setup-1", line: "log" }],
    ["quota.projection.updated", { reason: "refresh" }],
  );
  prepare.mockClear();
  expect(source.accountFacts()).toEqual(expected);
  const queries = prepare.mock.calls
    .map(([sql]) => sql)
    .filter((sql) => sql.includes("FROM event"));
  expect(queries).toHaveLength(1);
  const db = new DatabaseSync(database(), { readOnly: true });
  try {
    expect(db.prepare("EXPLAIN QUERY PLAN " + queries[0]).all()).toContainEqual(
      expect.objectContaining({
        detail: expect.stringMatching(
          /SEARCH event USING COVERING INDEX event_type \(pid=\? AND type=\? AND seq>\?\)/,
        ),
      }),
    );
  } finally {
    db.close();
  }
  // Diverge at the very same seq in two otherwise identical copies.
  const copy = join(daemonDir(), "copy.sqlite");
  copyFileSync(database(), copy);
  const job = (profileId: string) => ({
    job: {
      jobId: "setup-1",
      harness: "claude",
      profileId,
      execution: { permitIssuedAt: new Date().toISOString() },
    },
  });
  append(["setup.job.saved", job("d")]);
  expect(source.accountFacts()).toEqual([]);
  renameSync(database(), join(daemonDir(), "first.sqlite"));
  renameSync(copy, database());
  append(["setup.job.saved", job("other")]);
  expect(source.accountFacts()).toEqual(expected);
  renameSync(database(), join(daemonDir(), "second.sqlite"));
  expect(source.accountFacts()).toEqual([]);
  writeFileSync(database(), "unreadable journal");
  expect(() => source.accountFacts()).toThrow();
});
