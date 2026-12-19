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

async function select(options: { accounts: string[]; recheck?: () => Error | null }) {
  const unusable = new CredentialUnusableLedger();
  const capabilities = new ModelCapabilityLedger(unusable.credentials, () => Date.now());
  const quota = () => ({ ingest: () => {} }) as unknown as QuotaRegistry;
  const reads: string[] = [];
  const picks: string[] = [];
  const rechecks: string[] = [];
  const adapter: ModelAdapter = {
    id: harnessId,
    inventoryAbsence: "advisory",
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
      return {
        source: harnessId,
        credentialProfileId: id,
        accountFingerprint: id,
        observedAt: new Date().toISOString(),
        sourceProgram: null,
        provenance: "provider_http",
        clientVersion: "0.156.1",
        clientVersionSource: "verified_transport",
        models: [],
      };
    },
    invoke: vi.fn(),
  };
  const pick = async (excluded: Set<string>) => {
    const next = options.accounts.find((id) => !excluded.has(id));
    if (!next) throw new Error("unexpected pick after the outage");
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
        return { refusal: options.recheck?.() ?? null };
      },
      pick,
    });
  } catch (caught) {
    error = caught;
  }
  return { selection, error, reads, picks, rechecks };
}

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
