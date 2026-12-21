import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessEvent } from "@claudexor/schema";
import { HarnessRunSpec } from "@claudexor/schema";
import { EffortPreferenceRejectedError, normalizeEffort, resolveEffort } from "@claudexor/core";
import {
  CLAUDE_EFFORT_SNAPSHOT,
  CLAUDE_EFFORT_SNAPSHOT_VERIFIED_AGAINST,
  claudeAdvertisedEffortsForRun,
  claudeEffortClampedEvent,
  claudeEffortIgnoredEvent,
  claudeEffortLadders,
  claudeEffortResolution,
  claudeRunEffortResolution,
  claudeSnapshotTrustedForVersion,
  parseClaudeEffortHelp,
} from "./effort-probe.js";
import { createClaudeAdapter } from "./index.js";
import { shellQuote } from "../../core/src/test-support/process-fixtures.js";

/** The run's receipt for a live-probed ladder, as the disclosure seams read it. */
const receipt = (hint: string | null, advertised: readonly string[]) =>
  claudeEffortResolution(hint, advertised, "live_probe");

/** Real `claude --help` shape: the values wrap onto the next line. */
const HELP_2_1_165 = [
  "  --debug [filter]                      Enable debug mode",
  "  --effort <level>                      Effort level for the current session",
  "                                        (low, medium, high, xhigh, max)",
  "  --exclude-dynamic-system-prompt-sections",
].join("\n");

/** The older installed CLI: the SAME flag, one level short. */
const HELP_2_1_89 = [
  "  --debug [filter]                      Enable debug mode",
  "  --effort <level>                      Effort level for the current session",
  "                                        (low, medium, high, max)",
  "  --fallback-model <model>              Fallback model",
].join("\n");

/**
 * The SAME 2.1.165 flag rendered at 40 columns: the vendor's help wraps to the
 * width it is rendered at, which pushes the closing paren three lines below the
 * flag. Captured verbatim from `claude --help` under a 40-column terminal.
 */
const HELP_2_1_165_NARROW = [
  "  --debug [filter]",
  "      Enable debug mode",
  "  --effort <level>",
  "      Effort level for the current",
  "      session (low, medium, high, xhigh,",
  "      max)",
  "  --exclude-dynamic-system-prompt-sections",
].join("\n");

describe("the claude ladder is a property of the INSTALLED binary", () => {
  it("keeps the release snapshot equal to the recorded 2.1.281 help ladder", () => {
    const help = readFileSync(new URL("../fixtures/help-2.1.281.txt", import.meta.url), "utf8");
    expect(CLAUDE_EFFORT_SNAPSHOT_VERIFIED_AGAINST).toBe("2.1.281");
    expect(CLAUDE_EFFORT_SNAPSHOT).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(parseClaudeEffortHelp(help)).toEqual(CLAUDE_EFFORT_SNAPSHOT);
  });

  it("finds the list however far the help wraps it, so a narrow terminal does not silently cost the ladder", () => {
    // A truncated window returns null, which falls back to the recorded
    // snapshot — i.e. it would advertise ANOTHER version's ladder, the exact
    // defect this probe exists to remove.
    expect(parseClaudeEffortHelp(HELP_2_1_165_NARROW)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  it("does not reach past the flag's own block for a paren when --effort documents no values", () => {
    const help = [
      "  --effort <level>",
      "      Effort level for the current session",
      "  --model <model>",
      "      Model for the session (opus, sonnet, haiku)",
    ].join("\n");
    expect(parseClaudeEffortHelp(help)).toBeNull();
  });

  it("ends the block on a SHORT-alias flag too, not just a long one", () => {
    // The regression: the terminator only matched a leading `--`, so a help
    // layout that renders aliases ran past the next flag. Within the eight-line
    // window the LAST parenthesized group then came from `--model`, and
    // `(opus, sonnet, haiku)` is comma-separated lowercase slugs, so it passed as
    // a value list — publishing MODEL NAMES as the effort ladder, live and
    // stamped with the installed version, instead of falling back to the snapshot.
    const help = [
      "  --effort <level>",
      "      Effort level for the current session",
      "  -m, --model <model>",
      "      Model for the session (opus, sonnet, haiku)",
    ].join("\n");
    expect(parseClaudeEffortHelp(help)).toBeNull();
  });

  it("still reads a wrapped value list when the NEXT flag renders a short alias", () => {
    // The terminator must not be so eager that it truncates a legitimate wrap.
    const help = [
      "  --effort <level>",
      "      Effort level for the current session (low, medium,",
      "      high, xhigh, max)",
      "  -m, --model <model>",
      "      Model for the session (opus, sonnet, haiku)",
    ].join("\n");
    expect(parseClaudeEffortHelp(help)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("reads xhigh from a CLI whose --help advertises it (2.1.165)", () => {
    const advertised = parseClaudeEffortHelp(HELP_2_1_165);
    expect(advertised).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(normalizeEffort("xhigh", advertised ?? [])).toBe("xhigh");
  });

  it("uses recorded same-provider order to resolve xhigh downward when current help omits it", () => {
    const advertised = parseClaudeEffortHelp(HELP_2_1_89) ?? [];
    expect(advertised).toEqual(["low", "medium", "high", "max"]);
    expect(normalizeEffort("xhigh", advertised, claudeEffortLadders(advertised))).toBe("high");
    // Without that recorded order the missing value cannot be placed.
    expect(resolveEffort("xhigh", advertised).status).toBe("rejected");
  });

  it("refuses a level the binary's advertised list cannot place, naming this binary's set", () => {
    const advertised = parseClaudeEffortHelp(HELP_2_1_165) ?? [];
    const check = resolveEffort("ultracode", advertised);
    expect(check.status).toBe("rejected");
    if (check.status !== "rejected") throw new Error("expected a rejection");
    // "ultracode" is a Claude Code menu item, not an API effort level.
    expect(check.message).toContain("(advertised: low, medium, high, xhigh, max)");
  });

  it("passes an unranked level through when a future CLI advertises it", () => {
    const help = [
      "  --effort <level>                      Effort level for the current session",
      "                                        (low, high, ludicrous)",
    ].join("\n");
    const advertised = parseClaudeEffortHelp(help) ?? [];
    expect(advertised).toEqual(["low", "high", "ludicrous"]);
    expect(normalizeEffort("ludicrous", advertised)).toBe("ludicrous");
  });
});

describe("the claude effort probe degrades gracefully", () => {
  it("returns null when --help documents no --effort flag at all", () => {
    expect(parseClaudeEffortHelp("  --debug [filter]   Enable debug mode")).toBeNull();
    expect(parseClaudeEffortHelp("garbage")).toBeNull();
  });

  it("returns null when the --effort line carries no value list", () => {
    expect(parseClaudeEffortHelp("  --effort <level>   Effort level for the session")).toBeNull();
  });

  it.each([
    [
      "next flag",
      [
        "  --effort <level>                      Effort level (beta) (low, medium, high, xhigh, max)",
        "  --fallback-model <model>              Fallback model",
      ],
      ["low", "medium", "high", "xhigh", "max"],
    ],
    [
      "blank line",
      ["  --effort <level>                      Effort level (beta) (low, medium, high)", ""],
      ["low", "medium", "high"],
    ],
  ] as const)("skips a leading annotation before the effort list (%s)", (_, lines, expected) => {
    expect(parseClaudeEffortHelp(lines.join("\n"))).toEqual(expected);
  });

  it("skips a TRAILING annotation too, rather than taking the last paren blindly", () => {
    const help = [
      "  --effort <level>                      Effort level (low, medium, high, max) (experimental)",
      "  --fallback-model <model>              Fallback model",
    ].join("\n");
    expect(parseClaudeEffortHelp(help)).toEqual(["low", "medium", "high", "max"]);
  });

  it("returns null when the block's only parenthetical is an annotation", () => {
    // No value list at all: fall back to the snapshot instead of advertising a
    // one-item ladder made of prose.
    const help = [
      "  --effort <level>                      Effort level for the session (beta)",
      "  --fallback-model <model>              Fallback model",
    ].join("\n");
    expect(parseClaudeEffortHelp(help)).toBeNull();
  });

  it("treats a single-token group as an annotation, not a one-level ladder", () => {
    // With no rank table, `(high)` is indistinguishable from `(beta)`; the
    // vendor's real value list has always enumerated, so a lone token falls
    // back to the snapshot instead of publishing a one-level ladder.
    const help = ["  --effort <level>                      Effort level (high)", ""].join("\n");
    expect(parseClaudeEffortHelp(help)).toBeNull();
  });

  it("anchors on the --effort flag TOKEN, not any line containing the substring", () => {
    // `--effort-budget` contains "--effort"; a substring match anchored the
    // parse on the WRONG flag's block and read its parenthetical as the ladder.
    const help = [
      "  --effort-budget <n>                   Token budget for effort (tokens, dollars)",
      "  --effort <level>                      Effort level for the current session",
      "                                        (low, medium, high, xhigh, max)",
    ].join("\n");
    expect(parseClaudeEffortHelp(help)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("a malformed token inside the value list fails the WHOLE parse — codex probe policy", () => {
    // Skipping the token instead would publish a silently NARROWED ladder as
    // live (an over-long or prose token next to real levels), so the parse
    // returns null and the recorded snapshot answers — freshness lost, never
    // capability. Same reviewed policy as the codex `model/list` probe.
    const overlong = [
      `  --effort <level>                      Effort level (low, ${"x".repeat(33)})`,
      "",
    ].join("\n");
    expect(parseClaudeEffortHelp(overlong)).toBeNull();
    const prose = [
      "  --effort <level>                      Effort level for the current session",
      "                                        (low, medium, high, default: high)",
    ].join("\n");
    expect(parseClaudeEffortHelp(prose)).toBeNull();
    const badChars = [
      "  --effort <level>                      Effort level (low, HIGH!, max)",
      "",
    ].join("\n");
    expect(parseClaudeEffortHelp(badChars)).toBeNull();
  });

  it("snapshot trust is exact-version, and an unknown/unparseable version never vouches", () => {
    expect(claudeSnapshotTrustedForVersion("2.1.281")).toBe(true);
    expect(claudeSnapshotTrustedForVersion("2.1.281 (Claude Code)")).toBe(true);
    expect(claudeSnapshotTrustedForVersion("2.1.165")).toBe(false);
    expect(claudeSnapshotTrustedForVersion("2.1.89")).toBe(false);
    // A LONGER dotted token is a different version, not a prefix match.
    expect(claudeSnapshotTrustedForVersion("2.1.281.1")).toBe(false);
    expect(claudeSnapshotTrustedForVersion("2.1.2810")).toBe(false);
    expect(claudeSnapshotTrustedForVersion(null)).toBe(false);
    expect(claudeSnapshotTrustedForVersion("claude (version unknown)")).toBe(false);
    const fallback = { levels: CLAUDE_EFFORT_SNAPSHOT, live: false };
    const same = claudeAdvertisedEffortsForRun(fallback, "2.1.281 (Claude Code)");
    expect(same).toEqual(CLAUDE_EFFORT_SNAPSHOT);
    expect(normalizeEffort("xhigh", same)).toBe("xhigh");
    expect(claudeAdvertisedEffortsForRun(fallback, "2.1.89 (Claude Code)")).toEqual([]);
    expect(normalizeEffort("xhigh", claudeAdvertisedEffortsForRun(fallback, "2.1.89"))).toBeNull();
  });

  it("a LIVE parse is the binary's own answer — trusted on any version, no gate", () => {
    const live = { levels: parseClaudeEffortHelp(HELP_2_1_89) ?? [], live: true };
    expect([...claudeAdvertisedEffortsForRun(live, "9.9.9")]).toEqual([
      "low",
      "medium",
      "high",
      "max",
    ]);
  });
});

function recordingAdapter(
  version: string,
  live: boolean,
  levels: readonly string[] = CLAUDE_EFFORT_SNAPSHOT,
) {
  const launches: string[][] = [];
  const adapter = createClaudeAdapter({
    detectVersion: async () => version,
    probeReadonlyProfile: async () => ({ supported: true, missingFlags: [], detail: "ok" }),
    probeAuthStatus: async () => ({
      loggedIn: true,
      authed: true,
      authMethod: "claude.ai",
      probeError: null,
    }),
    anthropicApiKey: () => null,
    claudeOAuthToken: () => null,
    probeEffortLevels: async () => ({ levels: [...levels], live }),
    runCliHarness: async function* (options): AsyncGenerator<HarnessEvent> {
      launches.push(options.args);
      yield {
        type: "completed",
        session_id: options.spec.session_id,
        ts: "2026-01-01T00:00:00.000Z",
      };
    },
  });
  return { adapter, launches };
}
function sentEffort(launches: string[][]) {
  expect(launches).toHaveLength(1);
  const [args] = launches;
  return args!.flatMap((arg, i) => (arg === "--effort" ? [args![i + 1]] : []));
}

describe("an effort dropped AFTER preflight is disclosed on the run (INV-105)", () => {
  it("claudeEffortIgnoredEvent yields the ignored-settings disclosure exactly when the flag is dropped", () => {
    const advertised = ["low", "medium", "high", "max"] as const; // a 2.1.89-shaped binary
    const seam = (hint: string | null) => ({ session_id: "s1", effort_hint: hint });
    expect(
      claudeEffortIgnoredEvent(seam("xhigh"), advertised, receipt("xhigh", advertised)),
    ).toBeNull();
    expect(
      claudeEffortClampedEvent(seam("xhigh"), advertised, receipt("xhigh", advertised))?.text,
    ).toContain("clamped to high:");
    expect(
      claudeEffortIgnoredEvent(seam("max"), advertised, receipt("max", advertised)),
    ).toBeNull();
    expect(claudeEffortIgnoredEvent(seam(null), advertised, receipt(null, advertised))).toBeNull();
    // A word neither Claude nor the shared order knows is dropped AND noted as such.
    const typo = receipt("ulta", advertised);
    expect(typo.resolution).toBe("rejected");
    expect(claudeEffortIgnoredEvent(seam("ulta"), advertised, typo)?.text).toContain(
      "outside the shared preference order",
    );
  });

  it("the RUN discloses a downward substitution when the installed ladder has a known gap", async () => {
    // Preflight passed `xhigh` against the manifest ladder; the INSTALLED
    // binary the run probes stops at `max` — the run must say so, not silently
    // execute at the vendor default.
    const { adapter, launches } = recordingAdapter("2.1.89", true, [
      "low",
      "medium",
      "high",
      "max",
    ]);
    const spec = xhighSpec("claude-effort-drop");
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(spec)) events.push(ev);
    const disclosure = events.find((ev) => Array.isArray(ev.payload?.["ignored_settings"]));
    expect(disclosure?.payload?.["ignored_settings"]).toEqual([
      expect.stringContaining("effort=xhigh"),
    ]);
    expect(sentEffort(launches)).toEqual(["high"]);
  });

  const xhighSpec = (sessionId: string) =>
    HarnessRunSpec.parse({
      session_id: sessionId,
      intent: "implement",
      prompt: "do it",
      cwd: "/repo",
      effort_hint: "xhigh",
      auth_preference: "auto",
    });

  it("a MISMATCHED-version snapshot fallback sends NO --effort flag and discloses the drop (INV-105)", async () => {
    // The confirmed C1 defect: installed 2.1.89, --help parse failed, the
    // 2.1.165 snapshot filled in, and `--effort xhigh` went to a binary that
    // rejects the level. The version gate must drop the flag and say so.
    const { adapter, launches } = recordingAdapter("2.1.89 (Claude Code)", false);
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(xhighSpec("claude-effort-snapshot-mismatch")))
      events.push(ev);
    expect(sentEffort(launches)).toEqual([]);
    expect(launches[0]).not.toContain("xhigh");
    const disclosure = events.find((ev) => Array.isArray(ev.payload?.["ignored_settings"]));
    expect(disclosure?.payload?.["ignored_settings"]).toEqual([
      expect.stringContaining("effort=xhigh"),
    ]);
    expect(disclosure?.payload?.["ignored_settings"]).toEqual([
      expect.stringContaining(CLAUDE_EFFORT_SNAPSHOT_VERIFIED_AGAINST),
    ]);
  });

  it("a SAME-version snapshot fallback keeps trusting the snapshot: the flag rides, nothing is disclosed", async () => {
    const { adapter, launches } = recordingAdapter(
      `${CLAUDE_EFFORT_SNAPSHOT_VERIFIED_AGAINST} (Claude Code)`,
      false,
    );
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(xhighSpec("claude-effort-snapshot-same-version")))
      events.push(ev);
    expect(sentEffort(launches)).toEqual(["xhigh"]);
    expect(events.find((ev) => Array.isArray(ev.payload?.["ignored_settings"]))).toBeUndefined();
  });
});

describe("an effort the resolution CLAMPED is disclosed too (INV-105) — the codex-symmetric seam", () => {
  const maxCapped = ["low", "medium", "high", "xhigh", "max"] as const; // 2.1.165-shaped binary
  /** The REAL run seam over a live-probed max-capped binary: one receipt for everything. */
  const runSeam = (hint: string | null) =>
    claudeRunEffortResolution(
      { session_id: "s1", effort_hint: hint },
      {
        probeEffortLevels: async () => ({ levels: [...maxCapped], live: true }),
        detectVersion: async () => "2.1.165 (Claude Code)",
      },
    );

  it.each([
    ["max", "exact"],
    ["ultra", "downward"],
    ["ulta", "rejected"],
    [null, "omitted"],
  ] as const)("keeps clamp and drop disclosures exclusive for %s", async (hint, expected) => {
    const { resolution } = await runSeam(hint);
    expect(resolution.resolution).toBe(expected);
    const spec = { session_id: "s1", effort_hint: hint };
    const clamp = claudeEffortClampedEvent(spec, maxCapped, resolution);
    const drop = claudeEffortIgnoredEvent(spec, maxCapped, resolution);
    if (hint === "ultra") expect(clamp?.text).toContain("clamped to max");
    else expect(clamp).toBeNull();
    if (hint === "ulta")
      expect(drop?.payload?.["ignored_settings"]).toEqual([expect.stringContaining("effort=ulta")]);
    else expect(drop).toBeNull();
  });
});

it("describes effort preparation without claiming a dispatch or observed vendor use", () => {
  const spec = { session_id: "prepared", effort_hint: "medium" };
  expect(
    claudeEffortClampedEvent(spec, ["low", "high"], receipt("medium", ["low", "high"]))?.text,
  ).toBe(
    "[effort] clamped: effort=medium (clamped to low: the requested level is not advertised by the installed claude CLI (it advertises: low, high), so preparation selected low, the resolved supported level)",
  );
  expect(claudeEffortIgnoredEvent(spec, [], receipt("medium", []))?.text).toContain(
    "no effort flag is prepared; the vendor default is left unspecified",
  );
});

describe("the RUN adapts shared-order words onto the installed ladder and refuses only unknown words", () => {
  const specFor = (hint: string) =>
    HarnessRunSpec.parse({
      session_id: `claude-shared-${hint}`,
      intent: "implement",
      prompt: "do it",
      cwd: "/repo",
      effort_hint: hint,
      auth_preference: "auto",
    });

  it.each([
    ["ultra", "max", "downward"],
    ["none", "low", "floor"],
    ["minimal", "low", "floor"],
  ] as const)(
    "%s on a max-capped binary starts with --effort %s (%s), receipt == argv",
    async (hint, sent, resolution) => {
      const { adapter, launches } = recordingAdapter("2.1.281 (Claude Code)", true);
      const events: HarnessEvent[] = [];
      for await (const ev of adapter.run(specFor(hint))) events.push(ev);
      // The run STARTED (the 2026-10-04 incident was a typed refusal here).
      expect(sentEffort(launches)).toEqual([sent]);
      const receipts = events.filter((ev) => Array.isArray(ev.payload?.["ignored_settings"]));
      expect(receipts).toHaveLength(1);
      const [disclosed] = receipts;
      expect(disclosed?.type).toBe("status");
      expect(disclosed?.text).toContain(`clamped to ${sent}:`);
      expect(disclosed?.effort_resolution).toMatchObject({
        requested: hint,
        submitted: sent,
        resolution,
        source: "live_probe",
        parameter: "--effort",
      });
      expect(disclosed?.effort_resolution?.reason).toContain("shared preference order");
      expect(disclosed?.payload?.["ignored_settings"]).toEqual([
        expect.stringContaining(`effort=${hint} (clamped to ${sent}:`),
      ]);
      expect(disclosed?.payload?.["ignored_settings"]).toEqual([
        expect.stringContaining("shared preference order"),
      ]);
    },
  );

  it("a word outside both orders is still refused before spawn (knob route)", async () => {
    const { adapter, launches } = recordingAdapter("2.1.281 (Claude Code)", true);
    const events: HarnessEvent[] = [];
    const run = (async () => {
      for await (const ev of adapter.run(specFor("ulta"))) events.push(ev);
    })();
    await expect(run).rejects.toThrow(EffortPreferenceRejectedError);
    await expect(run).rejects.toThrow(/cannot place/);
    expect(launches).toEqual([]);
    expect(events.at(-1)?.effort_resolution?.reason).toContain("cannot place");
    expect(events.at(-1)?.effort_resolution).toMatchObject({
      requested: "ulta",
      submitted: null,
      resolution: "rejected",
    });
    expect(events.at(-1)?.effort_resolution?.reason).toContain(
      "outside the shared preference order",
    );
  });
});

describe("the --help and --version children carry no provider credential or selector", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  }, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

  it.skipIf(process.platform === "win32")(
    "spawns both without the daemon's provider credentials or selectors, PATH and config kept",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "claudexor-effort-env-"));
      dirs.push(dir);
      const bin = join(dir, "claude-stub");
      // Record presence only, never the child's environment or any value.
      writeFileSync(
        bin,
        "#!/bin/sh\n" +
          'printf "%s\\n" "${ANTHROPIC_PROFILE+set}" "${ANTHROPIC_CUSTOM_HEADERS+set}" ' +
          '"${CLAUDE_CODE_OAUTH_REFRESH_TOKEN+set}" "${CLAUDE_CODE_USE_BEDROCK+set}" ' +
          '"${OPENAI_API_KEY+set}" "${CODEX_ACCESS_TOKEN+set}" ' +
          '"${PATH:+present}" "${CLAUDE_CONFIG_DIR:+present}" > ' +
          shellQuote(dir) +
          '/"$1".env\n' +
          'if [ "$1" = "--version" ]; then echo 2.1.89; else echo "  --effort <level> (low, high)"; fi\n',
      );
      chmodSync(bin, 0o755);
      vi.resetModules();
      vi.stubEnv("CLAUDEXOR_CLAUDE_BIN", bin);
      vi.stubEnv("ANTHROPIC_PROFILE", "work");
      vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", "x-api-key: k");
      vi.stubEnv("CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "refresh");
      vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
      // Synthetic placeholders: another vendor's credential reaches neither child.
      vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-key");
      vi.stubEnv("CODEX_ACCESS_TOKEN", "synthetic-codex-token");
      vi.stubEnv("CLAUDE_CONFIG_DIR", join(dir, "config"));
      const { detectClaudeVersion, probeClaudeEffortLevels } = await import("./effort-probe.js");
      expect(await detectClaudeVersion()).toBe("2.1.89");
      expect(await probeClaudeEffortLevels()).toEqual({ levels: ["low", "high"], live: true });
      for (const question of ["--version", "--help"]) {
        const env = readFileSync(join(dir, `${question}.env`), "utf8");
        expect(env).toBe("\n\n\n\n\n\npresent\npresent\n");
      }
    },
  );
});
