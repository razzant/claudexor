import { describe, expect, it } from "vitest";
import {
  AccountCreditGrants,
  AttemptExecutionEvidence,
  ControlAccountCreditsResponse,
  ControlAccountCreditsUpdateRequest,
  ControlModelOperationCreateRequest,
  ControlModelOperationDetail,
  ControlRunStartRequest,
  ControlThreadTurnRequest,
  CreditAdmission,
  CreditApproval,
  CredentialProfile,
  GlobalConfig,
  ModelOperationParams,
} from "./index.js";

const approval = { client: "ouroboros", revisions: ["rev-1"] };
const admission = {
  client: "ouroboros",
  harnessId: "codex",
  profileId: "work",
  payerId: "payer-1",
};
const account = {
  harnessId: "codex",
  profileId: "work",
  mode: "native_credits" as const,
  payerId: "payer-1",
  payerLabel: "Example · Pro (…a121)",
  enabled: true,
  revision: "rev-1",
  eligible: true,
  reason: null,
};

describe("CreditApproval", () => {
  it("is an optional per-request field on run start, thread turn and model operation", () => {
    for (const schema of [ControlRunStartRequest, ControlThreadTurnRequest]) {
      expect(schema.parse({ prompt: "x" })).not.toHaveProperty("creditApproval");
      expect(schema.parse({ prompt: "x", creditApproval: approval }).creditApproval).toEqual(
        approval,
      );
    }
    const ref = { resourceId: "res-1", sha256: `sha256:${"a".repeat(64)}`, sizeBytes: 10 };
    expect(ControlModelOperationCreateRequest.parse({ request: ref })).toEqual({ request: ref });
    expect(
      ControlModelOperationCreateRequest.parse({ request: ref, creditApproval: approval })
        .creditApproval,
    ).toEqual(approval);
    const params = { kind: "model" as const, request: ref };
    expect(ModelOperationParams.parse(params)).toEqual(params);
    expect(
      ModelOperationParams.parse({ ...params, creditApproval: approval }).creditApproval,
    ).toEqual(approval);
  });

  it("refuses an empty revision list, a malformed client slug and unknown keys", () => {
    for (const bad of [
      { client: "ouroboros", revisions: [] },
      { client: "Ouroboros", revisions: ["rev-1"] },
      { client: "ouroboros", revisions: [""] },
      { client: "ouroboros", revisions: ["rev-1"], payerId: "payer-1" },
    ]) {
      expect(CreditApproval.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(
      CreditApproval.safeParse({
        client: "ouroboros-0123456789abcdef0123456789abcdef0123456789abcdef",
        revisions: ["rev-1"],
      }).success,
    ).toBe(true);
    // 64 characters is the longest accepted slug; one more is refused.
    expect(
      CreditApproval.safeParse({ client: `ouroboros-${"a".repeat(54)}`, revisions: ["rev-1"] })
        .success,
    ).toBe(true);
    expect(
      CreditApproval.safeParse({ client: `ouroboros-${"a".repeat(55)}`, revisions: ["rev-1"] })
        .success,
    ).toBe(false);
  });
});

describe("CreditAdmission receipts", () => {
  it("appears only as an optional field on dispatch and per attempt", () => {
    const detail = {
      id: "op-1",
      state: "succeeded",
      createdAt: "2026-12-15T00:00:00Z",
      startedAt: null,
      finishedAt: null,
      dispatch: { state: "not_started", startedAt: null, route: null },
      response: { state: "absent" },
      usage: {},
      cost: null,
      problem: null,
    };
    expect(ControlModelOperationDetail.safeParse(detail).success).toBe(true);
    expect(
      ControlModelOperationDetail.parse({
        ...detail,
        dispatch: { ...detail.dispatch, creditAdmission: admission },
      }).dispatch.creditAdmission,
    ).toEqual(admission);
    const attempt = { attemptId: "a01", harnessId: "codex" };
    expect(AttemptExecutionEvidence.parse(attempt)).toEqual(attempt);
    expect(
      AttemptExecutionEvidence.parse({ ...attempt, creditAdmissions: [admission] })
        .creditAdmissions,
    ).toEqual([admission]);
    expect(CreditAdmission.safeParse({ ...admission, payerId: null }).success).toBe(false);
  });
});

describe("account-credits control API", () => {
  it("reads the whole account list and validates one binding on PATCH", () => {
    const response = ControlAccountCreditsResponse.parse({
      client: "ouroboros",
      accounts: [
        account,
        {
          harnessId: "claude",
          profileId: "dev",
          mode: "provider_managed",
          payerId: null,
          payerLabel: null,
          enabled: false,
          revision: null,
          eligible: false,
          reason: "provider_managed",
        },
      ],
    });
    expect(response.accounts[0]).toEqual(account);
    expect(() =>
      ControlAccountCreditsResponse.parse({ client: "ouroboros", accounts: [account], extra: 1 }),
    ).toThrow();
    const update = {
      client: "ouroboros",
      harnessId: "codex",
      profileId: "work",
      payerId: "payer-1",
      revision: "rev-1",
      enabled: false,
    };
    expect(ControlAccountCreditsUpdateRequest.parse(update)).toEqual(update);
    expect(
      ControlAccountCreditsUpdateRequest.safeParse({ ...update, revision: null }).success,
    ).toBe(false);
  });
});

describe("stored account credit grants", () => {
  const grant = {
    client: "ouroboros",
    harness_id: "codex",
    profile_id: "work",
    profile_binding: `sha256:${"a".repeat(64)}`,
    payer_id: "payer-1",
    revision: "rev-2",
    enabled: false,
  };

  it("keeps consent out of strict global config and validates the separate grant file", () => {
    expect(GlobalConfig.parse({})).not.toHaveProperty("account_credit_grants");
    expect(GlobalConfig.safeParse({ account_credit_grants: [grant] }).success).toBe(false);
    expect(AccountCreditGrants.parse([grant])).toEqual([grant]);
    expect(AccountCreditGrants.parse([])).toEqual([]);
    expect(AccountCreditGrants.safeParse(null).success).toBe(false);
    const dup = AccountCreditGrants.safeParse([grant, grant]);
    expect(dup.success).toBe(false);
    expect(JSON.stringify(dup.error?.issues)).toContain("duplicate account credit grant");
    expect(AccountCreditGrants.safeParse([grant, { ...grant, client: "claudexor" }]).success).toBe(
      true,
    );
    expect(AccountCreditGrants.safeParse([{ ...grant, client: "Ouroboros" }]).success).toBe(false);
    expect(AccountCreditGrants.safeParse([{ ...grant, profile_binding: "" }]).success).toBe(false);
  });

  it("rejects conflicting enabled payers and ambiguous same-client revisions", () => {
    const enabled = { ...grant, enabled: true };
    const otherPayer = { ...enabled, payer_id: "payer-2", revision: "rev-3" };
    const parse = (a: typeof grant, b: typeof grant) =>
      AccountCreditGrants.safeParse([a, b]).success;
    expect(parse(enabled, otherPayer)).toBe(false);
    expect(parse(enabled, { ...otherPayer, enabled: false })).toBe(true);
    expect(parse(grant, { ...otherPayer, revision: grant.revision })).toBe(false);
    expect(parse(enabled, { ...otherPayer, client: "claudexor", revision: grant.revision })).toBe(
      true,
    );
  });

  it("keeps the unpublished profile flag off the strict credential profile", () => {
    const profile = {
      profile_id: "work",
      harness_id: "codex",
      display_name: "Work",
      credential_kind: "config_dir_login",
      isolation_locator: "/abs/dir",
      enabled: true,
    };
    expect(CredentialProfile.parse(profile)).not.toHaveProperty("allow_credit_spending");
    expect(CredentialProfile.safeParse({ ...profile, allow_credit_spending: true }).success).toBe(
      false,
    );
  });
});
