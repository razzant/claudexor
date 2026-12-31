import { z } from "zod/v3";
import type { CredentialProfile } from "./credential-profile.js";
import { CONFIG_DIR_LOGIN_HARNESSES } from "./credential-store.js";
import { Id, IsoTimestamp, NonBlankString } from "./primitives.js";
import { quotaRefreshDemandHarnesses } from "./quota.js";

/** What a vendor limit does to the selected account (INV-135). `auto` resolves
 * by credential kind at the decision (`effectiveLimitAction`). */
export const ProfileLimitAction = z.enum(["auto", "fail", "ask", "rotate"]);

/**
 * The opt-in order of one harness's accounts wherever the engine itself picks
 * one (INV-135). The default order has no stored value: an absent key IS the
 * default, so a config that never opted in stays readable by an engine whose
 * strict policy object does not know the key.
 */
export const ProfileOrder = z
  .enum(["weekly_reset_first"])
  .describe(
    "Account order of this harness's automatic choices. weekly_reset_first = among accounts that may be chosen now, the one whose current seven-day quota window resets soonest goes first; accounts without a known date (an unused week has none) follow in the default order. Absent = the default order. An engine without this key refuses a config that has it: reset the order to default before installing an older engine.",
  );
export type ProfileOrder = z.infer<typeof ProfileOrder>;

/** The same order on the settings wire, where the default needs a word of its
 * own: a write of `default` deletes the stored key. */
export const ControlProfileOrder = z
  .enum(["default", ...ProfileOrder.options])
  .describe(
    "Account order of this harness's automatic choices: default, or weekly_reset_first (the account whose current seven-day quota window resets soonest goes first). Writing default removes the stored setting. Absent on a read = an engine without this setting.",
  );
export type ControlProfileOrder = z.infer<typeof ControlProfileOrder>;

/** Settings-snapshot support marker: a harness with no stored settings has no
 * row to carry `profileOrder`, so support cannot be read from the rows. */
export const ControlProfileOrders = z
  .record(z.array(z.string()))
  .describe(
    "Values `harnesses.<id>.profileOrder` accepts, by harness id. A harness without an entry reports no weekly usage to order its accounts by: a value stored by hand is shown there as stored and has no effect. Absent = an engine without this setting.",
  );

/** Opt-in HTTP request header (value `1`) for `accountPools[].order`. A pool is a
 * strict object and released clients read its exact shape, so without the
 * header every listing, snapshot and pool read omits the field. Readers refuse
 * an unknown order too: a further one needs a header value of its own. */
export const CONTROL_ACCOUNT_ORDER_HEADER = "x-claudexor-account-order";

/** Internal observations for admission. A shared key is evidence for one
 * harness's allowance, never an account identifier to expose to a client. */
export interface AccountPolicyFact {
  harness_id: string;
  profile_id: string;
  shared_key?: string;
  bonus_expires_at?: string;
  extra_usage_enabled?: boolean;
}

export const CONTROL_ACCOUNT_POLICY_HEADER = "x-claudexor-account-policy";

const StoredRole = z.enum(["manual", "reserve"]);
const Role = z.enum(["auto", ...StoredRole.options]);
const Keep = z.number().int().min(0).max(100);
// z.record silently drops __proto__ even for an own data property.
const PolicyId = NonBlankString.regex(/^(?!__proto__$)/, "unsupported profile id");

export const AccountPolicies = z
  .record(
    PolicyId,
    z
      .object({
        role: StoredRole.optional(),
        weekly_keep_percent: Keep.min(1).optional(),
      })
      .strict()
      .refine((p) => p.role !== undefined || p.weekly_keep_percent !== undefined, {
        message: "Omit accounts with the default role and no weekly reserve",
      }),
  )
  .refine((rows) => Object.keys(rows).length > 0, "Omit an empty accounts map")
  .describe(
    "Subscription policies keyed by profile id. Manual requires a pin. Reserve follows ordinary accounts. A weekly reserve of 1–100% includes any margin for delayed readings and work already running.",
  );

export const ControlProfilePolicySupport = z.record(
  z.array(z.enum(["role", "weeklyKeepPercent", "prioritizeExpiringBonus", "skipExtraUsage"])),
);

/** Same capability list for persisted config, settings writes and discovery.
 * Only harnesses with a usage poll can protect a weekly reserve. */
export function profilePolicySupport(): z.infer<typeof ControlProfilePolicySupport> {
  const weekly = new Set<string>(quotaRefreshDemandHarnesses());
  const support: z.infer<typeof ControlProfilePolicySupport> = {};
  for (const id of CONFIG_DIR_LOGIN_HARNESSES) {
    const controls: (typeof support)[string] = ["role"];
    if (weekly.has(id)) controls.push("weeklyKeepPercent");
    if (id === "claude" || id === "codex") controls.push("prioritizeExpiringBonus");
    if (id === "claude") controls.push("skipExtraUsage");
    support[id] = controls;
  }
  return support;
}

/** Disabled subscriptions keep their policy across an Enabled toggle.
 * Claude setup tokens support roles but never enter the full usage poll. */
export function accountPolicyTargetProblem(
  registry: readonly CredentialProfile[],
  harness: string,
  id: string,
  weeklyKeepPercent = 0,
): string | undefined {
  const profile = registry.find((p) => p.harness_id === harness && p.profile_id === id);
  if (!profile) return `Unknown account '${harness}/${id}'`;
  if (profile.credential_kind === "config_dir_login") return;
  if (harness === "claude" && profile.credential_kind === "oauth_token") {
    if (weeklyKeepPercent > 0)
      return `Account '${harness}/${id}' uses an OAuth token without weekly usage reports. Set the weekly reserve to 0 or use a config directory login.`;
    return;
  }
  return `Account '${harness}/${id}' does not use a supported subscription login`;
}

export const ControlAccountPolicies = z.record(
  PolicyId,
  z.object({ role: StoredRole.optional(), weeklyKeepPercent: Keep.min(1).optional() }).strict(),
);

const AccountUpdate = z
  .object({
    profileId: PolicyId,
    // A queued editor echoes the non-secret registration it showed. A direct
    // CLI edit can still target the current registration by id.
    expectedRegistration: z
      .object({
        credential_kind: NonBlankString,
        created_at: IsoTimestamp.nullish(),
        isolation_locator: z.string().nullish(),
        secret_ref: z.string().nullish(),
      })
      .strict()
      .optional()
      .describe(
        "Match the displayed profile registration at write time. Missing coordinates mean null.",
      ),
    role: Role,
    weeklyKeepPercent: Keep,
  })
  .strict();

// Keep the at-least-one constraint visible to generated JSON Schema readers too.
export const ControlAccountPolicyUpdate = z
  .union([
    AccountUpdate.partial({ weeklyKeepPercent: true }),
    AccountUpdate.partial({ role: true }),
  ])
  .describe(
    "Update one subscription's role, weekly reserve or both. Omitted fields keep their saved values. Use auto to clear the role and 0 to clear the reserve.",
  );

export const ControlAccountPoolPolicy = z
  .object({
    accounts: z.array(
      z
        .object({
          profile_id: Id,
          role: Role,
          weekly_keep_percent: Keep,
          shared_with: z.array(Id),
          weekly_resets_at: IsoTimestamp.nullable()
            .optional()
            .describe(
              "End of a started week for the configured default model, or null without a known date.",
            ),
          bonus_expires_at: IsoTimestamp.nullable(),
          extra_usage_enabled: z.boolean().nullable(),
          excluded_reason: NonBlankString.nullable(),
        })
        .strict(),
    ),
    prioritize_expiring_bonus: z.boolean(),
    skip_extra_usage: z.boolean(),
  })
  .strict()
  .describe(
    "Effective policy for the same account pool as next_up, with other profile ids sharing each confirmed allowance. Sent only with X-Claudexor-Account-Policy: 1.",
  );

/** Account settings are negotiated on read. Writes patch one row at a time. */
export const ControlProfileSettings = {
  read: {
    /** Profile-selection policy (INV-135): what happens when the
     * selected account hits its quota. Drives the app's auto-switch
     * control read-back (tri-state since `auto` became the default). */
    profileLimitAction: ProfileLimitAction.default("auto").describe(
      "Profile-selection limit action: auto (kind-aware default — rotate for subscription subjects, fail for metered), fail (stop), ask (record), rotate (auto-switch to the next eligible account).",
    ),
    profileOrder: ControlProfileOrder.optional(),
    accountPolicies: ControlAccountPolicies.optional(),
    prioritizeExpiringBonus: z.boolean().optional(),
    skipExtraUsage: z.boolean().optional(),
  },
  support: {
    profileOrders: ControlProfileOrders.optional(),
    profilePolicySupport: ControlProfilePolicySupport.optional().describe(
      "Supported account controls by harness, even when no settings have been saved.",
    ),
  },
  patch: {
    /** Auto-switch accounts on quota limits (INV-135): rotate forces rotation
     * on, fail forces it off, auto restores the kind-aware default. */
    profileLimitAction: ProfileLimitAction.optional().describe(
      "New profile-selection limit action (auto | fail | ask | rotate).",
    ),
    profileOrder: ControlProfileOrder.optional(),
    accountPolicy: ControlAccountPolicyUpdate.optional(),
    prioritizeExpiringBonus: z.boolean().optional(),
    skipExtraUsage: z.boolean().optional(),
  },
};
