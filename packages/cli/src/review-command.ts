/**
 * `claudexor review`: thin surface over the engine's scoped review. It accepts
 * either an ad-hoc diff or a SHA-bound sealed packet. FAIL CLOSED: an
 * inconclusive reviewer panel (unhealthy cross-family state or
 * INSUFFICIENT_EVIDENCE findings) never reads as a pass.
 */
import { readFileSync } from "node:fs";
import { loadConfigCached } from "@claudexor/config";
import { reviewQuotaReader } from "@claudexor/daemon";
import { AccountRules, Orchestrator, accountPoolRows } from "@claudexor/orchestrator";
import { noProjectRepoRoot } from "@claudexor/util";
import { isBlocking, type ControlReviewerPanelEntry } from "@claudexor/schema";
import { parseReviewerPanelFlags } from "./run-options.js";
import { type ParsedArgs, flagStr, flagValues } from "./args.js";
import { print, printJson, printUsageError } from "./cli-io.js";
import { renderCliFailure } from "./cli-error.js";
import { buildRegistry } from "./registry.js";
import { WEEKLY_ORDER_HARNESSES } from "./settings-service.js";

function panelFlags(args: ParsedArgs): ControlReviewerPanelEntry[] | undefined {
  return parseReviewerPanelFlags(
    flagValues(args, "reviewer-panel"),
    flagValues(args, "reviewer-panel-json"),
  );
}

/** A rule or another Codex login can appear while the panel prepares a seat.
 * Decide whether to read retained facts at each admission, including dispatch. */
function currentReviewPolicy() {
  const { harnesses, credential_profiles } = loadConfigCached(noProjectRepoRoot()).global;
  const optedIn = new Set(
    Object.keys(harnesses).filter((id) => {
      const policy = harnesses[id]?.profile_policy;
      return (
        (policy?.accounts && Object.keys(policy.accounts).length > 0) ||
        policy?.skip_extra_usage ||
        policy?.prioritize_expiring_bonus ||
        (policy?.order === "weekly_reset_first" && WEEKLY_ORDER_HARNESSES.has(id))
      );
    }),
  );
  const codex = accountPoolRows(credential_profiles, "codex");
  return { optedIn, codex, active: optedIn.size > 0 || codex.length >= 2 };
}

export async function reviewQuota() {
  const read = await reviewQuotaReader();
  return {
    accountFacts: () => (currentReviewPolicy().active ? (read()?.accountFacts ?? []) : []),
    quotaSnapshots: () => {
      const { optedIn, codex, active } = currentReviewPolicy();
      if (!active) return [];
      const admission = read();
      if (!admission) return [];
      const { snapshots, accountFacts = [] } = admission;
      // Without a saved rule only a proven shared allowance needs the new gate.
      const rules = new AccountRules({ registry: codex, harnessId: "codex", facts: accountFacts });
      return snapshots.filter(
        ({ subject }) =>
          optedIn.has(subject.harness) ||
          (subject.harness === "codex" && rules.of(subject.subject_id ?? "").sharedWith.length > 0),
      );
    },
  };
}

/** The retired single-lane sealed-delta review (#257) stays a known flag only
 * so an old invocation is refused with its replacement, never reviewed some
 * other way. */
const RETIRED_DELTA_SCOPE =
  "claudexor review: --delta-scope was retired; a sealed packet review always covers the complete packet (drop the flag), and a chosen delta is an ordinary diff review: `git diff <base>..<candidate> > delta.patch`, then `claudexor review --diff delta.patch`";

export async function reviewCommand(args: ParsedArgs, json: boolean): Promise<number> {
  if (flagValues(args, "delta-scope").length > 0) return printUsageError(json, RETIRED_DELTA_SCOPE);
  const diffPath = flagStr(args, "diff");
  const evidenceDir = flagStr(args, "evidence-dir");
  const artifactsDir = flagStr(args, "artifacts-dir");
  const candidateSha = flagStr(args, "candidate-sha");
  const candidateTree = flagStr(args, "candidate-tree");
  const packetManifestSha256 = flagStr(args, "packet-manifest-digest");
  const frozenValues = [
    evidenceDir,
    artifactsDir,
    candidateSha,
    candidateTree,
    packetManifestSha256,
  ];
  const frozenRequested = frozenValues.some((value) => value !== undefined);
  const usage =
    'usage: claudexor review --diff <file> [--intent "<text>"] [--tests "<evidence>"] [--reviewer-panel <list> | --reviewer-panel-json <json-array>] [--json]\n' +
    "   or: claudexor review --evidence-dir <path> --artifacts-dir <external-path> --candidate-sha <sha> --candidate-tree <tree> --packet-manifest-digest <sha256> [--reviewer-panel <list> | --reviewer-panel-json <json-array>] [--json]";
  if ((!diffPath && !frozenRequested) || (frozenRequested && frozenValues.some((v) => !v))) {
    return printUsageError(json, usage);
  }
  if (
    frozenRequested &&
    (diffPath !== undefined ||
      flagStr(args, "intent") !== undefined ||
      flagStr(args, "tests") !== undefined)
  ) {
    return printUsageError(
      json,
      "claudexor review: sealed packet mode cannot be combined with --diff, --intent, or --tests",
    );
  }
  let diffText: string | undefined;
  if (diffPath) {
    try {
      diffText = readFileSync(diffPath, "utf8");
    } catch (err) {
      return printUsageError(
        json,
        `claudexor review: cannot read --diff '${diffPath}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  try {
    const orch = new Orchestrator({
      registry: buildRegistry(),
      reviewerPanel: panelFlags(args),
      ...(await reviewQuota()),
    });
    const result = await orch.reviewDiff({
      repoRoot: process.cwd(),
      ...(frozenRequested
        ? {
            frozen: {
              evidenceDir: evidenceDir!,
              artifactsDir: artifactsDir!,
              candidateSha: candidateSha!,
              candidateTree: candidateTree!,
              packetManifestSha256: packetManifestSha256!,
            },
          }
        : {
            diff: diffText!,
            userIntent: flagStr(args, "intent"),
            tests: flagStr(args, "tests"),
          }),
    });
    const blockers = result.findings.filter((f) => isBlocking(f));
    // FAIL CLOSED: reviewer setup/parse failures surface as
    // INSUFFICIENT_EVIDENCE findings that isBlocking never counts — an
    // inconclusive panel must NOT read as a pass. The pass bar matches
    // convergence's "clean review": cross-family HEALTHY (parseable findings
    // from >=2 families) AND VERIFIED (stream-observed route proofs).
    const inconclusive =
      !result.crossFamilyHealthy ||
      !result.crossFamilyVerified ||
      result.findings.some((f) => f.severity === "INSUFFICIENT_EVIDENCE");
    const ok = blockers.length === 0 && !inconclusive;
    if (json) {
      printJson({
        ok,
        inconclusive,
        crossFamilyVerified: result.crossFamilyVerified,
        providers: result.distinctProviders,
        blockers: blockers.length,
        findings: result.findings,
        ignoredSettings: result.ignoredSettings,
        reviewSpendUsd: result.reviewSpendUsd,
        artifactsDir: result.artifactsDir,
      });
    } else {
      print(
        `reviewers: ${result.distinctProviders.join(", ") || "none"} (cross-family verified: ${result.crossFamilyVerified})`,
      );
      for (const f of result.findings) print(`  [${f.severity}] ${f.claim}`);
      for (const detail of result.ignoredSettings) print(`  [ignored] ${detail}`);
      print(
        ok
          ? "review: PASS"
          : inconclusive && blockers.length === 0
            ? "review: INCONCLUSIVE (reviewer panel unhealthy) — fail closed"
            : `review: ${blockers.length} blocking finding(s)`,
      );
    }
    return ok ? 0 : 1;
  } catch (err) {
    return renderCliFailure(json, err, { messagePrefix: "claudexor review:" });
  }
}
