import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CredentialProfile } from "@claudexor/schema";
import { prepareCodexModelAuth } from "./model-auth.js";
import { codexAccountFingerprint, codexAccountIdentity } from "./profile.js";

// Pure, daemon-side codex identity reader (INV-067): projects ONLY the
// allowlisted {email, plan} out of a Claudexor-owned auth.json id_token, never
// token material, and NEVER reads a store outside the Claudexor-owned root.

/** A SYNTHETIC (never real) JWT: base64url header.payload.<dummy-sig>. */
function fakeJwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
  return `${enc({ alg: "RS256", typ: "JWT" })}.${enc(payload)}.c2lnbmF0dXJl`;
}

function writeAuth(home: string, idToken: unknown): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: idToken,
        access_token: "synthetic-access-token",
        refresh_token: "synthetic-refresh-token",
        account_id: "acct-123",
      },
      last_refresh: "2026-07-19T00:00:00.000Z",
    }) + "\n",
  );
}

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

let ownedRoot: string;
beforeEach(() => {
  ownedRoot = mkdtempSync(join(tmpdir(), "claudexor-codex-id-"));
  vi.stubEnv("CLAUDEXOR_CONFIG_DIR", ownedRoot);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(ownedRoot, { recursive: true, force: true });
}, 0); // synchronous cleanup (#376)

describe("codexAccountIdentity", () => {
  it("projects {email, plan} from a valid id_token in an owned store", () => {
    const home = join(ownedRoot, "profiles", "codex-work");
    writeAuth(
      home,
      fakeJwt({
        email: "dev@example.test",
        "https://api.openai.com/auth": { chatgpt_plan_type: "pro", chatgpt_user_id: "u-1" },
      }),
    );
    expect(codexAccountIdentity(home)).toEqual({ email: "dev@example.test", plan: "pro" });
  });

  it("returns only the disclosed fields (plan present, email absent)", () => {
    const home = join(ownedRoot, "profiles", "codex-plan-only");
    writeAuth(home, fakeJwt({ "https://api.openai.com/auth": { chatgpt_plan_type: "team" } }));
    expect(codexAccountIdentity(home)).toEqual({ plan: "team" });
  });

  it("never returns token material — only email and plan keys", () => {
    const home = join(ownedRoot, "native", "codex");
    const idToken = fakeJwt({
      email: "dev@example.test",
      "https://api.openai.com/auth": { chatgpt_plan_type: "pro" },
    });
    writeAuth(home, idToken);
    const identity = codexAccountIdentity(home);
    expect(identity).toEqual({ email: "dev@example.test", plan: "pro" });
    expect(Object.keys(identity ?? {}).sort()).toEqual(["email", "plan"]);
    const serialized = JSON.stringify(identity);
    expect(serialized).not.toContain("synthetic-access-token");
    expect(serialized).not.toContain("synthetic-refresh-token");
    expect(serialized).not.toContain("id_token");
    expect(serialized).not.toContain(idToken);
  });

  it("is null for a malformed JWT id_token", () => {
    const home = join(ownedRoot, "profiles", "codex-bad-jwt");
    writeAuth(home, "not-a-jwt");
    expect(codexAccountIdentity(home)).toBeNull();
  });

  it("is null when tokens.id_token is absent", () => {
    const home = join(ownedRoot, "profiles", "codex-no-token");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "auth.json"), JSON.stringify({ auth_mode: "apikey" }));
    expect(codexAccountIdentity(home)).toBeNull();
  });

  it("is null when the JWT discloses neither email nor plan", () => {
    const home = join(ownedRoot, "profiles", "codex-empty-claims");
    writeAuth(home, fakeJwt({ sub: "u-1", aud: "app" }));
    expect(codexAccountIdentity(home)).toBeNull();
  });

  it("is null for a missing auth.json and for malformed JSON", () => {
    expect(codexAccountIdentity(join(ownedRoot, "profiles", "absent"))).toBeNull();
    const home = join(ownedRoot, "profiles", "codex-bad-json");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "auth.json"), "{ not json");
    expect(codexAccountIdentity(home)).toBeNull();
  });

  it("is null for empty/undefined homes", () => {
    expect(codexAccountIdentity("")).toBeNull();
    expect(codexAccountIdentity("   ")).toBeNull();
    expect(codexAccountIdentity(null)).toBeNull();
    expect(codexAccountIdentity(undefined)).toBeNull();
  });

  it("REFUSES to read a store outside the Claudexor-owned root (never the ordinary ~/.codex), even with a valid auth.json", () => {
    // A vendor-looking home OUTSIDE the owned root, holding a perfectly valid
    // id_token: the reader must return null WITHOUT reading it. This pins the
    // hard line — ordinary vendor homes are never in the probe list.
    const vendorHome = mkdtempSync(join(tmpdir(), "ordinary-dot-codex-"));
    try {
      const idToken = fakeJwt({
        email: "leak@example.test",
        "https://api.openai.com/auth": { chatgpt_plan_type: "pro" },
      });
      const inside = join(ownedRoot, "profiles", "inside");
      writeAuth(vendorHome, idToken);
      writeAuth(inside, idToken);
      const reads = vi.mocked(readFileSync);
      reads.mockClear();
      expect(codexAccountIdentity(inside)?.plan).toBe("pro");
      expect(codexAccountIdentity(vendorHome)).toBeNull();
      expect(reads.mock.calls.map(([path]) => path)).toEqual([join(inside, "auth.json")]);
    } finally {
      rmSync(vendorHome, { recursive: true, force: true });
    }
  });
});

describe("codexAccountFingerprint", () => {
  it("matches prepareCodexModelAuth accountFingerprint byte-for-byte", async () => {
    const home = join(ownedRoot, "profiles", "codex-a");
    mkdirSync(home, { recursive: true });
    const accessToken = fakeJwt({
      exp: Math.floor(Date.now() / 1000) + 3600,
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct-42",
        chatgpt_user_id: "user-99",
      },
    });
    const idToken = fakeJwt({
      email: "dev@example.test",
      "https://api.openai.com/auth": { chatgpt_user_id: "user-99", chatgpt_plan_type: "pro" },
    });
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: accessToken, id_token: idToken, account_id: "acct-42" },
      }),
    );
    const profile = CredentialProfile.parse({
      profile_id: "a",
      harness_id: "codex",
      display_name: "a",
      credential_kind: "config_dir_login",
      isolation_locator: home,
    });
    const auth = await prepareCodexModelAuth(profile, new AbortController().signal);
    expect(codexAccountFingerprint(home)).toBe(auth.accountFingerprint);
    expect(codexAccountFingerprint(home)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects mismatched claims, non-chatgpt auth_mode, missing principal, outside-root homes and symlink escapes", () => {
    const writeRaw = (name: string, payload: unknown) => {
      const home = join(ownedRoot, "profiles", name);
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "auth.json"), JSON.stringify(payload));
      return home;
    };
    expect(
      codexAccountFingerprint(
        writeRaw("apikey", {
          auth_mode: "api_key",
          tokens: { access_token: fakeJwt({ sub: "u1" }), account_id: "acct-1" },
        }),
      ),
    ).toBeNull();
    expect(
      codexAccountFingerprint(
        writeRaw("acct-mismatch", {
          auth_mode: "chatgpt",
          tokens: {
            access_token: fakeJwt({
              "https://api.openai.com/auth": { chatgpt_account_id: "other", chatgpt_user_id: "u1" },
            }),
            account_id: "acct-1",
          },
        }),
      ),
    ).toBeNull();
    expect(
      codexAccountFingerprint(
        writeRaw("principal-mismatch", {
          auth_mode: "chatgpt",
          tokens: {
            access_token: fakeJwt({ "https://api.openai.com/auth": { chatgpt_user_id: "u1" } }),
            id_token: fakeJwt({ "https://api.openai.com/auth": { chatgpt_user_id: "u2" } }),
            account_id: "acct-1",
          },
        }),
      ),
    ).toBeNull();
    expect(
      codexAccountFingerprint(
        writeRaw("no-principal", {
          auth_mode: "chatgpt",
          tokens: { access_token: fakeJwt({}), id_token: fakeJwt({}), account_id: "acct-1" },
        }),
      ),
    ).toBeNull();

    const outside = mkdtempSync(join(tmpdir(), "claudexor-codex-outside-"));
    try {
      const valid = {
        auth_mode: "chatgpt",
        tokens: {
          access_token: fakeJwt({ "https://api.openai.com/auth": { chatgpt_user_id: "u1" } }),
          account_id: "acct-1",
        },
      };
      const home = writeRaw("switch-mode", valid);
      expect(codexAccountFingerprint(home)).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/));
      for (const auth_mode of ["apikey", "api_key"]) {
        writeRaw("switch-mode", { ...valid, auth_mode });
        expect(codexAccountFingerprint(home)).toBeNull();
      }
      writeFileSync(join(outside, "auth.json"), JSON.stringify(valid));
      expect(codexAccountFingerprint(outside)).toBeNull();
      const escaped = join(ownedRoot, "profiles", "symlink-escape");
      mkdirSync(escaped, { recursive: true });
      symlinkSync(join(outside, "auth.json"), join(escaped, "auth.json"));
      expect(codexAccountFingerprint(escaped)).toBeNull();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
