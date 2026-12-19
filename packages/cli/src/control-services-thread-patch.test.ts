import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectRuntimeDir } from "@claudexor/util";
import { ensureLaneHomeEnv } from "@claudexor/workspace";
import { createAccountEvidence } from "@claudexor/daemon";
import { controlServices } from "./control-services.js";
import { registerConfigDirProfile } from "./profile-registration.js";
import { updateGlobalConfig } from "@claudexor/config";

describe("thread PATCH forwarding (release wave round-7 tier1 blocker)", () => {
  it("updateThread forwards EVERY typed patch field — credentialProfileId included", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "claudexor-thread-patch-"));
    const previous = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = configDir;
    registerConfigDirProfile({ harnessId: "claude", profileId: "work" });
    let seen: Record<string, unknown> | undefined;
    const threads = {
      getThread: () => ({
        credential_profile_id: null,
        eligible_harnesses: [],
        primary_harness: null,
        access: "readonly",
      }),
      updateThread: (_id: string, patch: Record<string, unknown>) => {
        seen = patch;
        return { id: "th-1" };
      },
    };
    const services = controlServices(
      undefined as never,
      undefined as never,
      undefined as never,
      threads as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      createAccountEvidence(),
      () => [],
    );
    await services.updateThread("th-1", {
      title: "t",
      state: "closed",
      primaryHarness: "claude",
      credentialProfileId: "work",
      eligibleHarnesses: ["claude"],
      folder: "Research",
    });
    // The schema contract promises the sticky profile is settable/clearable;
    // a service-layer drop silently voids it (the exact blocker class).
    expect(seen).toMatchObject({
      title: "t",
      state: "closed",
      primaryHarness: "claude",
      credentialProfileId: "work",
      eligibleHarnesses: ["claude"],
      folder: "Research",
    });
    await services.updateThread("th-1", { credentialProfileId: null });
    expect(seen).toMatchObject({ credentialProfileId: null });

    // Elevation: a concrete sticky scope must reach the store, else the schema
    // field is silently voided at HTTP 200 (the QA-037 partial-write class).
    await services.updateThread("th-1", { access: "workspace_write" });
    expect(seen).toMatchObject({ access: "workspace_write" });
    // De-escalation to the repo trust default: null must survive as null, not
    // be coerced to "leave unchanged" — a dropped clear leaves stale authority.
    await services.updateThread("th-1", { access: null });
    expect(seen).toHaveProperty("access", null);
    // Omission semantics preserved: a title-only PATCH must not touch access.
    await services.updateThread("th-1", { title: "renamed" });
    expect(seen?.access).toBeUndefined();
    expect(seen).toMatchObject({ title: "renamed" });
    if (previous === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = previous;
    rmSync(configDir, { recursive: true, force: true });
  });

  it("rejects a profile that is incompatible with any explicit pool lane", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "claudexor-thread-profile-"));
    const previous = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = configDir;
    registerConfigDirProfile({ harnessId: "claude", profileId: "work" });
    const threads = {
      getThread: () => ({
        credential_profile_id: null,
        eligible_harnesses: [],
        primary_harness: null,
      }),
    };
    const services = controlServices(
      undefined as never,
      undefined as never,
      undefined as never,
      threads as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      createAccountEvidence(),
      () => [],
    );
    await expect(
      services.updateThread("th-1", {
        primaryHarness: "claude",
        credentialProfileId: "work",
        eligibleHarnesses: ["claude", "codex"],
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      services.updateThread("th-1", { credentialProfileId: "ghost" }),
    ).rejects.toMatchObject({ status: 400 });
    if (previous === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = previous;
    rmSync(configDir, { recursive: true, force: true });
  });

  it("allows title/state edits when an existing pinned profile was disabled", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "claudexor-thread-disabled-"));
    const previous = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = configDir;
    registerConfigDirProfile({ harnessId: "claude", profileId: "work" });
    updateGlobalConfig((config) => ({
      ...config,
      credential_profiles: config.credential_profiles.map((profile) => ({
        ...profile,
        enabled: false,
      })),
    }));
    const updates: Record<string, unknown>[] = [];
    const threads = {
      getThread: () => ({
        credential_profile_id: "work",
        eligible_harnesses: ["claude"],
        primary_harness: "claude",
      }),
      updateThread: (_id: string, patch: Record<string, unknown>) => {
        updates.push(patch);
        return { id: "th-1" };
      },
    };
    const services = controlServices(
      undefined as never,
      undefined as never,
      undefined as never,
      threads as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      createAccountEvidence(),
      () => [],
    );
    await services.updateThread("th-1", { title: "Renamed" });
    await services.updateThread("th-1", { state: "closed" });
    expect(updates).toMatchObject([{ title: "Renamed" }, { state: "closed" }]);
    if (previous === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = previous;
    rmSync(configDir, { recursive: true, force: true });
  });

  it("purgeThread sweeps the thread's DURABLE per-lane read-only homes (INV-034 owner a)", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "claudexor-thread-purge-"));
    const previous = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = configDir;
    const repo = mkdtempSync(join(tmpdir(), "claudexor-thread-purge-repo-"));
    const rt = projectRuntimeDir(repo);
    ensureLaneHomeEnv(rt, "th-1", "claude", "work");
    ensureLaneHomeEnv(rt, "th-1", "codex", null);
    ensureLaneHomeEnv(rt, "th-2", "claude", "work");

    const threads = {
      getThread: (id: string) => ({ id, repo: { root: repo }, workspace: { mode: "in_place" } }),
      purgeThread: (id: string) => ({ id, state: "purged" }),
    };
    const services = controlServices(
      undefined as never,
      undefined as never,
      undefined as never,
      threads as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      createAccountEvidence(),
      () => [],
    );

    await services.purgeThread("th-1");

    // Every lane of the purged thread is gone regardless of workspace mode.
    expect(existsSync(join(rt, "lanes", "th-1"))).toBe(false);
    // Another thread's lanes are untouched.
    expect(existsSync(join(rt, "lanes", "th-2"))).toBe(true);

    if (previous === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = previous;
    rmSync(configDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("thread turn resource holder forwarding (#249)", () => {
  it("resolves a same-key create of a recorded turn as that turn, a new turn with no holder", async () => {
    const holders: unknown[] = [];
    const resources = {
      resolve: (_refs: unknown, heldBy?: unknown) => {
        holders.push(heldBy);
        return [];
      },
    };
    const recorded = { id: "tn-recorded" };
    const threads = {
      getThread: () => undefined,
      stageTurnPrompt: async () => {},
      findTurnByIdempotency: (_id: string, idempotency: { key: string }) =>
        idempotency.key === "create-key" ? recorded : undefined,
      createTurn: (_id: string, _prompt: string, input: { idempotency?: { key: string } }) =>
        input.idempotency?.key === "create-key" ? recorded : { id: "tn-new" },
    };
    const services = controlServices(
      undefined as never,
      undefined as never,
      undefined as never,
      threads as never,
      undefined as never,
      undefined as never,
      undefined as never,
      (() => resources) as never,
      undefined as never,
      createAccountEvidence(),
      () => [],
    );
    const refs = [{ resourceId: "res-1" }];
    const create = (key: string) =>
      services.createThreadTurn("th-1", "p", {
        attachments: refs,
        idempotency: { key, client: "control-api", request: { threadId: "th-1" } },
      });
    expect(await create("create-key")).toBe(recorded);
    expect(await create("new-key")).toEqual({ id: "tn-new" });
    // The production lazy resource accessor carries the holder; it never drops it.
    await services.validateResources(refs, { owner: "turn", id: "tn-recorded" });
    expect(holders).toEqual([
      { owner: "turn", id: "tn-recorded" },
      undefined,
      { owner: "turn", id: "tn-recorded" },
    ]);
  });

  it("writes the exact prompt body off the request thread before the turn commits", async () => {
    const prompt = "p".repeat(70_000);
    const calls: string[] = [];
    let finishStaging: () => void = () => {};
    const staging = new Promise<void>((resolve) => {
      finishStaging = resolve;
    });
    const turn = { id: "tn-staged" };
    const threads = {
      getThread: () => undefined,
      stageTurnPrompt: async (id: string, body: string) => {
        calls.push(`stage:${id}:${body === prompt}:${body.length}`);
        await staging;
      },
      createTurn: (id: string, body: string) => {
        calls.push(`create:${id}:${body === prompt}:${body.length}`);
        return turn;
      },
    };
    const services = controlServices(
      undefined as never,
      undefined as never,
      undefined as never,
      threads as never,
      undefined as never,
      undefined as never,
      undefined as never,
      (() => ({ resolve: () => [] })) as never,
      undefined as never,
      createAccountEvidence(),
      () => [],
    );

    const pending = services.createThreadTurn("th-1", prompt, {});
    // The body is staged with the exact thread id and bytes, and the commit
    // waits for that write: nothing reaches createTurn while staging is open.
    expect(calls).toEqual(["stage:th-1:true:70000"]);
    // A premature createTurn deferred to a microtask must fail here too.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls.length).toBe(1);
    finishStaging();
    expect(await pending).toBe(turn);
    expect(calls).toEqual(["stage:th-1:true:70000", "create:th-1:true:70000"]);
  });
});
