import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { loadConfig, readAccountCreditGrants, updateGlobalConfig } from "@claudexor/config";
import { GlobalConfig, type GlobalConfig as GlobalSettings } from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import {
  accountCreditsControlServices,
  creditApprovalForClient,
  creditForProfile,
} from "./credit-admission.js";
import { credentialProfileMutations } from "./credential-profile-mutations.js";
import { removeProfileFromRegistry } from "./profile-registration.js";
import { setup } from "./test-support/credit-consent-fixture.js";

it("GET never creates consent and ON, OFF, and observed payer replacement never rewrite YAML", async () => {
  const f = setup();
  const yaml = readFileSync(f.configPath);
  await f.registry.refresh();
  expect((await f.row()).enabled).toBe(false);
  expect(existsSync(f.grantsPath)).toBe(false);
  await f.set(true);
  expect(readFileSync(f.configPath)).toEqual(yaml);
  const enabled = readAccountCreditGrants()[0]!;
  expect(enabled.enabled).toBe(true);
  const grants = readFileSync(f.grantsPath);
  await f.row();
  expect(readFileSync(f.grantsPath)).toEqual(grants);
  await f.set(false);
  expect(readFileSync(f.configPath)).toEqual(yaml);
  expect(readAccountCreditGrants()[0]).toMatchObject({
    enabled: false,
    revision: expect.any(String),
  });
  expect(readAccountCreditGrants()[0]?.revision).not.toBe(enabled.revision);

  await f.set(true);
  f.usePayer(f.writeFixtureIdentity("different-account"));
  f.advance(300);
  await f.registry.refresh();
  expect(await f.row()).toMatchObject({ enabled: false, reason: "consent_disabled" });
  expect(readAccountCreditGrants()[0]?.enabled).toBe(false);
  expect(readFileSync(f.configPath)).toEqual(yaml);
  expect(GlobalConfig.parse(parse(yaml.toString()))).not.toHaveProperty("account_credit_grants");
});

it("keeps the enabled revision through a same-payer restart, without reconstructing a grant from quota replay", async () => {
  const f = setup();
  await f.registry.refresh();
  await f.set(true);
  const before = await f.row();
  const approval = creditApprovalForClient(f.registry, "claudexor");
  const next = f.buildRegistry();
  const service = accountCreditsControlServices(() => next);
  expect(creditForProfile(next, approval, f.profile, null)).toBeUndefined();
  expect((await service.accountCredits({ client: "claudexor" })).accounts[0]).toMatchObject({
    enabled: true,
    revision: before.revision,
    reason: "payer_unconfirmed",
  });
  f.advance(300);
  await next.refresh();
  expect((await service.accountCredits({ client: "claudexor" })).accounts[0]).toMatchObject({
    enabled: true,
    revision: before.revision,
    eligible: true,
  });
  expect(creditForProfile(next, approval, f.profile, null)).toBeDefined();
});

it("an earlier engine can recreate a slot without giving the new profile its predecessor's consent", async () => {
  const f = setup();
  await f.registry.refresh();
  await f.set(true);
  const prior = await f.row();
  const approval = creditApprovalForClient(f.registry, "claudexor");
  const grants = readFileSync(f.grantsPath);
  const yaml = parse(readFileSync(f.configPath, "utf8")) as GlobalSettings;
  const recreated = { ...f.profile, created_at: "2026-12-14T00:00:00.000Z" };
  // Model the previous engine's registry mutation, which cannot see the sidecar.
  yaml.credential_profiles = yaml.credential_profiles.map((p) =>
    p.profile_id === f.profile.profile_id ? recreated : p,
  );
  writeFileSync(f.configPath, stringify(yaml));
  const next = f.buildRegistry();
  f.advance(300);
  await next.refresh();
  const service = accountCreditsControlServices(() => next);
  const off = (await service.accountCredits({ client: "claudexor" })).accounts[0]!;
  expect(off).toMatchObject({ enabled: false, payerId: prior.payerId });
  expect(readFileSync(f.grantsPath)).toEqual(grants);
  expect(creditForProfile(next, approval, recreated, null)).toBeUndefined();
  expect(creditApprovalForClient(next, "claudexor")).toBeUndefined();
  await expect(service.updateAccountCredits(f.input(prior, true))).rejects.toMatchObject({
    status: 409,
  });
  await service.updateAccountCredits(f.input(off, true));
  expect(readAccountCreditGrants()).toHaveLength(1);
  expect(readAccountCreditGrants()[0]?.revision).not.toBe(prior.revision);
});

it("profile removal drops all its clients' consents, before a same-slot re-registration", async () => {
  const f = setup();
  await f.registry.refresh();
  await f.set(true);
  const other = "ouroboros-fixture";
  await f.services.updateAccountCredits(f.input(await f.row(other), true, other));
  const revisions = readAccountCreditGrants().map((g) => g.revision);
  removeProfileFromRegistry("codex", "work");
  expect(readAccountCreditGrants()).toEqual([]);
  expect(
    GlobalConfig.parse(parse(readFileSync(f.configPath, "utf8"))).credential_profiles,
  ).toHaveLength(2);
  updateGlobalConfig((c) => ({ ...c, credential_profiles: [...c.credential_profiles, f.profile] }));
  expect((await f.row()).enabled).toBe(false);
  expect(
    creditForProfile(f.registry, { client: "claudexor", revisions }, f.profile, null),
  ).toBeUndefined();
});

it.each(["malformed", "not a file"] as const)(
  "reports a %s grant store without inventing fresh consent or disabling ordinary config",
  async (kind) => {
    const f = setup();
    await f.registry.refresh();
    const observed = await f.row();
    if (kind === "malformed") writeFileSync(f.grantsPath, "null\n");
    else mkdirSync(f.grantsPath);
    const unavailable = { status: 503, code: "account_credit_store_unavailable" };
    await expect(f.read()).rejects.toMatchObject(unavailable);
    await expect(f.services.updateAccountCredits(f.input(observed, true))).rejects.toMatchObject(
      unavailable,
    );
    expect(creditApprovalForClient(f.registry, "claudexor")).toBeUndefined();
    expect(creditForProfile(f.registry, undefined, f.profile, null)).toBeUndefined();
    expect(
      creditForProfile(
        f.registry,
        { client: "claudexor", revisions: [observed.revision!] },
        f.profile,
        null,
      ),
    ).toBeUndefined();

    const invalidateCredentialProfile = vi.fn();
    const mutations = credentialProfileMutations({
      threads: { invalidateCredentialProfile, listThreads: () => [] },
      quotaRegistry: () => f.registry,
      secretStore: { delete: () => false },
      bustStatusCaches: () => {},
      activeLoginJob: () => undefined,
    });
    await expect(
      mutations.deleteCredentialProfile({ harnessId: "codex", profileId: "work" }),
    ).rejects.toMatchObject(unavailable);
    expect(invalidateCredentialProfile).not.toHaveBeenCalled();
    expect(existsSync(f.authFile)).toBe(true);
    expect(() => removeProfileFromRegistry("claude", "claude-work")).toThrow(
      "account-credit grant file",
    );
    removeProfileFromRegistry("cursor", "unsupported");
    expect(
      loadConfig(noProjectRepoRoot()).global.credential_profiles.map((p) => p.profile_id),
    ).toEqual(["work", "claude-work"]);
    if (kind === "malformed") expect(readFileSync(f.grantsPath, "utf8")).toBe("null\n");
  },
);
