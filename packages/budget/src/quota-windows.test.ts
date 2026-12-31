import { describe, expect, it } from "vitest";
import type { QuotaSnapshot } from "@claudexor/schema";
import { BudgetLedger } from "./ledger.js";

const now = Date.parse("2026-10-04T00:00:00Z");
function snapshot(id: string, ratio: number, models?: string[]): QuotaSnapshot {
  return {
    subject: {
      harness: "claude",
      credential_route: "vendor_native",
      subject_id: "work",
      plan_label: null,
    },
    source: "claude_rate_limit_event",
    observed_at: new Date(now).toISOString(),
    freshness: "fresh",
    constraints: [
      {
        id,
        label: id,
        used_ratio: ratio,
        window_seconds: 18000,
        resets_at: "2026-10-05T00:00:00Z",
        cooldown_until: null,
        ...(models ? { applies_to_models: models } : {}),
      },
    ],
  };
}

describe("budget incremental quota storage", () => {
  it("ranks a shared allowance by the tightest applicable reading on either login", () => {
    const ledger = new BudgetLedger();
    const other = snapshot("weekly", 0.85, ["opus"]);
    ledger.observeQuotaSnapshot(snapshot("weekly", 0.15));
    ledger.observeQuotaSnapshot({ ...other, subject: { ...other.subject, subject_id: "copy" } });
    const slack = (model: string, peers?: string[]) =>
      ledger.bindingPaceSlack("claude", "vendor_native", "work", now, model, peers);
    expect(slack("opus")).toBe(-0.15);
    expect(slack("opus", ["copy"])).toBe(-0.85);
    expect(slack("sonnet", ["copy"])).toBe(-0.15);
  });

  it("retains a binding sibling window instead of the last source receipt", () => {
    const ledger = new BudgetLedger();
    ledger.observeQuotaSnapshot(snapshot("five_hour", 1));
    ledger.observeQuotaSnapshot(snapshot("seven_day", 0.1));
    expect(ledger.cooldownActive("claude", "vendor_native", "work", now, "opus")).toBe(true);
    expect(ledger.cooldownActive("claude", "vendor_native", "other", now, "opus")).toBe(false);
    ledger.observeQuotaSnapshot(snapshot("five_hour", 0.1));
    expect(ledger.cooldownActive("claude", "vendor_native", "work", now, "opus")).toBe(false);
  });

  it("keeps prefix-scoped sibling windows independent in storage and admission", () => {
    const ledger = new BudgetLedger();
    const scoped = (prefix: string, ratio: number): QuotaSnapshot => {
      const value = snapshot("weekly", ratio, []);
      return {
        ...value,
        constraints: [{ ...value.constraints[0]!, applies_to_model_prefixes: [prefix] }],
      };
    };
    ledger.observeQuotaSnapshot(scoped("claude-opus-", 1));
    ledger.observeQuotaSnapshot(scoped("claude-sonnet-", 0.1));
    expect(ledger.cooldownActive("claude", "vendor_native", "work", now, "claude-opus-next")).toBe(
      true,
    );
    expect(
      ledger.cooldownActive("claude", "vendor_native", "work", now, "claude-sonnet-next"),
    ).toBe(false);
    expect(ledger.cooldownActive("claude", "vendor_native", "other", now, "claude-opus-next")).toBe(
      false,
    );
    expect(
      ledger.cooldownActive("claude", "managed_api_key", "work", now, "claude-opus-next"),
    ).toBe(false);
    expect(
      ledger.bindingPaceSlack("claude", "vendor_native", "work", now, "unknown-model"),
    ).toBeNull();
    ledger.observeQuotaSnapshot(scoped("claude-opus-", 0.1));
    expect(ledger.cooldownActive("claude", "vendor_native", "work", now, "claude-opus-next")).toBe(
      false,
    );
  });

  it("replaces only the native pool snapshots and keeps a live cooldown", () => {
    const ledger = new BudgetLedger();
    const native = snapshot("weekly", 1);
    const paid: QuotaSnapshot = {
      ...native,
      subject: { ...native.subject, credential_route: "managed_api_key" },
    };
    const paidInProjection: QuotaSnapshot = {
      ...paid,
      constraints: snapshot("weekly", 0.1).constraints,
    };
    ledger.observeQuotaSnapshot(native);
    ledger.observeQuotaSnapshot(snapshot("removed", 1, ["sonnet"]));
    ledger.observeQuotaSnapshot(paid);
    ledger.observe({
      harness_id: "claude",
      credential_route: "vendor_native",
      subject_id: "work",
      ts: native.observed_at,
      quality: "native",
      kind: "rate_limited",
      applies_to_models: ["opus"],
      cooldown_until: "2026-10-04T01:00:00Z",
    });
    expect(ledger.cooldownActive("claude", "vendor_native", "work", now, "sonnet")).toBe(true);

    ledger.replacePoolQuotaSnapshots("claude", "vendor_native", [
      snapshot("weekly", 0.25),
      paidInProjection,
    ]);

    expect(ledger.cooldownActive("claude", "vendor_native", "work", now, "sonnet")).toBe(false);
    expect(ledger.bindingPaceSlack("claude", "vendor_native", "work", now, "sonnet")).toBe(-0.25);
    expect(ledger.cooldownActive("claude", "managed_api_key", "work", now, "sonnet")).toBe(true);
    expect(ledger.cooldownActive("claude", "vendor_native", "work", now, "opus")).toBe(true);
  });

  it("does not collapse independent applicability on the same vendor window", () => {
    const ledger = new BudgetLedger();
    ledger.observeQuotaSnapshot(snapshot("weekly", 1, ["opus"]));
    ledger.observeQuotaSnapshot(snapshot("weekly", 0.1, ["sonnet"]));
    expect(ledger.cooldownActive("claude", "vendor_native", "work", now, "opus")).toBe(true);
    expect(ledger.cooldownActive("claude", "vendor_native", "work", now, "sonnet")).toBe(false);
    expect(ledger.cooldownActive("claude", "managed_api_key", "work", now, "opus")).toBe(false);
  });
});
