import type { ModelCallResult, ModelUsage } from "@claudexor/schema";
import { claudeCostBasis } from "./processing.js";
import {
  claudeAssistantRefusalCategory,
  claudeModelRefusalCategory,
  isClaudeRefusalRetryFrame,
} from "./refusal-signals.js";

/**
 * The frames of one `claude -p --output-format stream-json` launch, read into
 * what a model result needs: each provider response in order, what stood
 * between two of them, and which reply text the stream proves. Pure; only
 * rateLimitReceipts keeps state, the receipt clock the capture feeds.
 *
 * Claude Code may send more than one request inside that launch: it retries
 * transport and API failures, asks the model to resume a reply cut
 * mid-stream and asks for a corrected structured reply. Only what the stream
 * discloses is counted (provider responses by message id, `system/api_retry`
 * frames, resume turns); `num_turns` is never read as a request count.
 */

/**
 * The turn Claude Code 2.1.353 adds after a reply was cut mid-stream: a user
 * frame marked `isSynthetic` between the cut response and the next one. That
 * response may continue the cut reply or answer again from the start, and the
 * stream looks the same either way, so the turn names a continuation request,
 * never a proven join. Other wording or placement is any other user turn.
 */
const RESUME_AFTER_CUT =
  "Your response above was cut off mid-stream. Resume directly from where it stops \u2014 no apology, no recap. If none of it survived, answer the request from the start.";

export type Generation = "not_started" | "started" | "unknown";
/** What the stream showed between two provider responses: a resume turn, a
 * retried request, a CLI refusal retry, or any other user turn (tool result, correction). */
type Marker = "resume" | "retry" | "refusal_retry" | "turn";

/** Structural refusal evidence observed anywhere in the stream before or at `result`. */
export interface RefusalEvidence {
  /** Number of CLI-injected `refusal_retry` user turns observed mid-launch. */
  retries: number;
  /** Vendor refusal category from `model_refusal_*` or `assistant.stop_details`, when present. */
  category: string | null;
  /** Observed `system/model_refusal_fallback` or `model_refusal_no_fallback` subtype. */
  systemSubtype: "model_refusal_fallback" | "model_refusal_no_fallback" | null;
  /** Whether any main-chain `assistant` frame (including `<synthetic>`) reported a refusal stop. */
  assistantRefused: boolean;
}

export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
export function counter(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
export function nonBlank(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** Anthropic's `input_tokens` excludes cache reads and writes; the shared
 * shape counts every input token, with cached and written ones as subsets.
 * A missing part leaves the total unknown, never a partial sum. */
export function claudeUsage(value: unknown): ModelUsage {
  const usage = record(value);
  const input = counter(usage?.input_tokens);
  const read = counter(usage?.cache_read_input_tokens);
  const written = counter(usage?.cache_creation_input_tokens);
  const known = input !== null && read !== null && written !== null;
  return {
    input_tokens: known ? input + read + written : null,
    output_tokens: counter(usage?.output_tokens),
    cached_input_tokens: read,
    cache_write_tokens: written,
    reasoning_tokens: counter(record(usage?.output_tokens_details)?.thinking_tokens),
  };
}

/** One provider response the stream disclosed (main chain, not CLI-synthetic). */
interface ProviderMessage {
  id: string | null;
  model: string | null;
  text: string;
  /** Its last text block alone. */
  lastText: string;
  /** The input context that response read, cache included; null when unreported. */
  input: number | null;
  /** Every frame of it repeated that same known input. */
  inputAgreed: boolean;
  /** No other assistant frame of the launch came before it, side chains and the
   * CLI's own turns included. */
  leads: boolean;
  /** What the stream showed between the previous response (or the launch) and this one. */
  before: Marker[];
}

export interface ParsedStream {
  inits: Record<string, unknown>[];
  /** Every `result` frame, in order: the last is the terminal one. */
  results: Record<string, unknown>[];
  /** Network code on the CLI's error notice immediately before the last result. */
  connectionCode: string | null;
  /** Lines that were not a JSON object: a frame the parse cannot account for. */
  unreadable: number;
  messages: ProviderMessage[];
  /** tool_use id -> tool name, for every tool call the model emitted. */
  toolUses: Map<string, string>;
  /** Names of tools whose call came back as a non-error result (it ran). */
  executedTools: string[];
  rateLimits: Record<string, unknown>[];
  /** When the capture received each of `rateLimits` (ms); null when unknown. */
  rateLimitTimes: (number | null)[];
  /** Error category of each `system/api_retry` frame. */
  apiRetries: string[];
  /** Resume turns the CLI sent after a cut reply. */
  resumes: number;
  /** Structural refusal evidence observed mid-launch or on any main-chain assistant frame. */
  refusal: RefusalEvidence | null;
  compaction: Record<string, unknown> | null;
  /** The CLI announced its own compaction, whatever became of it. */
  compacting: boolean;
  /** Some frame shows the model generating (showsGeneration). */
  generated: boolean;
}

/** The plain text of a user turn: a string or text blocks only. */
function userText(message: Record<string, unknown> | null): string | null {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  let text = "";
  for (const block of content.map(record)) {
    if (block?.type !== "text" || typeof block.text !== "string") return null;
    text += block.text;
  }
  return text;
}

/** The CLI asked the model to resume a reply that was cut. */
function resumesCutReply(frame: Record<string, unknown>): boolean {
  return (
    frame.type === "user" &&
    frame.isSynthetic === true &&
    userText(record(frame.message))?.trim() === RESUME_AFTER_CUT
  );
}

function ensureRefusal(parsed: ParsedStream): RefusalEvidence {
  return (parsed.refusal ??= {
    retries: 0,
    category: null,
    systemSubtype: null,
    assistantRefused: false,
  });
}

/** A frame that shows the model generating: a provider response (side chains
 * included, the CLI's own `<synthetic>` turn not), a resume turn (it follows a
 * cut reply), a compaction (the CLI's own summary request), a positive thinking
 * estimate (progress only, it never becomes a usage total) or an output token
 * any result reported. The model call and an agent's PDF turn share this rule. */
export function showsGeneration(frame: Record<string, unknown>): boolean {
  if (frame.type === "assistant") return record(frame.message)?.model !== "<synthetic>";
  if (frame.type === "result") {
    const usage = claudeUsage(frame.usage);
    return (usage.output_tokens ?? 0) > 0 || (usage.reasoning_tokens ?? 0) > 0;
  }
  if (frame.type !== "system") return resumesCutReply(frame);
  return (
    frame.subtype === "compact_boundary" ||
    (frame.subtype === "thinking_tokens" &&
      ((counter(frame.estimated_tokens) ?? 0) > 0 ||
        (counter(frame.estimated_tokens_delta) ?? 0) > 0))
  );
}

/** The CLI announced its own compaction, a summary request, whatever became of it. */
export const announcesCompaction = (frame: Record<string, unknown>): boolean =>
  frame.type === "system" &&
  frame.subtype === "status" &&
  (frame.status === "compacting" || nonBlank(frame.compact_result) !== null);

const anyAboveZero = (counts: unknown, names: readonly string[]): boolean =>
  names.some((name) => (counter(record(counts)?.[name]) ?? 0) > 0);

/** A result whose usage counts input, new or cached, the writes of either lifetime included:
 * the provider took in what was sent. One positive count shows it, though a missing one leaves
 * the total (claudeUsage) unknown. The model call and an agent's PDF turn share this rule. */
export function countsInput(frame: Record<string, unknown>): boolean {
  const usage = record(frame.usage);
  return (
    anyAboveZero(usage, [
      "input_tokens",
      "cache_read_input_tokens",
      "cache_creation_input_tokens",
    ]) ||
    anyAboveZero(usage?.cache_creation, ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"])
  );
}

/** What a `modelUsage` row counts. Its limits, prices and names are no sign of work. */
const MODEL_TOKENS = [
  "inputTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
  "cacheCreationEphemeral5mInputTokens",
  "cacheCreationEphemeral1hInputTokens",
  "outputTokens",
  "thinkingTokens",
];

/** A result whose `modelUsage` counts a token of any model. These are the session's totals:
 * Claude Code repeats earlier turns in them beside a turn refused at once, also in a process
 * that only resumed the session (seen on 2.1.355, 2.1.357 and 2.1.358). They are the launch's
 * own only for a raw step, which starts a session; a PDF turn reads `countsInput` alone. */
const countsModelTokens = (frame: Record<string, unknown>): boolean =>
  Object.values(record(frame.modelUsage) ?? {}).some((row) => anyAboveZero(row, MODEL_TOKENS));

/** Only the CLI's own notice for this session and single user turn can
 * qualify a connection failure. Never copy arbitrary diagnostic strings. */
function connectionCode(
  notice: Record<string, unknown> | null,
  result: Record<string, unknown>,
): string | null {
  if (
    result.api_error !== "connection_failed" ||
    result.parent_tool_use_id != null ||
    result.api_error_code != null ||
    notice?.api_error !== result.api_error ||
    notice.api_error_status != null ||
    notice.api_error_code != null
  )
    return null;
  const user = nonBlank(result.user_message_uuid);
  const namesUser = (ids: unknown) => Array.isArray(ids) && ids.length === 1 && ids[0] === user;
  if (
    !nonBlank(result.session_id) ||
    notice.session_id !== result.session_id ||
    !user ||
    (notice.user_message_uuid !== undefined && notice.user_message_uuid !== user) ||
    !namesUser(notice.user_message_uuids) ||
    !namesUser(result.user_message_uuids)
  )
    return null;
  const params = record(notice.api_error_params);
  if (params?.connection !== "network") return null;
  const code = params.connection_code;
  const repeated = record(result.api_error_params);
  if (
    result.api_error_params != null &&
    (repeated?.connection !== "network" || repeated.connection_code !== code)
  )
    return null;
  return code === "ECONNRESET" || code === "ENOTFOUND" || code === "ECONNREFUSED" ? code : null;
}

/** A frame line must be valid UTF-8; a byte order mark stays and is not JSON. */
const FRAME_TEXT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The frames of the exact stdout bytes. Only LF ends a frame (a JSON string
 * may hold U+2028/U+2029 or a CR); an unterminated tail or a line that is not
 * UTF-8 is unreadable, whatever it holds. `receivedAt` dates a rate-limit
 * frame by the offset of its LF (rateLimitReceipts). */
export function parseStream(
  stdout: Buffer,
  receivedAt: readonly ChunkReceipt[] = [],
): ParsedStream {
  const parsed: ParsedStream = {
    inits: [],
    results: [],
    connectionCode: null,
    unreadable: 0,
    messages: [],
    toolUses: new Map(),
    executedTools: [],
    rateLimits: [],
    rateLimitTimes: [],
    apiRetries: [],
    resumes: 0,
    refusal: null,
    compaction: null,
    compacting: false,
    generated: false,
  };
  let gap: Marker[] = [];
  let open: ProviderMessage | null = null;
  let receipt = 0;
  let answering = false;
  let pendingNotice: Record<string, unknown> | null = null;
  for (let start = 0; start < stdout.length;) {
    const end = stdout.indexOf(0x0a, start);
    const terminated = end >= 0;
    const bytes = stdout.subarray(start, terminated ? end : stdout.length);
    start = terminated ? end + 1 : stdout.length;
    let line: string | null;
    try {
      line = FRAME_TEXT.decode(bytes);
    } catch {
      line = null;
    }
    if (line !== null && !line.trim()) continue;
    let frame: Record<string, unknown> | null = null;
    try {
      frame = line !== null && terminated ? record(JSON.parse(line)) : null;
    } catch {
      frame = null;
    }
    const preceding = pendingNotice;
    pendingNotice = null;
    if (!frame) {
      parsed.unreadable += 1;
      continue;
    }
    parsed.generated ||= showsGeneration(frame);
    if (frame.type === "system") {
      if (frame.subtype === "init") parsed.inits.push(frame);
      else if (frame.subtype === "api_retry") {
        parsed.apiRetries.push(String(frame.error ?? "unknown"));
        gap.push("retry");
      } else if (frame.subtype === "compact_boundary")
        parsed.compaction = record(frame.compact_metadata) ?? {};
      else if (announcesCompaction(frame)) parsed.compacting = true;
      else {
        const sysRefusal = claudeModelRefusalCategory(frame);
        if (sysRefusal.matched) {
          const refusal = ensureRefusal(parsed);
          refusal.systemSubtype = frame.subtype as
            "model_refusal_no_fallback" | "model_refusal_fallback";
          refusal.category ??= sysRefusal.category;
        }
      }
    } else if (frame.type === "result") {
      parsed.results.push(frame);
      parsed.connectionCode = connectionCode(preceding, frame);
    } else if (frame.type === "rate_limit_event") {
      const info = record(frame.rate_limit_info);
      if (info) {
        parsed.rateLimits.push(info);
        while (receipt < receivedAt.length && receivedAt[receipt]!.lastLF < end) receipt++;
        parsed.rateLimitTimes.push(receivedAt[receipt]?.at ?? null);
      }
    } else if (frame.type === "assistant") {
      const message = record(frame.message);
      const content = Array.isArray(message?.content) ? message.content.map(record) : [];
      for (const block of content)
        if (block?.type === "tool_use" && typeof block.id === "string")
          parsed.toolUses.set(block.id, String(block.name ?? ""));
      const model = nonBlank(message?.model);
      const leads = !answering;
      answering = true;
      // Read refusal stop evidence even on `<synthetic>` CLI refusal frames,
      // while keeping `<synthetic>` out of `messages` and model attribution.
      const info = claudeAssistantRefusalCategory(frame);
      if (info.matched) {
        const refusal = ensureRefusal(parsed);
        refusal.assistantRefused = true;
        refusal.category ??= info.category;
      }
      // The CLI's own error turn, never a provider response.
      if (model === "<synthetic>") {
        if (
          frame.parent_tool_use_id === null &&
          frame.is_api_error_message === true &&
          (message?.role === undefined || message.role === "assistant")
        )
          pendingNotice = frame;
        continue;
      }
      if (frame.parent_tool_use_id) continue;
      // A response's blocks arrive as consecutive frames under its id; the
      // same id after a retry or another turn is a new attempt, and a frame
      // with no id proves no continuity: each is a response of its own.
      const id = nonBlank(message?.id);
      const input = claudeUsage(message?.usage).input_tokens;
      if (!open || gap.length > 0 || id === null || open.id !== id) {
        open = {
          id,
          model,
          text: "",
          lastText: "",
          input,
          inputAgreed: input !== null,
          leads,
          before: gap,
        };
        parsed.messages.push(open);
        gap = [];
      } else if (input !== open.input) open.inputAgreed = false;
      for (const block of content)
        if (block?.type === "text" && typeof block.text === "string") {
          open.text += block.text;
          open.lastText = block.text;
        }
    } else if (frame.type === "user") {
      const message = record(frame.message);
      const refusalRetry = isClaudeRefusalRetryFrame(frame);
      if (refusalRetry) {
        ensureRefusal(parsed).retries += 1;
        gap.push("refusal_retry");
      } else if (resumesCutReply(frame)) {
        parsed.resumes += 1;
        gap.push("resume");
        continue;
      }
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        const entry = record(block);
        if (entry?.type !== "tool_result" || entry.is_error === true) continue;
        const id = typeof entry.tool_use_id === "string" ? entry.tool_use_id : "";
        parsed.executedTools.push(parsed.toolUses.get(id) ?? "(unknown tool)");
      }
      if (!refusalRetry) gap.push("turn");
    }
  }
  return parsed;
}

export interface ChunkReceipt {
  lastLF: number;
  at: number;
}

/**
 * One timestamp per chunk with complete lines, coalescing equal times. Only
 * parseStream decides which lines are windows, in one forward pass. No JSON
 * key-order assumption or second copy of the output; the capture bounds it.
 */
export function rateLimitReceipts(now: () => number) {
  const times: ChunkReceipt[] = [];
  let read = 0;
  const write = (chunk: Buffer): void => {
    const lf = chunk.lastIndexOf(0x0a);
    if (lf >= 0) {
      const at = now();
      const last = times.at(-1);
      if (last?.at === at) last.lastLF = read + lf;
      else times.push({ lastLF: read + lf, at });
    }
    read += chunk.length;
  };
  return { write, times };
}

/** Started once any frame shows it (a later result never takes it back).
 * Without one, a retry, an unreadable line, a compaction the CLI announced or
 * tokens a result counts may still hide a generation: a summary request that broke
 * off leaves no count, and a count may be all that is left of a reply that broke
 * off while thinking. Only a clean, fully read first request that was refused did
 * not start one. */
export function generationOf(stream: ParsedStream): Generation {
  if (stream.generated) return "started";
  return stream.apiRetries.length > 0 ||
    stream.unreadable > 0 ||
    stream.refusal !== null ||
    stream.compacting ||
    stream.results.some((frame) => countsInput(frame) || countsModelTokens(frame))
    ? "unknown"
    : "not_started";
}

/** Several results that report different usage, totals or price bases (the one
 * rule cost reads, claudeCostBasis): none of them is the launch's own account,
 * so its usage and cost stay unknown and no result's basis is claimed. */
export function resultsDisagree(stream: ParsedStream): boolean {
  const reported = stream.results.map((frame) =>
    JSON.stringify([
      claudeUsage(frame.usage),
      frame.total_cost_usd ?? null,
      claudeCostBasis(frame).kind,
    ]),
  );
  return new Set(reported).size > 1;
}

/** A failure before any generation failed; after output it is incomplete;
 * otherwise nobody knows whether the provider generated. */
export function failedOutcome(generation: Generation): ModelCallResult["outcome"] {
  if (generation === "not_started") return "failed";
  return generation === "started" ? "incomplete" : "unknown";
}

interface VisibleRequests {
  providerResponses: number;
  apiRetries: number;
  continuationRequests: number;
  refusalRetries?: number;
  lastInputTokens: number | null;
}

/** What the stream disclosed beyond one request, for cost and failures. The
 * last response's input is the context. */
export function visibleRequests(stream: ParsedStream): VisibleRequests | null {
  const refusalRetries = stream.refusal?.retries ?? 0;
  return stream.messages.length > 1 ||
    stream.apiRetries.length > 0 ||
    stream.resumes > 0 ||
    refusalRetries > 0
    ? {
        providerResponses: stream.messages.length,
        apiRetries: stream.apiRetries.length,
        continuationRequests: stream.resumes,
        ...(refusalRetries > 0 ? { refusalRetries } : {}),
        lastInputTokens: stream.messages.at(-1)?.input ?? null,
      }
    : null;
}

/** A key, helper or token the launch announced instead of the managed login;
 * a claude.ai subscription session reports `none`. */
export function foreignKeySource(stream: ParsedStream): string | null {
  for (const init of stream.inits) {
    const source = init.apiKeySource;
    if (typeof source === "string" && source !== "none") return source;
  }
  return null;
}

/**
 * The one text reply the stream proves: the text of one provider response,
 * the last attempt when the CLI retried the request (`system/api_retry`
 * starts it over, so the attempt it replaced is dropped). Responses are never
 * joined. After a resume turn the next response may continue the cut reply or
 * start over, and nothing in the stream tells which; a new message id with
 * nothing between, or any other user turn, tells even less. The `result` must
 * equal the response's whole text or its last text block; an end of the text
 * is not proof, and an empty one vouches only for an empty reply.
 */
export function textReply(
  stream: ParsedStream,
  result: string,
): { text: string } | { reason: string } {
  const reply = stream.messages.at(-1);
  if (!reply) return { reason: "no_provider_response" };
  for (const [index, message] of stream.messages.entries()) {
    const retried =
      (index === 0 || message.before.length > 0) &&
      message.before.every((marker) => marker === "retry");
    if (!retried)
      return {
        reason: message.before.includes("resume") ? "resumed_reply" : "unproven_continuation",
      };
  }
  return result === reply.text || (result !== "" && result === reply.lastText)
    ? { text: reply.text }
    : { reason: "result_mismatch" };
}
