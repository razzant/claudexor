import { observeHarnessProgram, sharedLaunch } from "@claudexor/core";
import { CLAUDE_PROGRAM } from "./program.js";
import {
  selectProgramLauncher,
  resolveSelectedProgramAsync,
  composeSpawnEnv,
} from "@claudexor/core";
import { selectorFreeEnv } from "./native-home.js";
/**
 * Effort discovery for the INSTALLED claude CLI.
 *
 * Claude Code's effort ladder is a property of the binary on this machine, not
 * of Claudexor: 2.1.89 advertises `low, medium, high, max` while 2.1.165
 * advertises `low, medium, high, xhigh, max`. Hardcoding either one means one
 * installed version gets silently clamped, which is exactly the defect this
 * replaces. So we read the ladder out of the binary's own `--help`.
 *
 * The help line looks like:
 *   --effort <level>   Effort level for the current session (low, medium, high, xhigh, max)
 * with the parenthesized list possibly wrapped onto following lines — and HOW FAR
 * it wraps depends on the terminal width, so the parse reads the flag's whole
 * block rather than a fixed number of lines.
 *
 * On a missing binary, an unparseable help text, or a `--help` that stops
 * documenting the values, the recorded snapshot fills in and the run proceeds.
 */
import type { EffortResolution, HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { EffortHint } from "@claudexor/schema";
import {
  harnessBinaryIdentity,
  harnessBinaryIdentityOnPath,
  effortLadders,
  resolveEffortEvidence,
  effortResolutionEvent,
  runCapture,
  type EffortLadders,
} from "@claudexor/core";
import { nowIso, redactSecrets } from "@claudexor/util";
import { CLAUDE_VENDOR_CLI_VERSION } from "./vendor-cli-version.js";

export const resolveClaudeBin = () => selectProgramLauncher(CLAUDE_PROGRAM);

/**
 * Recorded fallback, captured from `claude --help` on the CLI version stamped
 * below (2.1.281 retains the full low/medium/high/xhigh/max ladder). Used ONLY
 * when the live parse cannot answer.
 */
export const CLAUDE_EFFORT_SNAPSHOT: readonly EffortHint[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/**
 * The rank orders a Claude run may clamp along. Claude's own order (the recorded
 * snapshot merged with the installed binary's live list) is tried first and
 * decides every word it lists (`xhigh` on a 2.1.89 binary → `high`). The shared
 * preference order places only a word Claude never listed (`ultra` → `max`,
 * `none` → `low`); it is not a claim that the binary supports `ultra`, and only
 * the current verified advertised list authorizes submitting a value.
 */
export function claudeEffortLadders(advertised: readonly EffortHint[]): EffortLadders {
  return effortLadders([CLAUDE_EFFORT_SNAPSHOT, advertised]);
}

/**
 * The ONE effort result of a Claude route: the receipt the run records, the
 * value the arg builder sends (`submitted`) and the input of every disclosure
 * event, so flag, receipt and disclosure can never disagree. Pure; the run seam
 * below supplies the probed `advertised` list and its provenance.
 */
export function claudeEffortResolution(
  effortHint: string | null | undefined,
  advertised: readonly EffortHint[],
  source: EffortResolution["source"],
  unverifiable = false,
): EffortResolution {
  return resolveEffortEvidence(
    effortHint,
    advertised,
    claudeEffortLadders(advertised),
    source,
    "--effort",
    unverifiable,
  );
}

/** Vendor CLI version `CLAUDE_EFFORT_SNAPSHOT` was captured from. Aliases the
 * per-package vendor-version SSOT (vendor-cli-version.ts), the stamp on this recorded effort snapshot. It never selects a vendor install. */
export const CLAUDE_EFFORT_SNAPSHOT_VERIFIED_AGAINST: string = CLAUDE_VENDOR_CLI_VERSION;

/**
 * Whether the recorded snapshot may be TRUSTED for arg emission against the
 * installed binary (INV-105). The snapshot is another `--help`'s recorded
 * answer, so it is only that binary's truth on the exact CLI version it was
 * captured from: 2.1.165 advertises `xhigh`, 2.1.89 rejects it, and a 2.1.89
 * install whose live parse failed used to be handed the 2.1.165 ladder anyway
 * — `--effort xhigh` then went to a CLI that refuses the flag.
 *
 * The installed version string is whatever `claude --version` printed
 * (e.g. `2.1.281 (Claude Code)`), so the comparison extracts the full dotted
 * numeric token and requires it to EQUAL the snapshot stamp exactly. An
 * unknown or unparseable version can never vouch for the snapshot.
 */
export function claudeSnapshotTrustedForVersion(installedVersion: string | null): boolean {
  if (installedVersion === null) return false;
  const token = installedVersion.match(/\d+(?:\.\d+)+/);
  return token !== null && token[0] === CLAUDE_EFFORT_SNAPSHOT_VERIFIED_AGAINST;
}

/**
 * The effort ladder the RUN may resolve `--effort` against, version-gating
 * snapshot trust (INV-105):
 *
 * - a LIVE parse is the installed binary's own answer — trusted on any version;
 * - the snapshot FALLBACK is trusted only when the installed version equals
 *   `CLAUDE_EFFORT_SNAPSHOT_VERIFIED_AGAINST` (same binary, same ladder);
 * - a fallback on ANY OTHER version (mismatch, unknown, unparseable) yields an
 *   EMPTY ladder: the normalizer then sends no `--effort` flag at all, and the
 *   existing drop seam (`claudeEffortIgnoredEvent`) discloses it — the run
 *   proceeds at the vendor default rather than forwarding a level another
 *   version's snapshot advertises to a binary that may reject it.
 */
export function claudeAdvertisedEffortsForRun(
  efforts: { levels: readonly EffortHint[]; live: boolean },
  installedVersion: string | null,
): readonly EffortHint[] {
  if (efforts.live) return efforts.levels;
  return claudeSnapshotTrustedForVersion(installedVersion) ? efforts.levels : [];
}

/**
 * The RUN's whole INV-105 effort seam in one place: probe the installed
 * binary's ladder, version-gate snapshot-fallback trust
 * (`claudeAdvertisedEffortsForRun`), and derive the DROP/CLAMP disclosure on
 * the SAME advertised list the arg builder will resolve against — so the flag
 * sent and the disclosure emitted can never disagree. The `--version` spawn
 * happens only when it can matter (fallback ladder AND an effort actually
 * requested); a live parse or a hint-less run never pays for it.
 */
export async function claudeRunEffortResolution(
  spec: Pick<HarnessRunSpec, "session_id" | "effort_hint"> & { env?: HarnessRunSpec["env"] },
  deps: {
    probeEffortLevels: typeof probeClaudeEffortLevels;
    detectVersion: typeof detectClaudeVersion;
  },
  abortSignal?: AbortSignal,
): Promise<{
  advertised: readonly EffortHint[];
  disclosure: HarnessEvent | null;
  resolution: EffortResolution;
  event: HarnessEvent;
}> {
  // Both answers must come from the binary THIS run will execute: a PATH in the
  // run's env patch replaces the normalized PATH at spawn (see helpProbeIdentity),
  // and a host binary's version must never vouch for the snapshot on the patch's.
  const patchPath = claudeRunPatchPath(spec);
  const efforts = await deps.probeEffortLevels(abortSignal, patchPath);
  const advertised =
    efforts.live || !spec.effort_hint
      ? efforts.levels
      : claudeAdvertisedEffortsForRun(efforts, await deps.detectVersion(abortSignal, patchPath));
  const unverifiable = !efforts.live && advertised !== efforts.levels;
  const resolution = claudeEffortResolution(
    spec.effort_hint,
    advertised,
    unverifiable ? "adapter" : efforts.live ? "live_probe" : "versioned_snapshot",
    unverifiable,
  );
  const disclosure = claudeEffortDisclosureEvent(spec, advertised, resolution);
  const event = {
    ...(["downward", "floor", "unverifiable"].includes(resolution.resolution) && disclosure
      ? disclosure
      : effortResolutionEvent(spec.session_id, resolution)),
    effort_resolution: resolution,
  };
  return { advertised, resolution, event, disclosure };
}

/** The PATH a run's env patch selects the binary on, when it carries one. */
export function claudeRunPatchPath(spec: {
  env?: Record<string, string | null | undefined>;
}): string | undefined {
  return typeof spec.env?.PATH === "string" ? spec.env.PATH : undefined;
}

/**
 * `claude --version` of the binary a caller will execute — resolved and spawned
 * exactly as the `--help` memo is (host PATH, or the caller's PATH patch), so the
 * snapshot-trust gate (INV-105) judges the binary whose ladder it fell back
 * from, never a different host install's. Null when nothing could be spawned.
 */
export async function detectClaudeVersion(
  abortSignal?: AbortSignal,
  patchPath?: string,
): Promise<string | null> {
  const environment = composeSpawnEnv("mirror_native", probeEnv(patchPath));
  return (await resolveSelectedProgramAsync(CLAUDE_PROGRAM, { environment, abortSignal }))
    .versionOutput;
}

/** The env patch of the `--help` and `--version` children: the run's PATH when it
 * carries one, and no provider credential or selector (those questions need none). */
const probeEnv = (patchPath?: string) =>
  selectorFreeEnv(patchPath === undefined ? {} : { PATH: patchPath });

/**
 * How many lines of a wrapped `--effort` block the parse will read. Generous
 * next to the widest observed wrap (four lines at 40 columns) and still a hard
 * stop, so an `--effort` line that documents nothing cannot reach into a later
 * option's parentheses.
 */
const EFFORT_HELP_BLOCK_MAX_LINES = 8;

/**
 * Pull the advertised levels out of `claude --help` text, or null when the
 * `--effort` line is absent or documents no values.
 *
 * Pure and separately testable: the spawn lives in the adapter's runtime deps so
 * a test can feed recorded help text for any CLI version.
 */
export function parseClaudeEffortHelp(help: string): EffortHint[] | null {
  const lines = help.split(/\r?\n/);
  // Match the flag TOKEN, not a substring: `line.includes("--effort")` also
  // matched `--effort-budget`, anchoring the parse on the wrong flag's block.
  const start = lines.findIndex((line) =>
    line.split(/[\s,]+/).some((token) => token === "--effort"),
  );
  if (start < 0) return null;
  // The value list wraps at the rendering width, and a narrower terminal pushes
  // the closing paren further down (2.1.165 at 40 columns needs four lines), so
  // a fixed line count silently loses the list. Read this flag's OWN block
  // instead: everything up to the next documented flag or the blank line that
  // ends the section, bounded so a paren from unrelated prose can never be
  // mistaken for the effort list.
  let end = start + 1;
  for (; end < lines.length && end - start < EFFORT_HELP_BLOCK_MAX_LINES; end += 1) {
    const next = lines[end] ?? "";
    // ANY new option line ends the block, SHORT alias included. Matching only a
    // leading `--` let a layout that renders aliases (`  -m, --model <model>`)
    // run straight past the next flag; the block then reached far enough that the
    // LAST parenthesized group came from THAT flag instead — and a group like
    // `(opus, sonnet, haiku)` is comma-separated lowercase slugs, so it passes as
    // a value list and publishes model names as the effort ladder.
    if (next.trim() === "" || /^\s*--?[A-Za-z0-9]/.test(next)) break;
  }
  const window = lines.slice(start, end).join(" ");
  // The FIRST paren in the block is not necessarily the value list: a vendor
  // annotation can precede it ("Effort level (beta) (low, medium, high, max)"),
  // and `beta` is itself a well-formed slug, so anchoring on the first group
  // published a bogus one-level ladder instead of falling back to the snapshot.
  // Take the LAST group that actually looks like a value list — which also
  // survives an annotation placed AFTER the list.
  let levels: EffortHint[] | null = null;
  for (const group of window.matchAll(/\(([^()]*)\)/g)) {
    const parsed = readEffortGroup(group[1] ?? "");
    // Same policy as the codex probe: ONE malformed token inside a value list
    // fails the WHOLE parse (snapshot fallback). Skipping the token instead
    // would publish a silently NARROWED ladder stamped as live — a real level
    // would clamp away or refuse against a list the vendor never printed.
    if (parsed === MALFORMED) return null;
    levels = parsed ?? levels;
  }
  return levels;
}

/**
 * A parenthesized group that ENUMERATES like a value list but carries a token
 * that is not an `EffortHint`. Distinct from `null` (not a value list at all —
 * an annotation like `(beta)`, which is skipped): this poisons the whole parse.
 */
const MALFORMED = Symbol("malformed-effort-group");

/**
 * The levels one parenthesized group advertises, or null when the group is not a
 * value list at all.
 *
 * A group qualifies only if it ENUMERATES (a comma or pipe): with no rank
 * table, a lone `(high)` is indistinguishable from an annotation like
 * `(beta)`, and the vendor's real value list has always enumerated. A help
 * text that ever documents a genuine one-level ladder falls back to the
 * recorded snapshot instead of guessing.
 *
 * STRICT inside an enumerating group, matching the codex probe's reviewed
 * policy: a token that fails the `EffortHint` contract (prose, an over-long
 * slug, invalid characters) is MALFORMED and fails the whole parse, because
 * skipping it would publish a silently narrowed ladder as live — and the
 * snapshot fallback is a real, usable ladder, so strictness costs freshness,
 * never capability.
 */
function readEffortGroup(body: string): EffortHint[] | null | typeof MALFORMED {
  if (!/[,|]/.test(body)) return null;
  const levels: EffortHint[] = [];
  for (const raw of body.split(/[,|]/)) {
    const parsed = EffortHint.safeParse(raw.trim());
    if (!parsed.success) return MALFORMED;
    if (!levels.includes(parsed.data)) levels.push(parsed.data);
  }
  return levels.length > 0 ? levels : null;
}

type ClaudeHelpProbe =
  { ok: true; help: string; code: number | null } | { ok: false; error: string };

/**
 * Wall clock the shared capture is bounded by. It replaces the caller abort
 * signal that used to bound it, so the spawn still cannot hang forever without
 * belonging to any one caller.
 */
const HELP_PROBE_TIMEOUT_MS = 10_000;

/**
 * The memo is keyed by the selected program, including its own --version answer
 * and the launcher stat identity, so a CLI updated at the same path
 * is re-read on the next call instead of served the old ladder for the life
 * of the daemon (live defect 2026-09-18: a stale `xhigh`-less ladder after an
 * in-place update). An unresolvable binary keys as such; its capture fails and
 * is forgotten below anyway, so the next call looks again. A run whose env
 * patch carries a PATH executes the binary on THAT path (the spawn layer applies
 * the patch verbatim over the normalized PATH), so its ladder is read from the
 * same bytes: resolved on the exact patch PATH, spawned by absolute path.
 * Captures for different identities never replace each other; a bounded map
 * retains recent identities. A RELATIVE entry in a patch PATH is resolved as
 * the daemon sees it (its own cwd), so a binary
 * reachable only through a project-relative entry is invisible to the probe
 * and that run falls back to the snapshot ladder — use absolute directories.
 */
const helpProbes = new Map<string, Promise<ClaudeHelpProbe>>();

async function helpProbeIdentity(
  patchPath?: string,
): Promise<{ key: string; spawn: string; cacheable: boolean }> {
  const id =
    patchPath === undefined
      ? harnessBinaryIdentity(resolveClaudeBin())
      : harnessBinaryIdentityOnPath(resolveClaudeBin(), patchPath);
  const program = await observeHarnessProgram(CLAUDE_PROGRAM, probeEnv(patchPath));
  return {
    cacheable: program.selection?.path != null,
    key: JSON.stringify([
      program.key,
      id
        ? [id.path, id.ino, id.size, id.mtimeMs, id.interpreter]
        : ["unresolved", resolveClaudeBin(), patchPath ?? null],
    ]),
    spawn: id?.launcher ?? id?.path ?? resolveClaudeBin(),
  };
}

/** What an abandoned caller reads, without the shared capture ever seeing it. */
function abandonedProbe(): ClaudeHelpProbe {
  return { ok: false, error: "claude --help probe abandoned: the caller was cancelled" };
}

/**
 * The ONE `claude --help` capture, owned by the module rather than by whichever
 * caller happened to ask for it first. The readonly-flag probe and the effort
 * ladder both ask the same installed binary the same question, so they share a
 * single spawn rather than growing a second discovery mechanism.
 *
 * Two properties keep the sharing honest, and the first cache had neither:
 *
 * 1. NO CALLER'S ABORT SIGNAL REACHES THE SPAWN. Threading the first caller's
 *    signal in here made a process-wide resource the private property of one
 *    run: cancelling that run killed the capture, and the memo then handed the
 *    corpse to every later run. Its own wall clock bounds it instead.
 * 2. ONLY AN ANSWER IS KEPT. A `--help` that never ran (spawn error) or that the
 *    timeout killed (`code === null`, no exit status of its own) says nothing
 *    about the installed binary, so keeping it turns one bad moment into a
 *    permanent one; those outcomes drop the memo and the next caller re-probes.
 *    A real exit is a fact about this binary — non-zero included — and stays.
 *
 * The stakes are higher than staleness. The ladder falls back to a snapshot
 * recorded from CLAUDE_EFFORT_SNAPSHOT_VERIFIED_AGAINST, so a poisoned memo on a
 * machine running an older CLI does not merely lose freshness: it advertises and
 * forwards `xhigh` to a binary that rejects it, for the life of the daemon.
 */
async function sharedHelpCapture(patchPath?: string): Promise<ClaudeHelpProbe> {
  const { key, spawn, cacheable } = await helpProbeIdentity(patchPath);
  const cached = helpProbes.get(key);
  if (cached) return cached;
  // Shared by every caller (property 1 below holds for the run marker too).
  const pending = sharedLaunch("claude-help-probe", async (): Promise<ClaudeHelpProbe> => {
    try {
      const result = await runCapture(spawn, ["--help"], {
        env: probeEnv(patchPath),
        timeoutMs: HELP_PROBE_TIMEOUT_MS,
        cancelSignal: "SIGTERM",
        cancelKillDelayMs: 0,
      });
      return { ok: true, help: `${result.stdout}\n${result.stderr}`, code: result.code };
    } catch (error) {
      return {
        ok: false,
        error: redactSecrets(error instanceof Error ? error.message : String(error)),
      };
    }
  });
  helpProbes.set(key, pending);
  if (helpProbes.size > 16) helpProbes.delete(helpProbes.keys().next().value!);
  // Identity-guarded so a late settle can only ever clear its OWN memo, never a
  // re-probe another caller has already started.
  const forget = (): void => {
    if (helpProbes.get(key) === pending) helpProbes.delete(key);
  };
  void pending.then((probe) => {
    // A non-zero exit is not a lasting fact about the binary either: a wrapper
    // or a half-updated install answers it once, and a kept answer would hide
    // the flag the next run needs.
    if (!cacheable || !probe.ok || probe.code === null || probe.code !== 0) forget();
  }, forget);
  return pending;
}

/**
 * The shared capture, with the caller's cancellation bounding only the CALLER'S
 * OWN wait. An abandoned caller reads a probe failure — its run is going away
 * anyway, and the ladder falls back to the snapshot for that one run — while the
 * capture keeps running for everybody else.
 */
export function probeClaudeHelp(
  abortSignal?: AbortSignal,
  patchPath?: string,
): Promise<ClaudeHelpProbe> {
  const shared = sharedHelpCapture(patchPath);
  if (!abortSignal) return shared;
  if (abortSignal.aborted) return Promise.resolve(abandonedProbe());
  return new Promise<ClaudeHelpProbe>((resolve) => {
    const abandon = (): void => resolve(abandonedProbe());
    abortSignal.addEventListener("abort", abandon, { once: true });
    void shared.then((probe) => {
      abortSignal.removeEventListener("abort", abandon);
      resolve(probe);
    });
  });
}

/**
 * The effort ladder the INSTALLED claude binary advertises, falling back to the
 * recorded snapshot when `--help` cannot be read or no longer documents the
 * values. A probe failure costs freshness, never the run.
 */
export async function probeClaudeEffortLevels(
  abortSignal?: AbortSignal,
  /** The run's PATH patch, when its env carries one (see helpProbeIdentity). */
  patchPath?: string,
): Promise<{ levels: readonly EffortHint[]; live: boolean }> {
  const probe = await probeClaudeHelp(abortSignal, patchPath);
  const parsed = probe.ok ? parseClaudeEffortHelp(probe.help) : null;
  return parsed ? { levels: parsed, live: true } : { levels: CLAUDE_EFFORT_SNAPSHOT, live: false };
}

/**
 * The INV-105 disclosure for an effort the RUN itself could not honor, or null
 * when nothing was dropped. Preflight validates against the manifest ladder,
 * but the run resolves against what the INSTALLED binary advertises at run
 * time (an older CLI's `--help` can be narrower than the discovered manifest),
 * and the receipt answers "send no flag" — which without this event was a
 * silent vendor-default run. Reads the SAME receipt the arg builder sends from,
 * so the disclosure can never disagree with the flag. The payload rides the
 * same `ignored_settings` channel governance uses (QA-070 timeline warning).
 */
export function claudeEffortIgnoredEvent(
  spec: Pick<HarnessRunSpec, "session_id" | "effort_hint">,
  advertised: readonly EffortHint[],
  resolution: EffortResolution,
): HarnessEvent | null {
  if (!spec.effort_hint || resolution.submitted !== null) return null;
  // An EMPTY advertised list is the version-gated snapshot distrust case
  // (`claudeAdvertisedEffortsForRun`): the installed binary's ladder could not
  // be read and the recorded snapshot belongs to a different CLI version, so
  // the honest statement is "unverifiable", not "not accepted".
  const detail =
    (advertised.length > 0
      ? `effort=${spec.effort_hint} (not accepted by the installed claude CLI; ` +
        `it advertises: ${advertised.join(", ")}; no effort flag is prepared; the vendor default is left unspecified)`
      : `effort=${spec.effort_hint} (could not be verified against the installed claude CLI: ` +
        "its effort ladder could not be read from --help, and the recorded snapshot was " +
        `captured from CLI ${CLAUDE_EFFORT_SNAPSHOT_VERIFIED_AGAINST}, a different version, ` +
        "so no effort flag is prepared; the vendor default is left unspecified)") +
    (resolution.reason ? `; ${resolution.reason}` : "");
  return {
    type: "status",
    session_id: spec.session_id,
    ts: nowIso(),
    text: `[effort] ignored: ${detail}`,
    payload: { ignored_settings: [detail] },
  };
}

/**
 * The one INV-105 seam the run yields: the DROP disclosure or the CLAMP
 * disclosure, whichever applies (they are mutually exclusive by construction —
 * a drop sends no flag, a clamp sends a different one), or null when the
 * requested level rode through verbatim or nothing was requested. Both read the
 * run's ONE receipt.
 */
export function claudeEffortDisclosureEvent(
  spec: Pick<HarnessRunSpec, "session_id" | "effort_hint">,
  advertised: readonly EffortHint[],
  resolution: EffortResolution,
): HarnessEvent | null {
  return (
    claudeEffortIgnoredEvent(spec, advertised, resolution) ??
    claudeEffortClampedEvent(spec, advertised, resolution)
  );
}

/**
 * The INV-105 disclosure for an effort the resolution CLAMPED (`downward` or
 * `floor`), or null when the level rode through verbatim or was dropped.
 * Mirrors the codex clamp seam so a moved level is disclosed the same way on
 * both adapters; a placement by the shared preference order carries the
 * receipt's reason so the timeline says which order moved it.
 */
export function claudeEffortClampedEvent(
  spec: Pick<HarnessRunSpec, "session_id" | "effort_hint">,
  advertised: readonly EffortHint[],
  resolution: EffortResolution,
): HarnessEvent | null {
  const sent = resolution.submitted;
  if (!spec.effort_hint || sent === null || resolution.resolution === "exact") return null;
  const detail =
    `effort=${spec.effort_hint} (clamped to ${sent}: the requested level is not ` +
    `advertised by the installed claude CLI (it advertises: ${advertised.join(", ")}), ` +
    `so preparation selected ${sent}, the resolved supported level)` +
    (resolution.reason ? `; ${resolution.reason}` : "");
  return {
    type: "status",
    session_id: spec.session_id,
    ts: nowIso(),
    text: `[effort] clamped: ${detail}`,
    payload: { ignored_settings: [detail] },
  };
}

export interface ClaudeReadonlyProfileProbe {
  supported: boolean;
  missingFlags: string[];
  detail: string;
}

const CLAUDE_READONLY_REQUIRED_FLAGS = [
  "--tools",
  "--setting-sources",
  "--strict-mcp-config",
  "--permission-mode",
  "--disable-slash-commands",
  "--no-chrome",
] as const;

/**
 * Derived from the SHARED `--help` capture on every call instead of behind a
 * second cache of its own. That cache had the same defect as the one under it —
 * a probe that failed once (or that a cancelled run read) stayed failed for the
 * process lifetime, so a long-lived daemon reported readonly enforcement
 * unavailable forever. It bought nothing either: the spawn is already memoized,
 * and what is left is a handful of `includes` over text we already hold. A
 * run's PATH patch selects the binary the flags are read from, as for the ladder.
 */
export async function probeClaudeReadonlyProfile(
  abortSignal?: AbortSignal,
  patchPath?: string,
): Promise<ClaudeReadonlyProfileProbe> {
  const probe = await probeClaudeHelp(abortSignal, patchPath);
  if (!probe.ok) {
    return {
      supported: false,
      missingFlags: [...CLAUDE_READONLY_REQUIRED_FLAGS],
      detail: `readonly enforcement probe failed: ${probe.error}`,
    };
  }
  const help = probe.help;
  const missingFlags: string[] = CLAUDE_READONLY_REQUIRED_FLAGS.filter(
    (flag) => !help.includes(flag),
  );
  const hasPlanMode = help.includes('"plan"') || help.includes("plan,") || help.includes(", plan");
  if (!hasPlanMode) missingFlags.push("--permission-mode=plan");
  const supported = probe.code === 0 && missingFlags.length === 0;
  return {
    supported,
    missingFlags,
    detail: supported
      ? "installed Claude CLI exposes the complete restrictive readonly flag set"
      : `readonly enforcement unavailable; missing ${missingFlags.join(", ") || `help exited ${probe.code}`}`,
  };
}
