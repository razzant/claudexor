import { CONTINUITY_IDENTITY_MISMATCH_CODE, readVerifiedAttachmentBytes } from "@claudexor/core";
import type { HarnessEvent, HarnessRequestRefusal, HarnessRunSpec } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import {
  CLAUDE_CAPABILITY_PROFILE,
  CLAUDE_PDF_INPUT,
  CLAUDE_PDF_MINIMUM_VERSION,
  claudeDocumentVersionSupported,
} from "./capability-profile.js";
import { isSuccessResultFrame } from "./interactive.js";
import { FOREIGN_RESULT } from "./live-input.js";
import { announcesCompaction, counter, record, showsGeneration } from "./model-frames.js";

type Attachment = HarnessRunSpec["attachments"][number];
type Unavailable = Extract<HarnessRequestRefusal, { kind: "native_attachment_unavailable" }>;
type UnknownDelivery = Extract<HarnessRequestRefusal, { kind: "delivery_unknown" }>;
const SOURCE = "claude_stream_json";
const PDF_MIME = CLAUDE_PDF_INPUT.mime_types[0];

export type ClaudeAttachmentBlock =
  | { type: "image" | "document"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "text"; text: string };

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
  if (bytes > CLAUDE_PDF_INPUT.max_turn_bytes)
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

type PdfResult = {
  successful: boolean;
  /** The vendor finished this message's own turn, with or without a final text: a plan or a
   * report can leave through a tool, and exhausted structured-output retries are a conformance
   * failure of a finished turn (parse.ts). */
  finished: boolean;
  httpStatus?: number;
};

/** An HTTP answer that turned the request away before any model work, as the direct HTTP route
 * reads it (harness-raw-api, `httpFailure`): 408, 421 and 5xx prove nothing about the file. */
const refusedUnread = (status: unknown): boolean =>
  typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 421;

/** A result whose account counts input, new or cached: the provider took in what was sent. */
function countsInput(frame: Record<string, unknown>): boolean {
  const usage = record(frame.usage);
  return ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].some(
    (name) => (counter(usage?.[name]) ?? 0) > 0,
  );
}

/** A frame after which the model may have read the file: a sign of its work, as the direct model
 * call reads one, a compaction the CLI began, input a result counted, a tool's result, or a
 * request the CLI repeated after an answer that is no such refusal. */
function mayHaveRead(frame: Record<string, unknown>): boolean {
  if (frame.type === "stream_event" || showsGeneration(frame) || announcesCompaction(frame))
    return true;
  if (frame.type === "result") return countsInput(frame);
  if (frame.type === "user") {
    const content = record(frame.message)?.content;
    return Array.isArray(content) && content.some((part) => record(part)?.type === "tool_result");
  }
  return (
    frame.type === "system" && frame.subtype === "api_retry" && !refusedUnread(frame.error_status)
  );
}

function unsettledResult(event: HarnessEvent): HarnessEvent {
  const { final: _final, ...partial } = event;
  return { ...partial, type: "status", payload: { ...partial.payload, non_success_result: true } };
}

/** The resumed process opened another conversation with the PDF already on its stdin. This error
 * takes the place of `started`: the engine stops at it, and the refusal on it keeps the file from
 * going out again (compare harness-agy, `delivery`). */
function foreignConversation(event: HarnessEvent, expected: string): HarnessEvent {
  return {
    type: "error",
    session_id: event.session_id,
    ts: event.ts,
    error: `Claude resumed conversation ${String(event.payload?.["native_session_id"])} instead of the requested ${expected} after the PDF was submitted`,
    payload: { code: CONTINUITY_IDENTITY_MISMATCH_CODE },
    request_refusal: { kind: "delivery_unknown", source: SOURCE, reason: "unreadable_response" },
  };
}

/** Keep native finals in order, but do not let a later turn's answer certify
 * the PDF submission or let an unsettled process publish successful finals. */
async function* settleClaudePdfTurn(
  events: AsyncIterable<HarnessEvent>,
  sessionId: string,
  attempted: () => boolean,
  vendorResult: () => PdfResult | undefined,
  exposed: () => boolean,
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
      // The turn limit names its own cause, and the engine never replays a turn it ended (#299).
      typed ||= event.request_refusal !== undefined || Boolean(event.turn_limit);
    }
    if (event.type === "completed") {
      const result = vendorResult();
      const truncated = event.payload?.["output_drain"] === "truncated";
      const aborted = event.aborted || event.payload?.["aborted"] === true;
      const settled =
        result?.finished && event.payload?.["exit_code"] === 0 && !failed && !aborted && !truncated;
      // Output that was cut short or not understood may have held a sign of the model's work.
      const whole = !truncated && !event.payload?.["dropped_unparsed_lines"];
      const refused = refusedUnread(result?.httpStatus) && whole && !exposed();
      for (const final of finals) yield settled ? final : unsettledResult(final);
      if (!settled && !refused && attempted() && !typed) {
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
        `Claude PDF input requires Claude Code ${CLAUDE_PDF_MINIMUM_VERSION} or newer`,
      ),
    };

  let launched = false;
  let attempted = false;
  let exposed = false;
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
      if (typeof obj !== "object" || obj === null) return events;
      const frame = obj as Record<string, unknown>;
      const uuids =
        frame.type === "result" && Array.isArray(frame.user_message_uuids)
          ? frame.user_message_uuids.filter(
              (value): value is string => typeof value === "string" && !!value,
            )
          : [];
      const named = uuids.includes(promptUuid);
      // An earlier turn's result says nothing about this PDF. The live session marks it, except
      // one with no text or failure, which leaves its usage alone.
      const foreign =
        events?.some((ev) => ev.payload?.["code"] === FOREIGN_RESULT) ||
        (uuids.length > 0 && !named && !events?.some((ev) => ev.type !== "usage"));
      exposed ||= !foreign && mayHaveRead(frame);
      if (!events) return events;
      const resumed = spec.resume_session_id;
      if (attempted && resumed)
        events = events.map((event) => {
          const id = event.type === "started" ? event.payload?.["native_session_id"] : undefined;
          return id && id !== resumed ? foreignConversation(event, resumed) : event;
        });
      if (frame.type !== "result" || foreign) return events;
      const successful = isSuccessResultFrame(frame);
      if (named || (!result && !successful && uuids.length === 0)) {
        const status = frame.api_error_status;
        result = {
          successful,
          finished:
            named && (successful || frame.subtype === "error_max_structured_output_retries"),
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
        () => exposed,
      ),
  };
}
