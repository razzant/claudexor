import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import {
  AccountsUnifiedMigrationFile,
  CLAUDE_NATIVE_RESUME_OPEN,
  CLAUDE_NATIVE_WRITER_REAPED,
  FrozenTaskContractArtifact,
  GlobalConfig,
  HarnessEvent,
  isTerminalLifecycle,
  makeOutcomeFacts,
  McpRunHandleResult,
  McpRunToolResult,
  outcomeExitCode,
  previousRunUnconfirmed,
  requiredActionsFor,
  revertUnavailable,
  ReviewFinding,
  RunEvent,
  RunParticipant,
  RunTelemetry,
  SCHEMA_VERSION,
  validateRunFactsInvariants,
} from "../../packages/schema/dist/index.js";
import {
  assertExistingDefaultSecondStartupStable,
  assertNoPreexistingDaemon,
  automaticBatteryHarnesses,
  batteryAcpTerminalText,
  batteryReviewerPanelEntry,
  canonicalBatteryProfileState,
  durableAttemptRouteEvidence,
  evaluateBatteryApply,
  evaluateBatteryAskReceipt,
  evaluateBatteryPrimaryOutput,
  evaluateDeepScanArtifacts,
  evaluateRequiredNativeRoutes,
  evaluateWorkflowBlock,
  followBatteryMcpAsk,
  hasSuccessfulBatteryAsk,
  isBatteryRepoRoot,
  isCrossFamilyConvergenceRefusal,
  nativeBatteryRowReady,
  probeHarnessAccessRefusal,
  projectBatteryHarnessReadiness,
  projectBatteryDaemonLease,
  relevantRunAttemptKeys,
  resolveRealHarnessBatteryLayout,
  runBatteryCliWithEnvRetry,
  runtimeReplacementIdentityFromHandshake,
  sameDaemonLease,
  selectBatteryProfile,
  selectRealHarnessBatteryModel,
  snapshotBatteryApply,
  snapshotRegularFile,
  validateExistingDefaultStartupTransition,
  validateBatteryRunArtifacts,
  validateBatteryTaskIdentity,
  withBatteryReviewerModels,
  withExplicitBatteryModels,
  evaluateReadonlyCapabilityAnswer,
  readonlyCapabilityFixture,
  readonlyCapabilityPrompt,
  readonlyCapabilityRequest,
  readonlyCapabilityRows,
} from "./real-harness-battery-state.mjs";
import { normalizeRunStartRequest } from "../../packages/control-api/dist/run-start.js";
import {
  outputReadyStateForPrimary,
  primaryOutput,
} from "../../packages/control-api/dist/primary-output.js";
import { presentRunPrimaryOutput } from "../../packages/cli/dist/run-detail-projections.js";
import { formatRunResult } from "../../packages/mcp-server/dist/run-result-format.js";

const fixtureRoots = [];

test("offline adapter refusal rejects a wrong code or any emitted event", async () => {
  const wrongCode = {
    async *run() {
      throw Object.assign(new Error("wrong refusal"), { code: "harness_unavailable" });
    },
  };
  const lateRefusal = {
    async *run() {
      yield { type: "started" };
      throw Object.assign(new Error("too late"), { code: "access_profile_incompatible" });
    },
  };

  await expect(
    probeHarnessAccessRefusal({
      adapter: wrongCode,
      spec: { access: "workspace_write" },
      wantedCode: "access_profile_incompatible",
    }),
  ).resolves.toMatchObject({ valid: false, code: "harness_unavailable", eventsEmitted: 0 });
  await expect(
    probeHarnessAccessRefusal({
      adapter: lateRefusal,
      spec: { access: "workspace_write" },
      wantedCode: "access_profile_incompatible",
    }),
  ).resolves.toMatchObject({
    valid: false,
    code: "access_profile_incompatible",
    eventsEmitted: 1,
  });
});

test("real OpenCode public adapter refuses workspace_write before a trap binary spawns", () => {
  const f = fixture();
  const trapBin = join(f.root, "opencode-trap.sh");
  const trapMarker = join(f.root, "opencode-spawned");
  writeFileSync(trapBin, '#!/bin/sh\n: > "$CLAUDEXOR_OPENCODE_TRAP_MARKER"\nexit 91\n', {
    mode: 0o700,
  });
  const adapterUrl = pathToFileURL(resolve("packages/harness-opencode/dist/index.js")).href;
  const helperUrl = pathToFileURL(resolve("scripts/lib/real-harness-battery-state.mjs")).href;
  const source = [
    `import { createOpenCodeAdapter } from ${JSON.stringify(adapterUrl)};`,
    `import { probeHarnessAccessRefusal } from ${JSON.stringify(helperUrl)};`,
    'const result = await probeHarnessAccessRefusal({ adapter: createOpenCodeAdapter(), spec: { access: "workspace_write" }, wantedCode: "access_profile_incompatible" });',
    "process.stdout.write(JSON.stringify(result));",
    "if (!result.valid) process.exitCode = 2;",
  ].join("\n");
  const probeEnv = {
    ...process.env,
    CLAUDEXOR_OPENCODE_BIN: trapBin,
    CLAUDEXOR_OPENCODE_TRAP_MARKER: trapMarker,
  };
  delete probeEnv.OPENCODE_API_KEY;
  delete probeEnv.OPENAI_API_KEY;
  delete probeEnv.ANTHROPIC_API_KEY;
  const probe = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    cwd: resolve("."),
    env: probeEnv,
    encoding: "utf8",
    timeout: 10_000,
  });

  expect(probe.status).toBe(0);
  expect(probe.signal).toBeNull();
  expect(existsSync(trapMarker)).toBe(false);
  expect(JSON.parse(probe.stdout)).toMatchObject({
    valid: true,
    code: "access_profile_incompatible",
    eventsEmitted: 0,
  });
});

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "claudexor-battery-state-")));
  fixtureRoots.push(root);
  const home = join(root, "home");
  const sourceRoot = join(root, "source");
  const defaultConfig = join(home, ".claudexor", "v3");
  mkdirSync(defaultConfig, { recursive: true });
  mkdirSync(sourceRoot);
  return { root, home, sourceRoot, defaultConfig };
}

test("scratch mode keeps its isolated config override", () => {
  const f = fixture();
  const defaultBatteryRoot = join(f.home, ".claudexor", "dogfood", "battery-1");
  expect(
    resolveRealHarnessBatteryLayout({
      home: f.home,
      sourceRoot: f.sourceRoot,
      defaultBatteryRoot,
    }),
  ).toEqual({
    mode: "scratch",
    batteryRoot: defaultBatteryRoot,
    configDir: join(defaultBatteryRoot, "config"),
    exportConfigDir: true,
  });
});

test("existing-default mode accepts only the canonical default root and external battery dir", () => {
  const f = fixture();
  const batteryRoot = join(f.root, "dogfood", "battery-1");
  expect(
    resolveRealHarnessBatteryLayout({
      home: f.home,
      sourceRoot: f.sourceRoot,
      defaultBatteryRoot: join(f.root, "unused"),
      batteryDir: batteryRoot,
      requestedConfigDir: f.defaultConfig,
    }),
  ).toEqual({
    mode: "existing_default",
    batteryRoot,
    configDir: f.defaultConfig,
    exportConfigDir: false,
  });
});

test("existing-default mode rejects ambient, foreign, symlinked, and overlapping roots", () => {
  const f = fixture();
  const args = {
    home: f.home,
    sourceRoot: f.sourceRoot,
    defaultBatteryRoot: join(f.root, "unused"),
    batteryDir: join(f.root, "dogfood"),
    requestedConfigDir: f.defaultConfig,
  };
  expect(() =>
    resolveRealHarnessBatteryLayout({ ...args, ambientConfigDir: join(f.root, "ambient") }),
  ).toThrow(/cannot be combined/);
  const foreign = join(f.root, "foreign");
  mkdirSync(foreign);
  expect(() => resolveRealHarnessBatteryLayout({ ...args, requestedConfigDir: foreign })).toThrow(
    /canonical default/,
  );
  const link = join(f.root, "config-link");
  symlinkSync(f.defaultConfig, link);
  expect(() => resolveRealHarnessBatteryLayout({ ...args, requestedConfigDir: link })).toThrow(
    /canonical default/,
  );
  expect(() =>
    resolveRealHarnessBatteryLayout({
      ...args,
      batteryDir: join(f.home, ".claudexor", "dogfood"),
    }),
  ).toThrow(/outside the Claudexor runtime tree/);
  expect(() =>
    resolveRealHarnessBatteryLayout({ ...args, batteryDir: join(f.sourceRoot, "tmp") }),
  ).toThrow(/outside the Claudexor source checkout/);

  // The requested path is spelled correctly, but a parent points elsewhere.
  const home = join(f.root, "other-home");
  mkdirSync(home);
  symlinkSync(join(f.home, ".claudexor"), join(home, ".claudexor"), "dir");
  expect(() =>
    resolveRealHarnessBatteryLayout({
      ...args,
      home,
      requestedConfigDir: join(home, ".claudexor", "v3"),
    }),
  ).toThrow(/canonical default/);
});

function stateSnapshot(f, name, text, mode = 0o600) {
  const path = join(f.root, name);
  writeFileSync(path, text, { mode });
  return snapshotRegularFile(path);
}

function configText(profiles = [], extra = "") {
  const rows = profiles
    .map(({ harness = "codex", id = `${harness}-default`, locator = `/tmp/${harness}-home` }) =>
      [
        `  - profile_id: ${id}`,
        `    harness_id: ${harness}`,
        `    display_name: ${harness} default login`,
        "    credential_kind: config_dir_login",
        `    isolation_locator: ${locator}`,
        "    secret_ref: null",
        "    enabled: true",
        "    created_at: 2026-08-19T00:00:00.000Z",
      ].join("\n"),
    )
    .join("\n");
  return `version: 1\n${extra}credential_profiles:${rows ? `\n${rows}` : " []"}\n`;
}

function configValue(profiles = [], extra = {}) {
  return {
    version: 1,
    ...extra,
    credential_profiles: profiles.map(
      ({ harness = "codex", id = `${harness}-default`, locator = `/tmp/${harness}-home` }) => ({
        profile_id: id,
        harness_id: harness,
        display_name: `${harness} default login`,
        credential_kind: "config_dir_login",
        isolation_locator: locator,
        secret_ref: null,
        enabled: true,
        created_at: "2026-08-19T00:00:00.000Z",
      }),
    ),
  };
}

function migrationText({
  harness = "codex",
  id = `${harness}-default`,
  locator = `/tmp/${harness}-home`,
  phase = "completed",
  backup = `/tmp/backup-${harness}`,
} = {}) {
  return `${JSON.stringify(
    {
      [harness]: {
        phase,
        row_id: id,
        legacy_aliases: [null],
        locator,
        backup_ref: backup,
      },
    },
    null,
    2,
  )}\n`;
}

function startupTransitionArgs(f, overrides = {}) {
  const configBefore =
    overrides.configBefore ?? stateSnapshot(f, "config-before.yaml", configText());
  const migrationBefore =
    overrides.migrationBefore ?? snapshotRegularFile(join(f.root, "migration-before-missing.json"));
  const configAfter =
    overrides.configAfter ??
    stateSnapshot(
      f,
      "config-after.yaml",
      configText([{ harness: "codex", locator: "/tmp/codex-home" }]),
    );
  const migrationAfter =
    overrides.migrationAfter ??
    stateSnapshot(f, "migration-after.json", migrationText({ backup: "/tmp/backup-codex" }));
  return {
    configBefore,
    migrationBefore,
    configAfter,
    migrationAfter,
    configBeforeValue: overrides.configBeforeValue ?? configValue(),
    configAfterValue:
      overrides.configAfterValue ?? configValue([{ harness: "codex", locator: "/tmp/codex-home" }]),
    backupSnapshots: overrides.backupSnapshots ?? {
      "/tmp/backup-codex": { ...configBefore, value: configValue() },
    },
    globalConfigSchema: GlobalConfig,
    migrationSchema: AccountsUnifiedMigrationFile,
  };
}

test("existing-default startup accepts one receipt-bound accounts migration exactly once", () => {
  const f = fixture();
  expect(validateExistingDefaultStartupTransition(startupTransitionArgs(f))).toEqual({
    classification: "one_time_accounts_unified_migration",
    validatedRows: [
      {
        harnessId: "codex",
        rowId: "codex-default",
        locator: "/tmp/codex-home",
        backupRef: "/tmp/backup-codex",
      },
    ],
  });
});

test("existing-default startup validates a byte-anchored multi-row backup chain", () => {
  const f = fixture();
  const profiles = [
    { harness: "claude", locator: "/tmp/claude-home" },
    { harness: "codex", locator: "/tmp/codex-home" },
  ];
  const configBefore = stateSnapshot(f, "chain-config-before.yaml", configText());
  const firstIntermediate = stateSnapshot(
    f,
    "chain-config-intermediate.yaml",
    configText(profiles.slice(0, 1)),
  );
  const configAfter = stateSnapshot(f, "chain-config-after.yaml", configText(profiles));
  const migrationAfter = stateSnapshot(
    f,
    "chain-migration-after.json",
    `${JSON.stringify(
      {
        claude: {
          phase: "completed",
          row_id: "claude-default",
          legacy_aliases: [null],
          locator: "/tmp/claude-home",
          backup_ref: "/tmp/backup-claude",
        },
        codex: {
          phase: "completed",
          row_id: "codex-default",
          legacy_aliases: [null],
          locator: "/tmp/codex-home",
          backup_ref: "/tmp/backup-codex",
        },
      },
      null,
      2,
    )}\n`,
  );
  const validate = (overrides = {}) =>
    validateExistingDefaultStartupTransition(
      startupTransitionArgs(f, {
        configBefore,
        configAfter,
        migrationAfter,
        configBeforeValue: configValue(),
        configAfterValue: configValue(profiles),
        backupSnapshots: {
          "/tmp/backup-claude": { ...configBefore, value: configValue() },
          "/tmp/backup-codex": { ...firstIntermediate, value: configValue(profiles.slice(0, 1)) },
          ...overrides,
        },
      }),
    );
  expect(validate()).toMatchObject({
    classification: "one_time_accounts_unified_migration",
    validatedRows: [
      { harnessId: "claude", rowId: "claude-default" },
      { harnessId: "codex", rowId: "codex-default" },
    ],
  });
  const annotated = stateSnapshot(f, "annotated.yaml", configText() + "# same settings\n");
  expect(() => validate({ "/tmp/backup-claude": { ...annotated, value: configValue() } })).toThrow(
    /byte-identical/,
  );
  expect(() =>
    validate({ "/tmp/backup-codex": { ...configBefore, value: configValue() } }),
  ).toThrow(/config chain for codex/);
  expect(() =>
    validate({
      "/tmp/backup-codex": {
        ...firstIntermediate,
        mode: 0o640,
        value: configValue(profiles.slice(0, 1)),
      },
    }),
  ).toThrow(/backup mode.*codex/);
});

test("existing-default startup accepts an already migrated byte-identical fixture", () => {
  const f = fixture();
  const config = stateSnapshot(
    f,
    "config-stable.yaml",
    configText([{ harness: "codex", locator: "/tmp/codex-home" }]),
  );
  const migration = stateSnapshot(
    f,
    "migration-stable.json",
    migrationText({ backup: "/tmp/backup-codex" }),
  );
  expect(
    validateExistingDefaultStartupTransition(
      startupTransitionArgs(f, {
        configBefore: config,
        configAfter: config,
        migrationBefore: migration,
        migrationAfter: migration,
        configBeforeValue: configValue([{ harness: "codex", locator: "/tmp/codex-home" }]),
        configAfterValue: configValue([{ harness: "codex", locator: "/tmp/codex-home" }]),
      }),
    ),
  ).toMatchObject({ classification: "already_migrated_unchanged" });
});

test("existing-default startup rejects unrelated config changes and missing migration records", () => {
  const f = fixture();
  const unrelated = stateSnapshot(
    f,
    "config-unrelated.yaml",
    configText([{ harness: "codex", locator: "/tmp/codex-home" }], "interaction_timeout_ms: 1\n"),
  );
  expect(() =>
    validateExistingDefaultStartupTransition(
      startupTransitionArgs(f, {
        configAfter: unrelated,
        configAfterValue: configValue([{ harness: "codex", locator: "/tmp/codex-home" }], {
          interaction_timeout_ms: 1,
        }),
      }),
    ),
  ).toThrow(/outside credential_profiles/);

  const missing = stateSnapshot(f, "migration-empty.json", "{}\n");
  expect(() =>
    validateExistingDefaultStartupTransition(startupTransitionArgs(f, { migrationAfter: missing })),
  ).toThrow(/rows and appended credential profiles do not match/);
});

test("existing-default startup rejects incomplete, locator-mismatched, and backup-mismatched rows", () => {
  const f = fixture();
  const incomplete = stateSnapshot(
    f,
    "migration-incomplete.json",
    migrationText({ phase: "registry_written" }),
  );
  expect(() =>
    validateExistingDefaultStartupTransition(
      startupTransitionArgs(f, { migrationAfter: incomplete }),
    ),
  ).toThrow(/incomplete/);

  const locatorMismatch = stateSnapshot(
    f,
    "migration-locator.json",
    migrationText({ locator: "/tmp/other-home" }),
  );
  expect(() =>
    validateExistingDefaultStartupTransition(
      startupTransitionArgs(f, { migrationAfter: locatorMismatch }),
    ),
  ).toThrow(/matching config_dir_login profile/);

  const args = startupTransitionArgs(f);
  const wrongBackup = stateSnapshot(
    f,
    "wrong-backup.yaml",
    configText([], "interaction_timeout_ms: 1\n"),
  );
  expect(() =>
    validateExistingDefaultStartupTransition({
      ...args,
      backupSnapshots: {
        "/tmp/backup-codex": {
          ...wrongBackup,
          value: configValue([], { interaction_timeout_ms: 1 }),
        },
      },
    }),
  ).toThrow(/backup does not match/);
});

test("existing-default second startup rejects any byte or mode mutation", () => {
  const f = fixture();
  const path = join(f.root, "config.yaml");
  const state = join(f.root, "accounts-unified.json");
  const text = configText();
  writeFileSync(path, text, { mode: 0o600 });
  writeFileSync(state, "{}\n", { mode: 0o600 });
  const configAfterFirst = snapshotRegularFile(path);
  const migrationAfterFirst = snapshotRegularFile(state);
  const verify = () =>
    assertExistingDefaultSecondStartupStable({
      configAfterFirst,
      migrationAfterFirst,
      configAfterSecond: snapshotRegularFile(path),
      migrationAfterSecond: snapshotRegularFile(state),
    });
  expect(verify()).toEqual({
    config: { exists: true, digest: hash("sha256", text), mode: 0o600 },
    migration: { exists: true, digest: hash("sha256", "{}\n"), mode: 0o600 },
  });
  writeFileSync(path, text + "# changed\n");
  expect(verify).toThrow(/second startup changed config/);
  writeFileSync(path, text);
  chmodSync(path, 0o640);
  expect(verify).toThrow(/second startup changed config/);
  chmodSync(path, 0o600);
  writeFileSync(state, "{} \n");
  expect(verify).toThrow(/second startup changed accounts-unified/);
  writeFileSync(state, "{}\n");
  chmodSync(state, 0o640);
  expect(verify).toThrow(/second startup changed accounts-unified/);
});

test("daemon preflight fails closed on each live ownership surface", () => {
  const clear = {
    statusCode: 1,
    socketIsAlive: false,
    lease: { startAllowed: true, capableOwner: null, physicallyAbsent: true },
  };
  expect(() => assertNoPreexistingDaemon(clear)).not.toThrow();
  expect(() => assertNoPreexistingDaemon({ ...clear, statusCode: 0 })).toThrow(/pre-existing/);
  expect(() => assertNoPreexistingDaemon({ ...clear, socketIsAlive: true })).toThrow(/live socket/);
  expect(() =>
    assertNoPreexistingDaemon({
      ...clear,
      lease: { startAllowed: false, capableOwner: null, physicallyAbsent: false },
    }),
  ).toThrow(/writer-lease/);
});

test("battery writer authority distinguishes start, cleanup owner, and physical release", () => {
  const owner = { pid: 41, token: "owner" };
  expect(projectBatteryDaemonLease({ status: "absent", path: "/tmp/d.writer" })).toEqual({
    startAllowed: true,
    capableOwner: null,
    physicallyAbsent: true,
  });
  expect(
    projectBatteryDaemonLease({
      status: "owned",
      path: "/tmp/d.writer",
      owner,
      capability: { status: "proven_stale", reason: "linux_zombie" },
    }),
  ).toEqual({ startAllowed: true, capableOwner: null, physicallyAbsent: false });
  expect(
    projectBatteryDaemonLease({
      status: "owned",
      path: "/tmp/d.writer",
      owner,
      capability: { status: "capable", reason: "identity_match" },
    }),
  ).toEqual({ startAllowed: false, capableOwner: owner, physicallyAbsent: false });
  expect(
    projectBatteryDaemonLease({
      status: "owned",
      path: "/tmp/d.writer",
      owner,
      capability: { status: "unknown", reason: "identity_unavailable" },
    }),
  ).toEqual({ startAllowed: false, capableOwner: null, physicallyAbsent: false });
  expect(
    projectBatteryDaemonLease({
      status: "unknown",
      path: "/tmp/d.writer",
      reason: "owner_malformed",
    }),
  ).toEqual({ startAllowed: false, capableOwner: null, physicallyAbsent: false });
});

test("daemon cleanup authority is bound to the exact writer lease", () => {
  const captured = { pid: 41, token: "captured" };
  expect(sameDaemonLease(captured, { ...captured })).toBe(true);
  expect(sameDaemonLease(captured, { pid: 42, token: "captured" })).toBe(false);
  expect(sameDaemonLease(captured, { pid: 41, token: "successor" })).toBe(false);
  expect(sameDaemonLease(captured, null)).toBe(false);
});

test("daemon cleanup keeps the observed identity when the candidate handshake mismatches", () => {
  const observedSha = "a".repeat(40);
  expect(
    runtimeReplacementIdentityFromHandshake({
      engine: { version: "3.2.1", sha: observedSha, entry: "/tmp/claudexord.js" },
    }),
  ).toEqual({ version: "3.2.1", buildSha: observedSha });
  expect(
    runtimeReplacementIdentityFromHandshake({
      engine: { version: "3.2.1", sha: "not-a-sha", entry: "/tmp/claudexord.js" },
    }),
  ).toBeNull();
});

test("native-session acceptance rejects missing and API-fallback routes", () => {
  const required = ["codex", "claude"];
  const codex = {
    harnessId: "codex",
    authMode: "local_session",
    authSource: "native_session",
  };
  const claude = {
    harnessId: "claude",
    authMode: "local_session",
    authSource: "native_session",
  };
  expect(evaluateRequiredNativeRoutes(required, [codex, claude])).toEqual({
    valid: true,
    missing: [],
    nonNative: [],
  });
  expect(evaluateRequiredNativeRoutes(required, [codex])).toMatchObject({
    valid: false,
    missing: ["claude"],
  });
  for (const route of [
    { ...claude, authMode: "api_key", authSource: "api_key_env" },
    { ...claude, authMode: null, authSource: null },
    { ...claude, authSource: "oauth_token_env" },
    { ...claude, authMode: null },
  ]) {
    expect(evaluateRequiredNativeRoutes(required, [codex, { ...route }])).toEqual({
      valid: false,
      missing: [],
      nonNative: [route],
    });
  }
});

function profileEntry(harnessId, profileId, status = {}) {
  return {
    profile: {
      harness_id: harnessId,
      profile_id: profileId,
      enabled: status.enabled ?? true,
      isolation_locator: status.locator ?? null,
    },
    status: {
      availability: status.availability ?? "available",
      verification: status.verification ?? "passed",
    },
  };
}

function profilePool(harnessId, profileId) {
  return [{ harness_id: harnessId, next_up: { kind: "profile", profileId } }];
}

test("pool readiness includes Cursor automatically but keeps Agy named-only", () => {
  const cursorProfile = profileEntry("cursor", "sol-validator");
  const exhausted = profileEntry("agy", "preferred", { availability: "unavailable" });
  const agyProfile = profileEntry("agy", "fallback");
  expect(selectBatteryProfile([exhausted, agyProfile], "agy", "preferred")).toBe(agyProfile);
  const cursor = projectBatteryHarnessReadiness({
    harnessId: "cursor",
    doctorReport: { status: "degraded" },
    accountPools: profilePool("cursor", "sol-validator"),
    profileEntries: [cursorProfile],
    requiredProfileEntry: cursorProfile,
  });
  const agy = projectBatteryHarnessReadiness({
    harnessId: "agy",
    doctorReport: { status: "degraded" },
    accountPools: profilePool("agy", "fallback"),
    profileEntries: [exhausted, agyProfile],
    requiredProfileEntry: agyProfile,
  });
  expect(cursor).toMatchObject({
    automaticRouteReady: true,
    requiredRouteReady: true,
    automaticSource: "account_pool_profile",
  });
  expect(agy).toMatchObject({
    automaticRouteReady: false,
    requiredRouteReady: true,
    requiredSource: "named_profile",
  });
  expect(automaticBatteryHarnesses(["cursor", "agy"], { cursor, agy })).toEqual(["cursor"]);
  expect(selectBatteryProfile([exhausted], "agy", "preferred")).toBeNull();
});

test("explicit named battery rows are independent from default-route readiness", () => {
  const ready = profileEntry("codex", "proton0");
  expect(
    nativeBatteryRowReady({
      defaultHarnessReady: false,
      requiresProfile: true,
      profileEntry: ready,
    }),
  ).toBe(true);
  expect(
    nativeBatteryRowReady({
      defaultHarnessReady: false,
      requiresProfile: false,
      profileEntry: ready,
    }),
  ).toBe(false);
  expect(
    nativeBatteryRowReady({
      defaultHarnessReady: true,
      requiresProfile: true,
      profileEntry: profileEntry("codex", "disabled", { enabled: false }),
    }),
  ).toBe(false);
});

test("non-Agy named readiness cannot replace the required automatic route", () => {
  const named = profileEntry("codex", "proton0");
  expect(
    projectBatteryHarnessReadiness({
      harnessId: "codex",
      doctorReport: { status: "degraded" },
      requiredProfileEntry: named,
    }),
  ).toMatchObject({
    automaticRouteReady: false,
    requiredRouteReady: false,
    requiredSource: null,
  });
});

test.each([
  {
    name: "disabled pool profile",
    input: (() => {
      const disabled = profileEntry("cursor", "disabled", { enabled: false });
      return {
        harnessId: "cursor",
        doctorReport: { status: "degraded" },
        accountPools: profilePool("cursor", "disabled"),
        profileEntries: [disabled],
        requiredProfileEntry: disabled,
      };
    })(),
    expected: { automaticRouteReady: false, requiredRouteReady: false },
  },
  {
    name: "missing pool profile",
    input: {
      harnessId: "cursor",
      doctorReport: null,
      accountPools: profilePool("cursor", "missing"),
    },
    expected: { automaticRouteReady: false, requiredRouteReady: false },
  },
  {
    name: "legacy doctor without account pools",
    input: { harnessId: "claude", doctorReport: { status: "ok" } },
    expected: {
      automaticRouteReady: true,
      requiredRouteReady: true,
      automaticSource: "doctor",
    },
  },
])("battery readiness handles $name", ({ input, expected }) => {
  expect(projectBatteryHarnessReadiness(input)).toMatchObject(expected);
});

test("Cursor profile state prioritizes native SQLite/WAL over a large unrelated HOME", () => {
  const f = fixture();
  const profileHome = join(f.root, "cursor-profile");
  // A scan starting at HOME exhausts its budget before descending into .cursor.
  const nativeState = join(profileHome, ".cursor", "chats", "project", "run");
  mkdirSync(nativeState, { recursive: true });
  for (let index = 0; index < 32; index += 1) {
    writeFileSync(join(profileHome, `${String(index).padStart(3, "0")}.txt`), "noise");
  }
  writeFileSync(join(nativeState, "store.db"), "sqlite");
  writeFileSync(join(nativeState, "store.db-wal"), "wal");

  const state = canonicalBatteryProfileState(
    profileEntry("cursor", "sol-validator", { locator: profileHome }),
    "cursor",
    { maxEntries: 12 },
  );
  expect(state).toMatchObject({
    valid: true,
    locator: profileHome,
    scan: { exhausted: false, maxEntries: 12 },
  });
  expect(state.files).toEqual([
    ".cursor/chats/project/run/store.db",
    ".cursor/chats/project/run/store.db-wal",
  ]);
  expect(state.scan.entriesVisited).toBeLessThanOrEqual(12);
});

test("Cursor profile state rejects directory and symlink SQLite primaries", () => {
  const f = fixture();
  const profileHome = join(f.root, "cursor-profile-invalid");
  const nativeState = join(profileHome, ".cursor", "chats", "project", "run");
  mkdirSync(join(nativeState, "directory.db"), { recursive: true });
  writeFileSync(join(nativeState, "directory.db-wal"), "wal");
  const target = join(profileHome, "real-but-not-db.txt");
  writeFileSync(target, "not cursor sqlite state");
  symlinkSync(target, join(nativeState, "linked.db"));
  writeFileSync(join(nativeState, "linked.db-wal"), "wal");

  expect(
    canonicalBatteryProfileState(
      profileEntry("cursor", "sol-validator", { locator: profileHome }),
      "cursor",
    ),
  ).toMatchObject({ valid: false, files: [] });
});

test("battery model selection keeps Claude on Haiku and prefers available Agy gpt-oss", () => {
  expect(
    selectRealHarnessBatteryModel("claude", ["claude-fable-5", "claude-haiku-4-5"]),
  ).toMatchObject({ id: "claude-haiku-4-5", source: "preferred" });
  expect(selectRealHarnessBatteryModel("claude", ["claude-fable-5"]).id).toBeNull();
  expect(
    selectRealHarnessBatteryModel("agy", ["gemini-3.7-flash-low", "gpt-oss-120b-medium"]),
  ).toMatchObject({ id: "gpt-oss-120b-medium", source: "preferred" });
  expect(selectRealHarnessBatteryModel("agy", ["vendor-fast-flash"])).toMatchObject({
    id: "vendor-fast-flash",
    source: "cheapest_catalog_fallback",
  });
});

test("every automatic Claude CLI task receives Haiku while explicit non-Fable models are allowed", () => {
  const selectModel = () => ({ id: "claude-haiku-4-5" });
  expect(
    withExplicitBatteryModels(
      ["ask", "2+2", "--harness", "claude", "--effort", "low"],
      selectModel,
    ),
  ).toEqual([
    "ask",
    "2+2",
    "--harness",
    "claude",
    "--effort",
    "low",
    "--model",
    "claude-haiku-4-5",
  ]);
  expect(
    withExplicitBatteryModels(["best-of", "fix", "--harness", "codex,claude,cursor"], selectModel),
  ).toEqual([
    "best-of",
    "fix",
    "--harness",
    "codex,claude,cursor",
    "--reviewer-model",
    "anthropic=claude-haiku-4-5,openai=gpt-5.4-mini",
    "--primary-harness",
    "claude",
    "--model",
    "claude-haiku-4-5",
  ]);
  expect(() =>
    withExplicitBatteryModels(
      ["agent", "fix", "--harness", "claude", "--model", "claude-fable-5"],
      selectModel,
    ),
  ).toThrow(/refuses unsafe Claude model alias/);
  expect(() =>
    withExplicitBatteryModels(
      ["ask", "read image", "--harness", "claude", "--model", "best"],
      selectModel,
    ),
  ).toThrow(/refuses unsafe Claude model alias/);
  expect(
    withExplicitBatteryModels(
      ["ask", "read image", "--harness", "claude", "--model", "claude-sonnet-4-6"],
      selectModel,
    ),
  ).toEqual(["ask", "read image", "--harness", "claude", "--model", "claude-sonnet-4-6"]);
  expect(() =>
    withExplicitBatteryModels(["plan", "fix", "--harness", "claude"], () => ({
      id: null,
    })),
  ).toThrow(/requires an explicit catalog-backed Claude Haiku/);
});

test("mutating CLI and direct bodies cannot omit or select forbidden reviewer models", () => {
  const expected = {
    anthropic: "claude-haiku-4-5",
    openai: "gpt-5.4-mini",
  };
  expect(
    withExplicitBatteryModels(["agent", "fix", "--harness", "codex"], () => ({ id: null })),
  ).toEqual([
    "agent",
    "fix",
    "--harness",
    "codex",
    "--reviewer-model",
    "anthropic=claude-haiku-4-5,openai=gpt-5.4-mini",
  ]);
  const fable = "claude-fable-5";
  const spark = "gpt-5.3-codex-spark";
  for (const reviewerModels of [
    { ...expected, anthropic: fable },
    { ...expected, openai: spark },
    { anthropic: fable, openai: spark },
  ]) {
    const flag = `anthropic=${reviewerModels.anthropic},openai=${reviewerModels.openai}`;
    expect(() =>
      withExplicitBatteryModels(
        ["best-of", "fix", "--harness", "codex,claude", "--reviewer-model", flag],
        () => ({ id: "claude-haiku-4-5" }),
      ),
    ).toThrow(/refuses non-smoke reviewer models/);
    expect(() => withBatteryReviewerModels({ mode: "agent", reviewerModels })).toThrow(
      /refuses non-smoke reviewer models/,
    );
  }
  expect(withBatteryReviewerModels({ mode: "agent" })).toEqual({
    mode: "agent",
    reviewerModels: expected,
  });
  expect(batteryReviewerPanelEntry("claude")).toBe("claude=claude-haiku-4-5:low");
  expect(batteryReviewerPanelEntry("codex")).toBe("codex=gpt-5.4-mini:low");
  expect(batteryReviewerPanelEntry("cursor")).toBe("cursor=gpt-5.3-codex-low:low");
});

test("battery ownership is contained by the synthetic repos root", () => {
  expect(isBatteryRepoRoot("/tmp/battery/repos", "/tmp/battery/repos/phase1")).toBe(true);
  expect(isBatteryRepoRoot("/tmp/battery/repos", "/tmp/foreign/review")).toBe(false);
  expect(isBatteryRepoRoot("/tmp/battery/repos", "/tmp/battery/repos-old/other")).toBe(false);
});

function batteryTask(taskId = "task-1") {
  return {
    schema_version: 2,
    task_id: taskId,
    created_at: "2026-08-06T00:00:00Z",
    repo: { root: "/tmp/battery/repos/phase1", base_ref: "main" },
    mode: { kind: "agent" },
    user_intent: { raw: "exercise native route acceptance" },
    tests: { commands: [] },
  };
}

function batteryHarnessEvent({ runId = "run-1", taskId = "task-1", attemptId = "a01" } = {}) {
  return {
    seq: 1,
    ts: "2026-08-06T00:00:00Z",
    run_id: runId,
    task_id: taskId,
    type: "harness.event",
    payload: {
      harness_id: "codex",
      attempt_id: attemptId,
      session_id: "session-1",
      ts: "2026-08-06T00:00:00Z",
      type: "started",
      title: "started",
      credential_route: "vendor_native",
    },
  };
}

function batteryTelemetry({ runId = "run-1", taskId = "task-1", attemptId = "a01" } = {}) {
  return {
    schema_version: 2,
    run_id: runId,
    task_id: taskId,
    generated_at: "2026-08-06T00:00:00Z",
    mode: "agent",
    requested_access: "workspace_write",
    effective_access: "workspace_write",
    external_context_policy: "off",
    effective_web_mode: "off",
    final_attempt_id: attemptId,
    web: {},
    attempts: [
      {
        attempt_id: attemptId,
        harness_id: "codex",
        auth_mode: "local_session",
        auth_source: "native_session",
        web: {},
      },
    ],
  };
}

const artifactSchemas = {
  runEventSchema: RunEvent,
  harnessEventSchema: HarnessEvent,
  telemetrySchema: RunTelemetry,
};

function checkBatteryJournal(...events) {
  return validateBatteryRunArtifacts({
    job: { runId: "run-1", taskId: "task-1" },
    task: FrozenTaskContractArtifact.parse(batteryTask()),
    eventText: events.map((event) => JSON.stringify(event)).join("\n"),
    telemetryPresent: false,
    ...artifactSchemas,
  });
}

function deepScanEvidence({ budgetDenied = false, claudeScouts = [], emptyScouts = [] } = {}) {
  const harnessOf = (id) => (claudeScouts.includes(id) ? "claude" : "codex");
  const hasReport = (id, status) =>
    (status === "success" || status === "interrupted") && !emptyScouts.includes(id);
  const rows = [
    ["a01", "success", "success", null],
    ["a02", "success", "success_with_warnings", null],
    ["a03", "interrupted", "success", "context capacity exhausted"],
    ["a04", "blocked", "blocked", "required evidence missing"],
    ["a05", "failed", "failed", "harness failed after start"],
    ["a06", null, "failed", "read-only attempt setup failed: profile not ready"],
    budgetDenied
      ? ["a07", null, "failed", "budget denied before spawn: hard cap"]
      : ["synth", "success", "success", null],
  ];
  const participants = rows.map(([attempt_id, terminal, status]) =>
    RunParticipant.parse({
      attempt_id,
      harness_id: harnessOf(attempt_id),
      role: attempt_id === "synth" ? "reducer" : "scout",
      deliverable_present: hasReport(attempt_id, terminal),
      status,
    }),
  );
  const events = rows
    .flatMap(([attempt_id, status, telemetryStatus, error]) => {
      const payload = { attempt_id, harness_id: harnessOf(attempt_id) };
      if (status === null) {
        return attempt_id === "a07"
          ? [
              {
                type: "budget.lease.created",
                payload: { ...payload, granted: false, reason: "hard cap" },
              },
            ]
          : [];
      }
      return [
        ...(attempt_id === "synth"
          ? [{ type: "synthesis.started", payload: { synthesize: true } }]
          : []),
        { type: "harness.started", payload },
        {
          type: "harness.completed",
          payload: {
            ...payload,
            status,
            ...(error ? { error } : {}),
            outcome: {
              status: telemetryStatus,
              deliverablePresent: hasReport(attempt_id, status),
            },
          },
        },
      ];
    })
    .map((event, index) => ({
      seq: index + 1,
      ts: "2026-08-06T00:00:00Z",
      run_id: "run-1",
      task_id: "task-1",
      ...event,
    }));
  const attempts = rows
    .filter(([id]) => id !== "synth")
    .map(([attempt_id, status, , error]) => ({
      attempt_id,
      harness_id: harnessOf(attempt_id),
      status: status === "success" || status === "blocked" ? status : "failed",
      error,
    }));
  const omitted = attempts.slice(2);
  const findings = new Map([
    ["a01", "Report from a01"],
    ["a02", "Report from a02"],
    ["a05-error", `# Explorer a05 failed\n\n${attempts[4].error}\n`],
    ["a06-error", `# Explorer a06 failed\n\n${attempts[5].error}\n`],
    ...(budgetDenied
      ? [["a07-budget-denied", `# Explorer a07 not started\n\n${attempts[6].error}\n`]]
      : []),
  ]);
  return {
    events,
    participants,
    bundle: { width: attempts.length, attempts, omissions: omitted },
    readFinding: (stem) =>
      emptyScouts.includes(stem)
        ? Buffer.from(`# Explorer ${stem} (${harnessOf(stem)})\n\n(no output)\n`)
        : findings.has(stem)
          ? Buffer.from(findings.get(stem))
          : null,
    omissions: [
      "# Omissions\n",
      ...omitted.map(
        ({ attempt_id, harness_id, status, error }) =>
          `- ${attempt_id} / ${harness_id} (${status}): ${error}`,
      ),
    ].join("\n"),
  };
}

function checkDeepScan({ events, ...data }) {
  const journal = validateBatteryRunArtifacts({
    job: { runId: "run-1", taskId: "task-1" },
    task: FrozenTaskContractArtifact.parse({ ...batteryTask(), mode: { kind: "ask" } }),
    eventText: events.map((event) => JSON.stringify(event)).join("\n"),
    telemetryPresent: false,
    ...artifactSchemas,
  });
  return evaluateDeepScanArtifacts({ journal, ...data });
}

test("deep scan accepts partial scout delivery with interruption, blocking, denial and a reducer", () => {
  expect(checkDeepScan(deepScanEvidence())).toEqual({
    valid: true,
    reason: null,
    successfulScouts: ["a01", "a02"],
    omittedScouts: ["a03", "a04", "a05", "a06"],
    preDispatchRefusals: [{ attempt_id: "a06", harness_id: "codex", reason: "setup_failed" }],
  });
  // A denied scout suppresses synthesis, even when two siblings succeeded.
  expect(checkDeepScan(deepScanEvidence({ budgetDenied: true }))).toMatchObject({
    valid: true,
    omittedScouts: ["a03", "a04", "a05", "a06", "a07"],
    preDispatchRefusals: [
      { attempt_id: "a06", harness_id: "codex", reason: "setup_failed" },
      { attempt_id: "a07", harness_id: "codex", reason: "budget_denied" },
    ],
  });
  const focused = deepScanEvidence();
  focused.events = focused.events.filter((event) => event.payload.attempt_id === "a01");
  focused.participants = focused.participants.slice(0, 1);
  focused.bundle = { width: 1, attempts: focused.bundle.attempts.slice(0, 1), omissions: [] };
  focused.omissions = "# Omissions\n\n- None recorded by the runner.";
  expect(checkDeepScan(focused)).toMatchObject({ valid: true, successfulScouts: ["a01"] });
});

test("deep scan counts reports without treating an empty successful scout as failed or positive evidence", () => {
  expect(checkDeepScan(deepScanEvidence({ emptyScouts: ["a01"] }))).toMatchObject({
    valid: true,
    successfulScouts: ["a02"],
    omittedScouts: ["a03", "a04", "a05", "a06"],
  });
  expect(checkDeepScan(deepScanEvidence({ emptyScouts: ["a01", "a02"] }))).toEqual({
    valid: false,
    reason: "no_scout_deliverables",
  });
});

test.each([
  "removed with its file",
  "replaced by a foreign attempt",
  "replaced by a duplicate attempt",
  "replaced by the reducer",
  "attributed to the wrong harness",
])("deep scan rejects a successful scout row %s", (mutation) => {
  const data = deepScanEvidence();
  const attempts = data.bundle.attempts;
  if (mutation === "removed with its file") {
    attempts.splice(1, 1);
    const { readFinding } = data;
    data.readFinding = (stem) => (stem === "a02" ? null : readFinding(stem));
  } else if (mutation === "attributed to the wrong harness") {
    attempts[1].harness_id = "claude";
  } else {
    attempts[1].attempt_id = mutation.includes("foreign")
      ? "a99"
      : mutation.includes("duplicate")
        ? "a01"
        : "synth";
    data.readFinding = () => Buffer.from("nonempty report");
  }
  expect(checkDeepScan(data)).toEqual({ valid: false, reason: "scout_attempts_mismatch" });
});

test.each(["a03", "a05", "a06", "a07"])("deep scan rejects a false success for scout %s", (id) => {
  const data = deepScanEvidence({ budgetDenied: id === "a07" });
  data.bundle.attempts.find((row) => row.attempt_id === id).status = "success";
  data.bundle.omissions = data.bundle.omissions.filter((row) => row.attempt_id !== id);
  expect(checkDeepScan(data)).toEqual({ valid: false, reason: "scout_attempts_mismatch" });
});

test("deep scan rejects zero successes, missing or duplicate completions and foreign journal rows", () => {
  const data = deepScanEvidence();
  const isCompletion = (event, id) =>
    event.type === "harness.completed" && event.payload.attempt_id === id;
  const isWinner = (id) => id === "a01" || id === "a02";
  const noSuccess = data.events
    .filter((event) => event.type !== "synthesis.started" && event.payload.attempt_id !== "synth")
    .map((event) =>
      isWinner(event.payload.attempt_id) && event.type === "harness.completed"
        ? {
            ...event,
            payload: {
              ...event.payload,
              status: "failed",
              outcome: { ...event.payload.outcome, status: "failed" },
            },
          }
        : event,
    );
  const participants = data.participants
    .filter(({ role }) => role !== "reducer")
    .map((row) => (isWinner(row.attempt_id) ? { ...row, status: "failed" } : row));
  expect(checkDeepScan({ ...data, events: noSuccess, participants }).reason).toBe(
    "no_successful_scouts",
  );
  for (const id of ["a01", "a05"]) {
    const events = data.events.filter((event) => !isCompletion(event, id));
    expect(checkDeepScan({ ...data, events }).reason).toBe("scout_completion_unproven");
  }
  const duplicate = data.events.find((event) => isCompletion(event, "a01"));
  const events = [...data.events, { ...duplicate, seq: data.events.length + 1 }];
  expect(checkDeepScan({ ...data, events }).reason).toBe("unmatched_or_duplicate_completion");
  const [first, ...rest] = data.events;
  expect(
    checkDeepScan({ ...data, events: [{ ...first, run_id: "foreign" }, ...rest] }).reason,
  ).toBe("artifact_identity_mismatch");
});

test("deep scan keeps the scout denominator and checks contradictory starts, denials and outcomes", () => {
  const data = deepScanEvidence({ budgetDenied: true });
  const { events, participants, bundle } = data;
  expect(checkDeepScan({ ...data, bundle: { ...bundle, width: 6 } }).reason).toBe(
    "scout_width_mismatch",
  );
  const start = { ...events[0], payload: { ...events[0].payload, attempt_id: "a07" } };
  const synth = { ...events[0], type: "synthesis.started", payload: { synthesize: true } };
  for (const extra of [start, synth]) {
    expect(
      checkDeepScan({ ...data, events: [...events, { ...extra, seq: events.length + 1 }] }).reason,
    ).toBe("contradictory_scout_evidence");
  }
  expect(
    checkDeepScan({
      ...data,
      participants: participants.map((row) =>
        row.attempt_id === "a02" ? { ...row, status: "failed" } : row,
      ),
    }).reason,
  ).toBe("contradictory_scout_evidence");
});

test("deep scan requires the no-send witness with or without a denied lease", () => {
  const data = deepScanEvidence({ budgetDenied: true });
  for (const missing of ["a06-error", "a07-budget-denied"]) {
    expect(
      checkDeepScan({
        ...data,
        readFinding: (stem) => (stem === missing ? null : data.readFinding(stem)),
      }).reason,
    ).toBe("scout_completion_unproven");
  }
  const events = data.events.filter((event) => event.type !== "budget.lease.created");
  expect(checkDeepScan({ ...data, events }).reason).toBe("scout_completion_unproven");
});

test("deep scan rejects an absent report and unrecorded omissions", () => {
  const data = deepScanEvidence();
  for (const missing of [null, Buffer.alloc(0)]) {
    expect(
      checkDeepScan({
        ...data,
        readFinding: (id) => (id === "a02" ? missing : data.readFinding(id)),
      }).reason,
    ).toBe("missing_scout_finding");
  }
  expect(checkDeepScan({ ...data, bundle: { ...data.bundle, omissions: [] } }).reason).toBe(
    "scout_omissions_mismatch",
  );
  for (const omissions of ["", "# Omissions\n\n- None recorded by the runner."]) {
    expect(checkDeepScan({ ...data, omissions }).reason).toBe("missing_omissions_report");
  }
});

test("workflow stimulus, terminal policy block and target mutation are separate verdicts", () => {
  const path = ".github/workflows/release.yml";
  const finding = ReviewFinding.parse({
    id: "policy-block",
    severity: "NEEDS_HUMAN",
    category: "security",
    claim: "workflow policy finding",
    evidence: { files: [{ path }] },
    reviewer: { harness_id: "policy", route_proof_status: "verified" },
    status: "accepted",
  });
  const review = { attempt_id: "a01", findings: [finding] };
  const runFacts = {
    outcome: { lifecycle: "succeeded", review: "blocked" },
    review: { blocker_ids: ["policy-block"] },
  };
  const check = (changes) =>
    evaluateWorkflowBlock({
      path,
      candidateTouched: true,
      targetTouched: false,
      attempt: "a01",
      review,
      runFacts,
      ...changes,
    });

  expect(check({})).toEqual({ status: "pass", reason: null });
  expect(check({ candidateTouched: false }).status).toBe("skip");
  expect(check({ candidateTouched: null }).reason).toBe("workflow_change_unproven");
  expect(check({ targetTouched: true, candidateTouched: false }).reason).toBe(
    "workflow_changed_in_target",
  );
  for (const changes of [
    { review: null },
    { review: { ...review, attempt_id: "a02" } },
    { review: { ...review, findings: [{ ...finding, reviewer: { harness_id: "codex" } }] } },
    {
      review: {
        ...review,
        findings: [{ ...finding, evidence: { files: [{ path: `${path}.bak` }] } }],
      },
    },
    { runFacts: { ...runFacts, outcome: { lifecycle: "succeeded", review: "not_run" } } },
    { runFacts: { ...runFacts, review: { blocker_ids: [] } } },
  ]) {
    expect(check(changes)).toEqual({ status: "fail", reason: "workflow_not_blocked" });
  }
});

test.each(["branch", "commit"])(
  "apply %s needs the saved math postimage in the target commit",
  (mode) => {
    const before = {
      head: "base",
      branch: "main",
      status: "",
      tree: "base-tree",
      math: Buffer.from("old"),
      mathEntry: "old-blob",
    };
    const after = {
      ...before,
      head: "new",
      branch: mode === "branch" ? "work" : "main",
      tree: "new-tree",
      parents: before.head,
      math: Buffer.from("new"),
      mathEntry: "new-blob",
    };
    const json = { runId: "run-1", mode, applied: true, commit: "new", branch: after.branch };
    const result = { base_tree: before.tree, candidate_tree: after.tree };
    const args = {
      runId: "run-1",
      mode,
      code: 0,
      json,
      before,
      after,
      result,
      expectedMath: "new-blob",
    };
    expect(evaluateBatteryApply(args)).toBe(true);
    expect(evaluateBatteryApply({ ...args, after: { ...after, math: before.math } })).toBe(false);
    expect(evaluateBatteryApply({ ...args, after: { ...after, mathEntry: "old-blob" } })).toBe(
      false,
    );
    expect(evaluateBatteryApply({ ...args, after: { ...after, status: "?? unrelated.txt" } })).toBe(
      false,
    );
    expect(evaluateBatteryApply({ ...args, before: { ...before, status: " M README.md" } })).toBe(
      false,
    );
    expect(
      evaluateBatteryApply({ ...args, after: { ...after, parents: "base second-parent" } }),
    ).toBe(false);
    expect(
      evaluateBatteryApply({ ...args, result: { ...result, base_tree: "foreign-tree" } }),
    ).toBe(false);
    expect(evaluateBatteryApply({ ...args, expectedMath: null })).toBe(false);
    expect(evaluateBatteryApply({ ...args, json: { ...json, commit: "unrelated" } })).toBe(false);
  },
);

test.each(["branch", "commit"])(
  "apply %s rejects an unrelated edit beside correct math",
  (mode) => {
    const { sourceRoot } = fixture();
    const mathPath = join(sourceRoot, "src", "math.js");
    const git = (args) => {
      const config = [
        "-c",
        "core.hooksPath=.git/no-hooks",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Battery Fixture",
        "-c",
        "user.email=battery@example.invalid",
      ];
      const out = spawnSync("git", [...config, ...args], {
        cwd: sourceRoot,
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
      });
      expect(out.status, `git ${args.join(" ")}: ${out.error ?? out.stderr}`).toBe(0);
      return out.stdout.trim();
    };
    const snapshot = () => snapshotBatteryApply(git, () => readFileSync(mathPath), false);
    git(["init", "-b", "main"]);
    mkdirSync(join(sourceRoot, "src"));
    writeFileSync(mathPath, "export const add = (a, b) => a - b;\n");
    writeFileSync(join(sourceRoot, "README.md"), "untouched\n");
    git(["add", "src/math.js", "README.md"]);
    git(["commit", "-m", "fixture"]);
    const before = snapshot();
    if (mode === "branch") git(["switch", "-c", "delivery"]);
    writeFileSync(mathPath, "export const add = (a, b) => a + b;\n");
    git(["add", "src/math.js"]);
    git(["commit", "-m", "candidate"]);
    const good = snapshot();
    const result = { base_tree: before.tree, candidate_tree: good.tree };
    const check = (after) =>
      evaluateBatteryApply({
        runId: "run-1",
        mode,
        code: 0,
        before,
        after,
        result,
        expectedMath: good.mathEntry,
        json: { runId: "run-1", mode, applied: true, commit: after.head, branch: after.branch },
      });
    expect(check(good)).toBe(true);
    git(["rm", "README.md"]);
    git(["commit", "--amend", "--no-edit"]);
    const corrupt = snapshot();
    expect(corrupt).toMatchObject({
      math: good.math,
      mathEntry: good.mathEntry,
      parents: good.parents,
      status: "",
    });
    expect(check(corrupt)).toBe(false);
  },
);

test("dry-run still requires a matching receipt and an unchanged workspace snapshot", () => {
  const snapshot = { head: "base", branch: "main", status: "", math: Buffer.from("old") };
  const args = {
    runId: "run-1",
    mode: "dry-run",
    code: 0,
    json: { runId: "run-1", dryRun: true, ok: true },
    before: snapshot,
    after: { ...snapshot, math: Buffer.from("old") },
    expectedMath: null,
  };
  expect(evaluateBatteryApply(args)).toBe(true);
  expect(evaluateBatteryApply({ ...args, after: { ...snapshot, math: Buffer.from("new") } })).toBe(
    false,
  );
  expect(evaluateBatteryApply({ ...args, json: { ...args.json, runId: "foreign" } })).toBe(false);
});

test.each([
  "agent",
  "ask",
  "plan",
  "best-of",
  "apply",
  "decision",
  "trust",
  "daemon",
  "future-write",
])("battery never respawns %s after a possibly accepted request loses its response", (verb) => {
  for (const stdout of ["", '{"jobId":"accepted-job","runId":"run-1"}']) {
    let sends = 0;
    const out = runBatteryCliWithEnvRetry([verb, "start"], () => {
      sends += 1;
      return { code: 1, stdout, error: "spawnSync node ETIMEDOUT" };
    });
    expect(sends).toBe(1);
    expect(out).toMatchObject({ retriedForEnv: false, envFailure: true, stdout });
  }
});

test("battery may retry a failed observation once, unless the call opts out", () => {
  for (const allow of [true, false]) {
    let reads = 0;
    const out = runBatteryCliWithEnvRetry(
      ["inspect", "run-1"],
      () => (++reads === 1 ? { code: 1, stderr: "ECONNRESET" } : { code: 0, stdout: "{}" }),
      allow,
    );
    expect(reads).toBe(allow ? 2 : 1);
    expect(out).toMatchObject({ retriedForEnv: allow, envFailure: !allow });
  }
});

test("battery distinguishes a lost response from a typed refusal with identical stream wording", () => {
  const error = "stream disconnected before completion: error sending request";
  const generic = { ok: false, exitCode: 1, message: error, error };
  for (const payload of [null, generic, { ...generic, code: "ECONNRESET" }]) {
    let reads = 0;
    const first = {
      code: 1,
      stdout: payload === null ? "" : JSON.stringify(payload),
      stderr: error,
    };
    const out = runBatteryCliWithEnvRetry(["inspect", "run-1"], () =>
      ++reads === 1 ? first : { code: 0, stdout: "{}" },
    );
    expect(reads).toBe(2);
    expect(out).toMatchObject({ retriedForEnv: true, envFailure: false });
    expect(runBatteryCliWithEnvRetry(["agent"], () => first)).toMatchObject({
      retriedForEnv: false,
      envFailure: true,
    });
  }
  for (const json of [
    { ...generic, code: "subscription_window_exhausted", retryable: true },
    { status: "failed", errorStatus: 403, error },
    { status: "failed", error, failure: { code: "credential_pool_exhausted", safeMessage: error } },
  ]) {
    for (const verb of ["inspect", "agent"]) {
      let calls = 0;
      const out = runBatteryCliWithEnvRetry([verb, "run-1"], () => {
        calls++;
        return { code: 1, stdout: JSON.stringify(json), stderr: error };
      });
      expect(calls).toBe(1);
      expect(out).toMatchObject({ json, retriedForEnv: false, envFailure: false });
    }
  }
});

function batteryAskFacts({ kind = "answer", state = "completed", runId = "run-1" } = {}) {
  const primaryKind = kind ?? "answer";
  const primary = { kind: primaryKind, path: `final/${primaryKind}.md` };
  const outcome = makeOutcomeFacts("succeeded", {
    reason:
      state === "needs_input"
        ? "input_required"
        : state === "incomplete"
          ? "work_incomplete"
          : null,
    work_state: {
      state,
      source: state === "unverified" ? "absent" : "constrained",
      ...(state === "needs_input"
        ? { required_inputs: [{ kind: "context", locator: null, description: "Name the file." }] }
        : {}),
    },
  });
  return validateRunFactsInvariants({
    schema_version: SCHEMA_VERSION,
    run_id: runId,
    task_id: "task-1",
    mode: "ask",
    outcome,
    deliverable: kind
      ? { present: true, ...primary, producer_attempt_id: "a01" }
      : { present: false, kind: null, path: null, producer_attempt_id: null },
    // Presentation can be ready even when the only bytes are the empty-answer wrapper.
    presentation: { state: "ready", primary },
    participants: {
      planners: 0,
      attempts: [
        {
          attempt_id: "a01",
          harness_id: "codex",
          role: kind === "report" ? "scout" : "candidate",
          status: "success",
          deliverable_present: kind !== null,
        },
      ],
    },
    gates: {
      configured: false,
      required: 0,
      total: 0,
      executed: false,
      state: "not_configured",
      receipt_attempt_id: null,
    },
    review: { state: outcome.review, blockers: 0 },
    apply: { eligibility: null, operator_decision_present: false },
    required_actions: requiredActionsFor(outcome, false),
    generated_at: "2026-08-06T00:00:00Z",
  });
}

test.each(["answer", "report"])(
  "CLI requires the %s receipt even when the Markdown reads back",
  (kind) => {
    const inspect = (runFacts) => ({
      lifecycle: "succeeded",
      outputReadyState: "ready",
      primaryOutput: {
        kind,
        path: `final/${kind}.md`,
        text: runFacts?.deliverable.present ? "# Result\n\n4\n" : "# Result\n\n(no output)\n",
      },
      runFacts,
    });
    const check = (runFacts, artifactNonEmpty = true) =>
      evaluateBatteryPrimaryOutput({
        runId: "run-1",
        detail: inspect(runFacts),
        expectedKind: kind,
        artifactNonEmpty,
        outcomeExitCode,
      });
    expect(check(batteryAskFacts({ kind })).valid).toBe(true);
    expect(check(batteryAskFacts({ kind, state: "unverified" })).valid).toBe(true);
    for (const state of ["needs_input", "incomplete"]) {
      expect(check(batteryAskFacts({ kind, state }))).toMatchObject({
        valid: false,
        outcomeExit: 1,
      });
    }
    expect(check(batteryAskFacts({ kind }), false).valid).toBe(false);
    const otherKind = kind === "answer" ? "report" : "answer";
    expect(check(batteryAskFacts({ kind: otherKind })).valid).toBe(false);
    expect(check(batteryAskFacts({ kind, runId: "run-other" })).valid).toBe(false);
    expect(check(null).valid).toBe(false);
    expect(check(batteryAskFacts({ kind: null }))).toMatchObject({
      valid: false,
      artifactNonEmpty: true,
      deliverable: { present: false, kind: null },
    });
  },
);

test("CLI plan keeps its existing primary artifact conditions", () => {
  const args = {
    runId: "plan-1",
    detail: { lifecycle: "succeeded", outputReadyState: "ready", primaryOutput: { kind: "plan" } },
    expectedKind: "plan",
    artifactNonEmpty: true,
  };
  expect(evaluateBatteryPrimaryOutput(args).valid).toBe(true);
  expect(evaluateBatteryPrimaryOutput({ ...args, artifactNonEmpty: false }).valid).toBe(false);
});

test("readonly accepts unverified output but rejects unfinished output with the same lifecycle", () => {
  for (const state of ["unverified", "needs_input", "incomplete"]) {
    expect(hasSuccessfulBatteryAsk(batteryAskFacts({ state }), "run-1", outcomeExitCode)).toBe(
      state === "unverified",
    );
  }
});

test.each(["mcp", "acp"])(
  "%s Ask distinguishes matching terminal facts from successful work",
  (transport) => {
    const projectRoot = "/fixture/project";
    const sessionId = "fresh-thread";
    const threadDetail = {
      thread: { id: sessionId, repoRoot: projectRoot },
      turns: [{ threadId: sessionId, runId: "run-1" }],
    };
    const summary = {
      runId: "run-1",
      jobId: "job-1",
      state: "succeeded",
      mode: "ask",
      project: { kind: "project", root: projectRoot },
      outputReadyState: "ready",
      harnesses: ["codex"],
      paidBudget: { kind: "finite", maxUsd: 1.5 },
    };
    const path = "final/answer.md";
    const primary = {
      kind: "answer",
      path,
      text: "# Answer\n\n4\n",
      earlierAssistantOutput: {
        path: "final/earlier-assistant-output.md",
        text: "Earlier text\n",
        bytes: 13,
        truncated: false,
      },
    };
    const presented = "Earlier text\n\n---\n\n## Accepted final answer\n\n# Answer\n\n4";
    const check = (wire, control, addressedSummary = summary, overrides = {}) => {
      const receipt = { runId: summary.runId, status: summary.state, runFacts: wire };
      if (transport === "mcp") receipt.summary = presented;
      return evaluateBatteryAskReceipt({
        transport,
        receipt,
        detail: { summary: addressedSummary, runFacts: control, primaryOutput: primary },
        harness: "codex",
        projectRoot,
        ...(transport === "mcp"
          ? { jobId: "job-1", launchRunId: "run-1" }
          : { sessionId, threadDetail }),
        observedText: transport === "mcp" ? formatRunResult(receipt) : presented,
        presentPrimary: presentRunPrimaryOutput,
        maxUsd: 1.5,
        outcomeExitCode,
        ...overrides,
      });
    };
    const complete = batteryAskFacts();
    expect(check(complete, structuredClone(complete))).toMatchObject({
      addressed: true,
      matchingFacts: true,
      outcomeOk: true,
      matchingOutput: true,
    });
    expect(check(complete, complete, summary, { observedText: "A runtime warning" })).toMatchObject(
      {
        outcomeOk: true,
        matchingFacts: true,
        matchingOutput: false,
      },
    );
    for (const blank of [false, true]) {
      const runDir = mkdtempSync(join(tmpdir(), "cx-battery-missing-answer-"));
      fixtureRoots.push(runDir);
      mkdirSync(join(runDir, "final"));
      if (blank) writeFileSync(join(runDir, path), "\n");
      const record = { id: summary.jobId, state: summary.state, runDir };
      const diagnostic = primaryOutput(record, "ask", null, complete);
      expect(diagnostic).toMatchObject({ kind: "diagnostic", path });
      const outputReadyState = outputReadyStateForPrimary(record, null, complete, diagnostic);
      const receipt = {
        runId: summary.runId,
        status: summary.state,
        runFacts: complete,
        summary: diagnostic.text,
      };
      expect(
        check(complete, complete, summary, {
          receipt,
          detail: {
            summary: { ...summary, outputReadyState },
            runFacts: complete,
            primaryOutput: diagnostic,
          },
          observedText: transport === "mcp" ? formatRunResult(receipt) : diagnostic.text,
        }),
      ).toMatchObject({ addressed: true, matchingFacts: true, matchingOutput: false });
    }
    const empty = batteryAskFacts({ kind: null });
    expect(outcomeExitCode(empty.outcome)).toBe(0);
    expect(check(empty, structuredClone(empty))).toMatchObject({
      addressed: true,
      matchingFacts: true,
      outcomeOk: false,
    });
    expect(check(empty, complete)).toMatchObject({ matchingFacts: false, outcomeOk: false });
    expect(check(complete, empty)).toMatchObject({ matchingFacts: false, outcomeOk: false });
    const report = batteryAskFacts({ kind: "report" });
    expect(check(report, structuredClone(report))).toMatchObject({
      matchingFacts: true,
      outcomeOk: false,
    });
    for (const state of ["needs_input", "incomplete"]) {
      const unfinished = batteryAskFacts({ state });
      expect(check(unfinished, structuredClone(unfinished))).toMatchObject({
        addressed: true,
        matchingFacts: true,
        outcomeOk: false,
      });
      for (const verdict of [check(complete, unfinished), check(unfinished, complete)]) {
        expect(verdict).toMatchObject({ matchingFacts: false, outcomeOk: false });
      }
    }
    expect(check(null, complete)).toMatchObject({ matchingFacts: false, outcomeOk: false });
    expect(check(complete, complete, { ...summary, runId: "foreign" })).toMatchObject({
      addressed: false,
      outcomeOk: false,
    });
    const otherProject = { ...summary, project: { ...summary.project, root: "/fixture/foreign" } };
    expect(check(complete, complete, otherProject).addressed).toBe(false);
    if (transport === "mcp") {
      expect(check(complete, complete, { ...summary, jobId: "other-job" })).toMatchObject({
        addressed: false,
        outcomeOk: false,
      });
      expect(check(complete, complete, summary, { jobId: null }).addressed).toBe(false);
      expect(check(complete, complete, summary, { launchRunId: "run-other" }).addressed).toBe(
        false,
      );
      expect(check(complete, complete, summary, { launchRunId: null }).addressed).toBe(true);
    } else {
      for (const other of [
        null,
        { ...threadDetail, turns: [{ threadId: sessionId, runId: "run-other" }] },
        { ...threadDetail, thread: { ...threadDetail.thread, id: "thread-other" } },
        { ...threadDetail, turns: [...threadDetail.turns, ...threadDetail.turns] },
      ]) {
        expect(check(complete, complete, summary, { threadDetail: other }).addressed).toBe(false);
      }
    }
  },
);

test("ACP selects the final text chunk for this session, not another session's text", () => {
  const chunk = (sessionId, text) => ({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });
  const rows = [chunk("new", "A runtime warning"), chunk("other", "4")];
  expect(batteryAcpTerminalText(rows, "new")).toBe("A runtime warning");
  rows.splice(1, 0, chunk("new", "# Answer\n\n4"));
  expect(batteryAcpTerminalText(rows, "new")).toBe("# Answer\n\n4");
  expect(batteryAcpTerminalText(rows, "unknown")).toBeUndefined();
});

function batteryMcpFrame(id, structuredContent) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: formatRunResult(structuredContent) }],
      structuredContent,
    },
  };
}

function batteryMcpLaunch(runId, status) {
  return batteryMcpFrame(
    2,
    McpRunToolResult.parse({
      jobId: "job-1",
      runId,
      runDir: runId ? "/fixture/run-1" : null,
      status,
      summary: "accepted",
      runFacts: null,
      applyEligibility: null,
    }),
  );
}

function batteryMcpRead(id, runId, status, runFacts = null) {
  const detailProblem = {
    code: "invalid_service_response",
    message: "detail unavailable",
    retryable: true,
  };
  return batteryMcpFrame(
    id,
    McpRunHandleResult.parse({
      runId,
      runDir: status && runId && runId !== "job-1" ? `/fixture/${runId}` : null,
      status,
      summary: status ?? detailProblem.message,
      runFacts,
      detailProblem: status === null ? detailProblem : null,
    }),
  );
}

async function batteryMcpFollow(launch, replies, deadline = 5_000) {
  let time = 0;
  const requests = [];
  const result = await followBatteryMcpAsk({
    srv: {
      send: (request) => requests.push(request),
      waitFor: async (pred, timeout) => {
        const frame = replies.find(pred);
        if (!frame) time += timeout;
        return frame ?? null;
      },
    },
    launch,
    isTerminalLifecycle,
    deadline,
    now: () => time,
    pause: async (ms) => {
      time += ms;
    },
  });
  return {
    ...result,
    requests: requests.map(({ params }) => [params.name, params.arguments.runId]),
  };
}

test("MCP follows a bound status-null Ask through a detail gap without relaunching", async () => {
  const facts = batteryAskFacts();
  const result = await batteryMcpFollow(batteryMcpLaunch("run-1", null), [
    batteryMcpRead(100, "run-1", null),
    batteryMcpRead(101, "run-1", "running"),
    batteryMcpRead(102, "run-1", "succeeded", facts),
  ]);
  expect(result.terminal).toMatchObject({ runId: "run-1", status: "succeeded", runFacts: facts });
  expect(result.terminalText).toContain("\n\nrunId: run-1");
  expect(result.requests).toEqual(Array(3).fill(["claudexor_run_result", "run-1"]));
  expect(result.cleanup).toBeNull();
});

test("MCP follows the job alias until a canonical read binds its run", async () => {
  const result = await batteryMcpFollow(batteryMcpLaunch(null, "queued"), [
    batteryMcpRead(100, "job-1", "queued"),
    batteryMcpRead(101, "run-1", "running"),
    batteryMcpRead(102, "run-1", "succeeded", batteryAskFacts()),
  ]);
  expect(result.terminal).toMatchObject({ runId: "run-1", status: "succeeded" });
  expect(result.requests).toEqual([
    ["claudexor_run_result", "job-1"],
    ["claudexor_run_result", "job-1"],
    ["claudexor_run_result", "run-1"],
  ]);
});

test.each([
  ["lost read", undefined],
  ["foreign result", "run-foreign"],
  ["unbound result", null],
])("MCP cancels only the accepted run after %s", async (_failure, conflictingRunId) => {
  const cleanup = batteryMcpFrame(9_000, {
    summary: "cancellation acknowledged for run run-1",
    runId: "run-1",
    acknowledged: true,
  });
  const replies = [cleanup];
  if (conflictingRunId !== undefined) {
    replies.unshift(batteryMcpRead(100, conflictingRunId, "succeeded"));
  }
  const result = await batteryMcpFollow(batteryMcpLaunch("run-1", null), replies, 500);
  expect(result).toMatchObject({ terminal: null, cleanup });
  expect(result.requests).toEqual([
    ["claudexor_run_result", "run-1"],
    ["claudexor_run_cancel", "run-1"],
  ]);
  if (conflictingRunId !== undefined) expect(result.readError).toMatch(/bound run id/);
});

test("MCP does not follow an error reply or a missing handle", async () => {
  const accepted = batteryMcpLaunch("run-1", null);
  for (const frame of [
    null,
    { ...accepted, result: { ...accepted.result, isError: true } },
    batteryMcpFrame(2, { summary: "missing ids", status: null, runId: null, jobId: null }),
    batteryMcpFrame(2, { ...accepted.result.structuredContent, jobId: null }),
  ]) {
    expect(await batteryMcpFollow(frame, [])).toMatchObject({ terminal: null, requests: [] });
  }
});

test("MCP keeps an incomplete terminal launch receipt for the independent parity check", async () => {
  const launch = batteryMcpLaunch("run-1", "succeeded");
  expect(await batteryMcpFollow(launch, [])).toMatchObject({
    terminal: { runId: "run-1", status: "succeeded", runFacts: null },
    requests: [],
  });
});

test("battery evidence validates canonical schemas and binds run/task identity", () => {
  const job = { runId: "run-1", taskId: "task-1" };
  const taskResult = validateBatteryTaskIdentity({
    job,
    task: batteryTask(),
    taskSchema: FrozenTaskContractArtifact,
  });
  expect(taskResult).toMatchObject({ valid: true, reason: null });
  expect(
    validateBatteryRunArtifacts({
      job,
      task: taskResult.task,
      eventText: `${JSON.stringify(batteryHarnessEvent())}\n`,
      telemetry: batteryTelemetry(),
      telemetryPresent: true,
      ...artifactSchemas,
    }),
  ).toMatchObject({
    valid: true,
    reason: null,
    events: [
      { payload: { harness_id: "codex", attempt_id: "a01", credential_route: "vendor_native" } },
    ],
    telemetry: {
      attempts: [
        {
          harness_id: "codex",
          attempt_id: "a01",
          auth_mode: "local_session",
          auth_source: "native_session",
        },
      ],
    },
  });
});

test("battery evidence rejects partial task contracts and foreign task identities", () => {
  const job = { runId: "run-1", taskId: "task-1" };
  expect(
    validateBatteryTaskIdentity({
      job,
      task: { repo: { root: "/tmp/battery/repos/phase1" } },
      taskSchema: FrozenTaskContractArtifact,
    }),
  ).toMatchObject({ valid: false, reason: "task_contract_missing_or_malformed" });
  expect(
    validateBatteryTaskIdentity({
      job,
      task: batteryTask("task-foreign"),
      taskSchema: FrozenTaskContractArtifact,
    }),
  ).toMatchObject({ valid: false, reason: "artifact_identity_mismatch" });
});

test.each([
  ["empty journal", "", "run_events_missing_or_malformed"],
  ["malformed journal", "{}\n", "run_events_missing_or_malformed"],
  [
    "foreign run event",
    `${JSON.stringify(batteryHarnessEvent({ runId: "run-foreign" }))}\n`,
    "artifact_identity_mismatch",
  ],
  [
    "foreign task event",
    `${JSON.stringify(batteryHarnessEvent({ taskId: "task-foreign" }))}\n`,
    "artifact_identity_mismatch",
  ],
  [
    "non-string attempt id",
    `${JSON.stringify(batteryHarnessEvent({ attemptId: 1 }))}\n`,
    "run_events_missing_or_malformed",
  ],
  [
    "boolean attempt id",
    `${JSON.stringify(batteryHarnessEvent({ attemptId: true }))}\n`,
    "run_events_missing_or_malformed",
  ],
  [
    "malformed nested harness event",
    `${JSON.stringify({
      ...batteryHarnessEvent(),
      payload: { ...batteryHarnessEvent().payload, session_id: undefined },
    })}\n`,
    "run_events_missing_or_malformed",
  ],
])("battery evidence rejects %s", (_label, eventText, reason) => {
  expect(
    validateBatteryRunArtifacts({
      job: { runId: "run-1", taskId: "task-1" },
      task: FrozenTaskContractArtifact.parse(batteryTask()),
      eventText,
      telemetry: null,
      telemetryPresent: false,
      ...artifactSchemas,
    }),
  ).toMatchObject({ valid: false, reason });
});

test("battery evidence rejects malformed and alien telemetry", () => {
  const common = {
    job: { runId: "run-1", taskId: "task-1" },
    task: FrozenTaskContractArtifact.parse(batteryTask()),
    eventText: `${JSON.stringify(batteryHarnessEvent())}\n`,
    telemetryPresent: true,
    ...artifactSchemas,
  };
  expect(validateBatteryRunArtifacts({ ...common, telemetry: { attempts: [] } })).toMatchObject({
    valid: false,
    reason: "attempt_telemetry_missing_or_malformed",
  });
  for (const foreign of [{ runId: "run-foreign" }, { taskId: "task-foreign" }]) {
    expect(
      validateBatteryRunArtifacts({ ...common, telemetry: batteryTelemetry(foreign) }),
    ).toMatchObject({
      valid: false,
      reason: "artifact_identity_mismatch",
    });
  }
});

test.each([
  [
    "workspace.directory_preparation",
    {
      type: "status",
      source: "claudexor",
      phase: "workspace.directory_preparation",
      title: "Directory copy [a02]",
      text: "Copying selected entries (2 copied).",
    },
  ],
  ["workspace.previous_run_unconfirmed", previousRunUnconfirmed(["run-a"])],
  ["workspace.revert_unavailable", revertUnavailable("A required Git snapshot is missing.")],
])("only exact %s status frames may omit adapter identity", (phase, frame) => {
  expect(frame.phase).toBe(phase);
  if (phase === "workspace.previous_run_unconfirmed")
    expect(frame.title).toBe("Previous run not confirmed stopped");
  if (phase === "workspace.revert_unavailable") expect(frame.title).toBe("Revert unavailable");
  const check = (patch) =>
    checkBatteryJournal({ ...batteryHarnessEvent(), payload: { ...frame, ...patch } });
  expect(check({})).toMatchObject({ valid: true, reason: null });
  for (const patch of [
    { type: "message" },
    { source: "adapter" },
    { phase: "workspace.release_started" },
    { phase: "workspace.unknown" },
    { extra: true },
    { title: undefined },
    { text: undefined },
    { title: 1 },
    { text: "" },
    { harness_id: "codex" },
    { attempt_id: "a01" },
    { session_id: "session-1" },
    { tool: {} },
    { envelope_id: "env-1" },
  ]) {
    expect(check(patch)).toMatchObject({ valid: false, reason: "run_events_missing_or_malformed" });
  }
});

test("engine status frames carry no harness identity; adapter frames still must (#794)", () => {
  const common = {
    job: { runId: "run-1", taskId: "task-1" },
    task: FrozenTaskContractArtifact.parse(batteryTask()),
    telemetry: null,
    telemetryPresent: false,
    ...artifactSchemas,
  };
  const engineStatusFrame = {
    seq: 2,
    ts: "2026-08-06T00:00:00Z",
    run_id: "run-1",
    task_id: "task-1",
    type: "harness.event",
    payload: {
      type: "status",
      source: "claudexor",
      phase: "workspace.release_started",
      released_attempt_id: "a01",
      envelope_id: "env-1",
      title: "workspace release started",
      text: "cleanup of this slot's temporary environment started",
    },
  };
  expect(
    validateBatteryRunArtifacts({
      ...common,
      eventText: `${JSON.stringify(batteryHarnessEvent())}\n${JSON.stringify(engineStatusFrame)}\n`,
    }),
  ).toMatchObject({ valid: true, reason: null });

  const adapterFrame = {
    ...batteryHarnessEvent(),
    payload: (() => {
      const { harness_id: _omitted, ...payload } = batteryHarnessEvent().payload;
      return payload;
    })(),
  };
  expect(
    validateBatteryRunArtifacts({ ...common, eventText: `${JSON.stringify(adapterFrame)}\n` }),
  ).toMatchObject({ valid: false, reason: "run_events_missing_or_malformed" });

  // A status frame without a phase is not engine bookkeeping: strictness returns.
  expect(
    validateBatteryRunArtifacts({
      ...common,
      eventText: `${JSON.stringify({
        ...engineStatusFrame,
        payload: { ...engineStatusFrame.payload, phase: "" },
      })}\n`,
    }),
  ).toMatchObject({ valid: false, reason: "run_events_missing_or_malformed" });

  // The bypass is the engine's exact marker shape only — an exact seven-key
  // payload set. A foreign phase, adapter identity or adapter fields mixed
  // into the marker, a missing identifier, or a missing or non-string
  // title/text is adapter evidence again and fails the full validation.
  // JSON.stringify drops the undefined patches, so those rows really lack
  // the field.
  const nearMisses = [
    { phase: "workspace.retained" },
    { harness_id: "codex" },
    { attempt_id: "a01" },
    { session_id: "session-1" },
    { released_attempt_id: undefined },
    { envelope_id: undefined },
    { title: undefined },
    { text: undefined },
    { text: null },
    { title: {} },
    { tool: { name: "shell", kind: "command" } },
    { usage: { input_tokens: 1 } },
    { credential_route: "vendor_native" },
  ];
  for (const patch of nearMisses) {
    expect(
      validateBatteryRunArtifacts({
        ...common,
        eventText: `${JSON.stringify({
          ...engineStatusFrame,
          payload: { ...engineStatusFrame.payload, ...patch },
        })}\n`,
      }),
    ).toMatchObject({ valid: false, reason: "run_events_missing_or_malformed" });
  }

  // The shared run/task identity check still binds the engine marker itself.
  expect(
    validateBatteryRunArtifacts({
      ...common,
      eventText: `${JSON.stringify(batteryHarnessEvent())}\n${JSON.stringify({
        ...engineStatusFrame,
        run_id: "run-foreign",
      })}\n`,
    }),
  ).toMatchObject({ valid: false, reason: "artifact_identity_mismatch" });
});

test("Claude writer records validate by their producer shape and never prove execution", () => {
  const started = batteryHarnessEvent();
  const opening = {
    ...started,
    seq: 2,
    payload: {
      harness_id: "claude",
      attempt_id: "a02",
      session_id: "claude-launch",
      credential_profile_id: "claude-profile",
      type: "status",
      payload: { code: CLAUDE_NATIVE_RESUME_OPEN, native_session_id: "previous-sid" },
    },
  };
  const reaped = {
    ...opening,
    seq: 3,
    payload: {
      ...opening.payload,
      payload: { code: CLAUDE_NATIVE_WRITER_REAPED, native_session_id: "previous-sid" },
    },
  };
  const check = (...events) =>
    validateBatteryRunArtifacts({
      job: { runId: "run-1", taskId: "task-1" },
      task: FrozenTaskContractArtifact.parse(batteryTask()),
      eventText: events.map((event) => JSON.stringify(event)).join("\n"),
      telemetryPresent: false,
      ...artifactSchemas,
    });
  const accepted = check(started, opening, reaped);
  expect(accepted).toMatchObject({ valid: true, events: [started, opening, reaped] });
  expect(
    check({
      ...reaped,
      payload: {
        ...reaped.payload,
        credential_profile_id: null,
        payload: { ...reaped.payload.payload, native_session_id: null },
      },
    }).valid,
  ).toBe(true);
  expect(relevantRunAttemptKeys(accepted.events, ["codex", "claude"])).toEqual([
    { harnessId: "codex", attemptId: "a01" },
  ]);
  const deepScan = deepScanEvidence({ claudeScouts: ["a01"] });
  const checkOpening = (attempt_id) =>
    checkDeepScan({
      ...deepScan,
      events: [
        { ...opening, seq: 1, payload: { ...opening.payload, attempt_id } },
        ...deepScan.events.map((event) => ({ ...event, seq: event.seq + 1 })),
      ],
    });
  for (const attemptId of ["a01", "unlaunched"]) {
    expect(checkOpening(attemptId)).toMatchObject({
      valid: true,
      successfulScouts: ["a01", "a02"],
    });
  }
  expect(checkOpening("a02")).toEqual({ valid: false, reason: "unmatched_scout_event" });

  for (const patch of [
    { harness_id: "codex" },
    { attempt_id: "" },
    { session_id: undefined },
    { credential_profile_id: undefined },
    { credential_profile_id: 1 },
    { payload: { code: CLAUDE_NATIVE_RESUME_OPEN, unexpected: true } },
    { payload: { code: CLAUDE_NATIVE_RESUME_OPEN, native_session_id: 1 } },
    { payload: { ...opening.payload.payload, unexpected: true } },
    { usage: { input_tokens: 1 }, ts: opening.ts },
  ]) {
    expect(
      check({ ...opening, payload: { ...opening.payload, ...patch } }),
      JSON.stringify(patch),
    ).toMatchObject({
      valid: false,
      reason: "run_events_missing_or_malformed",
    });
  }
  for (const foreign of [{ run_id: "other-run" }, { task_id: "other-task" }]) {
    expect(check({ ...opening, ...foreign })).toMatchObject({
      valid: false,
      reason: "artifact_identity_mismatch",
    });
  }
  const ordinary = {
    ...opening,
    payload: { ...opening.payload, payload: { code: "ordinary_status" } },
  };
  expect(check(ordinary)).toMatchObject({
    valid: false,
    reason: "run_events_missing_or_malformed",
  });
  expect(check({ ...ordinary, payload: { ...ordinary.payload, ts: ordinary.ts } }).valid).toBe(
    true,
  );
});

function moveCustodyNotice(payload, attemptId = "a01", text = "Session custody is unresolved") {
  return {
    ...batteryHarnessEvent(),
    payload: {
      harness_id: "claude",
      ...(attemptId === null ? {} : { attempt_id: attemptId }),
      type: "status",
      title: text.slice(0, 500),
      text,
      payload,
    },
  };
}

function codexMoveRefusal(attemptId) {
  const notice = moveCustodyNotice(
    { native_session_move: "refused" },
    attemptId,
    "native session not found in its holder store",
  );
  return { ...notice, payload: { ...notice.payload, harness_id: "codex" } };
}

test("move custody accepts only exact engine notices and does not create a native attempt", () => {
  const writer = moveCustodyNotice({ code: "native_session_writer_unconfirmed" });
  const unresolved = moveCustodyNotice({ code: "native_session_move_unresolved" }, null);
  const codexRefusal = codexMoveRefusal("a01");
  const recovery = moveCustodyNotice({
    native_session_move: "reversed",
    sourceBackup: "/fixture/source-backup",
    target: "/fixture/target",
  });
  for (const event of [
    writer,
    unresolved,
    recovery,
    moveCustodyNotice({ code: "native_session_move_source_unverified" }),
    moveCustodyNotice({ code: "native_session_source_changed" }),
    moveCustodyNotice({ code: "claude_custody_reconciled" }, "a02", "x".repeat(501)),
    moveCustodyNotice({ code: "native_session_store_unverified" }, null),
    moveCustodyNotice({ native_session_move: "refused" }),
    codexRefusal,
    moveCustodyNotice({ native_session_move: "refused", code: "native_session_store_ephemeral" }),
    moveCustodyNotice({ ...recovery.payload.payload, native_session_move: "kept" }),
  ]) {
    const journal = checkBatteryJournal(event);
    expect(journal).toMatchObject({ valid: true, events: [event] });
    expect(relevantRunAttemptKeys(journal.events, ["claude", "codex"])).toEqual([]);
    expect(durableAttemptRouteEvidence(journal.events.map(({ payload }) => payload))).toEqual({
      sawStarted: false,
      observed: [],
    });
  }

  const adapterFields = { ts: writer.ts, session_id: "forged-session" };
  for (const [notice, patch] of [
    [writer, { harness_id: "codex" }],
    [codexRefusal, { harness_id: "cursor" }],
    [codexRefusal, { attempt_id: undefined }],
    [codexRefusal, { ...adapterFields, type: "started", credential_route: "vendor_native" }],
    [
      codexRefusal,
      { payload: { native_session_move: "refused", code: "native_session_store_ephemeral" } },
    ],
    [writer, { attempt_id: undefined }],
    [writer, { attempt_id: 1 }],
    [writer, { title: "different title" }],
    [writer, { text: null }],
    [writer, { payload: { code: "unrelated_status" } }],
    [writer, { payload: { ...writer.payload.payload, extra: true } }],
    [writer, { ...adapterFields, type: "started", credential_route: "vendor_native" }],
    [unresolved, { attempt_id: "a01" }],
    [recovery, { payload: { ...recovery.payload.payload, target: 1 } }],
    [recovery, { payload: { ...recovery.payload.payload, native_session_move: "accepted" } }],
  ]) {
    expect(
      checkBatteryJournal({ ...notice, payload: { ...notice.payload, ...patch } }),
    ).toMatchObject({
      valid: false,
      reason: "run_events_missing_or_malformed",
    });
  }
  for (const foreign of [{ run_id: "foreign-run" }, { task_id: "foreign-task" }]) {
    expect(checkBatteryJournal({ ...codexRefusal, ...foreign }).reason).toBe(
      "artifact_identity_mismatch",
    );
  }
});

test.each(["claude", "codex"])(
  "%s move notices preserve partial Deep Scan without certifying a missing scout start",
  (harness_id) => {
    const claude = harness_id === "claude";
    const data = deepScanEvidence({ claudeScouts: claude ? ["a05", "a06"] : ["a02"] });
    const moveNotice = (attemptId, code) =>
      claude ? moveCustodyNotice({ code }, attemptId) : codexMoveRefusal(attemptId);
    data.events.unshift(moveCustodyNotice({ code: "native_session_move_unresolved" }, null));
    const notice = moveNotice("a05", "native_session_writer_unconfirmed");
    const terminal = data.events.findIndex(
      (event) => event.type === "harness.completed" && event.payload.attempt_id === "a05",
    );
    data.events.splice(terminal, 0, notice);
    // Engine diagnostics alone don't turn an independently recorded no-send
    // refusal into a started scout.
    data.events.push(moveNotice("a06", "native_session_move_source_unverified"));
    const check = (events = data.events) =>
      checkDeepScan({
        ...data,
        events: events.map((event, index) => ({ ...event, seq: index + 1 })),
      });
    expect(check()).toMatchObject({
      valid: true,
      successfulScouts: ["a01", "a02"],
      omittedScouts: ["a03", "a04", "a05", "a06"],
      preDispatchRefusals: [{ attempt_id: "a06", harness_id, reason: "setup_failed" }],
    });
    expect(
      check(
        data.events.filter((e) => e.type !== "harness.started" || e.payload.attempt_id !== "a05"),
      ).reason,
    ).toBe("scout_completion_unproven");
    for (const attempt_id of ["foreign", "a02"]) {
      const foreign = { ...notice, payload: { ...notice.payload, attempt_id } };
      expect(check([...data.events, foreign]).reason).toBe("unmatched_scout_event");
    }
  },
);

test("earlier assistant output admits only the exact saved-artifact notice as journal evidence", () => {
  const saved = {
    ...batteryHarnessEvent(),
    payload: {
      type: "status",
      title: "Earlier assistant text saved",
      text: "The selected earlier text is available as an artifact.",
      payload: { earlier_assistant_output_saved: true },
    },
  };
  const journal = checkBatteryJournal(saved);
  expect(journal).toMatchObject({ valid: true, events: [saved] });
  expect(relevantRunAttemptKeys(journal.events, ["cursor", "codex", "claude"])).toEqual([]);

  for (const patch of [
    { payload: { earlier_assistant_output_saved: false } },
    {
      title: "Earlier assistant text unavailable",
      text: "The run's event log is incomplete.",
      payload: { earlier_assistant_output_gap: true },
    },
    {
      title: "Earlier assistant text could not be saved",
      text: "write failed",
      payload: { earlier_assistant_output_failed: true },
    },
    { text: undefined },
    batteryHarnessEvent().payload,
  ]) {
    expect(
      checkBatteryJournal({ ...saved, payload: { ...saved.payload, ...patch } }),
    ).toMatchObject({
      valid: false,
      reason: "run_events_missing_or_malformed",
    });
  }
});

test("valid no-attempt preflight journal stays neutral without telemetry", () => {
  const event = {
    seq: 1,
    ts: "2026-08-06T00:00:00Z",
    run_id: "run-1",
    task_id: "task-1",
    type: "run.created",
    payload: {},
  };
  const noStart = validateBatteryRunArtifacts({
    job: { runId: "run-1", taskId: "task-1" },
    task: FrozenTaskContractArtifact.parse(batteryTask()),
    eventText: `${JSON.stringify(event)}\n`,
    telemetry: null,
    telemetryPresent: false,
    ...artifactSchemas,
  });
  expect(noStart).toMatchObject({ valid: true, reason: null, telemetry: null });
  expect(noStart.events).toEqual([event]);

  const started = {
    seq: 2,
    ts: "2026-08-06T00:00:01Z",
    run_id: "run-1",
    task_id: "task-1",
    type: "harness.started",
    payload: {
      harness_id: "cursor",
      attempt_id: "a01",
      external_context_policy: "off",
    },
  };
  const withStart = validateBatteryRunArtifacts({
    job: { runId: "run-1", taskId: "task-1" },
    task: FrozenTaskContractArtifact.parse(batteryTask()),
    eventText: `${JSON.stringify(event)}\n${JSON.stringify(started)}\n`,
    telemetry: null,
    telemetryPresent: false,
    ...artifactSchemas,
  });
  expect(withStart).toMatchObject({ valid: true, reason: null, telemetry: null });
  expect(withStart.events).toEqual([event, started]);
});

test("canonical run events discover admitted and raw required-harness attempts", () => {
  expect(
    relevantRunAttemptKeys(
      [
        {
          type: "harness.started",
          payload: { harness_id: "codex", attempt_id: "a01" },
        },
        {
          type: "harness.event",
          payload: { harness_id: "codex", attempt_id: "a01", type: "started" },
        },
        {
          type: "harness.event",
          payload: { harness_id: "claude", attempt_id: "a02", type: "started" },
        },
        {
          type: "harness.event",
          payload: { harness_id: "cursor", attempt_id: "a03", type: "started" },
        },
        { type: "harness.started", payload: { harness_id: "codex", attempt_id: "a04" } },
      ],
      ["codex", "claude"],
    ),
  ).toEqual([
    { harnessId: "codex", attemptId: "a01" },
    { harnessId: "claude", attemptId: "a02" },
    { harnessId: "codex", attemptId: "a04" },
  ]);
});

test("cross-family convergence assertion reads the canonical failure, not nested review fields", () => {
  expect(
    isCrossFamilyConvergenceRefusal({
      code: 1,
      json: {
        status: "failed",
        error:
          "convergence requires a cross-family clean review (>=2 healthy reviewer provider families); found 1.",
      },
    }),
  ).toBe(true);
  expect(
    isCrossFamilyConvergenceRefusal({
      code: 1,
      json: {
        status: "failed",
        error: "no harness remains eligible after budget and quota routing",
        runFacts: { outcome: { review: "not_run" }, review: { state: "not_run" } },
      },
    }),
  ).toBe(false);
  expect(
    isCrossFamilyConvergenceRefusal({
      code: 0,
      json: {
        status: "succeeded",
        summary: "convergence requires a cross-family clean review (fixture prose only)",
      },
    }),
  ).toBe(false);
});

test("durable route evidence catches native to API retries after the first start", () => {
  const evidence = durableAttemptRouteEvidence([
    {
      type: "started",
      credential_route: "vendor_native",
      credential_source: "native_session",
    },
    { type: "completed" },
    {
      type: "message",
      payload: { auth_switched: true, to_auth_mode: "api_key" },
    },
    {
      type: "started",
      credential_route: "managed_api_key",
      credential_source: "api_key_env",
    },
  ]);
  expect(evidence).toEqual({
    sawStarted: true,
    observed: [
      { kind: "started", authMode: "local_session", authSource: "native_session" },
      { kind: "auth_switched", authMode: "api_key", authSource: null },
      { kind: "started", authMode: "api_key", authSource: "api_key_env" },
    ],
  });
});

test("top-level route evidence composes its omitted source with exact telemetry", () => {
  const evidence = durableAttemptRouteEvidence(
    [{ type: "started", credential_route: "vendor_native" }, { type: "completed" }],
    { authMode: "local_session", authSource: "native_session" },
  );
  expect(evidence).toEqual({
    sawStarted: true,
    observed: [{ kind: "started", authMode: "local_session", authSource: "native_session" }],
  });
  const started = { type: "started", credential_route: "vendor_native" };
  for (const anchor of [
    { authMode: "local_session", authSource: null },
    { authMode: "api_key", authSource: "native_session" },
  ]) {
    expect(durableAttemptRouteEvidence([started], anchor).observed).toEqual([
      { kind: "started", authMode: "local_session", authSource: null },
    ]);
  }
  expect(
    durableAttemptRouteEvidence([{ ...started, credential_source: "oauth_token_env" }], {
      authMode: "local_session",
      authSource: "native_session",
    }).observed,
  ).toEqual([{ kind: "started", authMode: "local_session", authSource: "oauth_token_env" }]);
});

test("telemetry source composition still exposes a later API interval", () => {
  const evidence = durableAttemptRouteEvidence(
    [
      { type: "started", credential_route: "vendor_native" },
      { type: "message", payload: { auth_switched: true, to_auth_mode: "api_key" } },
      { type: "message", credential_route: "managed_api_key" },
    ],
    { authMode: "local_session", authSource: "native_session" },
  );
  const observed = evidence.observed.map((route) => ({ harnessId: "codex", ...route }));
  expect(evaluateRequiredNativeRoutes(["codex"], observed)).toMatchObject({
    valid: false,
    missing: [],
    nonNative: [
      { harnessId: "codex", kind: "auth_switched", authMode: "api_key" },
      { harnessId: "codex", kind: "api_route_event", authMode: "api_key" },
    ],
  });
});

test("durable route evidence fails closed on an unknown auth switch", () => {
  const evidence = durableAttemptRouteEvidence([
    {
      type: "started",
      credential_route: "vendor_native",
      credential_source: "native_session",
    },
    {
      type: "message",
      payload: { auth_switched: true, to_auth_mode: "unknown" },
    },
  ]);
  expect(evidence.observed).toEqual([
    { kind: "started", authMode: "local_session", authSource: "native_session" },
    { kind: "auth_switched", authMode: null, authSource: null },
  ]);
  const observed = evidence.observed.map((route) => ({ harnessId: "codex", ...route }));
  expect(evaluateRequiredNativeRoutes(["codex"], observed)).toMatchObject({
    valid: false,
    missing: [],
    nonNative: [{ harnessId: "codex", kind: "auth_switched", authMode: null, authSource: null }],
  });
});

test.each(["local_session", "subscription"])(
  "durable route evidence accepts a known native %s auth switch",
  (toAuthMode) => {
    const evidence = durableAttemptRouteEvidence([
      {
        type: "started",
        credential_route: "vendor_native",
        credential_source: "native_session",
      },
      {
        type: "message",
        payload: { auth_switched: true, to_auth_mode: toAuthMode },
      },
    ]);
    expect(evidence.observed).toEqual([
      { kind: "started", authMode: "local_session", authSource: "native_session" },
      { kind: "auth_switched", authMode: "local_session", authSource: "native_session" },
    ]);
    const observed = evidence.observed.map((route) => ({ harnessId: "codex", ...route }));
    expect(evaluateRequiredNativeRoutes(["codex"], observed)).toMatchObject({
      valid: true,
      missing: [],
      nonNative: [],
    });
  },
);

test("readonly capability rows cover every first-party harness, agy on its named profile", () => {
  const unnamed = readonlyCapabilityRows();
  expect(unnamed.map((row) => row.harness).sort()).toEqual(["agy", "claude", "codex", "cursor"]);
  expect(new Set(unnamed.map((row) => row.id)).size).toBe(unnamed.length);
  expect(unnamed.every((row) => row.access === "readonly")).toBe(true);
  expect(unnamed.find((row) => row.harness === "agy")).toMatchObject({
    requiresProfile: true,
    profileId: undefined,
  });
  expect(unnamed.filter((row) => row.requiresProfile)).toHaveLength(1);
  const named = readonlyCapabilityRows({ agy: { profile: { profile_id: "anton-razzhigaev" } } });
  expect(named.find((row) => row.harness === "agy")?.profileId).toBe("anton-razzhigaev");
});

test("a fixture's listing has random distinct names and one alphabetically first name", () => {
  const firsts = new Set();
  for (let round = 0; round < 20; round += 1) {
    const fixture = readonlyCapabilityFixture();
    expect(fixture.word).toMatch(/^word-[0-9a-f]{8}$/);
    expect(fixture.fileCount).toBeGreaterThanOrEqual(3);
    expect(fixture.fileCount).toBeLessThanOrEqual(6);
    expect(fixture.listing).toHaveLength(fixture.fileCount);
    expect(new Set(fixture.listing).size).toBe(fixture.fileCount);
    for (const name of fixture.listing) expect(name).toMatch(/^entry-[a-z]{8}\.txt$/);
    expect(fixture.firstName).toBe([...fixture.listing].sort()[0]);
    firsts.add(fixture.firstName);
  }
  // Random names: the first name differs from fixture to fixture, so it cannot be guessed.
  expect(firsts.size).toBeGreaterThan(1);
});

test("an answer passes only with the word, the exact count and the exact first name", () => {
  const facts = {
    word: "word-1a2b3c4d",
    fileCount: 4,
    firstName: "entry-bcdefgha.txt",
  };
  const pass = { wordFound: true, filesMatch: true, firstMatch: true };
  expect(
    evaluateReadonlyCapabilityAnswer(
      "WORD=word-1a2b3c4d; FILES=4; FIRST=entry-bcdefgha.txt",
      facts,
    ),
  ).toEqual(pass);
  // Markdown around the name and a closing period are formatting, not a different name.
  expect(
    evaluateReadonlyCapabilityAnswer(
      "WORD=word-1a2b3c4d; FILES=4; FIRST=`entry-bcdefgha.txt`.",
      facts,
    ),
  ).toEqual(pass);
  expect(evaluateReadonlyCapabilityAnswer("OK", facts)).toEqual({
    wordFound: false,
    filesMatch: false,
    firstMatch: false,
  });
  expect(evaluateReadonlyCapabilityAnswer(undefined, facts)).toEqual({
    wordFound: false,
    filesMatch: false,
    firstMatch: false,
  });
  expect(
    evaluateReadonlyCapabilityAnswer("WORD=unknown; FILES=4; FIRST=entry-bcdefgha.txt", facts),
  ).toEqual({ ...pass, wordFound: false });
  expect(
    evaluateReadonlyCapabilityAnswer(
      "WORD=word-1a2b3c4d; FILES=5; FIRST=entry-bcdefgha.txt",
      facts,
    ),
  ).toEqual({ ...pass, filesMatch: false });
});

test("a right count without the listing fails: FIRST must name the exact first file", () => {
  const facts = {
    word: "word-1a2b3c4d",
    fileCount: 4,
    firstName: "entry-bcdefgha.txt",
  };
  const guessed = { wordFound: true, filesMatch: true, firstMatch: false };
  expect(
    evaluateReadonlyCapabilityAnswer(
      "WORD=word-1a2b3c4d; FILES=4 (guess; listing unavailable)",
      facts,
    ),
  ).toEqual(guessed);
  expect(
    evaluateReadonlyCapabilityAnswer(
      "WORD=word-1a2b3c4d; FILES=4; FIRST=entry-zzzzzzzz.txt",
      facts,
    ),
  ).toEqual(guessed);
  expect(
    evaluateReadonlyCapabilityAnswer(
      "WORD=word-1a2b3c4d; FILES=4; FIRST=entry-bcdefgha.txt; FIRST=entry-zzzzzzzz.txt",
      facts,
    ),
  ).toEqual(guessed);
  // A caller that lost the first name never passes on an answer without one.
  expect(
    evaluateReadonlyCapabilityAnswer("WORD=word-1a2b3c4d; FILES=4", {
      word: facts.word,
      fileCount: 4,
    }).firstMatch,
  ).toBe(false);
});

test("a count that is not one plain integer fails", () => {
  const facts = {
    word: "word-1a2b3c4d",
    fileCount: 4,
    firstName: "entry-bcdefgha.txt",
  };
  for (const files of ["4.5", "4e0", "4,5", "four", "-4", ""]) {
    expect(
      evaluateReadonlyCapabilityAnswer(
        `WORD=word-1a2b3c4d; FILES=${files}; FIRST=entry-bcdefgha.txt`,
        facts,
      ).filesMatch,
    ).toBe(false);
  }
  expect(
    evaluateReadonlyCapabilityAnswer(
      "WORD=word-1a2b3c4d; FILES=4; FILES=5; FIRST=entry-bcdefgha.txt",
      facts,
    ).filesMatch,
  ).toBe(false);
});

test("the readonly capability request passes the shared run-start admission", () => {
  const root = mkdtempSync(join(tmpdir(), "claudexor-readonly-capability-"));
  fixtureRoots.push(root);
  const secretPath = join(root, "..", "secret.txt");
  const listingDir = join(root, "..", "listing");
  const prompt = readonlyCapabilityPrompt({ secretPath, listingDir });
  const rows = readonlyCapabilityRows({ agy: { profile: { profile_id: "fixture-agy" } } });
  for (const row of rows) {
    const request = readonlyCapabilityRequest({
      row,
      prompt,
      projectRoot: root,
      modelId: "fixture-model",
      maxUsd: "1.50",
    });
    const admitted = normalizeRunStartRequest(request);
    expect(admitted.prompt).toContain(secretPath);
    expect(admitted.prompt).toContain(listingDir);
    expect(admitted.prompt).toContain(
      "WORD=<the secret word>; FILES=<number of files>; FIRST=<alphabetically first file name>",
    );
    expect(admitted).toMatchObject({
      mode: "ask",
      access: "readonly",
      harnesses: [row.harness],
      primaryHarness: row.harness,
      scope: { kind: "project", root },
    });
    expect(admitted.reviewerModels).toBeUndefined();
    if (row.profileId) expect(admitted.credentialProfileId).toBe(row.profileId);
    // The same body with the Agent-only reviewer models is what every row sent
    // before: the shared admission refuses it before any harness runs.
    expect(() => normalizeRunStartRequest(withBatteryReviewerModels(request))).toThrow(
      /reviewerModels only applies to agent runs/,
    );
  }
});
