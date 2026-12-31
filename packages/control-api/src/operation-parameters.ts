import {
  CLAUDE_TURN_REPLIES_HEADER,
  CONTROL_ACCOUNT_ORDER_HEADER,
  CONTROL_ACCOUNT_POLICY_HEADER,
  CONTROL_STORE_IDENTITY_HEADER,
  CONTROL_CAPABILITIES_HEADER,
  CONTROL_CONTINUITY_DEGRADED_HEADER,
  CONTROL_FAILURE_CODES_HEADER,
  CONTROL_FAILURE_CODES_VERSION,
  CONTROL_ROUTE_RECEIPT_HEADER,
  CONTROL_THREAD_ATTACHMENTS_HEADER,
  CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER,
  CONTROL_CAPTURE_PROVENANCE_HEADER,
  CONTROL_PROFILE_REASONS_HEADER,
  CONTROL_QUOTA_SOURCES_HEADER,
  QuotaRequestKind,
} from "@claudexor/schema";
import type { ControlOperationParameter } from "@claudexor/schema";

/**
 * Located-parameter builders (QA-055). A descriptor's `requestSchema` is the
 * JSON request BODY; strict query filters and SSE resume-cursor headers are
 * separate non-body inputs, so they get their own typed channel. Every field is
 * spelled explicitly so the generated catalog/endpoints doc can construct a
 * full valid request without guessing.
 */
export function queryParam(input: {
  name: string;
  description: string;
  required?: boolean;
  repeatable?: boolean;
  enum?: string[] | null;
  schemaRef?: string | null;
}): ControlOperationParameter {
  return {
    name: input.name,
    location: "query",
    required: input.required ?? false,
    repeatable: input.repeatable ?? false,
    enum: input.enum ?? null,
    schemaRef: input.schemaRef ?? null,
    description: input.description,
  };
}

export function headerParam(input: {
  name: string;
  description: string;
  required?: boolean;
  enum?: string[] | null;
  schemaRef?: string | null;
}): ControlOperationParameter {
  return {
    name: input.name,
    location: "header",
    required: input.required ?? false,
    repeatable: false,
    enum: input.enum ?? null,
    schemaRef: input.schemaRef ?? null,
    description: input.description,
  };
}

/** The standard SSE resume header, specialized per stream by cursor semantics. */
export const resumeHeader = (cursorSemantics: string): ControlOperationParameter =>
  headerParam({
    name: "Last-Event-ID",
    description: `Resume cursor sent on reconnect: ${cursorSemantics}. Omit to snapshot-then-subscribe from the beginning.`,
  });

/** The opt-in header of the handshake and admission receipts: `1` adds `storeId`. */
export const STORE_IDENTITY_HEADER = headerParam({
  name: CONTROL_STORE_IDENTITY_HEADER,
  enum: ["1"],
  description:
    "Send `1` to receive the durable engine store identity as `storeId`; without it the response keeps its earlier shape.",
});

/** The opt-in header of the handshake: `1` adds `capabilities` (run-deadline/1). */
export const CAPABILITIES_HEADER = headerParam({
  name: CONTROL_CAPABILITIES_HEADER,
  enum: ["1"],
  description:
    "Send `1` to receive `capabilities`, the features this engine proves on this host (run-deadline/1 with its stopGraceSec); without it the response keeps its earlier shape.",
});

/** The same opt-in on a run read, a start receipt or a lookup: `1` adds its run-deadline/1 facts. */
export const RUN_DEADLINE_FACTS_HEADER = headerParam({
  name: CONTROL_CAPABILITIES_HEADER,
  enum: ["1"],
  description:
    "Send `1` (the handshake's capabilities opt-in) to receive this answer's run-deadline/1 facts: the reason and failure code `run_deadline_expired` and a deadline the job inherited. Without it a deadline's stop reads `host_cancelled` and only a deadline the request set is returned.",
});

/** A thread read's own opt-in: `1` says which turns ran without earlier messages. */
export const CONTINUITY_DEGRADED_HEADER = headerParam({
  name: CONTROL_CONTINUITY_DEGRADED_HEADER,
  enum: ["1"],
  description:
    "Send `1` to receive `continuity.degraded` on a turn whose earlier messages could not be passed to the model. Without it that turn's `continuity` keeps its earlier shape, whatever other headers the request sends.",
});

export const ROUTE_RECEIPT_HEADER = headerParam({
  name: CONTROL_ROUTE_RECEIPT_HEADER,
  enum: ["1"],
  description:
    "Send `1` to read the enriched route receipt and typed inconclusive account readiness. Omission keeps the released response shape.",
});

export const CAPTURE_PROVENANCE_HEADER = headerParam({
  name: CONTROL_CAPTURE_PROVENANCE_HEADER,
  enum: ["1"],
  description:
    "Send `1` to receive `capturedStart.strictModel` and `capturedStart.inheritedEfforts` (the harnesses whose captured effort came from an inherited family or Cursor context selector lane). Omission keeps the released response shape. The draft retains both fields; the successor receives strictModel and the effort values, without inheritedEfforts.",
});

export const QUOTA_SOURCES_HEADER = headerParam({
  name: CONTROL_QUOTA_SOURCES_HEADER,
  enum: ["1"],
  description:
    "Send `1` to receive post-6.6.4 `QuotaSource` names such as `agy_rate_limit`. Without it, `agy_rate_limit` snapshots are projected as `claude_api_retry` (same reactive trait row, accepted by 6.6.4 strict readers) with their subject, constraints, model scope and availability preserved.",
});

export const PROFILE_REASONS_HEADER = headerParam({
  name: CONTROL_PROFILE_REASONS_HEADER,
  enum: ["1"],
  description:
    "Send `1` to receive `verification_reason` on credential-profile statuses (`unsupported_location`: the vendor signed the account in but refuses it in its current location). Without it every status omits the field and keeps its availability, verification, source and detail, the shape earlier strict readers decode.",
});

export const ACCOUNT_ORDER_HEADER = headerParam({
  name: CONTROL_ACCOUNT_ORDER_HEADER,
  enum: ["1"],
  description:
    "Send `1` to receive `order` on every account pool, the account order used to pick `next_up`. Omit it to leave `order` out.",
});

export const ACCOUNT_POLICY_HEADER = headerParam({
  name: CONTROL_ACCOUNT_POLICY_HEADER,
  enum: ["1"],
  description:
    "Send `1` to receive account policy controls in Settings responses and effective `policy` on account pools, including confirmed shared allowances.",
});

export const FAILURE_CODES_HEADER = headerParam({
  name: CONTROL_FAILURE_CODES_HEADER,
  enum: ["1", "2", "3", CONTROL_FAILURE_CODES_VERSION],
  description:
    "Send `4` for Claude stdout `provider_refused` request refusals alongside earlier vocabularies. `3` adds native attachment refusal and the transport behind an attempted media delivery; `2` includes `claude_native_resume_journal_unavailable`; `1` supports the earlier raw-media and process-argument refusal vocabulary. Unknown codes project as `null` and unreadable refusal details are omitted; other failure facts remain available.",
});

export const REPLY_PROJECTION_HEADER = headerParam({
  name: CLAUDE_TURN_REPLIES_HEADER,
  enum: ["1"],
  description: "Send 1 for Claude reply previews in history and reply text in event parts.",
});

export const ATTACHMENT_INPUT_LIMITS_HEADER = headerParam({
  name: CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER,
  enum: ["1"],
  description:
    "Send `1` for optional aggregate byte bounds on declared attachment input classes. Omission keeps the released class shape.",
});

export const THREAD_ATTACHMENTS_HEADER = headerParam({
  name: CONTROL_THREAD_ATTACHMENTS_HEADER,
  enum: ["1"],
  description:
    "Send 1 for recorded turn attachment metadata, and for the count of files offered to Antigravity without observed read output; no paths or delivery claims.",
});

/**
 * QA-066: true when every `/`-delimited path segment is strict-decodable (valid
 * percent escapes over valid UTF-8). Used at the protocol boundary to classify a
 * malformed request path as a typed client 400 before any route owner calls
 * `decodeURIComponent` and throws a `URIError` into the generic 500 handler. The
 * raw path is never echoed.
 */
export function pathnameDecodes(pathname: string): boolean {
  try {
    for (const segment of pathname.split("/")) decodeURIComponent(segment);
    return true;
  } catch {
    return false;
  }
}

export const RUN_APPLICABILITY_REPO_ROOT = queryParam({
  name: "repoRoot",
  required: true,
  description:
    "Absolute existing project root whose protected-path policy and Git prerequisite should be projected.",
});

export const QUOTA_READ_PARAMETERS = [
  queryParam({
    name: "requestKind",
    enum: QuotaRequestKind.options,
    description: "Availability scope, text when omitted; all scoped constraints remain visible.",
  }),
  queryParam({ name: "model", description: "Optional model for quota applicability." }),
];
