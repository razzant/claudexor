/**
 * Diff review through the real `Orchestrator.reviewDiff` with two injected seats:
 * one seat's ordinary preparation failure stays that seat's incomplete evidence,
 * and the run's paid policy reaches each seat's preparation and send.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ModelFamilyUnresolvedError, type HarnessAdapter } from "@claudexor/core";
import { RoutingPreflightError } from "@claudexor/budget";
import {
  CredentialProfile,
  HarnessManifest,
  type GlobalConfig,
  type PaidBudget,
} from "@claudexor/schema";
import type { ReviewerSpec } from "@claudexor/review";
import { Orchestrator } from "./orchestrator.js";
import { prepareReviewerProcessing } from "./processing-routing.js";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

function repo(paidFallback: "never" | "when_unavailable"): string {
  const root = mkdtempSync(join(tmpdir(), "claudexor-diff-seat-"));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args]);
  git("init", "-q", "-b", "main");
  writeFileSync(join(root, "value.txt"), "base\n");
  git("add", "value.txt");
  git("-c", "user.email=qa@example.invalid", "-c", "user.name=QA", "commit", "-q", "-m", "base");
  writeFileSync(
    join(process.env["CLAUDEXOR_CONFIG_DIR"]!, "config.yaml"),
    JSON.stringify({ routing: { paid_fallback: paidFallback } }),
  );
  return root;
}

interface Seat {
  spec: ReviewerSpec;
  prepared: Array<boolean | undefined>;
  sent: Array<boolean | undefined>;
}

/** A review seat whose preparation either answers or throws a plain Error; a
 * `family/<key>` model takes the family-account admission branch. */
function seat(
  id: string,
  family: "anthropic" | "openai",
  fail?: string | Error,
  model = `${id}-model`,
): Seat {
  const prepared: Array<boolean | undefined> = [];
  const sent: Array<boolean | undefined> = [];
  const adapter: HarnessAdapter = {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: family,
        capabilities: { review: true, read_files: true },
      });
    },
    async doctor() {
      throw new Error("not used");
    },
    prepareProcessing: async (spec) => {
      prepared.push(spec.allowPaid);
      if (fail) throw typeof fail === "string" ? new Error(fail) : fail;
      return {
        model: spec.model,
        receipt: {
          requested: spec.preference ?? null,
          submitted: null,
          submittedNative: null,
          observed: "unknown",
          observedNative: [],
          reason: null,
          source: "fixture",
        },
        costBasis: { nativeMode: null, kind: "unknown", source: "fixture" },
      };
    },
    async *run(spec) {
      sent.push(spec.processing_allow_paid);
      const ts = new Date().toISOString();
      yield { type: "started", session_id: spec.session_id, ts, observed_model: `${id}-model` };
      yield { type: "message", session_id: spec.session_id, ts, text: "```json\n[]\n```" };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
  return {
    spec: { adapter, providerFamily: family, requestedModel: model },
    prepared,
    sent,
  };
}

async function reviewWith(seats: Seat[], paidFallback: "never" | "when_unavailable") {
  const root = repo(paidFallback);
  const events: Array<{ type: string; [k: string]: unknown }> = [];
  const result = await new Orchestrator({
    registry: new Map(seats.map((s) => [s.spec.adapter.id, s.spec.adapter] as const)),
    reviewers: seats.map((s) => s.spec),
  }).reviewDiff({
    repoRoot: root,
    diff: "diff --git a/value.txt b/value.txt\n--- a/value.txt\n+++ b/value.txt\n@@ -1 +1 @@\n-base\n+candidate\n",
    onReviewerEvent: (event) => events.push(event),
  });
  return { result, events };
}

describe("diff review: one seat's preparation failure (Opus/Fable W2)", () => {
  it("is that seat's incomplete evidence; the healthy seat still answers", async () => {
    const broken = seat("broken", "anthropic", "catalog read exploded");
    const healthy = seat("healthy", "openai");
    const { result, events } = await reviewWith([broken, healthy], "when_unavailable");
    expect(healthy.sent).toHaveLength(1);
    expect(broken.sent).toHaveLength(0);
    // The failed seat stays incomplete: never hidden, never a PASS.
    expect(result.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ severity: "INSUFFICIENT_EVIDENCE" })]),
    );
    expect(result.crossFamilyHealthy).toBe(false);
    expect(
      events.some(
        (e) => e.type === "reviewer.failed" && JSON.stringify(e).includes("catalog read exploded"),
      ),
    ).toBe(true);
  });

  it("a family/<key> seat's plain preparation failure is that seat's evidence too", async () => {
    const broken = seat("broken", "anthropic", "family catalog exploded", "family/grok-4.7");
    const healthy = seat("healthy", "openai");
    const { result, events } = await reviewWith([broken, healthy], "when_unavailable");
    expect(broken.prepared.length).toBeGreaterThan(0);
    expect(healthy.sent).toHaveLength(1);
    expect(broken.sent).toHaveLength(0);
    expect(result.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ severity: "INSUFFICIENT_EVIDENCE" })]),
    );
    expect(
      events.some(
        (e) =>
          e.type === "reviewer.failed" && JSON.stringify(e).includes("family catalog exploded"),
      ),
    ).toBe(true);
  });

  it("a typed configuration refusal still refuses the whole panel before any seat runs", async () => {
    const refused = seat(
      "refused",
      "anthropic",
      new RoutingPreflightError("config refuses this seat"),
    );
    const healthy = seat("healthy", "openai");
    await expect(reviewWith([refused, healthy], "when_unavailable")).rejects.toThrow(
      "config refuses this seat",
    );
    expect(healthy.sent).toEqual([]);
  });

  it("records the run's paid policy on each seat's preparation and send (paid_fallback: never)", async () => {
    const one = seat("one", "anthropic");
    const two = seat("two", "openai");
    await reviewWith([one, two], "never");
    for (const s of [one, two]) {
      expect(s.prepared.every((allowPaid) => allowPaid === false)).toBe(true);
      expect(s.prepared.length).toBeGreaterThan(0);
      expect(s.sent).toEqual([false]);
    }
    // Control: a policy that allows paid service reaches the same seats as allowed.
    const three = seat("three", "anthropic");
    const four = seat("four", "openai");
    await reviewWith([three, four], "when_unavailable");
    for (const s of [three, four]) expect(s.sent).toEqual([true]);
  });
});

describe("a family seat moved to another account, then failing there (direct admission)", () => {
  const profile = (id: string) =>
    CredentialProfile.parse({
      profile_id: id,
      harness_id: "fam",
      display_name: id,
      credential_kind: "config_dir_login",
      isolation_locator: join(tmpdir(), `claudexor-fam-${id}`),
    });
  const first = profile("first");
  const second = profile("second");
  function movedSeat(): ReviewerSpec {
    let calls = 0;
    const base = seat("fam", "anthropic").spec;
    return {
      ...base,
      requestedModel: "family/grok-4.7",
      credentialProfile: first,
      profilePinned: false,
      adapter: {
        ...base.adapter,
        prepareProcessing: async () => {
          // The first account lacks the family; the account the ordinary choice
          // moves the seat to fails with a plain error.
          if (calls++ === 0) throw new ModelFamilyUnresolvedError("not listed here", true);
          throw new Error("second account exploded");
        },
      },
    };
  }
  const families = { snapshots: () => [], resolve: async () => second };
  const config = { routing: { paid_fallback: "when_unavailable" } } as unknown as GlobalConfig;
  const budget: PaidBudget = { kind: "unlimited" };
  const run = { processingPreference: "fast" as const, repoRoot: tmpdir() };

  it("diff review (per_seat): the seat returns to its own account, unprepared", async () => {
    const [prepared] = await prepareReviewerProcessing(
      [movedSeat()],
      run,
      config,
      budget,
      families,
      "per_seat",
    );
    expect(prepared!.credentialProfile?.profile_id).toBe("first");
    expect(prepared!.processing).toBeUndefined();
    expect(prepared!.processingAllowPaid).toBe(true);
  });

  it("Agent review (refuse): the same failure refuses the panel before any candidate spends", async () => {
    await expect(
      prepareReviewerProcessing([movedSeat()], run, config, budget, families),
    ).rejects.toThrow("second account exploded");
  });
});
