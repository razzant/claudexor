import {
  quotaWindowFreshness,
  type AccountResourceSnapshot,
  type CredentialProfile,
  type QuotaConstraint,
  type QuotaSnapshot,
} from "@claudexor/schema";

function ordinaryTextWindow(window: QuotaConstraint) {
  return (
    window.used_ratio === 1 &&
    window.cooldown_until === null &&
    !window.applies_to_models?.length &&
    !window.applies_to_model_prefixes?.length &&
    window.applies_to_request_kinds?.length === 1 &&
    window.applies_to_request_kinds[0] === "text"
  );
}

/** Only these explicit text windows can stop enforcing a spent ratio.
 * All other measurements retain the normal quota recovery contract. */
export function isCodexCreditWindow(window: QuotaConstraint) {
  return (
    ordinaryTextWindow(window) &&
    ["codex:primary", "codex:secondary", "default:primary", "default:secondary"].includes(window.id)
  );
}

function coveredWindows(poll: QuotaSnapshot, account: AccountResourceSnapshot, now: number) {
  const { balances, diagnostics } = account;
  if (
    balances.source !== "codex_app_server" ||
    balances.freshness !== "fresh" ||
    balances.observed_at !== poll.observed_at ||
    balances.last_error !== null ||
    (diagnostics.observed_at === poll.observed_at &&
      diagnostics.value?.some(
        // Older journals used one ambiguous code for both boolean values.
        ({ code }) =>
          ![
            "spend_control_not_asserted",
            "ordinaryUsageAllowed",
            "rateLimitReachedType",
            "rate_limit_reached",
          ].includes(code),
      ))
  )
    return [];
  return poll.constraints.filter((window) => {
    if (!isCodexCreditWindow(window) || quotaWindowFreshness(poll, window, now) !== "fresh")
      return false;
    const bucket = window.id.split(":")[0]!;
    // Historical single-bucket responses call the window "default" but
    // have always published the resource as codex:credits.
    const key =
      bucket === "default" &&
      !poll.constraints.some((c) => c.id.startsWith("codex:")) &&
      !balances.value?.some((row) => row.id === "default:credits")
        ? "codex"
        : bucket;
    return balances.value?.some(
      (row) =>
        row.id === key + ":credits" &&
        row.unit === "credits" &&
        row.has_balance === true &&
        Number.isFinite(Number(row.amount)) &&
        Number(row.amount) > 0,
    );
  });
}

/** Only an authenticated poll can establish coverage. Execution telemetry
 * repeats the same windows; it never grants spending or cancels a refusal. */
export function codexCreditAdmission(
  snapshots: readonly QuotaSnapshot[],
  resources: readonly AccountResourceSnapshot[],
  profiles: readonly CredentialProfile[],
  now = Date.now(),
): QuotaSnapshot[] {
  const covered = new Map<string, QuotaConstraint[]>();
  for (const poll of snapshots) {
    const { subject, source } = poll;
    const id = subject.subject_id;
    if (
      source !== "codex_app_server" ||
      subject.harness !== "codex" ||
      subject.credential_route !== "vendor_native" ||
      !id ||
      !profiles.some(
        (p) =>
          p.harness_id === "codex" &&
          p.profile_id === id &&
          p.enabled &&
          p.credential_kind === "config_dir_login" &&
          p.allow_credit_spending === true,
      )
    )
      continue;
    const account = resources.find(
      ({ target }) => target.harness === "codex" && target.profile_id === id,
    );
    if (account) covered.set(id, coveredWindows(poll, account, now));
  }
  return snapshots.map((snapshot) => {
    const { subject, source } = snapshot;
    const windows = covered.get(subject.subject_id ?? "");
    if (
      !windows?.length ||
      subject.harness !== "codex" ||
      subject.credential_route !== "vendor_native" ||
      !["codex_app_server", "codex_app_server_event", "codex_rollout"].includes(source)
    )
      return snapshot;
    const constraints = snapshot.constraints.map((c) => {
      if (!ordinaryTextWindow(c)) return c;
      const match = windows.some(
        (w) =>
          (source === "codex_rollout" ? w.id.split(":")[1] === c.id : w.id === c.id) &&
          // The vendor recalculates reset timestamps on each read. Like
          // quotaConstraintIdentity, match the window by scope and duration.
          w.window_seconds === c.window_seconds,
      );
      // Unmeasured credit headroom, never a manufactured zero usage. Keep
      // incremental snapshots' singleton identity and all cooldown evidence.
      return match ? { ...c, used_ratio: null } : c;
    });
    return { ...snapshot, constraints };
  });
}
