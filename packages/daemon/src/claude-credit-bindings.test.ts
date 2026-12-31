import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeCredentialExecution, runCliHarness } from "@claudexor/core";
import {
  HarnessRunSpec,
  ModelCallRequest,
  QUOTA_FRESHNESS_TTL_MS,
  type HarnessEvent,
} from "@claudexor/schema";
// Use the same adapter instance as the CLI's in-process observers.
import {
  claudeCreditOrigin,
  claudeCreditPrincipal,
  createClaudeAdapter,
  createClaudeModelAdapter,
} from "../../harness-claude/dist/index.js";
import { bustLoginCredentialState } from "../../cli/src/credential-status-invalidation.js";
import { bindModelAccountEvidence } from "../../cli/src/model-account-evidence.js";
import { buildRunOrchestrator } from "../../cli/src/run-orchestrator.js";
import {
  claudeCreditFixture,
  model,
  target,
} from "../../cli/src/test-support/claude-credit-fixture.js";
import { CLAUDE_ORGANIZATION_DENIALS } from "./claude-credit-bindings.js";

const auth = {
  probeAuthStatus: async () => ({
    loggedIn: true,
    authed: true,
    authMethod: "claude.ai",
    apiProvider: "firstParty",
    probeError: null,
  }),
  probeEffortLevels: async () => ({ levels: ["high"], live: true }),
};
const original = claudeCreditPrincipal("member-b", "fictional-org-a")!;
const denied = "provider_spending_blocked";
const frame = (info: object) =>
  JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", ...info } });

async function team(pollB = true) {
  const f = claudeCreditFixture(["a", "b", "c"]);
  f.state.plan = "team";
  f.state.prepaid = null;
  f.writeLogin("b", "member-b", "fictional-org-a");
  // B's unknown usage cannot be the reason A is barred.
  f.policy({ accounts: { b: { role: "manual" } } });
  if (!pollB) f.state.absent.add("b");
  await f.registry.refresh();
  f.state.absent.delete("b");
  const grant = await f.set();
  expect(f.read(grant)).toBeDefined();
  return { ...f, eligible: () => !!f.read(grant) };
}

function expectPrivate(event: HarnessEvent) {
  const wire = JSON.stringify(event);
  expect(wire).not.toContain(original.organizationId);
  expect(wire).not.toContain(original.payerId);
  expect(wire).not.toMatch(/member-b|fictional-org/);
  expect(claudeCreditOrigin(JSON.parse(wire), true)).toBeUndefined();
  expect(claudeCreditOrigin({ ...event }, true)?.principal).toEqual(original);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Claude Extra usage refusals follow the launch across polls and sign-ins", () => {
  it.each(["poll failure", "window contradiction", "different payer"] as const)(
    "keeps the original organization on a native run after a %s",
    async (change) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const f = await team();
      const paid = change !== "poll failure";
      const gate = vi.fn();
      const spec = HarnessRunSpec.parse({
        session_id: "run-b",
        intent: "explain",
        access: "workspace_write",
        model_hint: model,
        credential_profile: f.profiles[1],
        cwd: f.root,
        prompt: "fixture",
        extra: paid ? { beforeAccountCreditSend: gate } : { assertNativeSendQuota: gate },
      });
      const adapter = createClaudeAdapter({
        ...auth,
        runCliHarness: (options) =>
          runCliHarness({
            ...options,
            program: undefined,
            spawn: async function* () {
              vi.setSystemTime(++f.state.now);
              if (change === "window contradiction") {
                const line = frame({ rateLimitType: "five_hour", utilization: 0.1 });
                yield { type: "stdout" as const, line };
              } else {
                if (change === "poll failure") f.state.absent.add("b");
                else f.writeLogin("b", "other", "fictional-org-c");
                await f.registry.refresh(target("b"));
              }
              vi.setSystemTime(++f.state.now);
              const overageDisabledReason =
                change === "different payer" ? "org_level_disabled_until" : "org_level_disabled";
              yield { type: "stdout" as const, line: frame({ overageDisabledReason }) };
              yield { type: "exit" as const, code: 0, signal: null };
            },
          }),
      });
      const run = buildRunOrchestrator({
        accounts: f.accounts,
        quotaStore: () => f.registry,
        p: {} as Parameters<typeof buildRunOrchestrator>[0]["p"],
        delegationBudgetAuthority: undefined,
      });
      const events = observeCredentialExecution(
        "claude",
        spec,
        adapter.run(spec),
        run["deps"].credentialObserverFactory,
      );
      const notices = [];
      for await (const event of events) if (event.account_usage) notices.push(event);
      expect(gate).toHaveBeenCalledOnce();
      if (paid) expect(gate).toHaveBeenCalledWith(original.payerId, model);
      expect(notices).toHaveLength(1);
      expectPrivate(notices[0]!);
      expect(f.registry.claudeCredits.coverage("b", model)).toBe(
        change === "different payer" ? null : "paired_poll_unavailable",
      );
      expect(f.registry.claudeCredits.coverage("c", model)).toBeNull();
      expect(f.registry.claudeCredits.coverage("a", model)).toBe(denied);
      expect(f.eligible()).toBe(false);
    },
  );

  it("keeps a raw refusal's arrival time across a managed login and restart", async () => {
    const f = await team(false);
    expect(f.registry.claudeCredits.read("b")).toBeUndefined();
    const evidence = bindModelAccountEvidence({
      harnessId: "claude",
      profileId: "b",
      model,
      unusable: f.accounts.unusable,
      quota: () => f.registry,
    });
    const at = f.at + 10;
    const adapter = createClaudeModelAdapter({
      ...auth,
      resolveBin: () => process.execPath,
      scratchRoot: () => join(f.root, "scratch"),
      now: () => f.state.now,
      spawn: async () => {
        f.state.now++;
        f.writeLogin("b", "other", "fictional-org-c");
        bustLoginCredentialState(
          () => f.registry,
          f.accounts,
          { invalidate() {} },
          "claude",
          "b",
          true,
        );
        f.state.now++;
        await f.registry.refresh(target("b"));
        f.state.now = at + 60_000;
        const info = {
          status: "rejected",
          rateLimitType: "five_hour",
          utilization: 0.1,
          overageDisabledReason: "insufficient_credits",
        };
        const stdout = Buffer.from(frame(info) + "\n");
        return {
          code: 1,
          signal: null,
          stderr: "",
          stdout,
          stdoutEnded: true,
          rateLimitReceivedAt: [{ lastLF: stdout.length - 1, at }],
        };
      },
    });
    const notices: HarnessEvent[] = [];
    try {
      const result = await adapter.invoke(
        ModelCallRequest.parse({
          source: "claude",
          model,
          account: { mode: "pin", profileId: "b" },
          messages: [{ role: "user", content: "fixture" }],
        }),
        {
          profile: f.profiles[1]!,
          signal: new AbortController().signal,
          onDispatch: async () => {},
          onRateLimits: (events) => {
            notices.push(...events);
            evidence.rateLimits(events);
          },
        },
      );
      expect(result.route.accountFingerprint).toBeNull();
    } finally {
      evidence.finish();
      adapter.close?.();
    }
    expect(evidence.current()).toBe(false);
    expect(notices.some((event) => event.rate_limit)).toBe(true);
    expectPrivate(notices.find((event) => event.account_usage)!);
    expect(f.eligible()).toBe(false);
    expect(f.registry.claudeCredits.coverage("b", model)).toBeNull();
    expect(f.registry.claudeCredits.coverage("c", model)).toBeNull();
    expect(f.registry.read().snapshots.every((s) => s.source === "claude_oauth_usage")).toBe(true);
    expect(f.journal.records(0, [CLAUDE_ORGANIZATION_DENIALS]).map((r) => r.payload)).toEqual([
      [{ organizationId: original.organizationId, observedAt: new Date(at).toISOString() }],
    ]);
    const restarted = f.build();
    expect(restarted.claudeCredits.read("a")).toBeUndefined();
    await restarted.refresh();
    expect(restarted.claudeCredits.coverage("b", model)).toBeNull();
    expect(restarted.claudeCredits.coverage("c", model)).toBeNull();
    f.state.now = at + QUOTA_FRESHNESS_TTL_MS;
    expect(restarted.claudeCredits.coverage("a", model)).toBe(denied);
    f.state.now++;
    expect(restarted.claudeCredits.coverage("a", model)).toBeNull();
  });

  it("retries a failed write with the original time after login removal", async () => {
    const f = await team();
    f.registry.removeSubject("claude", "b");
    const ts = new Date(++f.state.now).toISOString();
    const notice = (code: string) =>
      f.registry.ingest(
        "claude",
        {
          type: "status",
          session_id: "previous-login",
          credential_route: "vendor_native",
          credential_profile_id: "b",
          ts,
          account_usage: [{ code, detail: null }],
        },
        { profileId: "b", principal: original, current: false },
      );
    notice("user_level_disabled");
    expect(f.eligible()).toBe(true);
    const write = vi.spyOn(f.journal, "append").mockImplementationOnce(() => {
      throw new Error("fixture write failure");
    });
    notice("org_spend_limit_reached");
    expect(write).toHaveBeenCalledOnce();
    write.mockRestore();
    notice("allowed");
    expect(f.eligible()).toBe(false);
    expect(f.registry.claudeCredits.read("b")).toBeUndefined();
    expect(f.journal.records(0, [CLAUDE_ORGANIZATION_DENIALS])).toEqual([]);
    f.state.now += 12_000;
    await f.registry.refresh(target("a"));
    expect(f.journal.records(0, [CLAUDE_ORGANIZATION_DENIALS])[0]?.payload).toEqual([
      { organizationId: original.organizationId, observedAt: ts },
    ]);
    expect(f.eligible()).toBe(false);
  });
});
