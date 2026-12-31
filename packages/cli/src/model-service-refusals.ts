import { ControlProblem } from "@claudexor/schema";
import {
  heldAccountsText,
  orderedSignInAccounts,
  signInAccountsText,
  type AccountPoolCause,
  type HeldAccount,
  type SignInAccount,
} from "@claudexor/orchestrator";

/** Preserve precise pool causes: catalog absence is not quota and unknown reset stays unknown. */
export function modelError(code: string, message: string, status = 409): Error {
  return Object.assign(new Error(message), { code, status, retryable: false });
}

/** A selected read the account's newer catalog or credential proved stale. */
export const catalogChanged = () =>
  modelError(
    "auth_changed",
    "The selected account changed after catalog discovery; try a new operation.",
  );

/** A refusal's own typed problem, or one stating its code and message. */
export const refusalProblem = (error: Error & { code?: string; problem?: unknown }) =>
  ControlProblem.safeParse(error.problem).data ??
  ControlProblem.parse({ code: error.code, message: error.message, retryable: false });

/** The HTTP serializer reads the error fields, the operation receipt reads `problem`. */
export function modelRefusal(
  input: Pick<ControlProblem, "code" | "message" | "retryable" | "context">,
): Error {
  const problem = ControlProblem.parse(input);
  return Object.assign(new Error(problem.message), problem, { status: 409, problem });
}

// An unavailable account or unproved input must not mask an actionable sibling cause.
const accountCause = (refusal: ControlProblem) =>
  refusal.code === "input_requirements_unmet" || refusal.code === "model_account_unavailable"
    ? null
    : refusal.code === "auth_required"
      ? "auth"
      : refusal.code === "subscription_window_exhausted"
        ? "quota"
        : refusal.code === "model_unavailable"
          ? "model"
          : "unavailable";

/** An established transport fact, not a pool verdict about unprobed accounts. */
export function sharedCatalogOutage(
  outage: ControlProblem,
  refusals: Map<string, ControlProblem>,
  admissionCauses?: ReadonlySet<AccountPoolCause>,
) {
  const poolCauses = new Set<string>(admissionCauses);
  for (const refusal of refusals.values()) {
    if (refusal.context.cause === "network") continue;
    const cause = accountCause(refusal);
    if (cause) poolCauses.add(cause);
  }
  return modelRefusal({
    ...outage,
    context: { ...outage.context, poolCause: "network", poolCauses: [...poolCauses] },
  });
}

export const poolExhausted = (
  sourceId: string,
  error: unknown,
  catalogRefusals: Map<string, ControlProblem>,
): Error => {
  const context = ControlProblem.safeParse(
    error && typeof error === "object" && "problem" in error ? error.problem : null,
  ).data?.context;
  const poolCauses = Array.isArray(context?.poolCauses) ? context.poolCauses : [];
  // The resolver names each hold by its rule, even when the account is also out of quota.
  const heldAccounts: HeldAccount[] = Array.isArray(context?.heldAccounts)
    ? [...context.heldAccounts]
    : [];
  const signIns: SignInAccount[] = Array.isArray(context?.signInAccounts)
    ? [...context.signInAccounts]
    : [];
  const catalog = [...catalogRefusals].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const refusals = catalog.map(([, refusal]) => refusal);
  const unmet = refusals.filter((refusal) => refusal.code === "input_requirements_unmet");
  const unmetAccounts = unmet.map((refusal) => ({
    credentialProfileId: refusal.context.credentialProfileId,
    inputRequirement: refusal.context.inputRequirement,
  }));
  const tried = refusals.filter((refusal) => !unmet.includes(refusal));
  if (tried.length && tried.every((refusal) => refusal.context.cause === "network")) {
    const errorCode = tried[0]!.context.errorCode;
    return modelRefusal({
      code: "catalog_unavailable",
      message: `The model provider could not be reached from this machine (${String(errorCode)}); every account it read failed to connect${unmet.length ? ", except accounts whose catalogs do not prove the requested input" : ""}`,
      retryable: true,
      context: { source: sourceId, poolCause: "network", cause: "network", errorCode, poolCauses },
    });
  }
  const causes = new Set(poolCauses);
  const resets: Array<string | null> = [];
  let unreadReserve = false;
  if (causes.has("quota"))
    resets.push(typeof context?.quotaResetsAt === "string" ? context.quotaResetsAt : null);
  for (const [credentialProfileId, refusal] of catalog) {
    // A live recheck of an excluded account can find a new permanent reserve.
    // Its pin code still describes admission, but no reset can release it.
    const held = refusal.context.heldAccounts;
    if (
      refusal.context.refusal_basis &&
      Array.isArray(held) &&
      held.length === 1 &&
      held[0]?.credentialProfileId === credentialProfileId &&
      typeof held[0].reason === "string"
    ) {
      heldAccounts.push({ credentialProfileId, reason: held[0].reason });
      continue;
    }
    const cause = accountCause(refusal);
    if (cause) causes.add(cause);
    if (cause === "auth") signIns.push({ credentialProfileId, state: "required" });
    if (refusal.code === "credential_probe_failed")
      signIns.push({ credentialProfileId, state: "unknown" });
    if (cause === "quota") {
      // A recheck uses the pin's code even when no window could be read.
      // That still undates the pool, but says nothing about proven limits.
      if (refusal.context.refusal_basis === "owner_reserve" && !refusal.context.constraint_id)
        unreadReserve = true;
      else
        resets.push(typeof refusal.context.resetsAt === "string" ? refusal.context.resetsAt : null);
    }
  }
  heldAccounts.sort((a, b) =>
    a.credentialProfileId < b.credentialProfileId
      ? -1
      : a.credentialProfileId > b.credentialProfileId
        ? 1
        : 0,
  );
  const signInAccounts = orderedSignInAccounts(signIns);
  const unavailableAccounts = catalog
    .filter(([, refusal]) => refusal.code === "model_account_unavailable")
    .map(([id]) => id);
  if (causes.size === 0 && unmet.length > 0 && unavailableAccounts.length === 0)
    return modelRefusal({
      code: "input_requirements_unmet",
      message: `No managed account proves the requested input for this model${heldAccountsText(heldAccounts)}. Nothing was sent.`,
      retryable: false,
      context: {
        source: sourceId,
        poolCause: "unavailable",
        resetsAt: null,
        unmetAccounts,
        ...(heldAccounts.length > 0 ? { heldAccounts } : {}),
      },
    });
  const poolCause =
    causes.size === 1 && causes.has("quota")
      ? "quota"
      : causes.size === 1 && causes.has("auth")
        ? "auth"
        : causes.size === 2 && causes.has("auth") && causes.has("quota")
          ? "mixed"
          : "unavailable";
  const code =
    poolCause === "quota"
      ? "subscription_window_exhausted"
      : poolCause === "auth"
        ? "auth_required"
        : causes.size === 1 && causes.has("model")
          ? "model_unavailable"
          : "credential_pool_exhausted";
  const message =
    poolCause === "quota"
      ? "Every available model account is blocked by subscription quota"
      : poolCause === "auth"
        ? "Every available model account requires sign-in"
        : "No managed account can currently serve this model request";
  const quotaResetsAt =
    resets.length > 0 &&
    resets.every((at): at is string => at !== null && Number.isFinite(Date.parse(at)))
      ? resets.reduce((earliest, at) => (Date.parse(at) < Date.parse(earliest) ? at : earliest))
      : null;
  return modelRefusal({
    code,
    message:
      message +
      (poolCause !== "quota" && resets.length
        ? `; at least one account has reached a quota limit${quotaResetsAt ? ` (recheck ${quotaResetsAt})` : ""}`
        : "") +
      signInAccountsText(signInAccounts) +
      heldAccountsText(heldAccounts),
    retryable: false,
    context: {
      source: sourceId,
      poolCause,
      resetsAt: poolCause === "unavailable" || unreadReserve ? null : quotaResetsAt,
      ...(poolCause === "unavailable" && resets.length ? { quotaResetsAt } : {}),
      ...(signInAccounts.length > 0 ? { signInAccounts } : {}),
      ...(heldAccounts.length > 0 ? { heldAccounts } : {}),
      ...(unmetAccounts.length > 0 ? { unmetAccounts } : {}),
      ...(unavailableAccounts.length > 0 ? { unavailableAccounts } : {}),
    },
  });
};
