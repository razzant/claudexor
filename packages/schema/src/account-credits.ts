import { z } from "zod/v3";
import { Id, NonBlankString } from "./primitives.js";

/** Account-credit consent is scoped per client application sharing one trusted
 * engine bearer (`claudexor`, or an installation's own slug). This separates
 * consents inside one bearer; it is not isolation from the bearer's owner. */
export const ACCOUNT_CREDIT_CLIENT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const AccountCreditClient = z
  .string()
  .regex(ACCOUNT_CREDIT_CLIENT_PATTERN)
  .describe("Client slug the credit consent belongs to (e.g. claudexor, ouroboros).");

/** How an account can continue after its included usage is exhausted.
 * `native_credits`: the program's own login admits a purchased-credit
 * continuation. `provider_managed`: billed by the provider outside the
 * engine; information and a settings link only, never an engine admission. */
export const AccountCreditMode = z
  .enum(["native_credits", "provider_managed"])
  .describe("How an account may continue after included usage is exhausted.");

/** One enabled credit consent a client passes with a NEW request (raw model
 * operation, run start, thread turn). Revisions come from that client's
 * GET /v2/account-credits and are bound to one account and payer. The field is
 * part of the request identity, never a sticky default: omitting it means no
 * paid continuation, including for older clients on a newer engine. */
export const CreditApproval = z
  .object({
    client: AccountCreditClient,
    revisions: z
      .array(z.string().min(1).max(256).describe("Opaque revision of one enabled consent."))
      .min(1)
      .describe("Revisions of the enabled consents this request may draw on."),
  })
  .strict()
  .describe(
    "Per-request approval to continue on purchased credits after the suitable subscriptions of the same model are exhausted.",
  );
export type CreditApproval = z.infer<typeof CreditApproval>;

/** Receipt that one admission selected the paid credit mode for an account.
 * An admission is neither a send nor a charge; cost fields carry only confirmed
 * provider data. Wire shape (camelCase). */
export const CreditAdmission = z
  .object({
    client: AccountCreditClient,
    harnessId: Id.describe("Harness family of the admitted account."),
    profileId: Id.describe("Credential profile that was admitted on credits."),
    payerId: NonBlankString.describe(
      "Opaque identity of the confirmed subscriber and account pair; never an email.",
    ),
  })
  .strict()
  .describe(
    "One credit admission of an account; present only when the paid credit mode was actually selected.",
  );
export type CreditAdmission = z.infer<typeof CreditAdmission>;

/** The same receipt in the persisted attempt telemetry record (snakeCase). */
export const CreditAdmissionRecord = z
  .object({
    client: AccountCreditClient,
    harness_id: Id.describe("Harness family of the admitted account."),
    profile_id: Id.describe("Credential profile that was admitted on credits."),
    payer_id: NonBlankString.describe(
      "Opaque identity of the confirmed subscriber and account pair; never an email.",
    ),
  })
  .strict()
  .describe("One credit admission recorded on an attempt, in admission order.");
export type CreditAdmissionRecord = z.infer<typeof CreditAdmissionRecord>;

/** One account's credit state as GET /v2/account-credits returns it for a client. */
export const ControlAccountCredit = z
  .object({
    harnessId: Id.describe("Harness family of the account."),
    profileId: Id.describe("Login profile the consent binds to."),
    mode: AccountCreditMode,
    payerId: NonBlankString.nullable().describe(
      "Opaque identity of the confirmed subscriber and account pair; null when unknown.",
    ),
    payerLabel: z
      .string()
      .nullable()
      .describe("Human label of the payer; null when unknown. Never an email."),
    enabled: z
      .boolean()
      .describe("Stored consent for exactly this client, account and payer binding."),
    revision: NonBlankString.nullable().describe(
      "Current revision of the consent; changes when the consent or binding changes, null when unknown.",
    ),
    eligible: z
      .boolean()
      .describe(
        "Available as a paid reserve for an exhausted text window, judged on a current balance and the stored consent; not a promise about a specific model.",
      ),
    reason: z
      .string()
      .nullable()
      .describe("Diagnostic code why the account is not eligible; null when it is eligible."),
  })
  .strict()
  .describe("Credit capability and consent state of one login account for one client.");
export type ControlAccountCredit = z.infer<typeof ControlAccountCredit>;

/** GET /v2/account-credits?client=… and the 200 of PATCH /v2/account-credits. */
export const ControlAccountCreditsResponse = z
  .object({
    client: AccountCreditClient,
    accounts: z
      .array(ControlAccountCredit)
      .describe("Every supported login account, whether or not it has a consent."),
  })
  .strict()
  .describe("Credit state of every supported login account for one client.");
export type ControlAccountCreditsResponse = z.infer<typeof ControlAccountCreditsResponse>;

/** PATCH /v2/account-credits: grant (enabled=true) or revoke (enabled=false) the
 * consent of exactly one client, account and payer binding. A stale payer or
 * revision answers 409; the caller re-reads instead of retrying blindly. */
export const ControlAccountCreditsUpdateRequest = z
  .object({
    client: AccountCreditClient,
    harnessId: Id.describe("Harness family of the account."),
    profileId: Id.describe("Login profile the consent binds to."),
    payerId: NonBlankString.describe(
      "Opaque identity of the confirmed subscriber and account pair, as last read.",
    ),
    revision: NonBlankString.describe("Revision of the consent as last read."),
    enabled: z.boolean().describe("true grants the consent for this binding; false revokes it."),
  })
  .strict()
  .describe("Request body for PATCH /v2/account-credits.");
export type ControlAccountCreditsUpdateRequest = z.infer<typeof ControlAccountCreditsUpdateRequest>;

/** One consent binding in the engine-owned grant file. A revoked consent
 * stays as a disabled row with a new revision, so a stale enable cannot
 * resurrect it; the payer is part of the key, so a payer change never
 * inherits a consent. */
export const AccountCreditGrant = z
  .object({
    client: AccountCreditClient,
    harness_id: Id.describe("Harness family of the account."),
    profile_id: Id.describe("Login profile the consent binds to."),
    profile_binding: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .describe("Digest of the non-secret profile registration, independent of its enabled state."),
    payer_id: NonBlankString.describe(
      "Opaque identity of the confirmed subscriber and account pair.",
    ),
    revision: NonBlankString.describe(
      "Revision of this consent state; changes when the consent or binding changes.",
    ),
    enabled: z.boolean().describe("Whether this binding currently consents to credit use."),
  })
  .strict()
  .describe("Stored credit consent for one client, account and payer binding.");
export type AccountCreditGrant = z.infer<typeof AccountCreditGrant>;

/** The entire private grant file, not a field of GlobalConfig or an HTTP DTO. */
export const AccountCreditGrants = z
  .array(AccountCreditGrant)
  .superRefine((grants, ctx) => {
    const seen = new Set<string>();
    const active = new Set<string>();
    const revisions = new Set<string>();
    for (const g of grants) {
      const profile = JSON.stringify([g.client, g.harness_id, g.profile_id]);
      const key = JSON.stringify([profile, g.payer_id]);
      const revision = JSON.stringify([g.client, g.revision]);
      if (seen.has(key))
        ctx.addIssue({ code: "custom", message: "duplicate account credit grant" });
      seen.add(key);
      if (g.enabled) {
        if (active.has(profile))
          ctx.addIssue({
            code: "custom",
            message: "more than one enabled credit payer for this client and profile",
          });
        active.add(profile);
      }
      if (revisions.has(revision))
        ctx.addIssue({
          code: "custom",
          message: "duplicate credit consent revision for this client",
        });
      revisions.add(revision);
    }
  })
  .describe(
    "Private credit consents per client, account and payer; an absent file means no grants.",
  );
