import { z } from "zod/v3";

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
