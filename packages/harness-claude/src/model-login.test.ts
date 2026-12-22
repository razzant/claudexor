import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialProfile } from "@claudexor/schema";
import { ModelPreparationTiming } from "@claudexor/util";
import type { ClaudeAuthStatusProbe } from "./auth-status.js";
import type { probeAuthStatus } from "./index.js";
import { checkModelLogin, modelStepEnv } from "./model-login.js";

// Locators must sit under the Claudexor-owned tree (the vitest sandbox root).
const ownedTmp = join(process.env.CLAUDEXOR_CONFIG_DIR as string, "test-tmp");
mkdirSync(ownedTmp, { recursive: true });

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

function managedLogin(): CredentialProfile {
  const dir = mkdtempSync(join(ownedTmp, "claudexor-model-login-"));
  dirs.push(dir);
  return CredentialProfile.parse({
    profile_id: "work",
    harness_id: "claude",
    display_name: "Work",
    credential_kind: "config_dir_login",
    isolation_locator: dir,
    secret_ref: null,
  });
}

const status = (fields: Partial<ClaudeAuthStatusProbe>): typeof probeAuthStatus =>
  vi.fn(async () => ({
    loggedIn: true,
    authed: true,
    authMethod: "claude.ai",
    probeError: null,
    ...fields,
  }));

const refused = (code: string) => ({ problem: { code } });

describe("the managed login a Claude model step runs under", () => {
  it("reads and launches with no inherited selector of another credential or route", async () => {
    vi.stubEnv("ANTHROPIC_PROFILE", "other");
    vi.stubEnv("CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "refresh");
    const profile = managedLogin();
    const probe = status({});
    await checkModelLogin(profile, new AbortController().signal, "dispatch", probe);
    const read = vi.mocked(probe).mock.calls[0]![1]!.env;
    for (const env of [read, modelStepEnv(profile)])
      expect(env).toMatchObject({
        ANTHROPIC_PROFILE: null,
        CLAUDE_CODE_OAUTH_REFRESH_TOKEN: null,
        DISABLE_AUTO_COMPACT: "1",
      });
  });

  it.each(["bedrock", "firstParty"])(
    "reports a fully logged-out login as auth_required, whatever provider it names (%s)",
    async (apiProvider) => {
      const probe = status({ loggedIn: false, authed: false, authMethod: "none", apiProvider });
      await expect(
        checkModelLogin(managedLogin(), new AbortController().signal, "dispatch", probe),
      ).rejects.toMatchObject(refused("auth_required"));
    },
  );

  it("proves a launch with its own launcher, from its directory, and only a launch so", async () => {
    const probe = status({});
    const signal = new AbortController().signal;
    const launch = { bin: "/launch/cwd/bin/claude", cwd: "/launch/cwd" };
    await checkModelLogin(managedLogin(), signal, "dispatch", probe, launch);
    await checkModelLogin(managedLogin(), signal, "catalog", probe);
    const [proof, catalog] = vi.mocked(probe).mock.calls;
    expect(proof).toEqual([launch.bin, expect.objectContaining({ cwd: launch.cwd })]);
    expect(catalog![0]).not.toBe(launch.bin);
    expect(catalog![1]).not.toHaveProperty("cwd");
  });

  it("times a catalog's and a launch's login wait as the operation's login probes", async () => {
    const timing = new ModelPreparationTiming();
    const signal = new AbortController().signal;
    const launch = { bin: "/launch/cwd/bin/claude", cwd: "/launch/cwd" };
    await timing.run(async () => {
      await checkModelLogin(managedLogin(), signal, "catalog", status({}));
      await checkModelLogin(managedLogin(), signal, "dispatch", status({}), launch);
    });
    expect(timing.finish().steps.loginProbe).toMatchObject({ count: 2 });
  });

  it("still refuses a live login that names a provider other than Anthropic", async () => {
    await expect(
      checkModelLogin(
        managedLogin(),
        new AbortController().signal,
        "dispatch",
        status({ apiProvider: "bedrock" }),
      ),
    ).rejects.toMatchObject(refused("credential_source_unconfirmed"));
  });
});
