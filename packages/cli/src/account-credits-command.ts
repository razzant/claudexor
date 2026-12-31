import process from "node:process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import {
  ControlAccountCreditsUpdateRequest,
  NonBlankString,
  type ControlAccountCredit,
} from "@claudexor/schema";
import { parseAccountTarget } from "./account-resource-query.js";
import {
  CLI_CREDIT_CLIENT,
  readAccountCredits,
  supportsAccountCredits,
  updateAccountCredits,
} from "./account-credits-client.js";
import type { ParsedArgs } from "./args.js";
import { CliError, renderCliFailure, usageError } from "./cli-error.js";
import { print, printJson } from "./cli-io.js";
import { daemonOwner } from "./daemon-owner.js";
import { ensureDaemon } from "./daemon-run.js";

const PROVIDER_MANAGED_LABEL = "Extra usage is managed by the provider";
const CLAUDE_USAGE_URL = "https://claude.ai/settings/usage";

function payerName(row: ControlAccountCredit): string {
  return row.payerLabel ? JSON.stringify(row.payerLabel) : "no display name";
}

function profileName(row: ControlAccountCredit): string {
  return JSON.stringify(`${row.harnessId}/${row.profileId}`).slice(1, -1);
}

function previousPayer(row: ControlAccountCredit): boolean {
  return row.reason === "payer_changed" || row.reason === "payer_unconfirmed";
}

function creditLine(row: ControlAccountCredit): string {
  const profile = profileName(row);
  if (row.mode === "provider_managed") {
    return `${profile}: ${PROVIDER_MANAGED_LABEL}${row.harnessId === "claude" ? `: ${CLAUDE_USAGE_URL}` : "."}`;
  }
  const payer = row.payerId ? `${payerName(row)} (${JSON.stringify(row.payerId)})` : "unknown";
  if (row.enabled && previousPayer(row)) {
    return `${profile}: saved permission for payer ${payer}; current payer not verified against it. Only revocation is available for this permission.`;
  }
  const reason =
    row.reason === "credits_unavailable"
      ? "conditions for using credits are not met right now"
      : row.reason && JSON.stringify(row.reason);
  const availability = row.eligible ? "eligible" : `not eligible${reason ? ` (${reason})` : ""}`;
  const permission = row.enabled ? "on" : "off";
  if (row.harnessId === "claude")
    return `${profile}: payer ${payer}. Extra usage permission ${permission}. Paid reserve ${availability}. Provider settings: ${CLAUDE_USAGE_URL}`;
  return `${profile}: payer ${payer}; permission ${permission}; credit reserve ${availability}.`;
}

async function confirmPayer(row: ControlAccountCredit): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  try {
    const claude = row.harnessId === "claude";
    process.stderr.write(
      `Allow ${claude ? "paid Claude Extra usage" : "purchased credits"} for ${profileName(row)}, payer ${payerName(row)} (${JSON.stringify(row.payerId)})?\n` +
        "This stays on for Claudexor CLI and macOS, including background requests, until revoked.\n" +
        (claude
          ? "Included usage for the requested model must run out across the automatic Claude pool, including reserves. A pin still checks the pool.\n" +
            "On Team, a remaining monthly allowance permits an attempt even if the shared balance is unknown.\n" +
            "Several requests can use Extra usage. Anthropic can charge during an ongoing session.\n" +
            "This permission does not change Claude spend limits, auto-reload, Extra usage or Fast settings at " +
            CLAUDE_USAGE_URL +
            ".\n"
          : "The provider may charge credits after included usage runs out. Several requests in a row can use credits.\n") +
        "A spending limit above $0 for the run does not cap what the provider can charge.\n" +
        "If the charge cannot be verified, a run with that limit fails budget verification, even if its output is saved.\n" +
        "Without a spending limit, an unreported charge still shows as unknown.\n" +
        "Revoking applies to future requests and does not stop work already started. Manage credit auto-reload with the provider.\n" +
        'Type "enable" to confirm: ',
    );
    const answer = await Promise.race([
      once(rl, "line").then(([line]) => line),
      once(rl, "close").then(() => undefined),
      once(rl, "SIGINT").then(() => undefined),
    ]);
    return answer === "enable";
  } finally {
    rl.close();
  }
}

export async function accountCreditsCommand(args: ParsedArgs, json: boolean): Promise<number> {
  try {
    if (daemonOwner() !== "standalone")
      throw new CliError("operational", "Use the owning application's account-credit settings.");
    const [, action = "list", profile, payerId] = args._;
    const enabled = action === "enable";
    if (enabled && !(process.stdin.isTTY && process.stderr.isTTY))
      throw usageError("Enabling purchased credits requires payer confirmation in a terminal.");
    let target: ReturnType<typeof parseAccountTarget> | undefined;
    if (action !== "list") {
      try {
        target = parseAccountTarget(profile ?? "");
        NonBlankString.parse(target.harness);
        NonBlankString.parse(target.profile_id);
        NonBlankString.parse(payerId);
      } catch {
        throw usageError(
          "Pass the harness/profile and exact payer ID from `claudexor account-credits list`.",
        );
      }
    }
    const { addr } = await ensureDaemon();
    if (!(await supportsAccountCredits(addr))) {
      throw new CliError("operational", "This daemon does not support account-credit controls.", {
        code: "account_credits_unsupported",
      });
    }
    const before = await readAccountCredits(addr);
    if (!target) {
      if (json) printJson(before);
      else {
        print("Account credits · Claudexor CLI and macOS (including background)");
        if (!before.accounts.length) print("No accounts with supported credit information.");
        for (const row of before.accounts) print(creditLine(row));
      }
      return 0;
    }
    const { harness, profile_id } = target;
    const matchesProfile = (row: ControlAccountCredit) =>
      row.harnessId === harness && row.profileId === profile_id;
    const selected = before.accounts.filter(matchesProfile);
    const row = selected.length === 1 ? selected[0] : undefined;
    if (!row?.revision || row.payerId !== payerId || row.mode !== "native_credits") {
      throw new CliError(
        "operational",
        "No unique native-credit binding matches that payer. Read the current list.",
      );
    }
    if (enabled && previousPayer(row)) {
      throw new CliError("operational", `Cannot enable credits for this payer. ${creditLine(row)}`);
    }
    if (row.enabled === enabled) {
      if (json) printJson(before);
      else print(`Already ${enabled ? "enabled" : "off"}. ${creditLine(row)}`);
      return 0;
    }
    if (enabled && !(await confirmPayer(row))) {
      throw new CliError(
        "operational",
        "Credit permission was not changed; payer confirmation was declined.",
      );
    }
    const request = ControlAccountCreditsUpdateRequest.parse({
      client: CLI_CREDIT_CLIENT,
      harnessId: row.harnessId,
      profileId: row.profileId,
      payerId: row.payerId,
      revision: row.revision,
      enabled,
    });
    let result: Awaited<ReturnType<typeof updateAccountCredits>>;
    let confirmed: ControlAccountCredit;
    try {
      result = await updateAccountCredits(addr, request);
      const returned = result.accounts.filter(matchesProfile);
      const candidate = returned.length === 1 ? returned[0] : undefined;
      if (
        !candidate ||
        candidate.mode !== "native_credits" ||
        candidate.enabled !== enabled ||
        (candidate.payerId === request.payerId
          ? !candidate.revision || candidate.revision === request.revision
          : enabled)
      )
        throw new CliError(
          "operational",
          "The update did not confirm the requested permission change.",
        );
      confirmed = candidate;
    } catch (cause) {
      const current = await readAccountCredits(addr).catch(() => undefined);
      const now = current?.accounts.find(matchesProfile);
      const state = now
        ? creditLine(now)
        : current
          ? "That profile is no longer listed."
          : "Current permission could not be read.";
      return renderCliFailure(json, cause, {
        messagePrefix: `claudexor account-credits: ${state} The update was not repeated. Check the current binding before another change.`,
        extras: { readback: current ?? null },
      });
    }
    if (json) printJson(result);
    else {
      print(creditLine(confirmed));
      print(
        enabled
          ? "Applies to new Claudexor CLI and macOS requests, including background."
          : "Permission revoked for future requests. This does not stop work already started or change provider auto-reload.",
      );
    }
    return 0;
  } catch (error) {
    return renderCliFailure(json, error, { messagePrefix: "claudexor account-credits:" });
  }
}
