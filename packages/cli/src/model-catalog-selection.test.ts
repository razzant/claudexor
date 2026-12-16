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
  type ModelCatalogEntry,
} from "@claudexor/schema";
import type { ModelAdapter } from "@claudexor/core";
import { selectModelCatalog, type ModelCatalogSelection } from "./model-catalog-selection.js";

const harnessId = "codex";

function profile(id: string): CredentialProfile {
  return CredentialProfile.parse({
    profile_id: id,
    harness_id: harnessId,
    display_name: id,
    credential_kind: "config_dir_login",
    isolation_locator: `/tmp/cx-${id}`,
  });
}

function entry(id: string): ModelCatalogEntry {
  return {
    id,
    label: null,
    isDefault: true,
    contextWindow: 272000,
    maxContextWindow: 872000,
    maxOutputTokens: null,
    inputModalities: ["text"],
    reasoningEfforts: ["medium"],
    defaultReasoningEffort: "medium",
    supportedOptions: [],
  };
}

function catalog(id: string, models: string[]): ControlModelCatalogResponse {
  return {
    source: harnessId,
    credentialProfileId: id,
    accountFingerprint: id,
    observedAt: new Date().toISOString(),
    sourceProgram: null,
    provenance: "provider_http",
    clientVersion: "0.156.1",
    clientVersionSource: "verified_transport",
    models: models.map(entry),
  };
}

/** The refusal the live Codex transport raises when its catalog read never
 * reached the provider; `scope` marks the failure as the shared endpoint's. */
function networkRefusal(code: string, scope?: string): Error {
  return Object.assign(new Error("fetch failed"), {
    problem: ControlProblem.parse({
      code: "catalog_unavailable",
      message: `The model provider could not be reached from this machine (${code}).`,
      retryable: true,
      context: scope
        ? { cause: "network", errorCode: code, networkScope: scope }
        : { cause: "network", errorCode: code },
    }),
  });
}

/** The pool's own refusal, as the account layer projects it. */
function poolNetworkRefusal(): Error {
  return Object.assign(new Error("pool exhausted"), {
    problem: ControlProblem.parse({
      code: "catalog_unavailable",
      message:
        "The model provider could not be reached from this machine (ENOTFOUND); every account it read failed to connect",
      retryable: true,
      context: {
        source: harnessId,
        poolCause: "network",
        cause: "network",
        errorCode: "ENOTFOUND",
        poolCauses: [],
      },
    }),
  });
}

async function select(options: {
  accounts: string[];
  inventoryAbsence?: "advisory" | "authoritative";
  read: (profile: CredentialProfile) => Promise<ControlModelCatalogResponse>;
  recheck?: (profile: CredentialProfile) => Error | null;
  poolRefusal?: Error;
}) {
  const unusable = new CredentialUnusableLedger();
  const capabilities = new ModelCapabilityLedger(unusable.credentials, () => Date.now());
  const quota = () => ({ ingest: () => {} }) as unknown as QuotaRegistry;
  const reads: string[] = [];
  const picks: string[] = [];
  const rechecks: string[] = [];
  const accounts = [...options.accounts];
  const adapter = {
    id: harnessId,
    inventoryAbsence: options.inventoryAbsence,
    catalog: async ({ profile: selected }: { profile: CredentialProfile }) => {
      reads.push(selected.profile_id);
      return options.read(selected);
    },
    invoke: vi.fn(),
  } as unknown as ModelAdapter;
  const pick = async (excluded: Set<string>) => {
    const next = accounts.find((id) => !excluded.has(id));
    if (!next) throw options.poolRefusal ?? poolNetworkRefusal();
    picks.push(next);
    return profile(next);
  };
  let selection: ModelCatalogSelection | undefined;
  let error: unknown;
  try {
    selection = await selectModelCatalog({
      adapter,
      harnessId,
      account: { mode: "auto" },
      model: "test-model",
      signal: new AbortController().signal,
      capabilities,
      unusable,
      quota,
      recheck: async (selected: CredentialProfile) => {
        rechecks.push(selected.profile_id);
        return { refusal: options.recheck?.(selected) ?? null };
      },
      pick,
    });
  } catch (caught) {
    error = caught;
  }
  return { selection, error, reads, picks, rechecks };
}

describe("selectModelCatalog and a proven shared-endpoint failure", () => {
  it("stops picking and reading after the shared endpoint is proven unreachable", async () => {
    const run = await select({
      accounts: ["a", "b", "c"],
      read: async () => {
        throw networkRefusal("ENOTFOUND", "shared_endpoint");
      },
    });
    expect(run.reads).toEqual(["a"]);
    expect(run.picks).toEqual(["a"]);
    expect(run.error).toMatchObject({
      problem: {
        code: "catalog_unavailable",
        retryable: true,
        context: { poolCause: "network", cause: "network", errorCode: "ENOTFOUND", poolCauses: [] },
      },
    });
  });

  it("keeps trying the other accounts after an account-scoped refusal", async () => {
    const run = await select({
      accounts: ["a", "b"],
      read: async () => {
        throw networkRefusal("ECONNREFUSED");
      },
    });
    expect(run.reads).toEqual(["a", "b"]);
    expect(run.picks).toEqual(["a", "b"]);
    expect(run.error).toMatchObject({
      problem: { code: "catalog_unavailable", context: { poolCause: "network" } },
    });
  });

  it("keeps today's behaviour for a provider HTTP answer", async () => {
    const run = await select({
      accounts: ["a", "b"],
      poolRefusal: Object.assign(new Error("pool exhausted"), {
        problem: ControlProblem.parse({
          code: "credential_pool_exhausted",
          message: "No managed account can currently serve this model request",
          retryable: false,
          context: { source: harnessId, poolCause: "unavailable", resetsAt: null },
        }),
      }),
      read: async () => {
        throw Object.assign(new Error("catalog refusal"), {
          problem: ControlProblem.parse({
            code: "catalog_unavailable",
            message: "Codex did not return a model catalog.",
            retryable: false,
            context: {},
          }),
        });
      },
    });
    expect(run.reads).toEqual(["a", "b"]);
    expect(run.error).toMatchObject({
      problem: { code: "credential_pool_exhausted", context: { poolCause: "unavailable" } },
    });
  });

  it("returns the selected account in the ordinary case", async () => {
    const run = await select({
      accounts: ["a", "b"],
      read: async (selected) => catalog(selected.profile_id, ["test-model"]),
    });
    expect(run.reads).toEqual(["a"]);
    expect(run.picks).toEqual(["a"]);
    expect(run.error).toBeUndefined();
    expect(run.selection?.profile.profile_id).toBe("a");
    expect(run.selection?.reason).toBe("listed");
  });

  it("keeps an advisory candidate usable and rechecks it", async () => {
    const run = await select({
      accounts: ["a", "b", "unread"],
      inventoryAbsence: "advisory",
      read: async (selected) => {
        if (selected.profile_id === "b") throw networkRefusal("ENOTFOUND", "shared_endpoint");
        return catalog(selected.profile_id, []);
      },
    });
    expect(run.reads).toEqual(["a", "b"]);
    expect(run.picks).toEqual(["a", "b"]);
    expect(run.rechecks).toEqual(["a", "a"]);
    expect(run.error).toBeUndefined();
    expect(run.selection?.profile.profile_id).toBe("a");
    expect(run.selection?.reason).toBe("unlisted_fallback");
  });

  it("keeps a newly refused fallback's cause without claiming a verdict for unread profiles", async () => {
    let rechecks = 0;
    const run = await select({
      accounts: ["a", "b", "unread"],
      inventoryAbsence: "advisory",
      read: async (selected) => {
        if (selected.profile_id === "b") throw networkRefusal("ENOTFOUND", "shared_endpoint");
        return catalog(selected.profile_id, []);
      },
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

  it("carries the proven shared-endpoint outage with the fallback it keeps", async () => {
    const run = await select({
      accounts: ["a", "b"],
      inventoryAbsence: "advisory",
      read: async (selected) => {
        if (selected.profile_id === "b") throw networkRefusal("ENOTFOUND", "shared_endpoint");
        return catalog(selected.profile_id, []);
      },
    });
    // The already-read candidate stays usable; the proven outage travels
    // with it, so the operation never reads the network again.
    expect(run.reads).toEqual(["a", "b"]);
    expect(run.error).toBeUndefined();
    expect(run.selection?.profile.profile_id).toBe("a");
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
  });
});
