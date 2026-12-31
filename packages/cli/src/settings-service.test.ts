import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ControlSettingsUpdateRequest, GlobalConfig } from "@claudexor/schema";
import type { GlobalConfig as GlobalConfigT } from "@claudexor/schema";
import { rmSync as __rmSyncReap } from "node:fs";
import { afterAll as __afterAllReap } from "vitest";

// W-h: reap every temp dir this suite creates so the gate stops leaking tmpdirs.
const __reapDirs: string[] = [];
function reapMk(...args: Parameters<typeof mkdtempSync>): string {
  const dir = mkdtempSync(...args);
  __reapDirs.push(dir);
  return dir;
}
__afterAllReap(() => {
  for (const dir of __reapDirs.splice(0)) __rmSyncReap(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

// HERMETIC codex stub: the adapter resolves its binary (CLAUDEXOR_CODEX_BIN)
// at MODULE LOAD, and codex discover() hard-requires `--version` to answer.
// Without this stub the suite silently depended on a real codex install —
// green on dev machines, red on CI runners. The manifest truth source
// (static known_models) is what these tests exercise; the stub only answers
// the liveness probes. Env is set BEFORE the dynamic import below so the
// adapter picks it up.
const stubDir = reapMk(join(tmpdir(), "claudexor-codex-stub-"));
const stubBin = join(stubDir, "codex");
writeFileSync(
  stubBin,
  '#!/bin/sh\ncase "$1" in\n  --version) echo "codex-cli 0.0.0-stub" ;;\n  *) exit 1 ;;\nesac\n',
);
chmodSync(stubBin, 0o755);
process.env["CLAUDEXOR_CODEX_BIN"] = stubBin;
// AGY has no unscoped account; its dated manifest hints admit listed models
// while the accepted advisory contract discloses unlisted explicit requests.
const agyBin = join(stubDir, "agy");
writeFileSync(
  agyBin,
  '#!/bin/sh\ncase "$1" in\n  --version) echo "agy 0.0.0-stub" ;;\n  *) exit 1 ;;\nesac\n',
);
chmodSync(agyBin, 0o755);
process.env["CLAUDEXOR_AGY_BIN"] = agyBin;
const {
  applyHarnessSettingsPatches,
  assertModelContextPairsValid,
  assertSettingsPatchValid,
  commitSettingsUpdate,
  settingsControlServices,
  settingsSnapshot,
} = await import("./settings-service.js");
const { removeProfileFromRegistry } = await import("./profile-registration.js");
const { loadConfig, updateGlobalConfig } = await import("@claudexor/config");

describe("startup-frozen concurrency projection", () => {
  it("shows configured versus effective caps and restartRequired", () => {
    const dir = reapMk(join(tmpdir(), "claudexor-concurrency-settings-"));
    const prev = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = dir;
    try {
      updateGlobalConfig((cfg) => ({
        ...cfg,
        runtime: { ...cfg.runtime, max_concurrent: 30 },
      }));
      const snapshot = settingsSnapshot("/tmp/no-project", {
        max_concurrent: 24,
        max_concurrent_non_model_jobs: "unlimited",
        max_concurrent_model_operations: "unlimited",
        max_parallel_candidates: 4,
        max_deep_scan_width: 8,
        max_council_members: 4,
      });
      expect(snapshot.runtime.concurrency).toMatchObject({
        configured: expect.objectContaining({ maxConcurrent: 30 }),
        effective: expect.objectContaining({ maxConcurrent: 24 }),
        restartRequired: true,
      });
    } finally {
      if (prev === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
      else process.env.CLAUDEXOR_CONFIG_DIR = prev;
    }
  });
});

/** The daemon POST /settings validation core, tested offline
 * against the codex manifest truth source (static known_models). */
describe("assertSettingsPatchValid", () => {
  // `current` is REQUIRED now (a caller can no longer opt out of the D-9 fence);
  // an `auto` goal with no tiers never trips the invariant, so these patch-local
  // truth checks (harness ids / models / effort) reach their throw as before.
  // Empty stored harnesses = every per-harness default (null model, null effort).
  const AUTO_NO_TIERS = { goal: "auto" as const, qualityTiers: {}, harnesses: {} };

  it("rejects fake harness ids everywhere they could persist", async () => {
    await expect(
      assertSettingsPatchValid(
        ControlSettingsUpdateRequest.parse({ primaryHarness: "fake-success" }),
        AUTO_NO_TIERS,
      ),
    ).rejects.toThrow(/not a real registered harness/);
    await expect(
      assertSettingsPatchValid(
        ControlSettingsUpdateRequest.parse({ eligibleHarnesses: ["codex", "fake-implement"] }),
        AUTO_NO_TIERS,
      ),
    ).rejects.toThrow(/not a real registered harness/);
    await expect(
      assertSettingsPatchValid(
        ControlSettingsUpdateRequest.parse({
          harnesses: { "fake-success": { defaultModel: "fake-model" } },
        }),
        AUTO_NO_TIERS,
      ),
    ).rejects.toThrow(/not persistable/);
    await expect(
      assertSettingsPatchValid(
        ControlSettingsUpdateRequest.parse({
          qualityTiers: {
            implement: [[{ harness: "fake-success", model: "fake-model", effort: "high" }]],
          },
        }),
        AUTO_NO_TIERS,
      ),
    ).rejects.toThrow(/quality tier for 'implement' names unknown harness 'fake-success'/);
  });

  it("refuses an effort outside the declared ladder", async () => {
    // raw-api discovers without a vendor binary and declares NO effort ladder;
    // its discover() only checks key PRESENCE, so a dummy keeps this hermetic.
    const prev = process.env["OPENAI_API_KEY"];
    process.env["OPENAI_API_KEY"] = "sk-test-canary-dummy";
    try {
      await expect(
        assertSettingsPatchValid(
          ControlSettingsUpdateRequest.parse({ harnesses: { "raw-api": { effort: "high" } } }),
          AUTO_NO_TIERS,
        ),
      ).rejects.toThrow(/declares no effort ladder/);
    } finally {
      if (prev === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prev;
    }
  });

  describe("context selectors judge their own level from the strings alone", () => {
    // Every refusal here comes before the tier or per-harness truth read, and the
    // accepted Cursor writes touch only effort, which reads no Cursor list: no
    // vendor CLI is spawned.
    const SELECTOR = "context/1m/gemini-4-neon-xhigh";
    const patchCursor = (settings: Record<string, unknown>) =>
      ControlSettingsUpdateRequest.parse({ harnesses: { cursor: settings } });
    const storedCursor = (settings: Record<string, unknown>) => ({
      ...AUTO_NO_TIERS,
      harnesses: applyHarnessSettingsPatches({}, patchCursor(settings).harnesses!),
    });
    const refused = (message: string) => ({
      status: 400,
      code: "invalid_request",
      message: expect.stringContaining(message),
    });

    it("refuses a default pair whose effort names another level, and a malformed selector", async () => {
      await expect(
        assertSettingsPatchValid(
          patchCursor({ defaultModel: SELECTOR, effort: "low" }),
          AUTO_NO_TIERS,
        ),
      ).rejects.toMatchObject(
        refused(
          `harness 'cursor' defaultModel '${SELECTOR}' was refused: effort "low" contradicts the level "xhigh"`,
        ),
      );
      await expect(
        assertSettingsPatchValid(
          patchCursor({ defaultModel: "context/1m/gemini 4 neon-xhigh" }),
          AUTO_NO_TIERS,
        ),
      ).rejects.toMatchObject(refused("the grammar is `context/<context>/<level id>`"));
    });

    it("judges the merged pair: an effort-only write over a stored selector, and a fallback", async () => {
      const stored = storedCursor({ defaultModel: SELECTOR });
      await expect(
        assertSettingsPatchValid(patchCursor({ effort: "low" }), stored),
      ).rejects.toMatchObject(refused(`contradicts the level "xhigh"`));
      // The selector's own level, or no effort at all, is the valid pair.
      for (const effort of ["xhigh", null])
        await expect(
          assertSettingsPatchValid(patchCursor({ effort }), stored),
        ).resolves.toBeDefined();
      await expect(
        assertSettingsPatchValid(
          patchCursor({ fallbackModel: SELECTOR }),
          storedCursor({ effort: "high" }),
        ),
      ).rejects.toMatchObject(
        refused(`harness 'cursor' fallbackModel '${SELECTOR}' was refused: effort "high"`),
      );
      // A write touching neither half leaves stored drift alone, as for every pair.
      await expect(
        assertSettingsPatchValid(
          patchCursor({ enabled: false }),
          storedCursor({ defaultModel: SELECTOR, effort: "low" }),
        ),
      ).resolves.toBeDefined();
    });

    it("refuses a quality tier route whose effort contradicts its selector before reading a list", async () => {
      await expect(
        assertSettingsPatchValid(
          ControlSettingsUpdateRequest.parse({
            qualityTiers: {
              implement: [[{ harness: "cursor", model: SELECTOR, effort: "high" }]],
            },
          }),
          AUTO_NO_TIERS,
        ),
      ).rejects.toMatchObject(
        refused(
          `quality tier route 'cursor' for 'implement' model '${SELECTOR}' was refused: effort "high"`,
        ),
      );
    });

    it("re-judges the merged pair under the lock exactly as before it", () => {
      // A racing write may have stored the other half since the pre-lock pass.
      const raced = applyHarnessSettingsPatches(
        {},
        patchCursor({ defaultModel: SELECTOR, effort: "low" }).harnesses!,
      );
      expect(() => assertModelContextPairsValid(raced, patchCursor({ effort: "low" }))).toThrow(
        /contradicts the level "xhigh"/,
      );
      const untouched = patchCursor({ enabled: false });
      expect(() => assertModelContextPairsValid(raced, untouched)).not.toThrow();
    });

    it("keeps the same string an ordinary manual id on a harness that does not expand it", async () => {
      const notes: string[] = [];
      await expect(
        assertSettingsPatchValid(
          ControlSettingsUpdateRequest.parse({
            harnesses: { codex: { defaultModel: "context/1m/gpt-5.5-xhigh", effort: "low" } },
          }),
          AUTO_NO_TIERS,
          notes,
        ),
      ).resolves.toBeDefined();
      expect(notes).toEqual([expect.stringContaining("forwarded to the vendor")]);
    }, 30_000); // codex discover() spawns the (stubbed) vendor CLI
  });

  it("D-9/#22: merged-effective quality routing with zero tiers is a 4xx config_error at write", async () => {
    const emptyTiers = ControlSettingsUpdateRequest.parse({}).qualityTiers ?? {};
    // (a) Patch flips the goal to quality over empty stored tiers → refused.
    await expect(
      assertSettingsPatchValid(ControlSettingsUpdateRequest.parse({ routingGoal: "quality" }), {
        goal: "auto",
        qualityTiers: emptyTiers,
        harnesses: {},
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "config_error",
      message: expect.stringContaining(
        "quality routing requires at least one configured quality tier",
      ),
    });
    await expect(
      assertSettingsPatchValid(
        ControlSettingsUpdateRequest.parse({ routingGoal: "auto", qualityTiers: {} }),
        AUTO_NO_TIERS,
      ),
    ).resolves.toBeDefined();
    // (b) Clearing the tiers while quality is already active → refused.
    const oneTier = ControlSettingsUpdateRequest.parse({
      qualityTiers: { implement: [[{ harness: "codex", model: "gpt-5.5", effort: "high" }]] },
    }).qualityTiers!;
    await expect(
      assertSettingsPatchValid(ControlSettingsUpdateRequest.parse({ qualityTiers: {} }), {
        goal: "quality",
        qualityTiers: oneTier,
        harnesses: {},
      }),
    ).rejects.toMatchObject({ status: 400, code: "config_error" });
    // (c) A valid tier set with a quality goal is accepted.
    await expect(
      assertSettingsPatchValid(
        ControlSettingsUpdateRequest.parse({
          routingGoal: "quality",
          qualityTiers: { implement: [[{ harness: "codex", model: "gpt-5.5", effort: "high" }]] },
        }),
        { goal: "auto", qualityTiers: emptyTiers, harnesses: {} },
      ),
    ).resolves.toBeDefined();
    // (d) The stored tiers carry the goal even when the patch omits them.
    await expect(
      assertSettingsPatchValid(ControlSettingsUpdateRequest.parse({ routingGoal: "quality" }), {
        goal: "auto",
        qualityTiers: oneTier,
        harnesses: {},
      }),
    ).resolves.toBeDefined();
  }, 30_000); // codex discover() spawns the vendor CLI to validate the tier route

  it("rejects the retired Active-account patch key at the strict schema (F1: Active removed)", () => {
    // The Active account concept is gone: the per-harness patch no longer
    // accepts activeProfileId, so a strict parse 400s rather than persisting it.
    expect(() =>
      ControlSettingsUpdateRequest.parse({
        harnesses: { codex: { activeProfileId: "ghost-account" } },
      }),
    ).toThrow();
  });
});

describe("applyHarnessSettingsPatches", () => {
  it("merges real-harness patches and rejects unknown/fake ids", () => {
    const merged = applyHarnessSettingsPatches(
      {},
      {
        codex: ControlSettingsUpdateRequest.parse({ harnesses: { codex: { enabled: false } } })
          .harnesses!["codex"]!,
      },
    );
    expect(merged["codex"]?.enabled).toBe(false);
    expect(() => applyHarnessSettingsPatches({}, { "fake-success": { enabled: false } })).toThrow(
      /unknown harness id 'fake-success'/,
    );
  });
});

describe("profileLimitAction (INV-135 auto-switch toggle)", () => {
  it.each([
    ["fail", "rotate", ["work", "personal"], 0.8],
    ["rotate", "auto", ["work"], 0.8],
    ["fail", undefined, [], 0.9],
  ] as const)(
    "preserves profile order and headroom for %s → %s",
    (from, action, ids, threshold) => {
      const current = GlobalConfig.parse({
        harnesses: {
          codex: {
            profile_policy: {
              limit_action: from,
              rotation_eligible: ids,
              headroom_threshold: threshold,
            },
          },
        },
      }).harnesses;
      const patch = (change: Record<string, unknown>) =>
        ControlSettingsUpdateRequest.parse({ harnesses: { codex: change } }).harnesses;
      const updated =
        action === undefined
          ? current
          : applyHarnessSettingsPatches(current, patch({ profileLimitAction: action }));
      const expected = {
        limit_action: action ?? from,
        rotation_eligible: ids,
        headroom_threshold: threshold,
      };
      if (action !== undefined) expect(updated["codex"]?.profile_policy).toEqual(expected);
      const untouched = applyHarnessSettingsPatches(updated, patch({ enabled: false }));
      expect(untouched["codex"]?.profile_policy).toEqual(expected);
    },
  );
});

describe("commitSettingsUpdate atomic validate+write (A-1 TOCTOU race)", () => {
  const oneTierPatch = () =>
    ControlSettingsUpdateRequest.parse({
      qualityTiers: { implement: [[{ harness: "codex", model: "gpt-5.5", effort: "high" }]] },
    });

  /** Run `fn` against a FRESH isolated config dir seeded with `seedRouting`
   * (and, optionally, a stored per-harness model/effort pair). */
  async function withSeededConfig(
    seedRouting: {
      goal: "auto" | "economy" | "quality";
      qualityTiers: unknown;
      harnesses?: GlobalConfigT["harnesses"];
    },
    fn: (root: string) => Promise<void>,
  ): Promise<void> {
    const prev = process.env.CLAUDEXOR_CONFIG_DIR;
    const dir = reapMk(join(tmpdir(), "claudexor-settings-race-"));
    process.env.CLAUDEXOR_CONFIG_DIR = dir;
    try {
      updateGlobalConfig((cfg) => ({
        ...cfg,
        harnesses: seedRouting.harnesses ?? cfg.harnesses,
        routing: {
          ...cfg.routing,
          goal: seedRouting.goal,
          quality_tiers: seedRouting.qualityTiers as typeof cfg.routing.quality_tiers,
        },
      }));
      // The repo root only supplies (absent) project config; global config lives
      // in the isolated dir above.
      await fn(dir);
    } finally {
      if (prev === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
      else process.env.CLAUDEXOR_CONFIG_DIR = prev;
    }
  }

  it("persists an explicit timeout or null across unrelated writes", async () => {
    await withSeededConfig({ goal: "auto", qualityTiers: {} }, async (root) => {
      for (const [patch, expected] of [
        [{ interactionTimeoutMs: 123000 }, 123000],
        [{}, 123000],
        [{ interactionTimeoutMs: null }, null],
        [{}, null],
      ] as const) {
        await commitSettingsUpdate(root, ControlSettingsUpdateRequest.parse(patch));
        expect(loadConfig(root).global.interaction_timeout_ms).toBe(expected);
      }
    });
  });

  it("writes the account order only while it is not the default (INV-135)", async () => {
    await withSeededConfig({ goal: "auto", qualityTiers: {} }, async (root) => {
      const save = async (codex: Record<string, unknown>) => {
        await commitSettingsUpdate(
          root,
          ControlSettingsUpdateRequest.parse({ harnesses: { codex } }),
        );
        return {
          stored: loadConfig(root).global.harnesses["codex"]?.profile_policy,
          inFile: readFileSync(join(root, "config.yaml"), "utf8").includes("weekly_reset_first"),
        };
      };
      const policy = { limit_action: "auto", rotation_eligible: [], headroom_threshold: 1 };
      expect(await save({ web: "off" })).toEqual({ stored: policy, inFile: false });
      const opted = { stored: { ...policy, order: "weekly_reset_first" }, inFile: true };
      expect(await save({ profileOrder: "weekly_reset_first" })).toEqual(opted);
      // An unrelated save and the neighboring auto-switch control keep it.
      expect(await save({ web: "auto" })).toEqual(opted);
      expect(await save({ profileLimitAction: "rotate" })).toEqual({
        stored: { ...opted.stored, limit_action: "rotate" },
        inFile: true,
      });
      // Default has no stored form, so an engine without the key can read the file again.
      expect(await save({ profileOrder: "default" })).toEqual({
        stored: { ...policy, limit_action: "rotate" },
        inFile: false,
      });
      expect(() =>
        ControlSettingsUpdateRequest.parse({ harnesses: { codex: { profileOrder: "soonest" } } }),
      ).toThrow();
      // Without a weekly usage report the order would change nothing (INV-023).
      const orders = settingsSnapshot(root).profileOrders;
      expect(Object.keys(orders)).toEqual(["agy", "claude", "codex"]);
      const cursor = (profileOrder: string) =>
        commitSettingsUpdate(
          root,
          ControlSettingsUpdateRequest.parse({ harnesses: { cursor: { profileOrder } } }),
        );
      await expect(cursor("weekly_reset_first")).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining("harness 'cursor' reports no weekly usage"),
      });
      await expect(cursor("default")).resolves.toBeDefined();
    });
  });

  function seedPolicyProfiles() {
    const profileFixture = (harness_id: string, profile_id: string) => ({
      harness_id,
      profile_id,
      display_name: profile_id,
      credential_kind: "config_dir_login",
      isolation_locator: `/fixture/${harness_id}-${profile_id}`,
    });
    updateGlobalConfig((cfg) =>
      GlobalConfig.parse({
        ...cfg,
        credential_profiles: [
          profileFixture("claude", "work"),
          { ...profileFixture("claude", "two"), enabled: false },
          profileFixture("codex", "work"),
          profileFixture("cursor", "work"),
          {
            harness_id: "claude",
            profile_id: "paid",
            display_name: "Paid",
            credential_kind: "api_key",
            secret_ref: "anthropic:paid",
          },
        ],
        harnesses: {
          claude: {
            profile_policy: {
              order: "weekly_reset_first",
              limit_action: "ask",
              headroom_threshold: 0.9,
              rotation_eligible: ["work", "two"],
            },
          },
        },
      }),
    );
  }

  it("writes and clears one account policy without replacing its siblings or the order", async () => {
    await withSeededConfig({ goal: "auto", qualityTiers: {} }, async (root) => {
      const changed = vi.fn();
      const service = settingsControlServices(root, undefined, changed);
      expect((await service.settings()).profilePolicySupport.claude).toContain("skipExtraUsage");
      seedPolicyProfiles();
      const save = (claude: unknown) => service.updateSettings({ harnesses: { claude } });
      const stored = () => loadConfig(root).global.harnesses.claude!.profile_policy;
      const prior = stored();
      const clear = { profileId: "work", role: "auto", weeklyKeepPercent: 0 };
      const first = await save({
        accountPolicy: { ...clear, role: "manual", weeklyKeepPercent: 25 },
        prioritizeExpiringBonus: true,
        skipExtraUsage: true,
      });
      expect(first.notes).toEqual([]);
      expect(first.harnesses.claude).toMatchObject({
        accountPolicies: { work: { role: "manual", weeklyKeepPercent: 25 } },
        prioritizeExpiringBonus: true,
        skipExtraUsage: true,
      });
      await save({ accountPolicy: { ...clear, profileId: "two", role: "reserve" } });
      await save({ web: "off" });
      await save({ accountPolicy: { ...clear, weeklyKeepPercent: 20 } });
      expect(stored()).toStrictEqual({
        ...prior,
        skip_extra_usage: true,
        prioritize_expiring_bonus: true,
        accounts: { work: { weekly_keep_percent: 20 }, two: { role: "reserve" } },
      });
      const next = await save({ accountPolicy: clear, skipExtraUsage: false });
      expect(next.harnesses.claude).toMatchObject({
        skipExtraUsage: false,
        prioritizeExpiringBonus: true,
      });
      expect(stored()).toStrictEqual({
        ...prior,
        prioritize_expiring_bonus: true,
        accounts: { two: { role: "reserve" } },
      });
      const last = await save({
        accountPolicy: { ...clear, profileId: "two" },
        prioritizeExpiringBonus: false,
      });
      expect(last.harnesses.claude).toMatchObject({
        accountPolicies: {},
        prioritizeExpiringBonus: false,
      });
      expect(stored()).toStrictEqual(prior);
      expect(readFileSync(join(root, "config.yaml"), "utf8")).not.toMatch(
        /accounts:|prioritize_expiring_bonus|skip_extra_usage/,
      );
      expect(changed).toHaveBeenCalledTimes(6);
    });
  });

  it("merges concurrent role and reserve edits under the lock and clears them separately", async () => {
    await withSeededConfig({ goal: "auto", qualityTiers: {} }, async (root) => {
      seedPolicyProfiles();
      const service = settingsControlServices(root, undefined, () => {});
      const save = (fields: { role?: string; weeklyKeepPercent?: number }) =>
        service.updateSettings({
          harnesses: { claude: { accountPolicy: { profileId: "work", ...fields } } },
        });
      const stored = () => loadConfig(root).global.harnesses.claude!.profile_policy.accounts;
      await Promise.all([save({ weeklyKeepPercent: 20 }), save({ role: "reserve" })]);
      expect(stored()).toStrictEqual({ work: { role: "reserve", weekly_keep_percent: 20 } });
      await save({ role: "auto" });
      expect(stored()).toStrictEqual({ work: { weekly_keep_percent: 20 } });
      await Promise.all([save({ role: "manual" }), save({ weeklyKeepPercent: 10 })]);
      expect(stored()).toStrictEqual({ work: { role: "manual", weekly_keep_percent: 10 } });
      await save({ weeklyKeepPercent: 0 });
      expect(stored()).toStrictEqual({ work: { role: "manual" } });
      await save({ role: "auto" });
      expect(stored()).toBeUndefined();
    });
  });

  it("rejects unsupported account policy controls, unknown and paid rows without a partial write", async () => {
    await withSeededConfig({ goal: "auto", qualityTiers: {} }, async (root) => {
      seedPolicyProfiles();
      const changed = vi.fn();
      const service = settingsControlServices(root, undefined, changed);
      const accountPolicy = { profileId: "work", role: "manual", weeklyKeepPercent: 0 };
      const initial = readFileSync(join(root, "config.yaml"), "utf8");
      for (const harnesses of [
        { claude: { accountPolicy: { ...accountPolicy, profileId: "paid" } } },
        { codex: { accountPolicy: { ...accountPolicy, profileId: "two", role: "auto" } } },
        { cursor: { accountPolicy: { ...accountPolicy, weeklyKeepPercent: 1 } } },
        { cursor: { prioritizeExpiringBonus: false } },
        { codex: { skipExtraUsage: true } },
      ]) {
        await expect(
          service.updateSettings({ harnesses, interactionTimeoutMs: 1212 }),
        ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
      }
      expect(changed).not.toHaveBeenCalled();
      expect(readFileSync(join(root, "config.yaml"), "utf8")).toEqual(initial);
      const result = await service.updateSettings({ harnesses: { cursor: { accountPolicy } } });
      expect(result.harnesses.cursor).toMatchObject({
        accountPolicies: { work: { role: "manual" } },
      });
      expect(result.harnesses.cursor).not.toHaveProperty("skipExtraUsage");
    });
  });

  it("keeps Claude token roles editable but rejects a weekly reserve atomically", async () => {
    await withSeededConfig({ goal: "auto", qualityTiers: {} }, async (root) => {
      updateGlobalConfig((cfg) =>
        GlobalConfig.parse({
          ...cfg,
          credential_profiles: [
            {
              harness_id: "claude",
              profile_id: "token",
              display_name: "Token",
              credential_kind: "oauth_token",
              secret_ref: "claude_oauth:token",
            },
          ],
        }),
      );
      const changed = vi.fn();
      const service = settingsControlServices(root, undefined, changed);
      const save = (fields: { role?: string; weeklyKeepPercent?: number }) =>
        service.updateSettings({
          harnesses: {
            claude: { accountPolicy: { profileId: "token", ...fields } },
          },
        });
      expect((await save({ role: "manual" })).harnesses.claude?.accountPolicies).toEqual({
        token: { role: "manual" },
      });
      const prior = readFileSync(join(root, "config.yaml"), "utf8");
      for (const fields of [{ weeklyKeepPercent: 20 }, { role: "reserve", weeklyKeepPercent: 20 }])
        await expect(save(fields)).rejects.toMatchObject({
          status: 400,
          code: "invalid_request",
          message: expect.stringContaining("claude/token"),
        });
      expect(readFileSync(join(root, "config.yaml"), "utf8")).toBe(prior);
      expect(changed).toHaveBeenCalledTimes(1);
      const result = await save({ role: "reserve", weeklyKeepPercent: 0 });
      expect(result.harnesses.claude?.accountPolicies).toEqual({
        token: { role: "reserve" },
      });
      expect((await save({ role: "auto" })).harnesses.claude?.accountPolicies).toEqual({});
    });
  });

  it("deletes one account policy in the registry transaction and rechecks a racing clear", async () => {
    await withSeededConfig({ goal: "auto", qualityTiers: {} }, async (root) => {
      seedPolicyProfiles();
      const accountPolicy = { profileId: "work", role: "reserve", weeklyKeepPercent: 10 };
      const save = (harnesses: unknown) =>
        commitSettingsUpdate(root, ControlSettingsUpdateRequest.parse({ harnesses }));
      await Promise.all([
        save({ claude: { accountPolicy, skipExtraUsage: true }, codex: { accountPolicy } }),
        save({ claude: { accountPolicy: { ...accountPolicy, profileId: "two" } } }),
      ]);
      const pending = save({
        claude: { accountPolicy: { ...accountPolicy, role: "auto", weeklyKeepPercent: 0 } },
      });
      removeProfileFromRegistry("claude", "work");
      await expect(pending).rejects.toMatchObject({ status: 400, code: "invalid_request" });
      const { claude, codex } = loadConfig(root).global.harnesses;
      const stored = { role: "reserve", weekly_keep_percent: 10 };
      expect(claude!.profile_policy.accounts).toStrictEqual({ two: stored });
      expect(claude!.profile_policy.rotation_eligible).toEqual(["two"]);
      expect(claude!.profile_policy.skip_extra_usage).toBe(true);
      expect(codex!.profile_policy.accounts).toStrictEqual({ work: stored });
      removeProfileFromRegistry("claude", "two");
      expect(loadConfig(root).global.harnesses.claude!.profile_policy).not.toHaveProperty(
        "accounts",
      );
    });
  });

  it("binds queued edits to the displayed registration before and inside the lock", async () => {
    await withSeededConfig({ goal: "auto", qualityTiers: {} }, async (root) => {
      seedPolicyProfiles();
      const registration = {
        credential_kind: "config_dir_login",
        isolation_locator: "/fixture/claude-work",
        created_at: "2026-12-15T00:00:00Z",
      };
      const replace = (created_at: string, enabled: boolean) =>
        updateGlobalConfig((cfg) => ({
          ...cfg,
          credential_profiles: cfg.credential_profiles.map((row) =>
            row.harness_id === "claude" && row.profile_id === "work"
              ? { ...row, display_name: "Renamed", enabled, created_at }
              : row,
          ),
        }));
      const service = settingsControlServices(root, undefined, () => {});
      const save = (patch: object, expectedRegistration: object) =>
        service.updateSettings({
          harnesses: {
            claude: { accountPolicy: { profileId: "work", ...patch, expectedRegistration } },
          },
        });
      const clear = { role: "auto", weeklyKeepPercent: 0 };
      const expected = { role: "manual", weeklyKeepPercent: 20 };
      const refused = { status: 400, code: "invalid_request" };
      replace(registration.created_at, false);
      const saved = await save(expected, registration);
      expect(saved.harnesses.claude.accountPolicies?.work).toEqual(expected);
      await expect(
        save(clear, { ...registration, isolation_locator: "/fixture/other" }),
      ).rejects.toMatchObject(refused);
      replace(registration.created_at, true);
      const pending = save(clear, registration);
      // The replacement uses the exact same login directory and profile id.
      replace("2026-12-29T00:00:00Z", true);
      await expect(pending).rejects.toMatchObject(refused);
      await expect(save({ weeklyKeepPercent: 0 }, registration)).rejects.toMatchObject(refused);
      await expect(save({ role: "auto" }, registration)).rejects.toMatchObject(refused);
      expect((await service.settings()).harnesses.claude.accountPolicies?.work).toEqual(expected);
    });
  });

  it("keeps a replacement account policy when a clear was validated for the previous registration", async () => {
    await withSeededConfig({ goal: "auto", qualityTiers: {} }, async (root) => {
      seedPolicyProfiles();
      const save = (role: string) =>
        commitSettingsUpdate(
          root,
          ControlSettingsUpdateRequest.parse({
            harnesses: {
              claude: { accountPolicy: { profileId: "work", role, weeklyKeepPercent: 0 } },
            },
          }),
        );
      await save("reserve");
      const pending = save("auto");
      removeProfileFromRegistry("claude", "work");
      updateGlobalConfig((cfg) =>
        GlobalConfig.parse({
          ...cfg,
          credential_profiles: [
            ...cfg.credential_profiles,
            {
              profile_id: "work",
              display_name: "Replacement",
              harness_id: "claude",
              credential_kind: "config_dir_login",
              isolation_locator: "/fixture/replacement",
            },
          ],
          harnesses: {
            ...cfg.harnesses,
            claude: {
              ...cfg.harnesses.claude,
              profile_policy: {
                ...cfg.harnesses.claude.profile_policy,
                accounts: { work: { role: "manual" } },
              },
            },
          },
        }),
      );
      await expect(pending).rejects.toThrow(/changed during the update/);
      expect(loadConfig(root).global.harnesses.claude.profile_policy.accounts).toEqual({
        work: { role: "manual" },
      });
    });
  });

  it.each(["cursor", "agy"])("saves compound-model effort preferences for %s", async (harness) => {
    await withSeededConfig({ goal: "auto", qualityTiers: {} }, async (root) => {
      for (const effort of ["max", "low", "none"]) {
        await commitSettingsUpdate(
          root,
          ControlSettingsUpdateRequest.parse({ harnesses: { [harness]: { effort } } }),
        );
        expect(loadConfig(root).global.harnesses[harness]?.effort).toBe(effort);
      }
    });
  });

  // Effort adapts only at dispatch, even if an old model has left the catalog.
  it.each([
    ["gpt-5.5", null, { effort: "xhigh" }, "gpt-5.5", "xhigh"],
    ["gpt-5.6-sol", "ultra", { defaultModel: "gpt-5.5" }, "gpt-5.5", "ultra"],
    ["gpt-5.6-sol", "high", { defaultModel: "gpt-5.5" }, "gpt-5.5", "high"],
    ["gpt-5.5", "xhigh", { defaultModel: "gpt-5.6-sol", effort: "ultra" }, "gpt-5.6-sol", "ultra"],
    ["gpt-5.6-sol", "ultra", { defaultModel: "gpt-5.5", effort: "ultra" }, "gpt-5.5", "ultra"],
    ["gpt-5.6", null, { effort: "ultra" }, "gpt-5.6", "ultra"],
    [
      "retired-model-from-a-past-release",
      null,
      { effort: "ultra" },
      "retired-model-from-a-past-release",
      "ultra",
    ],
    [null, null, { effort: "ultra" }, null, "ultra"],
    ["gpt-5.5", "ultra", { enabled: false }, "gpt-5.5", "ultra"],
    ["gpt-5.6-sol", "ultra", { defaultModel: "gpt-5.5", effort: null }, "gpt-5.5", null],
  ] as const)(
    "stores both preferences after patching %s/%s with %j",
    async (model, effort, patch, wantModel, wantEffort) => {
      const harnesses =
        model === null
          ? {}
          : GlobalConfig.parse({ harnesses: { codex: { default_model: model, effort } } })
              .harnesses;
      await withSeededConfig({ goal: "auto", qualityTiers: {}, harnesses }, async (root) => {
        await commitSettingsUpdate(
          root,
          ControlSettingsUpdateRequest.parse({ harnesses: { codex: patch } }),
        );
        const saved = loadConfig(root).global.harnesses["codex"];
        expect(saved).toMatchObject({ default_model: wantModel, effort: wantEffort });
        if ("enabled" in patch) expect(saved?.enabled).toBe(false);
      });
    },
    30_000,
  );

  it("two concurrent writes can never persist quality-with-zero-tiers", async () => {
    await withSeededConfig(
      { goal: "auto", qualityTiers: oneTierPatch().qualityTiers },
      async (root) => {
        // A flips the goal to quality (valid against the seed: the tier is still
        // present). B clears the tiers (valid against the seed: the goal is still
        // auto). Fired together, B validates the STALE auto snapshot but commits
        // AFTER A — the exact A-1 interleaving. Before the fix this persisted
        // quality-with-zero-tiers; the under-lock re-validation now refuses it.
        const results = await Promise.allSettled([
          commitSettingsUpdate(
            root,
            ControlSettingsUpdateRequest.parse({ routingGoal: "quality" }),
          ),
          commitSettingsUpdate(root, ControlSettingsUpdateRequest.parse({ qualityTiers: {} })),
        ]);
        const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
        // Exactly one writer is refused — the one whose commit would have left the
        // invalid final combination — with the typed config_error.
        expect(rejected).toHaveLength(1);
        expect(rejected[0]!.reason).toMatchObject({ status: 400, code: "config_error" });
        // The persisted config is ALWAYS a valid combination.
        const final = loadConfig(root).global.routing;
        const tierCount = Object.values(final.quality_tiers).reduce(
          (n, list) => n + (list?.length ?? 0),
          0,
        );
        expect(final.goal === "quality" && tierCount === 0).toBe(false);
      },
    );
  });

  it("a lone valid write still persists (fix does not over-refuse)", async () => {
    // Seed already carries a tier, so flipping the goal to quality is valid and
    // must persist — the atomic re-check must not reject a legitimate write.
    await withSeededConfig(
      { goal: "auto", qualityTiers: oneTierPatch().qualityTiers },
      async (root) => {
        await commitSettingsUpdate(
          root,
          ControlSettingsUpdateRequest.parse({ routingGoal: "quality" }),
        );
        const final = loadConfig(root).global.routing;
        expect(final.goal).toBe("quality");
        expect(Object.keys(final.quality_tiers)).toContain("implement");
      },
    );
  });

  it("stores advisory and listed quality tiers with the corresponding notes", async () => {
    await withSeededConfig({ goal: "auto", qualityTiers: {} }, async (root) => {
      for (const model of ["gpt-ghost-9000", "gpt-5.5"]) {
        const route = { harness: "codex", model, effort: "high" };
        const notes = await commitSettingsUpdate(
          root,
          ControlSettingsUpdateRequest.parse({ qualityTiers: { implement: [[route]] } }),
        );
        expect(notes).toEqual(
          model === "gpt-5.5"
            ? []
            : [
                expect.stringMatching(
                  /^quality tier route 'codex\/gpt-ghost-9000' \(truth source: manifest\): model "gpt-ghost-9000" is not in this harness's manifest known-model list; /,
                ),
              ],
        );
        expect(loadConfig(root).global.routing.quality_tiers.implement).toEqual([[route]]);
      }
    });
  }, 30_000);

  it.each([
    ["codex", "gpt-ghost-9000", "gpt-5.5"],
    ["agy", "ghost-model-9000", "gemini-3.7-flash-high"],
  ] as const)(
    "persists advisory and listed %s settings and returns the admission notes",
    async (harness, unknown, listed) => {
      await withSeededConfig({ goal: "auto", qualityTiers: {} }, async (root) => {
        const save = (defaultModel: string) =>
          commitSettingsUpdate(
            root,
            ControlSettingsUpdateRequest.parse({ harnesses: { [harness]: { defaultModel } } }),
          );
        const notes = await save(unknown);
        expect(notes).toEqual([
          harness === "codex"
            ? "harness 'codex' defaultModel 'gpt-ghost-9000' (truth source: manifest): " +
              'model "gpt-ghost-9000" is not in this harness\'s manifest known-model list; ' +
              "this harness's list cannot prove a model is absent, so the request is forwarded to the vendor"
            : expect.stringContaining("forwarded to the vendor"),
        ]);
        expect(loadConfig(root).global.harnesses[harness]?.default_model).toBe(unknown);
        expect(await save(listed)).toEqual([]);
        expect(loadConfig(root).global.harnesses[harness]?.default_model).toBe(listed);
      });
    },
    30_000,
  );

  it("an effort-only write persists its original preference for final-route adaptation", async () => {
    await withSeededConfig(
      { goal: "auto", qualityTiers: oneTierPatch().qualityTiers },
      async (root) => {
        await commitSettingsUpdate(
          root,
          ControlSettingsUpdateRequest.parse({ harnesses: { codex: { defaultModel: "gpt-5.5" } } }),
        );
        expect(loadConfig(root).global.harnesses["codex"]?.default_model).toBe("gpt-5.5");
        // gpt-5.5 stops at xhigh; `ultra` only exists on the harness-wide union.
        await expect(
          commitSettingsUpdate(
            root,
            ControlSettingsUpdateRequest.parse({ harnesses: { codex: { effort: "ultra" } } }),
          ),
        ).resolves.toBeDefined();
        expect(loadConfig(root).global.harnesses["codex"]).toMatchObject({
          default_model: "gpt-5.5",
          effort: "ultra",
        });
        // The same write against a model that advertises `ultra` persists.
        await commitSettingsUpdate(
          root,
          ControlSettingsUpdateRequest.parse({
            harnesses: { codex: { defaultModel: "gpt-5.6-sol", effort: "ultra" } },
          }),
        );
        expect(loadConfig(root).global.harnesses["codex"]).toMatchObject({
          default_model: "gpt-5.6-sol",
          effort: "ultra",
        });
      },
    );
  }, 30_000); // codex discover() spawns the vendor CLI; its startup latency is environmental

  it("two concurrent writes preserve model identity and effort preference independently", async () => {
    // Independent writes keep both requested values. Any effort adaptation
    // belongs to the final account and model at dispatch.
    await withSeededConfig(
      {
        goal: "auto",
        qualityTiers: oneTierPatch().qualityTiers,
        harnesses: applyHarnessSettingsPatches(
          {},
          ControlSettingsUpdateRequest.parse({
            harnesses: { codex: { defaultModel: "gpt-5.6-sol", effort: "high" } },
          }).harnesses!,
        ),
      },
      async (root) => {
        const results = await Promise.allSettled([
          commitSettingsUpdate(
            root,
            ControlSettingsUpdateRequest.parse({
              harnesses: { codex: { defaultModel: "gpt-5.5" } },
            }),
          ),
          commitSettingsUpdate(
            root,
            ControlSettingsUpdateRequest.parse({ harnesses: { codex: { effort: "ultra" } } }),
          ),
        ]);
        expect(results.filter((r) => r.status === "rejected")).toHaveLength(0);
        // Adaptation occurs at dispatch, without rewriting either stored preference.
        const stored = loadConfig(root).global.harnesses["codex"];
        expect(stored?.default_model).toBe("gpt-5.5");
        expect(stored?.effort).toBe("ultra");
      },
    );
  }, 30_000);
});
