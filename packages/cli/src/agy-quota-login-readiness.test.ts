/**
 * #793: an Accounts quota cycle's read is a physical vendor answer for its
 * profile, so the vendor's explicit refusal reaches the daemon's login
 * readiness through the production AGY registration. The print-command
 * boundary answers in-process from a script; no vendor is ever called, and
 * the refusal shapes are synthetic (no refused account's raw output was
 * captured).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@claudexor/config";
import type {
  CredentialProfileProbeOptions,
  HarnessAdapter,
  RecentAskReadinessCheck,
} from "@claudexor/core";
import { CredentialGeneration } from "@claudexor/daemon";
import type { runAgyPrintCommand } from "@claudexor/harness-agy";
import type { CredentialProfile, CredentialProfileStatus } from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import { ModelLoginReadiness } from "./model-login-readiness.js";
import { quotaRefreshers } from "./quota-refreshers.js";

type AgyPrintCommandResult = Awaited<ReturnType<typeof runAgyPrintCommand>>;

/** The scripted vendor: one answer per print command. */
const vendor = vi.hoisted(() => ({
  answer: null as null | ((command: string) => Promise<AgyPrintCommandResult>),
}));

vi.mock("@claudexor/harness-agy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@claudexor/harness-agy")>();
  return {
    ...actual,
    prepareAgyProfileKeychain: vi.fn(),
    runAgyPrintCommand: async (_bin: string, command: string) => {
      if (!vendor.answer) throw new Error("no vendor may be called here");
      return vendor.answer(command);
    },
  };
});

vi.mock("@claudexor/core", async (load) => ({
  ...(await load<typeof import("@claudexor/core")>()),
  observeHarnessProgram: async () => ({
    key: "synthetic-agy-program",
    program: { path: "/fixture/agy", version: "1.0.0-fixture" },
  }),
}));

const REFUSAL =
  "Your current account is not eligible for Antigravity, because it is not currently available in your location.";

const completed = (envelope: object, code = 0): AgyPrintCommandResult => ({
  kind: "completed",
  code,
  signal: null,
  stdout: `${JSON.stringify(envelope)}\n`,
  stderr: "",
});
const QUOTA = completed({
  status: "SUCCESS",
  command: {
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5 }],
        },
      ],
    },
  },
});
const MODEL = completed({ status: "SUCCESS", command: { data: { id: "gemini-3-pro" } } });
const LOCATION = completed({ status: "ERROR", error: `Account ineligible: ${REFUSAL}` }, 1);
const SIGNED_OUT = completed(
  { status: "ERROR", error: "authentication required. Run agy to log in" },
  1,
);

let root = "";
const original = {
  config: process.env.CLAUDEXOR_CONFIG_DIR,
  bin: process.env.CLAUDEXOR_AGY_BIN,
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-agy-login-readiness-")));
  process.env.CLAUDEXOR_CONFIG_DIR = root;
  // Never resolved against the host: the scripted vendor answers instead.
  process.env.CLAUDEXOR_AGY_BIN = join(root, "agy-not-spawned");
  const home = join(root, "profiles", "prof-a");
  mkdirSync(home, { recursive: true });
  // One enabled binding: the cardinality every platform permits.
  writeFileSync(
    join(root, "config.yaml"),
    [
      "version: 1",
      "credential_profiles:",
      "  - profile_id: prof-a",
      "    harness_id: agy",
      "    display_name: A",
      "    credential_kind: config_dir_login",
      `    isolation_locator: ${JSON.stringify(home)}`,
      "    enabled: true",
      "",
    ].join("\n"),
  );
});

afterEach(() => {
  vendor.answer = null;
  for (const [key, value] of [
    ["CLAUDEXOR_CONFIG_DIR", original.config],
    ["CLAUDEXOR_AGY_BIN", original.bin],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

/** The daemon's readiness owner over a scripted AGY adapter, and the
 * production registration bound to it the way the daemon binds it. */
function daemon(bound = true) {
  const generation = new CredentialGeneration(() => false);
  const owner = new ModelLoginReadiness(generation);
  let outcome: "accepted" | "local_timeout" = "accepted";
  const adapter = {
    id: "agy",
    recentAskReadinessMaxAgeMs: 90_000,
    credentialProfileIdentity: async () => "named-store",
    probeCredentialProfile: async (
      p: CredentialProfile,
      _signal?: AbortSignal,
      options?: CredentialProfileProbeOptions,
    ): Promise<CredentialProfileStatus> => {
      if (outcome === "local_timeout") options?.onLocalTimeout?.();
      return {
        profile_id: p.profile_id,
        harness_id: p.harness_id,
        availability: outcome === "accepted" ? "available" : "unknown",
        verification: outcome === "accepted" ? "passed" : "not_run",
        verification_source: outcome === "accepted" ? "vendor" : "local_store",
        last_verified_at: outcome === "accepted" ? new Date().toISOString() : null,
      };
    },
  };
  const start = owner.runStartProbe(adapter as unknown as HarnessAdapter);
  // The row the cycle reads, so a sign-out names this exact binding.
  const a = loadConfig(noProjectRepoRoot()).global.credential_profiles.find(
    (row) => row.profile_id === "prof-a",
  )!;
  const b = { ...a, profile_id: "prof-b" };
  const agy = quotaRefreshers(undefined, bound ? () => owner : () => undefined).find(
    (refresher) => refresher.vendor === "agy",
  )!;
  return {
    a,
    b,
    generation,
    signIn: async (p = a) => {
      outcome = "accepted";
      await start(p, undefined, { allowRecentAfterTimeout: true });
    },
    /** A quiet Ask: its dated sign-in stands only while it was not retired. */
    quietAsk: async (p = a) => {
      outcome = "local_timeout";
      const checks: RecentAskReadinessCheck[] = [];
      const status = await start(p, undefined, {
        allowRecentAfterTimeout: true,
        onRecentAfterTimeout: (check) => checks.push(check),
      });
      return { dated: status.stale_basis === "last_positive_after_timeout", checks };
    },
    cycle: () => agy.refresh({ foreground: true }),
    close: () => owner.close(),
  };
}

describe("AGY quota cycle answers reach login readiness (#793)", () => {
  it("retires only the refused binding's dated sign-in on /quota, which stays a failed gap", async () => {
    const d = daemon();
    try {
      await d.signIn();
      await d.signIn(d.b);
      vendor.answer = async () => LOCATION;
      const out = await d.cycle();
      expect(out.snapshots).toEqual([]);
      expect(out.absences).toEqual([
        expect.objectContaining({ reason: "refresh_failed", detail: REFUSAL }),
      ]);
      expect(await d.quietAsk()).toEqual({ dated: false, checks: [] });
      expect((await d.quietAsk(d.b)).dated).toBe(true);
      // Recovery is a new sign-in proof, never the quota read itself.
      vendor.answer = async (command) => (command === "/model" ? MODEL : QUOTA);
      expect((await d.cycle()).snapshots).toHaveLength(1);
      expect((await d.quietAsk()).dated).toBe(false);
      await d.signIn();
      expect((await d.quietAsk()).dated).toBe(true);
    } finally {
      d.close();
    }
  });

  it("retires it on the follow-up /model too, keeping the measured quota", async () => {
    const d = daemon();
    try {
      await d.signIn();
      vendor.answer = async (command) => (command === "/model" ? LOCATION : QUOTA);
      const out = await d.cycle();
      expect(out.snapshots.map((s) => s.subject.subject_id)).toEqual(["prof-a"]);
      expect(out.absences).toEqual([]);
      expect((await d.quietAsk()).dated).toBe(false);
    } finally {
      d.close();
    }
  });

  it.each([
    ["a sign-in rejection as a sign-out", SIGNED_OUT, "auth_revoked", true],
    ["a location refusal never as a sign-out", LOCATION, "refresh_failed", false],
  ] as const)("ends a waiting quiet Ask on %s", async (_case, answer, reason, signedOut) => {
    const d = daemon();
    try {
      await d.signIn();
      const { dated, checks } = await d.quietAsk();
      expect(dated).toBe(true);
      expect(await checks[0]!()).toBe(true);
      vendor.answer = async () => answer;
      expect((await d.cycle()).absences).toEqual([expect.objectContaining({ reason })]);
      expect(await checks[0]!()).toEqual(
        signedOut
          ? {
              signedOut: expect.stringContaining(
                "Antigravity rejected the named binding credential",
              ),
            }
          : false,
      );
    } finally {
      d.close();
    }
  });

  it.each([
    [
      "a failed spawn",
      { kind: "failed", reason: "spawn_failed", detail: "fixture", stdout: "", stderr: "" },
    ],
    [
      "a quiet timeout",
      {
        kind: "failed",
        reason: "timed_out",
        quietLocalTimeout: true,
        detail: "fixture",
        stdout: "",
        stderr: "",
      },
    ],
    ["a network error", completed({ status: "ERROR", error: "network down" }, 1)],
  ] as const)("keeps the dated sign-in after %s, which proves nothing", async (_case, answer) => {
    const d = daemon();
    try {
      await d.signIn();
      vendor.answer = async () => answer as AgyPrintCommandResult;
      expect((await d.cycle()).absences).toEqual([
        expect.objectContaining({ reason: "refresh_failed" }),
      ]);
      expect((await d.quietAsk()).dated).toBe(true);
    } finally {
      d.close();
    }
  });

  it.each(["a newer sign-in", "a credential change"] as const)(
    "never lets a late older refusal undo %s",
    async (newer) => {
      const d = daemon();
      try {
        await d.signIn();
        let answer!: (value: AgyPrintCommandResult) => void;
        let asked!: () => void;
        const question = new Promise<void>((resolve) => (asked = resolve));
        vendor.answer = () => {
          asked();
          return new Promise((resolve) => (answer = resolve));
        };
        const cycle = d.cycle();
        await question;
        if (newer === "a credential change") d.generation.clearSubject("agy", "prof-a");
        await d.signIn();
        answer(LOCATION);
        await cycle;
        expect((await d.quietAsk()).dated).toBe(true);
      } finally {
        d.close();
      }
    },
  );

  it("changes nothing while no readiness serves the daemon", async () => {
    const d = daemon(false);
    try {
      await d.signIn();
      vendor.answer = async () => SIGNED_OUT;
      expect((await d.cycle()).absences).toEqual([
        expect.objectContaining({ reason: "auth_revoked" }),
      ]);
      expect((await d.quietAsk()).dated).toBe(true);
    } finally {
      d.close();
    }
  });
});
