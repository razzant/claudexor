/**
 * Harness-error remediation (GH #31), the transient-taxonomy sibling of the
 * QA-050 budget classifier (budgetFailure.ts). A terminal harness error used to
 * emit "Check harness authentication" unconditionally — doomed guidance when the
 * cause was a timeout, a rate limit, or a process crash. This module maps the
 * classified failure category onto the right required-actions: authentication
 * guidance appears ONLY on `auth_failed`, exactly as budget guidance appears
 * only on a real budget refusal.
 */
import type { HarnessFailureCategory, RunFailure, VendorFailureEvidence } from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";
import {
  refusalCategory,
  tryFailures,
  type TransientFailureObservation,
} from "./transientClassify.js";

const INVOICE_ACTION = "Pay the outstanding invoice on the refused account in the Cursor dashboard";
const BILLING_ACTION =
  "Resolve the billing refusal on the affected account in the vendor dashboard";
const billingRefused = (f: TransientFailureObservation) => f.adapterCode === "billing_error";

export function inputFailureActions(
  failure: Partial<Pick<RunFailure, "code" | "requestRefusal">>,
): string[] | undefined {
  const refusal = failure.requestRefusal;
  if (refusal?.kind === "native_attachment_unavailable") {
    if (refusal.reason === "invalid_input" || refusal.reason === "integrity")
      return [
        "Review the file format and attachment limits, or select the original file again before retrying",
      ];
    return [
      "Check the selected harness version and model for this attachment type, or explicitly choose a compatible route",
    ];
  }
  if (refusal?.kind === "process_argument_too_large") {
    return [
      refusal.argument === "--rules"
        ? "Open context/task.yaml for the original instructions; shorten the instructions at their source before retrying"
        : "Reduce the serialized output schema at its source, or omit it if the run does not require it",
      "Choose a harness with a compatible input transport if the request must stay unchanged",
    ];
  }
  if (failure.code === "input_too_large") {
    return [
      "Fit the input to the reported transport limit or supply source references",
      "Choose another compatible harness if the complete input must remain inline",
    ];
  }
  return undefined;
}

/**
 * The category that best explains one native try's failure (`tryFailures`, so a
 * login refusal the try outlived is not among them). `auth_failed` and
 * `capability_refused` are deterministic refusals that dominate (retrying never
 * clears them, so they are the true cause even when a later transient also
 * fired), by the ledger's own pick among several. Otherwise the most recent
 * classified failure wins. Null when none was classified.
 */
export function dominantHarnessFailureCategory(
  transientFailures: readonly TransientFailureObservation[],
): HarnessFailureCategory | null {
  if (transientFailures.length === 0) return null;
  // A later exit-code report does not explain away an explicit billing refusal.
  if (transientFailures.some(billingRefused)) return "config_error";
  return refusalCategory(transientFailures) ?? transientFailures.at(-1)?.category ?? null;
}

/**
 * Required-actions for a terminal harness failure, keyed off the classified
 * category. Authentication guidance appears ONLY on `auth_failed`; every other
 * category gets remediation that fits its actual cause. A null category (no
 * classified transient) keeps the neutral diagnostics/retry guidance.
 */
export function harnessFailureNextActions(
  category: HarnessFailureCategory | null,
  observations?: readonly TransientFailureObservation[],
  besideBilling = false,
): string[] {
  if (observations?.some(billingRefused))
    return [
      observations.some((f) => f.cursorUnpaidInvoice) ? INVOICE_ACTION : BILLING_ACTION,
      "Open diagnostics",
    ];
  const unread = observations?.find((f) => f.ownInputUnread);
  if (unread)
    return [
      ...(!besideBilling && unread.adapterCode !== "permission_denied"
        ? ["Check what the run already did before restarting it"]
        : []),
      "Check the reported profile and folder access, or use another account that can read the input files",
      "Shorten the prompt and instructions to under 128 KiB to send them inline",
    ];
  // Another attempt's remedy is not a blanket instruction to replay the billing-refused run.
  const retry = (action: string) => (besideBilling ? [] : [action]);
  switch (category) {
    case "auth_failed":
      return [
        "Re-authenticate this harness (run `claudexor doctor`, then the vendor login it names)",
        "Open diagnostics",
        ...retry("Retry the run once the login is restored"),
      ];
    case "capability_refused":
      return [
        "The route refused the requested capability (model/org/permission); choose a permitted model or route",
        "Open diagnostics",
        ...retry("Retry with a supported capability"),
      ];
    case "config_error":
      return [
        "The harness could not start or accepted an invalid request; check its install and the run's settings",
        "Open diagnostics",
        ...retry("Retry after fixing the configuration"),
      ];
    case "rate_limited":
      return [
        besideBilling
          ? "For the rate-limited attempt, check the affected account's limit (resetsAt names the time when the vendor gave one)"
          : "The route was rate-limited; route another account/profile, or retry once the limit has cleared (resetsAt names the time when the vendor gave one)",
        "Open diagnostics",
        ...retry("Retry the run"),
      ];
    case "timeout":
      return [
        "The harness went silent past the inactivity window; raise runtime.harness_inactivity_timeout_ms if the workload is legitimately quiet",
        "Open diagnostics",
        ...retry("Retry the run"),
      ];
    case "process_crash":
      return [
        "The harness process crashed; open diagnostics for the exit detail",
        ...retry("Retry the run"),
      ];
    case "unknown_harness_error":
    case null:
      return besideBilling
        ? ["Inspect the other failed attempts in diagnostics"]
        : ["Open diagnostics", "Retry the run"];
  }
}

/**
 * Required-actions for a terminal that speaks for several failed attempts
 * (Ask/Plan chain, deep-scan scouts, race candidates). Pass only attempts that
 * failed. Billing leads with its own remedy; other failed attempts each keep
 * their own diagnosis, that of their last native try, and share repeated steps.
 * `declared` is a category the terminal already proved (a unanimous typed
 * refusal).
 */
export function failedAttemptsNextActions(
  failed: readonly { attemptId: string }[],
  telemetries: readonly {
    attemptId: string;
    telemetry: Parameters<typeof tryFailures>[0];
  }[],
  declared?: HarnessFailureCategory | null,
): string[] {
  const own = failed.map((a) => {
    const attempt = telemetries.find((t) => t.attemptId === a.attemptId);
    return attempt ? tryFailures(attempt.telemetry) : [];
  });
  const billed = own.filter((fs) => fs.some(billingRefused));
  const other = own.filter((fs) => !fs.some(billingRefused));
  if (own.length === 0) return harnessFailureNextActions(declared ?? null);
  return [
    ...new Set(
      [...billed, ...other].flatMap((fs) =>
        harnessFailureNextActions(
          declared ?? dominantHarnessFailureCategory(fs),
          fs,
          billed.length > 0,
        ),
      ),
    ),
  ];
}

/**
 * The vendor's own typed failure for the attempt a terminal failure record
 * speaks for: the named attempt, else the last one, and only its LAST try —
 * an earlier try's evidence (before a profile rotation) must never sit beside
 * a later try's message (#414: with or without OS exit evidence). null =
 * honestly unknown. Opaque evidence only — nothing here or downstream branches
 * on its `code`.
 */
export function attemptVendorFailure(
  attempts: { attemptId: string; telemetry: { vendorFailure: VendorFailureEvidence | null } }[],
  attemptId: string | null | undefined,
): VendorFailureEvidence | null {
  const owner = attempts.find((a) => a.attemptId === attemptId) ?? attempts.at(-1);
  return owner?.telemetry.vendorFailure ?? null;
}

/** The most of the vendor's own words a cause line quotes (`vendorFailure` keeps them all). */
const QUOTED_VENDOR_WORDS = 240;

/**
 * An attempt's error with the vendor's own failure for that same try beside it
 * (#633, #635): its source and code, and its words when the error does not
 * already carry them (such as a synthetic `settled in systemError` line).
 * Masked, one line, bounded. Display only: nothing branches on the code.
 */
export function withVendorCause(
  error: string,
  vendor: VendorFailureEvidence | null | undefined,
): string {
  if (!vendor) return error;
  const flat = (text: string) => redactSecrets(text).replace(/\s+/g, " ").trim();
  const words = vendor.message ? flat(vendor.message) : "";
  const cut =
    words.length > QUOTED_VENDOR_WORDS ? `${words.slice(0, QUOTED_VENDOR_WORDS - 1)}…` : words;
  const parts = [
    vendor.code && redactSecrets(vendor.code),
    words && !flat(error).includes(words) && `"${cut}"`,
  ].filter(Boolean);
  return parts.length ? `${error} (vendor ${vendor.source}: ${parts.join(", ")})` : error;
}

/** Each attempt's cause line, with its OWN last try's vendor failure, never another's. */
export function attemptCauseLines(
  attempts: readonly { attemptId: string; harnessId: string; error?: string | null }[],
  telemetries: readonly {
    attemptId: string;
    telemetry: { vendorFailure: VendorFailureEvidence | null };
  }[],
): string[] {
  return attempts.map((attempt) => {
    const own = telemetries.find((t) => t.attemptId === attempt.attemptId);
    const cause = withVendorCause(attempt.error ?? "failed", own?.telemetry.vendorFailure);
    return `${attempt.attemptId}/${attempt.harnessId}: ${cause}`;
  });
}

/** The vendor's own "not retryable", as the whole refusal or beside an unknown delivery. */
export function notRetryableActions(refusal: { error_id: string | null }): string[] {
  return [
    `The vendor marked this request not retryable${refusal.error_id ? ` (error id ${refusal.error_id})` : ""}; it was not retried, continued or moved to another account`,
    "Read the vendor's error and final/retained-output.md before changing the request or running it again",
  ];
}

/** The record's own vendor evidence as an inspection step: attributed, the same for every code. */
export function vendorFailureAction(vendor: VendorFailureEvidence): string {
  const code = vendor.code ? `: ${redactSecrets(vendor.code)}` : "";
  return `Read the vendor's own failure record (${vendor.source}${code}) before retrying`;
}
