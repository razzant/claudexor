/**
 * #793: the agy quota cycle beside an Accounts read can be the read that meets
 * the vendor's explicit refusal of a binding (a location refusal or a sign-in
 * rejection): its `/quota`, or the follow-up `/model` after a measured quota.
 * Asked after the card's own question, it is that card's answer in the same
 * response and on the ordinary polls after it, with no further vendor call, a
 * sign-in rejection only in place of a location refusal (its quota poller and
 * login readiness keep any other); a newer question, another binding, a
 * credential or program change keeps its own answer. The real Accounts service,
 * the production agy registration (in
 * the production quota registry where two Refreshes share one quota round) and
 * the production probe-observation wrapper run; the print-command boundary, the
 * program's `--version` and the card's own probe answer in-process from
 * scripts, so no vendor is called. Each order is set by a gate, never inferred
 * from call order. The refusal shapes are synthetic (no refused account's raw
 * output was captured).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@claudexor/config";
import type { HarnessAdapter } from "@claudexor/core";
import { QuotaRegistry, createAccountEvidence } from "@claudexor/daemon";
import {
  AGY_CAPABILITY_PROFILE,
  agyVendorRefusalStatus,
  type runAgyPrintCommand,
} from "@claudexor/harness-agy";
import type {
  CredentialProfile,
  CredentialProfileStatus,
  QuotaAbsence,
  QuotaSnapshot,
} from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import {
  accountObservations,
  displayAccountObservation,
  retainAccountProbeObservations,
} from "./account-observations.js";
import { createCredentialProfilesService } from "./accounts-services.js";
import { quotaRefreshers } from "./quota-refreshers.js";
import { invalidateStatusProjections } from "./status-projection-cache.js";
import { memoryEventLedger } from "./test-support/memory-event-ledger.js";

type AgyPrintCommandResult = Awaited<ReturnType<typeof runAgyPrintCommand>>;
type CardAnswer = "accepted" | "location" | "signed-out";

/** The scripted vendor: one answer per print command, the program it is, and
 * when a fresh `--version` of that program answers. */
const vendor = vi.hoisted(() => ({
  answer: null as null | ((command: string) => Promise<AgyPrintCommandResult>),
  calls: [] as string[],
  program: "synthetic-agy-program",
  version: Promise.resolve(),
}));
const owned = vi.hoisted(() => ({
  adapters: new Map<string, HarnessAdapter>(),
  /** The platform whose credential policy applies: Windows' is simulated, never run. */
  platform: undefined as NodeJS.Platform | undefined,
}));

vi.mock("@claudexor/harness-agy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@claudexor/harness-agy")>();
  return {
    ...actual,
    prepareAgyProfileKeychain: vi.fn(),
    runAgyPrintCommand: async (_bin: string, command: string) => {
      vendor.calls.push(command);
      if (!vendor.answer) throw new Error("no vendor may be called here");
      return vendor.answer(command);
    },
  };
});

vi.mock("@claudexor/core", async (load) => {
  const core = await load<typeof import("@claudexor/core")>();
  return {
    ...core,
    // An ordinary observation reads the known program; a fresh one (a Refresh)
    // asks its `--version`, which answers when `vendor.version` settles.
    observeHarnessProgram: async (...args: unknown[]) => {
      if ((args[3] as { fresh?: boolean } | undefined)?.fresh) await vendor.version;
      return { key: vendor.program, program: { path: "/fixture/agy", version: "1.0.0-fixture" } };
    },
    credentialProfilePolicyState: (
      input: Parameters<typeof core.credentialProfilePolicyState>[0],
    ) =>
      core.credentialProfilePolicyState({ ...input, platform: owned.platform ?? input.platform }),
  };
});

vi.mock("./registry.js", async (original) => ({
  ...(await original<typeof import("./registry.js")>()),
  buildRegistry: () => owned.adapters,
  buildGateway: () => ({ statusAllForAccounts: async () => [], statusAll: async () => [] }),
}));

vi.mock("@claudexor/workspace", async (original) => ({
  ...(await original<typeof import("@claudexor/workspace")>()),
  probeGitCapability: async () => ({ state: "available" }),
}));

const REFUSAL =
  "Your current account is not eligible for Antigravity, because it is not currently available in your location.";
const LOCATED = { kind: "unsupported_location", detail: REFUSAL } as const;
const REJECTION = { kind: "unauthenticated", detail: "authentication required" } as const;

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
/** A vendor that measures the quota and accepts the binding. */
const accepting = async (command: string) => (command === "/model" ? MODEL : QUOTA);

/** Signed in but refused where it is: never a sign-out, the sentence whole. */
const REFUSED = {
  availability: "available",
  verification: "failed",
  verification_source: "vendor",
  verification_reason: "unsupported_location",
  detail: REFUSAL,
};
/** The vendor's sign-in rejection: a sign-out with its reason, no location. */
const REJECTED = {
  availability: "unavailable",
  verification: "failed",
  verification_source: "vendor",
  detail: "Antigravity rejected the named binding credential: authentication required",
};
const ACCEPTED = { availability: "available", verification: "passed" };
/** The quota poller's own rejection over a card that accepted: its availability kept. */
const REVOKED = {
  availability: "available",
  verification: "failed",
  verification_source: "vendor",
};

let root = "";
const savedEnv = {
  config: process.env.CLAUDEXOR_CONFIG_DIR,
  bin: process.env.CLAUDEXOR_AGY_BIN,
};

/** One enabled agy binding at `home`, registered at `created` if given: the
 * cardinality every platform permits. */
function bind(home: string, created?: string) {
  mkdirSync(home, { recursive: true });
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
      ...(created ? [`    created_at: ${JSON.stringify(created)}`] : []),
      "",
    ].join("\n"),
  );
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-agy-account-card-")));
  process.env.CLAUDEXOR_CONFIG_DIR = root;
  // Never resolved against the host: the scripted vendor answers instead.
  process.env.CLAUDEXOR_AGY_BIN = join(root, "agy-not-spawned");
  bind(join(root, "profiles", "prof-a"));
  accountObservations.invalidate();
  owned.adapters.clear();
  owned.platform = undefined;
  vendor.calls = [];
  vendor.program = "synthetic-agy-program";
  vendor.version = Promise.resolve();
});

afterEach(() => {
  vi.useRealTimers();
  vendor.answer = null;
  for (const [key, value] of [
    ["CLAUDEXOR_CONFIG_DIR", savedEnv.config],
    ["CLAUDEXOR_AGY_BIN", savedEnv.bin],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

/** Whatever awaits `wait` continues once `open` is called. */
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/** The real Accounts service over one agy binding. Its card's own probe is
 * scripted and wrapped as the production registry wraps every adapter; the
 * quota registry runs the production agy registration (`coalescing`: inside
 * the production quota registry, which shares one round between Refreshes). */
function fixture(coalescing = false) {
  const a = loadConfig(noProjectRepoRoot()).global.credential_profiles.find(
    (row) => row.profile_id === "prof-a",
  )!;
  let cardAnswer: CardAnswer = "accepted";
  let held: Promise<void> | null = null;
  const probe = vi.fn(async (p: CredentialProfile): Promise<CredentialProfileStatus> => {
    const askedAt = new Date().toISOString();
    if (held) await held;
    if (cardAnswer !== "accepted")
      return agyVendorRefusalStatus(
        p.profile_id,
        cardAnswer === "location" ? LOCATED : REJECTION,
        askedAt,
      );
    return {
      profile_id: p.profile_id,
      harness_id: p.harness_id,
      availability: "available",
      verification: "passed",
      verification_source: "vendor",
      detail: "Antigravity accepted the named binding",
      last_verified_at: askedAt,
    };
  });
  // registry.ts wraps every adapter so a necessary probe feeds the display
  // owner with the order of its question; the scripted one is wrapped the same.
  const adapter = retainAccountProbeObservations({
    id: "agy",
    // Opaque here: the scripted observation above answers for any program.
    program: { fixture: "agy" },
    capabilityProfile: AGY_CAPABILITY_PROFILE,
    recentAskReadinessMaxAgeMs: 90_000,
    credentialProfileIdentity: async () => "named-store",
    probeCredentialProfile: probe,
  } as unknown as HarnessAdapter);
  owned.adapters.set("agy", adapter);
  const agy = quotaRefreshers().find((refresher) => refresher.vendor === "agy")!;
  let quota = {
    snapshots: [] as QuotaSnapshot[],
    absences: [] as QuotaAbsence[],
    refreshed_at: null as string | null,
  };
  let cycles = 0;
  let quotaHeld: Promise<void> | null = null;
  const cycle = async (foreground: boolean) => {
    const out = await agy.refresh({ foreground });
    quota = {
      snapshots: out.snapshots,
      absences: out.absences ?? [],
      refreshed_at: new Date().toISOString(),
    };
    cycles += 1;
    return out;
  };
  const registry = {
    read: () => quota,
    readAdmission: () => ({ snapshots: quota.snapshots }),
    refreshWithCursor: async () => {
      if (quotaHeld) await quotaHeld;
      await cycle(true);
      return {
        response: quota,
        admission: { snapshots: quota.snapshots },
        quotaEventCursor: "fixture-cursor",
      };
    },
  };
  const shared = coalescing
    ? new QuotaRegistry(memoryEventLedger(new Date().toISOString()), [
        {
          vendor: "agy",
          refresh: async (round) => {
            if (quotaHeld) await quotaHeld;
            return agy.refresh(round);
          },
        },
      ])
    : null;
  const service = createCredentialProfilesService(
    () => shared ?? (registry as unknown as QuotaRegistry),
    createAccountEvidence(),
  );
  const holding = (set: (wait: Promise<void> | null) => void) => {
    const gated = gate();
    set(gated.wait);
    return () => {
      set(null);
      gated.open();
    };
  };
  return {
    a,
    adapter,
    probe,
    service,
    quota: () => quota,
    cycles: () => cycles,
    /** A scheduled background cycle, not an Accounts Refresh. */
    cycle: () => cycle(false),
    card: (answer: CardAnswer) => {
      cardAnswer = answer;
    },
    /** The card's next probe answers only when released. */
    hold: () => holding((wait) => (held = wait)),
    /** A Refresh's quota cycle asks nothing until released. */
    holdQuota: () => holding((wait) => (quotaHeld = wait)),
  };
}

/** The vendor holds its location refusal of `refusing` until answered. */
function lateRefusal(refusing: "/quota" | "/model") {
  let answer!: () => void;
  let asked!: () => void;
  const question = new Promise<void>((resolve) => (asked = resolve));
  const answered = new Promise<void>((resolve) => (answer = resolve));
  let late = true;
  vendor.answer = async (command) => {
    if (command !== refusing || !late) return accepting(command);
    late = false;
    asked();
    await answered;
    return LOCATION;
  };
  return { question, answer };
}

describe("An agy quota cycle's explicit refusal reaches its own card (#793)", () => {
  it.each([
    ["/quota", "settled first"],
    ["/model", "settled first"],
    ["/quota", "still in flight"],
    ["/model", "still in flight"],
  ] as const)(
    "shows a %s refusal asked after the card's question, its read %s, then on polls",
    async (refusing, cardRead) => {
      const f = fixture();
      const refusal = lateRefusal(refusing);
      const release = cardRead === "still in flight" ? f.hold() : undefined;
      const askQuota = f.holdQuota();
      const response = f.service.credentialProfiles({ snapshot: true });
      await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(1));
      askQuota(); // the cycle asks only after the card's own question
      await refusal.question;
      if (release) {
        refusal.answer();
        await vi.waitFor(() => expect(f.cycles()).toBe(1));
        release(); // the card's older question answers last, accepting
      } else {
        await displayAccountObservation(f.a, f.adapter); // joins the card's read
        refusal.answer();
      }
      expect((await response).profiles[0].status).toMatchObject(REFUSED);
      // A measured /quota stays; a refused one measured nothing.
      expect(f.quota().snapshots).toHaveLength(refusing === "/model" ? 1 : 0);
      const calls = [...vendor.calls];
      expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(REFUSED);
      expect(vendor.calls).toEqual(calls);
      expect(f.probe).toHaveBeenCalledTimes(1);
    },
  );

  it("gives a later Refresh joining one card read and quota round their refusal", async () => {
    const f = fixture(true);
    const refusal = lateRefusal("/quota");
    const release = f.hold();
    const askQuota = f.holdQuota();
    const first = f.service.credentialProfiles({ snapshot: true });
    await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(1));
    askQuota(); // the shared round asks after the card's own question ...
    await refusal.question;
    // ... and before a second Refresh joins that read and that round
    const second = f.service.credentialProfiles({ snapshot: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    release(); // the card accepts first ...
    await displayAccountObservation(f.a, f.adapter);
    refusal.answer(); // ... then the round's refusal arrives
    for (const response of [await first, await second, await f.service.credentialProfiles()]) {
      expect(response.profiles[0].status).toMatchObject(REFUSED);
      expect(response.accountPools.map((pool) => pool.next_up.kind)).toEqual(["none"]);
    }
    expect(vendor.calls).toEqual(["/quota"]);
    expect(f.probe).toHaveBeenCalledTimes(1);
  });

  it("gives two Refreshes whose own cards settled apart their shared round's refusal", async () => {
    const f = fixture(true);
    const quota = gate();
    vendor.answer = async (command) => {
      if (command === "/model") return LOCATION;
      await quota.wait;
      return QUOTA;
    };
    const first = f.service.credentialProfiles({ snapshot: true });
    await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(1));
    await displayAccountObservation(f.a, f.adapter); // joins the first card: it accepts ...
    const second = f.service.credentialProfiles({ snapshot: true });
    await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(2));
    await displayAccountObservation(f.a, f.adapter); // ... then the second Refresh's own card
    await vi.waitFor(() => expect(vendor.calls).toEqual(["/quota"])); // one round for both ...
    quota.open(); // ... whose /model is asked after both cards' questions and refused
    const reason = `no enabled account is ready (prof-a: ${REFUSAL})`;
    const refused = {
      profiles: [{ status: REFUSED }],
      accountPools: [{ next_up: { kind: "none", reason } }],
      quota: { snapshots: [expect.anything()] }, // the measured quota stays
    };
    expect(await Promise.all([first, second])).toMatchObject([refused, refused]);
    expect(vendor.calls).toEqual(["/quota", "/model"]);
    // A newer Refresh's card, asked after that refusal, keeps its own acceptance.
    vendor.answer = accepting;
    const recovered = await f.service.credentialProfiles({ snapshot: true });
    expect(recovered.profiles[0].status).toMatchObject(ACCEPTED);
    expect(recovered.accountPools.map((pool) => pool.next_up.kind)).toEqual(["profile"]);
    expect(vendor.calls).toEqual(["/quota", "/model", "/quota", "/model"]);
    expect(f.probe).toHaveBeenCalledTimes(3);
  });

  it("keeps a Refresh row's refusal when a later Refresh replaces its card first", async () => {
    const f = fixture();
    const askQuota = f.holdQuota(); // the first Refresh waits on its quota round ...
    const first = f.service.credentialProfiles({ snapshot: true });
    await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(1));
    await displayAccountObservation(f.a, f.adapter); // joins that read: its row settled
    vendor.answer = async () => LOCATION;
    await f.cycle(); // ... while a cycle asked after its card's question is refused
    const second = f.service.credentialProfiles({ snapshot: true });
    await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(2)); // a new card asks
    vendor.answer = accepting;
    askQuota();
    const refused = await first;
    expect(refused.profiles[0].status).toMatchObject(REFUSED);
    expect(refused.accountPools.map((pool) => pool.next_up)).toEqual([
      { kind: "none", reason: `no enabled account is ready (prof-a: ${REFUSAL})` },
    ]);
    // The new card's own answer, asked after that refusal, is the newer Refresh's.
    expect((await second).profiles[0].status).toMatchObject(ACCEPTED);
  });

  it("shows a scheduled cycle's /model refusal on polls until a newer Refresh", async () => {
    const f = fixture();
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(ACCEPTED);
    vendor.answer = async (command) => (command === "/model" ? LOCATION : QUOTA);
    expect((await f.cycle()).snapshots).toHaveLength(1);
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(REFUSED);
    vendor.answer = accepting;
    const refreshed = await f.service.credentialProfiles({ snapshot: true });
    expect(refreshed.profiles[0].status).toMatchObject(ACCEPTED);
    expect(f.probe).toHaveBeenCalledTimes(2);
  });

  it("replaces a location refusal with a later cycle's /model sign-in rejection", async () => {
    const f = fixture();
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(ACCEPTED);
    vendor.answer = async (command) => (command === "/model" ? LOCATION : QUOTA);
    await f.cycle();
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(REFUSED);
    vendor.answer = async (command) => (command === "/model" ? SIGNED_OUT : QUOTA);
    expect((await f.cycle()).snapshots).toHaveLength(1); // the measured quota stays
    const status = (await f.service.credentialProfiles()).profiles[0].status;
    expect(status).toMatchObject(REJECTED);
    expect(status).not.toHaveProperty("verification_reason");
    expect(f.probe).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["/quota", REVOKED],
    ["/model", ACCEPTED],
  ] as const)(
    "leaves a %s sign-in rejection of an accepted card to its owners, so it recovers on polls",
    async (rejecting, rejected) => {
      const f = fixture();
      expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(ACCEPTED);
      vendor.answer = async (command) => (command === rejecting ? SIGNED_OUT : accepting(command));
      await f.cycle();
      // A /quota rejection is the poller's revocation; a /model one beside measured quota is none.
      expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(rejected);
      vendor.answer = accepting;
      await f.cycle(); // the poller's next read succeeds
      expect(f.quota().absences).toEqual([]);
      expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(ACCEPTED);
      expect(f.probe).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["location", "settled first", REJECTED],
    ["location", "still in flight", REJECTED],
    ["accepted", "settled first", ACCEPTED],
    ["accepted", "still in flight", ACCEPTED],
  ] as const)(
    "decides a Refresh round's /model sign-in rejection by the card's own %s answer, its read %s",
    async (answer, cardRead, expected) => {
      const f = fixture();
      f.card(answer);
      vendor.answer = async (command) => (command === "/model" ? SIGNED_OUT : QUOTA);
      const release = cardRead === "still in flight" ? f.hold() : undefined;
      const askQuota = f.holdQuota();
      const response = f.service.credentialProfiles({ snapshot: true });
      await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(1));
      if (!release) await displayAccountObservation(f.a, f.adapter); // joins: the card settles
      askQuota(); // the round asks after the card's own question ...
      await vi.waitFor(() => expect(f.cycles()).toBe(1)); // ... and is rejected
      release?.(); // an older question still in flight answers last
      expect((await response).profiles[0].status).toMatchObject(expected);
      expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(expected);
      expect(vendor.calls).toEqual(["/quota", "/model"]);
      expect(f.probe).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["location", REFUSED],
    ["signed-out", REJECTED],
  ] as const)(
    "keeps the card's own %s answer through a successful quota cycle",
    async (answer, expected) => {
      const f = fixture();
      f.card(answer);
      expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(expected);
      vendor.answer = accepting;
      await f.cycle();
      expect(f.quota().snapshots).toHaveLength(1);
      expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(expected);
      expect(f.probe).toHaveBeenCalledTimes(1);
    },
  );

  it("gives a scheduled cycle's /quota refusal to its card, not a sibling's", async () => {
    const f = fixture();
    const b = { ...f.a, profile_id: "prof-b" };
    await displayAccountObservation(b, f.adapter);
    await f.service.credentialProfiles();
    vendor.answer = async () => LOCATION;
    expect((await f.cycle()).absences).toEqual([
      expect.objectContaining({ reason: "refresh_failed", detail: REFUSAL }),
    ]);
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(REFUSED);
    expect((await displayAccountObservation(b, f.adapter)).status).toMatchObject(ACCEPTED);
    expect(f.probe).toHaveBeenCalledTimes(2);
  });

  it("never gives the card of a changed binding a refusal of the one a cycle read", async () => {
    const f = fixture();
    const quota = gate();
    vendor.answer = async (command) => {
      if (command === "/model") return LOCATION;
      await quota.wait;
      return QUOTA;
    };
    const cycle = f.cycle(); // reads prof-a at its first home ...
    await vi.waitFor(() => expect(vendor.calls).toEqual(["/quota"]));
    bind(join(root, "profiles", "prof-a-moved")); // ... which now names another one
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(ACCEPTED);
    quota.open(); // the first home's /model is asked after the moved card's question
    expect((await cycle).snapshots).toHaveLength(1);
    expect(vendor.calls).toEqual(["/quota", "/model"]);
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(ACCEPTED);
    expect(f.probe).toHaveBeenCalledTimes(1);
  });

  it("never gives a Refresh's settled row a refusal of the binding it moved to", async () => {
    const f = fixture();
    const askQuota = f.holdQuota();
    const response = f.service.credentialProfiles({ snapshot: true }); // reads the first home
    await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(1));
    await displayAccountObservation(f.a, f.adapter); // joins that read: its row settled
    bind(join(root, "profiles", "prof-a-moved")); // the profile now names another binding ...
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(ACCEPTED);
    vendor.answer = async () => LOCATION;
    await f.cycle(); // ... which a cycle reads, refused, before the Refresh closes
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(REFUSED);
    vendor.answer = accepting;
    askQuota();
    const first = (await response).profiles[0];
    expect(first.profile.isolation_locator).toBe(f.a.isolation_locator);
    expect(first.status).toMatchObject(ACCEPTED);
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(REFUSED);
    expect(f.probe).toHaveBeenCalledTimes(2);
  });

  it("never gives a refusal to rows a Refresh could not read (win32 ambiguity)", async () => {
    const f = fixture();
    await f.service.credentialProfiles();
    vendor.answer = async () => LOCATION;
    await f.cycle(); // the card takes a scheduled cycle's refusal ...
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(REFUSED);
    // ... then a second binding is enabled outside this process, which invalidates
    // nothing; Windows' one-OS-user policy cannot choose between the two.
    const second = [
      "  - profile_id: prof-b",
      "    harness_id: agy",
      "    display_name: B",
      "    credential_kind: config_dir_login",
      `    isolation_locator: ${JSON.stringify(join(root, "profiles", "prof-b"))}`,
      "    enabled: true",
      "",
    ];
    writeFileSync(join(root, "config.yaml"), second.join("\n"), { flag: "a" });
    owned.platform = "win32";
    const refreshed = await f.service.credentialProfiles({ snapshot: true });
    const unread = { availability: "unavailable", verification: "not_run" };
    expect(refreshed.profiles.map(({ status }) => status)).toMatchObject([unread, unread]);
    expect(refreshed.profiles[0].status.detail).toMatch(/^agy has 2 enabled bindings on win32;/);
    expect(refreshed.accountPools[0].next_up).toEqual({
      kind: "none",
      reason: "agy has an ambiguous enabled profile set; disable extra profiles before routing",
    });
    expect(vendor.calls).toEqual(["/quota"]); // the Refresh asked no vendor
    expect(f.probe).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["re-created under the same id", REFUSED],
    ["kept", { availability: "available", verification: "failed", verification_source: "vendor" }],
  ] as const)(
    "replaces a Refresh row's location refusal only by a newer rejection of its binding (%s)",
    async (binding, expected) => {
      const f = fixture();
      const created = "2026-12-14T00:00:00.000Z";
      f.card("location");
      const askQuota = f.holdQuota();
      const response = f.service.credentialProfiles({ snapshot: true }); // reads the first binding
      await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(1));
      await displayAccountObservation(f.a, f.adapter); // joins that read: its row settled, refused
      // The same home removed and added again (a new registration), or kept, with the
      // invalidation every credential change makes; the store now reads as signed out.
      bind(f.a.isolation_locator!, binding === "kept" ? undefined : created);
      invalidateStatusProjections();
      f.card("signed-out");
      vendor.answer = async () => SIGNED_OUT;
      askQuota(); // the round reads the binding the profile names now and is rejected
      const refreshed = await response;
      expect(refreshed.profiles[0].profile.created_at).toBeNull(); // the first binding's row
      expect(refreshed.profiles[0].status).toMatchObject(expected);
      if (binding === "kept")
        expect(refreshed.profiles[0].status).not.toHaveProperty("verification_reason");
      // next_up explains the row as it is listed: a refusal no sign-in cures stays one.
      expect(refreshed.accountPools.map((pool) => pool.next_up)).toEqual([
        {
          kind: "none",
          reason: `no enabled account is ready (prof-a: ${refreshed.profiles[0].status.detail})`,
        },
      ]);
      // The profile as it is now shows its own rejection, never the old refusal.
      const polled = await f.service.credentialProfiles();
      expect(polled.profiles[0].profile.created_at).toBe(binding === "kept" ? null : created);
      expect(polled.profiles[0].status).toMatchObject({
        availability: "unavailable",
        verification: "failed",
        verification_source: "vendor",
      });
      expect(polled.profiles[0].status).not.toHaveProperty("verification_reason");
      expect(polled.accountPools.map((pool) => pool.next_up.kind)).toEqual(["none"]);
      expect(vendor.calls).toEqual(["/quota"]);
      expect(f.probe).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["a newer Refresh", "a credential change", "a program change"] as const)(
    "never lets a late older refusal undo %s",
    async (newer) => {
      const f = fixture();
      await f.service.credentialProfiles();
      const refusal = lateRefusal("/model");
      const cycle = f.cycle();
      await refusal.question;
      if (newer === "a credential change") invalidateStatusProjections();
      if (newer === "a program change") vendor.program = "synthetic-agy-program-2";
      await f.service.credentialProfiles({ snapshot: newer === "a newer Refresh" });
      refusal.answer();
      await cycle;
      expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(ACCEPTED);
      expect(f.probe).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ["accepted", ACCEPTED],
    ["signed-out", REJECTED],
  ] as const)(
    "keeps the card's own %s answer over an older /quota refusal in one Refresh",
    async (answer, expected) => {
      const f = fixture();
      f.card(answer);
      const version = gate();
      vendor.version = version.wait; // the Refresh's `--version` answers late
      const refusal = lateRefusal("/quota");
      const response = f.service.credentialProfiles({ snapshot: true });
      await refusal.question; // the cycle asks first ...
      version.open();
      await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(1)); // ... then the card
      refusal.answer(); // the older question's refusal arrives last
      expect((await response).profiles[0].status).toMatchObject(expected);
      expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(expected);
      expect(vendor.calls).toEqual(["/quota"]);
      expect(f.probe).toHaveBeenCalledTimes(1);
    },
  );

  it("completes a Refresh after a program change if a refusal lands during --version", async () => {
    const f = fixture();
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(ACCEPTED);
    vendor.program = "synthetic-agy-program-2";
    const version = gate();
    vendor.version = version.wait;
    vendor.answer = async () => LOCATION;
    const response = f.service.credentialProfiles({ snapshot: true });
    await vi.waitFor(() => expect(f.cycles()).toBe(1)); // refused before `--version` answered
    version.open(); // the new program's card then asks, after that refusal
    expect((await response).profiles[0].status).toMatchObject(ACCEPTED);
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(ACCEPTED);
    expect(f.probe).toHaveBeenCalledTimes(2);
  });

  it("dates a /quota sign-in rejection by its question, before a later location refusal", async () => {
    const f = fixture();
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    vendor.answer = async () => {
      await answered;
      return SIGNED_OUT;
    };
    vi.setSystemTime(new Date("2026-12-01T10:00:00.000Z"));
    const cycle = f.cycle(); // asks /quota at 10:00:00 ...
    await vi.waitFor(() => expect(vendor.calls).toEqual(["/quota"]));
    vi.setSystemTime(new Date("2026-12-01T10:00:01.000Z"));
    f.card("location"); // ... the card's own question at 10:00:01 is refused here ...
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(REFUSED);
    vi.setSystemTime(new Date("2026-12-01T10:00:02.000Z"));
    answer(); // ... and the older question's sign-in rejection arrives at 10:00:02
    expect((await cycle).absences).toEqual([
      expect.objectContaining({
        reason: "auth_revoked",
        observed_at: "2026-12-01T10:00:00.000Z",
      }),
    ]);
    expect((await f.service.credentialProfiles()).profiles[0].status).toMatchObject(REFUSED);
  });
});
