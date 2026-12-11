export interface ChatResult {
  text: string;
  /** An explicit refusal carried in place of an ordinary completion. */
  refusal: string | null;
  diagnostic_text: string | null;
  finish_reason: string | null;
  provider_error: ParsedProviderError | null;
  /** Missing choice/message or no decodable text content. An explicit empty string is text. */
  unusable_choice: "no_choice" | "no_message" | "unreadable_content" | null;
  model: string | null;
  usage: { input_tokens?: number; output_tokens?: number; provider_cost?: number };
}

export interface ParsedProviderError {
  code: number;
  message: string;
  error_type: string | null;
  provider_code: string | null;
}

export interface ParsedModel {
  id: string;
  label: string | null;
  context_window: number | null;
  input_modalities: string[] | null;
  max_output_tokens: number | null;
}

/** A complete catalog, or why the answer is not one. */
export type ParsedModelsList =
  | { ok: true; models: ParsedModel[] }
  | { ok: false; cause: "malformed" | "incomplete"; detail: string };

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Parse an OpenAI-compatible `GET /v1/models` response: `{ data: [{ id, ... }] }`.
 * The answer is a complete catalog or a typed failure: a missing list, a row
 * without a string id, or a page that declares more rows than it carries never
 * becomes a smaller catalog (INV-104). OpenRouter answers the full list when
 * neither `offset` nor `limit` is sent, with `total_count` and `links.next`;
 * a present `total_count` must equal the rows carried, and a `links.next` page
 * means the answer is incomplete. A generic list without a count is complete
 * as listed. Only `id` is guaranteed by the OpenAI shape; richer OpenRouter
 * metadata (`name`, `context_length`, `architecture.input_modalities`,
 * `top_provider.max_completion_tokens`) is copied when well-formed and is
 * otherwise unknown (null), never "none".
 */
export function parseModelsList(json: any): ParsedModelsList {
  const data: unknown[] | null = Array.isArray(json?.data) ? json.data : null;
  if (!data) return { ok: false, cause: "malformed", detail: "the answer has no data array" };
  const declared = json?.total_count;
  if (declared !== undefined && !(Number.isInteger(declared) && declared >= 0))
    return { ok: false, cause: "malformed", detail: "total_count is not a non-negative integer" };
  const count: number | null = declared === undefined ? null : declared;
  const nextPage = typeof json?.links?.next === "string" && json.links.next.length > 0;
  if (nextPage || (count !== null && count > data.length))
    return {
      ok: false,
      cause: "incomplete",
      detail: `the answer is one page of a longer list (${data.length} rows of ${count ?? "more"})`,
    };
  if (count !== null && count < data.length)
    return {
      ok: false,
      cause: "malformed",
      detail: `the answer declares ${count} rows but carries ${data.length}`,
    };
  const out: ParsedModel[] = [];
  for (const [index, entry] of data.entries()) {
    const row = entry as Record<string, any> | null;
    const id = typeof row?.id === "string" && row.id.trim() ? row.id : null;
    if (!id) return { ok: false, cause: "malformed", detail: `row ${index} has no string id` };
    const modalities = row?.architecture?.input_modalities;
    out.push({
      id,
      label: typeof row?.name === "string" ? row.name : null,
      context_window: positiveInteger(row?.context_length ?? row?.context_window),
      input_modalities:
        Array.isArray(modalities) &&
        modalities.length > 0 &&
        modalities.every((item) => typeof item === "string" && item.trim().length > 0)
          ? [...modalities]
          : null,
      max_output_tokens: positiveInteger(row?.top_provider?.max_completion_tokens),
    });
  }
  return { ok: true, models: out };
}

function parseTokenCount(value: unknown): number | undefined {
  // Match the safe-integer range of HarnessEvent's usage counters.
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Keep native text parts in order. Non-text parts never become `[object Object]`. */
function completionText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts = content.flatMap((part: unknown) =>
    isObject(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
  );
  return parts.length ? parts.join("") : null;
}

function completionRefusal(
  message: unknown,
  text: string | null,
  finishReason: string | null,
): string | null {
  if (isObject(message)) {
    if (typeof message.refusal === "string" && message.refusal.trim()) return message.refusal;
    // Refusal parts answer only when no meaningful text does: whitespace around
    // them is no answer, while ordered text beside an auxiliary part still is.
    if (!text?.trim() && Array.isArray(message.content)) {
      const parts = message.content.flatMap((part: unknown) =>
        isObject(part) && part.type === "refusal" && typeof part.refusal === "string"
          ? [part.refusal]
          : [],
      );
      const refusal = parts.join("");
      if (refusal.trim()) return refusal;
    }
  }
  if (finishReason !== "content_filter") return null;
  return text?.trim() ? text : "The provider filtered the response.";
}

/** Parse an OpenAI-compatible response, preserving usage even on terminal errors. */
export function parseChatCompletion(json: any): ChatResult {
  const choice = Array.isArray(json?.choices) ? json.choices[0] : undefined;
  const text = completionText(choice?.message?.content);
  const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : null;
  const refusal = completionRefusal(choice?.message, text, finishReason);
  const unusable = refusal
    ? null
    : !isObject(choice)
      ? "no_choice"
      : !isObject(choice.message)
        ? "no_message"
        : text === null
          ? "unreadable_content"
          : null;
  const usage = json?.usage ?? {};
  const inputTokens = parseTokenCount(usage.prompt_tokens);
  const outputTokens = parseTokenCount(usage.completion_tokens);
  const providerCost =
    typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0
      ? usage.cost
      : undefined;
  return {
    text: text ?? "",
    refusal,
    diagnostic_text: text,
    finish_reason: finishReason,
    provider_error: parseProviderError(choice?.error) ?? parseProviderError(json?.error),
    unusable_choice: unusable,
    model: typeof json?.model === "string" ? json.model : null,
    usage: {
      ...(inputTokens === undefined ? {} : { input_tokens: inputTokens }),
      ...(outputTokens === undefined ? {} : { output_tokens: outputTokens }),
      ...(providerCost === undefined ? {} : { provider_cost: providerCost }),
    },
  };
}

function isObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Only a structured message is eligible for display, not an arbitrary response body. */
export function providerHttpMessage(body: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  const message = isObject(value.error) ? value.error.message : value.message;
  return typeof message === "string" && message.trim() ? message.trim() : null;
}

function parseProviderError(value: unknown): ParsedProviderError | null {
  if (!isObject(value)) return null;
  const error = value as Record<string, unknown>;
  if (typeof error["code"] !== "number" || !Number.isFinite(error["code"])) return null;
  if (typeof error["message"] !== "string") return null;

  const metadata =
    error["metadata"] && typeof error["metadata"] === "object" && !Array.isArray(error["metadata"])
      ? (error["metadata"] as Record<string, unknown>)
      : null;
  return {
    code: error["code"],
    message: error["message"],
    error_type: typeof metadata?.["error_type"] === "string" ? metadata["error_type"] : null,
    provider_code:
      typeof metadata?.["provider_code"] === "string" ? metadata["provider_code"] : null,
  };
}
