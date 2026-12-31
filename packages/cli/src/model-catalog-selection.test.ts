import { describe, expect, it, vi } from "vitest";
import {
  CredentialUnusableLedger,
  ModelCapabilityLedger,
  type QuotaRegistry,
} from "@claudexor/daemon";
import {
  ControlProblem,
  CredentialProfile,
  type ControlModelCatalogResponse,
  type ModelAccountChoice,
} from "@claudexor/schema";
import type { ModelAdapter } from "@claudexor/core";
import {
  capableAlternative,
  selectModelCatalog,
  type ModelCatalogSelection,
} from "./model-catalog-selection.js";
import { poolExhausted } from "./model-service-refusals.js";

const harnessId = "codex";
/** A catalog row naming the requested model. */
const LISTED: ControlModelCatalogResponse["models"][number] = {
  id: "test-model",
  label: null,
  isDefault: true,
  contextWindow: null,
  maxContextWindow: null,
  maxOutputTokens: null,
  inputModalities: [],
  reasoningEfforts: [],
  defaultReasoningEffort: null,
  supportedOptions: [],
};

function profile(id: string): CredentialProfile {
  return CredentialProfile.parse({
    profile_id: id,
    harness_id: harnessId,
    display_name: id,
    credential_kind: "config_dir_login",
    isolation_locator: `/tmp/cx-${id}`,
  });
}

async function select(options: {
  accounts: string[];
  recheck?: (id: string) => Error | null;
  account?: ModelAccountChoice;
  requireBoundFallbackOnOutage?: boolean;
  /** Recorded before selection: a newer read of account a, with these fields. */
  newer?: Partial<ControlModelCatalogResponse>;
  /** Then a login holds the mutation window: the read's generation is unknown. */
  unknownGeneration?: boolean;
  /** The model source (adapter id) serving the catalog; the login stays Codex's. */
  source?: string;
  inventoryAbsence?: ModelAdapter["inventoryAbsence"];
  /** The clean-alternative scan, and its report of the accounts it passed. */
  unmarkedOnly?: boolean;
  seen?: Array<ModelCatalogSelection["binding"]>;
  /** Accounts whose catalog lists the model. */
  listed?: string[];
  /** Accounts with a live soft refusal observation for the model (no capability row). */
  marked?: string[];
  reserve?: string[];
  /** Record a newer catalog while the selection awaits its live recheck. */
  during?: (id: string, move: (id: string) => void) => void;
  /** No account left is the pool's own exhaustion, so retained fallbacks are tried. */
  exhausted?: boolean;
}) {
  let mutating = false;
  const unusable = new CredentialUnusableLedger(undefined, () => mutating);
  const capabilities = new ModelCapabilityLedger(unusable.credentials, () => Date.now());
  const quota = () => ({ ingest: () => {} }) as unknown as QuotaRegistry;
  const reads: string[] = [];
  const picks: string[] = [];
  const rechecks: string[] = [];
  const source = options.source ?? harnessId;
  const catalogOf = (id: string): ControlModelCatalogResponse => ({
    source,
    credentialProfileId: id,
    accountFingerprint: id,
    observedAt: new Date().toISOString(),
    sourceProgram: null,
    provenance: "provider_http",
    clientVersion: "0.156.1",
    clientVersionSource: "verified_transport",
    models: options.listed?.includes(id) ? [LISTED] : [],
  });
  const move = (id: string) =>
    capabilities.observeCatalog(
      harnessId,
      {
        ...catalogOf(id),
        observedAt: new Date(Date.now() + 60_000).toISOString(),
        capabilityFingerprint: "moved-default",
      },
      unusable.credentials.generation(harnessId, id),
    );
  const marks = (options.marked ?? []).map((id) => ({
    kind: "refused" as const,
    harness_id: harnessId,
    profile_id: id,
    requested_model: "test-model",
    account_fingerprint: id,
    observed_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  }));
  const adapter: ModelAdapter = {
    id: source,
    inventoryAbsence: options.inventoryAbsence ?? "advisory",
    catalog: async ({ profile: selected }): Promise<ControlModelCatalogResponse> => {
      const id = selected.profile_id;
      reads.push(id);
      if (id === "b")
        throw Object.assign(new Error("fetch failed"), {
          problem: ControlProblem.parse({
            code: "catalog_unavailable",
            message: "The model provider could not be reached from this machine (ENOTFOUND).",
            retryable: true,
            context: { cause: "network", errorCode: "ENOTFOUND", networkScope: "shared_endpoint" },
          }),
        });
      return catalogOf(id);
    },
    invoke: vi.fn(),
  };
  if (options.newer)
    capabilities.observeCatalog(
      harnessId,
      {
        ...catalogOf("a"),
        observedAt: new Date(Date.now() + 60_000).toISOString(),
        ...options.newer,
      },
      unusable.credentials.generation(harnessId, "a"),
    );
  mutating = options.unknownGeneration === true;
  const pick = async (excluded: Set<string>) => {
    const next = options.accounts.find((id) => !excluded.has(id));
    if (!next && options.exhausted) throw poolExhausted(source, null, new Map());
    if (!next) throw new Error("unexpected pick after the outage");
    picks.push(next);
    return { profile: profile(next), onCredits: false };
  };
  let selection: ModelCatalogSelection | undefined;
  let error: unknown;
  try {
    selection = await selectModelCatalog({
      adapter,
      harnessId,
      account: options.account ?? { mode: "auto" },
      model: "test-model",
      signal: new AbortController().signal,
      capabilities,
      unusable,
      quota,
      requireBoundFallbackOnOutage: options.requireBoundFallbackOnOutage,
      unmarkedOnly: options.unmarkedOnly,
      seen: options.seen,
      observations: () => marks,
      recheck: async (selected: CredentialProfile) => {
        rechecks.push(selected.profile_id);
        options.during?.(selected.profile_id, move);
        return {
          refusal: options.recheck?.(selected.profile_id) ?? null,
          reserve: options.reserve?.includes(selected.profile_id),
        };
      },
      pick,
    });
  } catch (caught) {
    error = caught;
  }
  return { selection, error, reads, picks, rechecks, capabilities };
}

it("keeps a marked ordinary account ahead of a clean reserve when both can serve", async () => {
  const choices = { accounts: ["a", "c"], listed: ["a", "c"], marked: ["a"], exhausted: true };
  expect((await select(choices)).selection?.profile.profile_id).toBe("c");
  expect((await select({ ...choices, reserve: ["c"] })).selection?.profile.profile_id).toBe("a");
});

describe("selectModelCatalog and a proven shared-endpoint failure", () => {
  it.each([false, true])(
    "rechecks the advisory fallback and carries the shared outage (unread sibling=%s)",
    async (unread) => {
      const run = await select({
        accounts: unread ? ["a", "b", "unread"] : ["a", "b"],
      });
      expect(run.reads).toEqual(["a", "b"]);
      expect(run.picks).toEqual(["a", "b"]);
      expect(run.rechecks).toEqual(["a", "a"]);
      expect(run.error).toBeUndefined();
      expect(run.selection?.profile.profile_id).toBe("a");
      expect(run.selection?.reason).toBe("unlisted_fallback");
      expect(run.selection?.catalogOutage).toMatchObject({
        problem: {
          code: "catalog_unavailable",
          retryable: true,
          context: {
            poolCause: "network",
            cause: "network",
            errorCode: "ENOTFOUND",
            networkScope: "shared_endpoint",
          },
        },
      });
    },
  );

  it("keeps a newly refused fallback's cause without claiming a verdict for unread profiles", async () => {
    let rechecks = 0;
    const run = await select({
      accounts: ["a", "b", "unread"],
      recheck: () =>
        ++rechecks === 1
          ? null
          : Object.assign(new Error("sign in again"), { code: "auth_required" }),
    });
    expect(run.picks).toEqual(["a", "b"]);
    expect(run.rechecks).toEqual(["a", "a"]);
    expect(run.selection).toBeUndefined();
    expect(run.error).toMatchObject({
      problem: {
        code: "catalog_unavailable",
        retryable: true,
        context: { poolCause: "network", errorCode: "ENOTFOUND", poolCauses: ["auth"] },
      },
    });
  });
});

describe("the clean-alternative scan", () => {
  it("continues to a clean sibling when a catalog changed during its live recheck", async () => {
    const run = await select({
      accounts: ["a", "c"],
      listed: ["a", "c"],
      unmarkedOnly: true,
      during: (id, move) => {
        if (id === "a") move(id);
      },
    });
    expect(run.error).toBeUndefined();
    expect(run.selection?.profile.profile_id).toBe("c");
    expect(run.reads).toEqual(["a", "c"]);
  });

  it.each(["none", "during its recheck", "after reporting it"] as const)(
    "counts a soft-marked account only while its read may still serve: change=%s",
    async (when) => {
      const seen: Array<ModelCatalogSelection["binding"]> = [];
      const run = await select({
        accounts: ["a", "c"],
        listed: ["a", "c"],
        marked: ["a"],
        unmarkedOnly: true,
        exhausted: true,
        seen,
        recheck: (id) =>
          id === "c" ? Object.assign(new Error("login lost"), { code: "auth_required" }) : null,
        during: (id, move) => {
          if (when === "during its recheck" && id === "a") move("a");
          if (when === "after reporting it" && id === "c") move("a");
        },
      });
      expect(run.selection).toBeUndefined();
      expect(run.reads).toEqual(["a", "c"]);
      expect(seen).toHaveLength(when === "during its recheck" ? 0 : 1);
      expect(capableAlternative(run.capabilities, seen)).toBe(when === "none");
    },
  );
});

describe("selectModelCatalog for a pinned account", () => {
  it("keeps the read's own binding, so a catalog changed after it is a proven change", async () => {
    const run = await select({
      accounts: ["a"],
      account: { mode: "pin", profileId: "a" },
      requireBoundFallbackOnOutage: true,
    });
    expect(run.error).toBeUndefined();
    expect(run.selection?.reason).toBe("pinned");
    const binding = run.selection?.binding;
    expect(binding).toBeDefined();
    expect(run.capabilities.changed(binding!)).toBe(false);
    // A concurrent catalog read records a newer revision of this account's catalog.
    run.capabilities.observeCatalog(
      harnessId,
      { ...run.selection!.catalog, capabilityFingerprint: "moved-default" },
      run.capabilities.credentials.generation(harnessId, "a"),
    );
    expect(run.capabilities.changed(binding!)).toBe(true);
  });

  it.each([
    ["an identical", "current", { newer: {} }],
    ["a different", "stale", { newer: { capabilityFingerprint: "moved-default" } }],
    [
      "a different",
      "unknown",
      { newer: { capabilityFingerprint: "moved-default" }, unknownGeneration: true },
    ],
  ] as const)(
    "judges a read that finished after %s newer read was recorded (%s generation)",
    async (_n, outcome, options) => {
      // A generation and an ordinary read that names a model alike.
      for (const requireBoundFallbackOnOutage of [true, undefined]) {
        const run = await select({
          accounts: ["a"],
          account: { mode: "pin", profileId: "a" },
          requireBoundFallbackOnOutage,
          ...options,
        });
        // No other read is made for a refused one.
        expect(run.reads).toEqual(["a"]);
        if (outcome === "stale") {
          expect(run.selection).toBeUndefined();
          expect(run.error).toMatchObject({ code: "auth_changed" });
          continue;
        }
        expect(run.error).toBeUndefined();
        const binding = run.selection?.binding;
        if (outcome === "unknown") expect(binding).toBeUndefined();
        else expect(run.capabilities.changed(binding!)).toBe(false);
      }
    },
  );

  it("names the requested source in its catalog miss", async () => {
    const run = await select({
      accounts: ["a"],
      account: { mode: "pin", profileId: "a" },
      source: "claude",
      inventoryAbsence: "authoritative",
    });
    expect(run.selection).toBeUndefined();
    expect(run.error).toMatchObject({
      problem: {
        code: "model_unavailable",
        context: { source: "claude", credentialProfileId: "a", requestedModel: "test-model" },
      },
    });
  });
});
