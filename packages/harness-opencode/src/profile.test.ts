import { afterEach, describe, expect, it, vi } from "vitest";
import { HarnessRunSpec, type CredentialProfile } from "@claudexor/schema";
import { createOpenCodeAdapter, opencodeProfileKeyOrRefusal } from "./index.js";

const resolveSecret = vi.hoisted(() => vi.fn<(ref: string) => string | null>(() => null));
vi.mock("@claudexor/secrets", async (original) => ({
  ...(await original<object>()),
  resolveSecret,
}));
afterEach(() => {
  resolveSecret.mockReset();
});

function profile(over: Partial<CredentialProfile> = {}): CredentialProfile {
  return {
    profile_id: "acc2",
    harness_id: "opencode",
    display_name: "Second",
    credential_kind: "api_key",
    isolation_locator: null,
    secret_ref: "opencode:acc2",
    enabled: true,
    created_at: null,
    ...over,
  } as CredentialProfile;
}

// Release wave round-15 #1/#5: one owner (opencodeProfileKeyOrRefusal) for the
// run route and the doctor probe; refs must be NAMESPACED and bound to an
// opencode provider slot.
describe("opencode strict profile resolution (INV-135)", () => {
  it("a namespaced provider ref selects exactly its provider env var", () => {
    const gate = opencodeProfileKeyOrRefusal(profile(), (ref) =>
      ref === "opencode:acc2" ? "sk-oc" : null,
    );
    expect(gate).toEqual({ envVar: "OPENCODE_API_KEY", value: "sk-oc" });
    const viaOpenai = opencodeProfileKeyOrRefusal(profile({ secret_ref: "openai:acc2" }), (ref) =>
      ref === "openai:acc2" ? "sk-oai" : null,
    );
    expect(viaOpenai).toEqual({ envVar: "OPENAI_API_KEY", value: "sk-oai" });
  });

  it("bare, foreign, and non-api_key refs refuse typed without reading any slot", () => {
    const reads: string[] = [];
    const resolve = (ref: string) => {
      reads.push(ref);
      return "leaked";
    };
    for (const secret_ref of ["opencode", "cursor:acc2"]) {
      const gate = opencodeProfileKeyOrRefusal(profile({ secret_ref }), resolve);
      expect("refusal" in gate && gate.reason).toBe("misconfigured");
    }
    const kind = opencodeProfileKeyOrRefusal(profile({ credential_kind: "oauth_token" }), resolve);
    expect("refusal" in kind && kind.refusal).toContain("api_key transport");
    expect(reads).toEqual([]);
  });
});

describe("opencode credential-profile doctor probe (INV-135)", () => {
  it("reports stored, missing and mis-bound slots through the registered profile probe", async () => {
    const probe = createOpenCodeAdapter().probeCredentialProfile!;
    resolveSecret.mockImplementationOnce((ref) => (ref === "opencode:acc2" ? "sk" : null));
    expect(await probe(profile())).toMatchObject({
      profile_id: "acc2",
      harness_id: "opencode",
      availability: "available",
      verification: "not_run",
    });
    expect(await probe(profile())).toMatchObject({
      profile_id: "acc2",
      harness_id: "opencode",
      availability: "unavailable",
      verification: "not_run",
    });
    resolveSecret.mockReturnValueOnce("x");
    expect(await probe(profile({ secret_ref: "opencode" }))).toMatchObject({
      profile_id: "acc2",
      harness_id: "opencode",
      availability: "unavailable",
      verification: "failed",
    });
    expect(resolveSecret.mock.calls.map(([ref]) => ref)).toEqual([
      "opencode:acc2",
      "opencode:acc2",
    ]);
  });
});

// Round-18 scope: INV-135 refusals ride ONE mechanism across the five
// adapters — the typed stream shape (error then completed), never a throw.
describe("opencode profile refusal rides the TYPED stream", () => {
  it("a mis-bound profile yields error+completed instead of throwing", async () => {
    const spec = HarnessRunSpec.parse({
      session_id: "s1",
      intent: "implement",
      prompt: "do it",
      cwd: "/repo",
      access: "full",
      credential_profile: profile({ credential_kind: "oauth_token" }),
    });
    const events = [];
    for await (const event of createOpenCodeAdapter().run(spec)) events.push(event);
    expect(events.map((e) => e.type)).toEqual(["error", "completed"]);
    expect(events[0]?.error).toContain("api_key transport");
  });
});
