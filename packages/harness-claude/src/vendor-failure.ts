import type { HarnessEvent, VendorFailureEvidence } from "@claudexor/schema";
import { VendorFailureEvidence as VendorFailureSchema } from "@claudexor/schema";
import { nowIso, redactSecrets } from "@claudexor/util";
import { claudeTerminalContextEvent } from "./context-signals.js";
import type { ClaudeEventParser } from "./parse.js";
import { claudeAssistantRefusalCategory, isClaudeRefusalResultFrame } from "./refusal-signals.js";
import { claudeEntitlementDenial, isClaudeEntitlementDenial } from "./retry-signals.js";

/** The API's own code for a Claude subscription its organization does not
 * allow this client to use (HTTP 403 in the recorded shape). */
export const CLAUDE_SUBSCRIPTION_DENIED_CODE = "oauth_not_allowed_for_organization";
/** The API's own code for an account whose replies the vendor holds until a
 * verification step (HTTP 403 in the observed shape). */
export const CLAUDE_VERIFICATION_REQUIRED_CODE = "verification_required";
/** The API's own code for a model this Claude Code version may not request. */
export const CLAUDE_VERSION_TOO_OLD_CODE = "claude_code_version_too_old" as const;
/** What a failed result's HTTP 401 says when it names no more exact cause: the
 * API refused this login. The category is the fact (the schema has one status
 * kind), and no other HTTP status implies one. */
const LOGIN_REFUSED = { kind: "api_retry", error_category: "authentication_failed" } as const;

/** Native stdout result evidence, not a search through model prose. Older
 * CLIs retain the API sentence but omit api_error_code; that remains unknown
 * and keeps ordinary account failover. Context/turn-control keep their owners. */
export function withClaudeApiFailureParser(
  parse: ClaudeEventParser,
  binaryPath: string | null,
): ClaudeEventParser {
  let installedVersion: string | null = null;
  let refusalCategory: string | null = null;
  let refusalRetries = 0;
  return (obj, sessionId) => {
    if (obj?.type === "system" && obj.subtype === "init") {
      installedVersion =
        typeof obj.claude_code_version === "string" && obj.claude_code_version.trim()
          ? obj.claude_code_version
          : null;
      refusalCategory = null;
      refusalRetries = 0;
    }
    const parsed = parse(obj, sessionId);
    for (const event of parsed ?? []) {
      const code = event.payload?.["code"];
      if (code === "claude_refusal_retry") refusalRetries += 1;
      if (
        (code === "model_refusal_no_fallback" ||
          code === "model_refusal_fallback" ||
          code === "claude_synthetic_refusal") &&
        typeof event.payload?.["refusal_category"] === "string"
      ) {
        refusalCategory ??= event.payload["refusal_category"];
      }
    }
    const assistantRefusal = claudeAssistantRefusalCategory(obj);
    if (assistantRefusal.matched && assistantRefusal.category)
      refusalCategory ??= assistantRefusal.category;
    if (isSyntheticApiErrorMessage(obj))
      return (
        parsed?.map((event) =>
          event.type === "message" && typeof event.text === "string"
            ? {
                ...event,
                text: redactSecrets(event.text),
                payload: { ...event.payload, api_error_message: true },
              }
            : event,
        ) ?? parsed
      );
    // A terminal content refusal in Claude Code (`stop_reason: "refusal"`) arrives
    // with `api_error_status: null` and `subtype: "success"`. Emit one typed
    // provider_refused error while keeping usage; live.observe() downstream folds
    // any foreign resumed turn's refusal into `foreign_result`.
    if (
      isClaudeRefusalResultFrame(obj) &&
      !Number.isInteger(obj.api_error_status) &&
      obj.subtype !== "error_max_turns" &&
      obj.subtype !== "error_max_structured_output_retries"
    ) {
      const category = refusalCategory;
      const retries = refusalRetries;
      refusalCategory = null;
      refusalRetries = 0;
      return [
        ...(parsed ?? []).flatMap((event) =>
          event.type === "error" ? [] : [maskApiFailureCopy(event, obj.result)],
        ),
        {
          type: "error",
          session_id: sessionId,
          ts: nowIso(),
          error: category
            ? `Claude refused this request due to content safety policy (${category}).`
            : "Claude refused this request due to content safety policy.",
          request_refusal: {
            kind: "provider_refused",
            source: "claude_stdout",
            cause: "content_filter",
          },
          payload: {
            stop_reason: "refusal",
            ...(category ? { refusal_category: category } : {}),
            ...(retries > 0 ? { refusal_retries: retries } : {}),
          },
        },
      ];
    }
    if (
      obj?.type !== "result" ||
      obj.is_error !== true ||
      obj.subtype === "error_max_turns" ||
      obj.subtype === "error_max_structured_output_retries" ||
      !Number.isInteger(obj.api_error_status) ||
      obj.api_error_status < 400 ||
      obj.api_error_status > 599
    )
      return parsed;
    // A context terminal keeps its owner (the context signal, no added error);
    // its status copy of the API prose is still a diagnostic (INV-146).
    if (claudeTerminalContextEvent(obj.terminal_reason, sessionId, nowIso()) !== null)
      return parsed?.map((event) => maskApiFailureCopy(event, obj.result)) ?? parsed;
    const code =
      typeof obj.api_error_code === "string" && obj.api_error_code.length > 0
        ? obj.api_error_code
        : null;
    const message = typeof obj.result === "string" ? redactSecrets(obj.result) : null;
    const vendor = VendorFailureSchema.safeParse({
      code,
      message: message?.slice(0, 4000) ?? null,
      source: "claude_stdout",
    });
    const refusal =
      code === CLAUDE_VERSION_TOO_OLD_CODE
        ? {
            kind: "vendor_cli_too_old" as const,
            native_code: CLAUDE_VERSION_TOO_OLD_CODE,
            source: "claude_stdout" as const,
            binary_path: binaryPath,
            installed_version: installedVersion,
          }
        : undefined;
    // #318: that code is the same typed subscription denial the org-disabled
    // prose and retry frame carry (`oauth_org_not_allowed`), never transport,
    // so no same-account retry replays it. A verification hold is the same
    // account-wide denial under its own code; only this terminal result
    // carries it, never a retry frame the CLI recovered from. The code alone
    // decides; the words stay the diagnostic and are never read for a cause.
    const proseDenied = (parsed ?? []).some((event) => isClaudeEntitlementDenial(event));
    const denial =
      code === CLAUDE_VERIFICATION_REQUIRED_CODE
        ? [claudeEntitlementDenial(message ?? code, sessionId, nowIso(), code)]
        : code === CLAUDE_SUBSCRIPTION_DENIED_CODE && !proseDenied
          ? [claudeEntitlementDenial(message ?? code, sessionId, nowIso())]
          : [];
    const loginRefused =
      obj.api_error_status === 401 && !refusal && !proseDenied && denial.length === 0;
    return [
      // Replace the result parser's generic subtype error with the native
      // API cause; usage and all non-error evidence keep their order. The
      // parser's status copy of this API-failure prose is the same vendor
      // diagnostic, so it is masked like the error (INV-146).
      ...(parsed ?? []).flatMap((event) =>
        event.type === "error" ? [] : [maskApiFailureCopy(event, obj.result)],
      ),
      ...denial,
      {
        type: "error",
        session_id: sessionId,
        ts: nowIso(),
        error: message || `Claude API request failed (HTTP ${obj.api_error_status})`,
        ...(loginRefused ? { status: LOGIN_REFUSED } : {}),
        ...(refusal ? { request_refusal: refusal } : {}),
        payload: {
          api_error_status: obj.api_error_status,
          ...(vendor.success ? { vendor_failure: vendor.data } : {}),
        },
      },
    ];
  };
}

/** The CLI's own API-error turn: an assistant frame it synthesized (model
 * `<synthetic>`, never a model's output) that names an API error. Its text is
 * the vendor's failure prose, a diagnostic (INV-146). */
function isSyntheticApiErrorMessage(obj: Parameters<ClaudeEventParser>[0]): boolean {
  return (
    obj?.type === "assistant" &&
    obj.message?.model === "<synthetic>" &&
    (obj.is_api_error_message === true || typeof obj.error === "string")
  );
}

/** The result parser keeps a non-success `result` as a status event with
 * `non_success_result`. On an API-failure result that text is the vendor's
 * failure prose, not model output. A structured-output status carries the
 * model's own JSON instead and stays exact. */
function maskApiFailureCopy(event: HarnessEvent, result: unknown): HarnessEvent {
  if (
    event.type !== "status" ||
    event.payload?.["non_success_result"] !== true ||
    event.payload?.["structured_output"] === true ||
    typeof result !== "string" ||
    event.text !== result
  )
    return event;
  return { ...event, text: redactSecrets(result) };
}

/** Attach only this invocation's native failure to its actual failed exit,
 * through the existing terminal provenance channel shared with Codex. */
export async function* withClaudeVendorFailure(
  events: AsyncIterable<HarnessEvent>,
): AsyncGenerator<HarnessEvent> {
  let vendor: VendorFailureEvidence | null = null;
  for await (const event of events) {
    if (event.type === "error") {
      const parsed = VendorFailureSchema.safeParse(event.payload?.["vendor_failure"]);
      vendor = parsed.success ? parsed.data : null;
    }
    if (event.type === "message" && event.final) vendor = null;
    if (
      event.type === "completed" &&
      vendor &&
      !event.aborted &&
      !event.payload?.["aborted"] &&
      !event.payload?.["exit_signal"] &&
      event.payload?.["harness_reported_error"] === true
    ) {
      yield { ...event, payload: { ...event.payload, vendor_failure: vendor } };
    } else yield event;
  }
}
