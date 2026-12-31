import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONTROL_PROTOCOL_MAJOR,
  type ControlAccountCredit,
  type ControlOperationDescriptor,
} from "@claudexor/schema";
import { PassThrough } from "node:stream";
import { parseArgs } from "./args.js";
import { commandFlagScopeError, commandPositionalError } from "./command-scope.js";
import { cliCreditApproval } from "./account-credits-client.js";
import { accountCreditsCommand } from "./account-credits-command.js";
import { creditAdmissionLines, creditAttempts } from "./account-credits-output.js";

const addr = { baseUrl: "http://fixture.invalid", token: "synthetic" };
const ensureDaemon = vi.hoisted(() => vi.fn());
vi.mock("./daemon-run.js", () => ({ ensureDaemon }));
vi.mock("./control-api-address.js", () => ({ controlApiAddress: vi.fn() }));
vi.mock("@claudexor/workspace", () => ({ preparationStopSummary: vi.fn() }));

const cliClient = "claudexor";
const payer = "example-original-payer";
const row: ControlAccountCredit = {
  harnessId: "codex",
  profileId: "test-account",
  mode: "native_credits",
  payerId: payer,
  payerLabel: "Example chat plan",
  enabled: false,
  revision: "original-revision",
  eligible: false,
  reason: "not_enabled",
};

function ledger(accounts: ControlAccountCredit[], client = cliClient) {
  return Response.json({ client, accounts });
}

function catalog(supported = true) {
  const operations: ControlOperationDescriptor[] = supported
    ? (["GET", "PATCH"] as const).map((method) => ({
        id: `${method}:account-credits`,
        method,
        path: "/v2/account-credits",
        summary: "Synthetic account-credit control",
        auth: "loopback_bearer",
        requestSchema: method === "PATCH" ? "ControlAccountCreditsUpdateRequest" : null,
        parameters: [],
        responseSchema: "ControlAccountCreditsResponse",
        errorSchema: "ControlProblem",
        mutability: method === "PATCH" ? "mutating" : "read_only",
        idempotency: "none",
        applicability: "global",
        responseKind: "json",
        completion: "immediate",
      }))
    : [];
  return Response.json({ protocolMajor: CONTROL_PROTOCOL_MAJOR, operations });
}

const fetchFixture = vi.fn<typeof fetch>();
const command = (action: "enable" | "revoke") =>
  accountCreditsCommand(parseArgs(["account-credits", action, "codex/test-account", payer]), true);

beforeEach(() => {
  ensureDaemon.mockResolvedValue({ addr });
  fetchFixture.mockReset();
  vi.stubGlobal("fetch", fetchFixture);
  vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "standalone");
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  ensureDaemon.mockReset();
});

describe("human account-credit CLI", () => {
  it("registers account controls without adding a run option", () => {
    expect(
      commandPositionalError("account-credits", ["revoke", "codex/test-account", payer]),
    ).toBeNull();
    expect(
      commandPositionalError("account-credits", ["enable", "codex/test-account"]),
    ).toBeTruthy();
    expect(commandFlagScopeError("account-credits", ["yes"])).toBeTruthy();
  });

  it("requires terminal confirmation for enable and accepts no --yes bypass", async () => {
    vi.spyOn(process, "stdin", "get").mockReturnValue(
      new PassThrough() as unknown as typeof process.stdin,
    );
    expect(await command("enable")).toBe(2);
    expect(fetchFixture).not.toHaveBeenCalled();
  });

  it.each(["codex", "claude"])(
    "shows the exact payer and enables %s only after its TTY acknowledgement",
    async (harnessId) => {
      const account = { ...row, harnessId };
      const input = Object.assign(new PassThrough(), { isTTY: true });
      const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
      const messages: string[] = [];
      output.on("data", (data: Buffer) => {
        messages.push(data.toString());
        if (data.includes('Type "enable"')) setImmediate(() => input.write("enable\n"));
      });
      vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as typeof process.stdin);
      vi.spyOn(process, "stderr", "get").mockReturnValue(
        output as unknown as typeof process.stderr,
      );
      fetchFixture
        .mockResolvedValueOnce(catalog())
        .mockResolvedValueOnce(ledger([account]))
        .mockResolvedValueOnce(ledger([{ ...account, enabled: true, revision: "new-revision" }]));
      expect(
        await accountCreditsCommand(
          parseArgs(["account-credits", "enable", harnessId + "/test-account", payer]),
          true,
        ),
      ).toBe(0);
      expect(messages.join("")).toContain('payer "Example chat plan" ("example-original-payer")');
      expect(messages.join("")).toContain("including background requests");
      if (harnessId === "claude") {
        expect(messages.join("")).toContain("paid Claude Extra usage");
        expect(messages.join("")).toContain("including reserves");
        expect(messages.join("")).toContain("shared balance is unknown");
        expect(messages.join("")).toContain("https://claude.ai/settings/usage");
      } else expect(messages.join("")).toContain("Several requests in a row can use credits.");
      expect(messages.join("")).toContain(
        "A spending limit above $0 for the run does not cap what the provider can charge.",
      );
      expect(messages.join("")).toContain(
        "If the charge cannot be verified, a run with that limit fails budget verification, even if its output is saved.",
      );
      expect(messages.join("")).toContain(
        "Without a spending limit, an unreported charge still shows as unknown.",
      );
      expect(messages.join("")).toContain("does not stop work already started");
      expect(messages.join("")).toContain("Manage credit auto-reload with the provider");
      expect(JSON.parse(String(fetchFixture.mock.calls[2][1]?.body))).toEqual({
        client: cliClient,
        harnessId,
        profileId: row.profileId,
        payerId: payer,
        revision: row.revision,
        enabled: true,
      });
      input.end();
      output.end();
    },
  );

  it("revokes the former payer but accepts readback showing a different payer off", async () => {
    fetchFixture
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(ledger([{ ...row, enabled: true, reason: "payer_changed" }]))
      .mockResolvedValueOnce(
        ledger([{ ...row, payerId: "new-payer", revision: "new-off-revision" }]),
      );
    expect(await command("revoke")).toBe(0);
    expect(fetchFixture.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ["http://fixture.invalid/v2/operations", undefined],
      ["http://fixture.invalid/v2/account-credits?client=claudexor", undefined],
      ["http://fixture.invalid/v2/account-credits", "PATCH"],
    ]);
    expect(JSON.parse(String(fetchFixture.mock.calls[2][1]?.body))).toEqual({
      client: cliClient,
      harnessId: row.harnessId,
      profileId: row.profileId,
      payerId: payer,
      revision: row.revision,
      enabled: false,
    });
  });

  it.each(["conflict", "disconnect"])("re-reads on %s without replaying PATCH", async (failure) => {
    fetchFixture
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(ledger([{ ...row, enabled: true }]));
    if (failure === "conflict") {
      fetchFixture.mockResolvedValueOnce(
        Response.json({ code: "conflict", message: "Revision changed" }, { status: 409 }),
      );
    } else fetchFixture.mockRejectedValueOnce(new TypeError("connection lost"));
    fetchFixture.mockResolvedValueOnce(ledger([{ ...row, revision: "new-revision" }]));
    expect(await command("revoke")).toBe(1);
    expect(fetchFixture.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual([
      "GET",
      "GET",
      "PATCH",
      "GET",
    ]);
    expect(vi.mocked(process.stdout.write)).toHaveBeenCalledWith(
      expect.stringContaining("The update was not repeated"),
    );
  });
});

describe("account-credit readback", () => {
  it("does not mutate a new payer when asked to revoke the former binding", async () => {
    fetchFixture
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(
        ledger([{ ...row, payerId: "new-payer", revision: "new-off-revision" }]),
      );
    expect(await command("revoke")).toBe(1);
    expect(fetchFixture).toHaveBeenCalledTimes(2);
  });

  it("lists an unresolved older grant as revoke-only and the provider-managed mode from an older engine", async () => {
    fetchFixture.mockResolvedValueOnce(catalog()).mockResolvedValueOnce(
      ledger([
        { ...row, enabled: true, reason: "payer_unconfirmed" },
        { ...row, harnessId: "claude", mode: "provider_managed", payerId: null, revision: null },
      ]),
    );
    expect(await accountCreditsCommand(parseArgs(["account-credits"]), false)).toBe(0);
    expect(vi.mocked(process.stdout.write)).toHaveBeenCalledWith(
      expect.stringContaining("Only revocation is available"),
    );
    expect(vi.mocked(process.stdout.write)).toHaveBeenCalledWith(
      expect.stringContaining("https://claude.ai/settings/usage"),
    );
  });

  it("explains unavailable credits without inferring a balance and preserves the JSON reason", async () => {
    const unavailable = { ...row, enabled: true, reason: "credits_unavailable" };
    fetchFixture
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(ledger([unavailable]))
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(ledger([unavailable]));
    const args = parseArgs(["account-credits"]);
    expect(await accountCreditsCommand(args, false)).toBe(0);
    expect(vi.mocked(process.stdout.write)).toHaveBeenCalledWith(
      expect.stringContaining(
        "permission on; credit reserve not eligible (conditions for using credits are not met right now).",
      ),
    );
    expect(await accountCreditsCommand(args, true)).toBe(0);
    expect(vi.mocked(process.stdout.write)).toHaveBeenCalledWith(
      expect.stringContaining('"reason": "credits_unavailable"'),
    );
  });
});

describe("new CLI send credit evidence", () => {
  it("uses only enabled native revisions from the fresh view (no sticky renewal)", async () => {
    fetchFixture
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(
        ledger([
          { ...row, enabled: true, eligible: false },
          { ...row, profileId: "off", revision: "off-revision" },
          { ...row, profileId: "claude", mode: "provider_managed", revision: null, payerId: null },
        ]),
      )
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(ledger([row]));
    expect(await cliCreditApproval(addr)).toEqual({ client: cliClient, revisions: [row.revision] });
    expect(await cliCreditApproval(addr)).toBeUndefined();
  });

  it("omits approval on older engines, another client response, or a read failure", async () => {
    fetchFixture.mockResolvedValueOnce(catalog(false));
    expect(await cliCreditApproval(addr)).toBeUndefined();
    expect(fetchFixture).toHaveBeenCalledTimes(1);
    fetchFixture
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(ledger([{ ...row, enabled: true }], "other"));
    expect(await cliCreditApproval(addr)).toBeUndefined();
    fetchFixture.mockRejectedValueOnce(new Error("catalog unavailable"));
    expect(await cliCreditApproval(addr)).toBeUndefined();
    expect(vi.mocked(process.stderr.write)).toHaveBeenCalledWith(
      expect.stringContaining("sending without credit approval"),
    );
  });

  it("does not fetch approvals on an explicit zero budget or an external host binding", async () => {
    expect(await cliCreditApproval(addr, { kind: "finite", maxUsd: 0 })).toBeUndefined();
    vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "external");
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", process.cwd());
    expect(await cliCreditApproval(addr)).toBeUndefined();
    expect(fetchFixture).not.toHaveBeenCalled();
  });

  it("only renders the attempt's selected credit admission and keeps spend unknown", () => {
    const admission = {
      client: cliClient,
      harnessId: row.harnessId,
      profileId: row.profileId,
      payerId: payer,
    };
    const attempts = creditAttempts({
      attemptExecution: [
        { attemptId: "ordinary", harnessId: "codex" },
        { attemptId: "admitted", harnessId: "codex", creditAdmissions: [admission] },
      ],
    });
    expect(attempts).toEqual([{ attemptId: "admitted", creditAdmissions: [admission] }]);
    expect(creditAdmissionLines(attempts)).toEqual([
      "  purchased credits admitted: codex/test-account (claudexor; attempt admitted). Provider debit not observed.",
    ]);
  });
});
