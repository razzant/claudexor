import { readVerifiedAttachmentBytes } from "@claudexor/core";
import type { HarnessEvent, HarnessRequestRefusal, HarnessRunSpec } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import { CLAUDE_CAPABILITY_PROFILE, CLAUDE_PDF_INPUT } from "./capability-profile.js";
import { isSuccessResultFrame } from "./interactive.js";
import { FOREIGN_RESULT } from "./live-input.js";

type Attachment = HarnessRunSpec["attachments"][number];
type Unavailable = Extract<HarnessRequestRefusal, { kind: "native_attachment_unavailable" }>;
type UnknownDelivery = Extract<HarnessRequestRefusal, { kind: "delivery_unknown" }>;
const SOURCE = "claude_stream_json";
const PDF_MIME = CLAUDE_PDF_INPUT.mime_types[0];

export type ClaudeAttachmentBlock =
  | { type: "image" | "document"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "text"; text: string };

function claudeDocumentVersionSupported(version: string | null): boolean {
  // Oldest build on which the adapter's exact native document path was verified.
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(version ?? "");
  if (!parts) return false;
  const major = Number(parts[1]);
  const minor = Number(parts[2]);
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && Number(parts[3]) >= 353)));
}

export function claudeAttachmentInputs(version: string | null) {
  const classes = CLAUDE_CAPABILITY_PROFILE.attachment_inputs;
  return claudeDocumentVersionSupported(version)
    ? classes
    : classes.filter((input) => !input.mime_types.includes(PDF_MIME));
}

function claudeAttachmentRefusal(
  session_id: string,
  reason: Unavailable["reason"],
  error: string,
): HarnessEvent {
  return {
    type: "error",
    session_id,
    ts: nowIso(),
    error,
    request_refusal: { kind: "native_attachment_unavailable", source: SOURCE, reason },
  };
}

/** Bind finalized bytes once. A PDF is never decoded to UTF-8 or a path hint. */
function claudeAttachmentBlocks(attachments: Attachment[]): ClaudeAttachmentBlock[] {
  return attachments.map((attachment) => {
    const bytes = readVerifiedAttachmentBytes(attachment);
    if (attachment.kind === "image" || attachment.mime === PDF_MIME)
      return {
        type: attachment.kind === "image" ? "image" : "document",
        source: { type: "base64", media_type: attachment.mime, data: bytes.toString("base64") },
      };
    return {
      type: "text",
      text: `Attached file ${attachment.name || attachment.resource_id} (${attachment.mime}, ${attachment.sha256}):\n${bytes.toString("utf8")}`,
    };
  });
}

function prepareClaudePdfAttachments(
  spec: HarnessRunSpec,
  attachments: Attachment[],
): { blocks: ClaudeAttachmentBlock[] } | { refusal: HarnessEvent } {
  const classes = CLAUDE_CAPABILITY_PROFILE.attachment_inputs;
  const counts = new Map<(typeof classes)[number], number>();
  let bytes = 0;
  for (const { kind, mime, size_bytes } of attachments) {
    const input = classes.find((entry) => entry.kind === kind && entry.mime_types.includes(mime));
    const count = input ? (counts.get(input) ?? 0) + 1 : 0;
    if (!input || size_bytes > input.max_bytes || count > input.max_count)
      return {
        refusal: claudeAttachmentRefusal(
          spec.session_id,
          "invalid_input",
          `Claude attachment class for ${mime} is unsupported or exceeds its size/count limit`,
        ),
      };
    counts.set(input, count);
    bytes += size_bytes;
  }
  if (bytes > CLAUDE_PDF_INPUT.max_bytes)
    return {
      refusal: claudeAttachmentRefusal(
        spec.session_id,
        "invalid_input",
        "Claude attachments in a PDF turn must fit in 20 MiB total",
      ),
    };
  try {
    return { blocks: claudeAttachmentBlocks(attachments) };
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return {
      refusal: claudeAttachmentRefusal(
        spec.session_id,
        "integrity",
        "Claude attachment bytes could not be read and verified",
      ),
    };
  }
}

type PdfResult = { successful: boolean; initialFinal: boolean; httpStatus?: number };

function unsettledResult(event: HarnessEvent): HarnessEvent {
  const { final: _final, ...partial } = event;
  return { ...partial, type: "status", payload: { ...partial.payload, non_success_result: true } };
}

/** Keep native finals in order, but do not let a later turn's answer certify
 * the PDF submission or let an unsettled process publish successful finals. */
async function* settleClaudePdfTurn(
  events: AsyncIterable<HarnessEvent>,
  sessionId: string,
  attempted: () => boolean,
  vendorResult: () => PdfResult | undefined,
): AsyncGenerator<HarnessEvent> {
  const finals: HarnessEvent[] = [];
  let failed = false;
  let typed = false;
  for await (const event of events) {
    if (event.type === "message" && event.final) {
      finals.push(event);
      continue;
    }
    if (event.type === "error") {
      failed = true;
      typed ||= event.request_refusal !== undefined;
    }
    if (event.type === "completed") {
      const result = vendorResult();
      const aborted = event.aborted || event.payload?.["aborted"] === true;
      const settled =
        result?.initialFinal &&
        event.payload?.["exit_code"] === 0 &&
        !failed &&
        !aborted &&
        event.payload?.["output_drain"] !== "truncated";
      for (const final of finals) yield settled ? final : unsettledResult(final);
      if (!settled && attempted() && !typed) {
        const reason: UnknownDelivery["reason"] = aborted
          ? "aborted"
          : result?.httpStatus !== undefined
            ? "http_status"
            : result && !result.successful
              ? "provider_error"
              : "unreadable_response";
        yield {
          type: "error",
          session_id: sessionId,
          ts: nowIso(),
          error:
            "Claude did not return a verified result for the submitted PDF turn; its delivery is uncertain",
          request_refusal: {
            kind: "delivery_unknown",
            source: SOURCE,
            reason,
            ...(reason === "http_status" ? { http_status: result?.httpStatus } : {}),
          },
        };
      }
    }
    yield event;
  }
}

export async function prepareClaudeAttachmentTransport(
  spec: HarnessRunSpec,
  detectVersion: () => Promise<string | null>,
) {
  const attachments = spec.attachments ?? [];
  if (!attachments.some(({ mime }) => mime === PDF_MIME))
    return {
      blocks: claudeAttachmentBlocks(attachments),
      correlate: false,
      launchHook: (hook?: () => void) => hook,
      markAttempt: () => {},
      observe: (_obj: unknown, events: HarnessEvent[] | null) => events,
      settle: (events: AsyncIterable<HarnessEvent>) => events,
    };

  const prepared = prepareClaudePdfAttachments(spec, attachments);
  if ("refusal" in prepared) return prepared;
  if (!claudeDocumentVersionSupported(await detectVersion()))
    return {
      refusal: claudeAttachmentRefusal(
        spec.session_id,
        "version",
        "Claude PDF input requires Claude Code 2.1.353 or newer",
      ),
    };

  let launched = false;
  let attempted = false;
  let result: PdfResult | undefined;
  return {
    ...prepared,
    correlate: true,
    launchHook: (hook?: () => void) => () => {
      launched = true;
      hook?.();
    },
    markAttempt: () => {
      attempted ||= launched;
    },
    observe(obj: unknown, events: HarnessEvent[] | null, promptUuid: string) {
      if (typeof obj !== "object" || obj === null || !events) return events;
      const frame = obj as Record<string, unknown>;
      if (frame.type !== "result" || events.some((ev) => ev.payload?.["code"] === FOREIGN_RESULT))
        return events;
      const successful = isSuccessResultFrame(frame);
      const uuids = Array.isArray(frame.user_message_uuids)
        ? frame.user_message_uuids.filter(
            (value): value is string => typeof value === "string" && !!value,
          )
        : [];
      if (uuids.includes(promptUuid) || (!result && !successful && uuids.length === 0)) {
        const status = frame.api_error_status;
        result = {
          successful,
          initialFinal: successful && events.some((ev) => ev.type === "message" && ev.final),
          ...(!successful &&
          typeof status === "number" &&
          Number.isInteger(status) &&
          status >= 400 &&
          status <= 599
            ? { httpStatus: status }
            : {}),
        };
      }
      return events.map((event) =>
        event.type !== "message" || !event.final
          ? event
          : uuids.length === 0
            ? unsettledResult(event)
            : { ...event, payload: { ...event.payload, user_message_uuids: uuids } },
      );
    },
    settle: (events: AsyncIterable<HarnessEvent>) =>
      settleClaudePdfTurn(
        events,
        spec.session_id,
        () => attempted,
        () => result,
      ),
  };
}
