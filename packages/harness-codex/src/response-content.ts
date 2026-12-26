import {
  AUDIO_FORMAT_MIME,
  CANONICAL_AUDIO_MIME_TYPES,
  ModelAudioInput,
  audioContainerMatches,
  type ModelInputClass,
  type ModelMessage,
} from "@claudexor/schema";
import { isPcm16Wav, MAX_WAV_SECONDS, pcm16WavFrames } from "./wav.js";

/**
 * Source-established wire (openai/codex@def35dcf1e9d26e96d542cbe87d9db15d088cb6b,
 * rust-v0.179.0): codex-rs/protocol/src/models.rs carries `input_audio` with an
 * inline `audio_url` both in message content and in function and custom tool
 * outputs; codex-rs/utils/audio/src/lib.rs sends an inline clip of any of the five
 * canonical types unchanged, never transcoded, and bounds it at
 * MAX_PROMPT_AUDIO_INPUT_BYTES (50 MiB decoded). The upstream client sets no clip
 * count, so `max_count` is this adapter's own bound. Responses' per-recording
 * duration limit is checked for WAV in wav.ts; compressed recordings and a
 * request's combined audio are measured and refused by Responses itself. The
 * declaration is enforced below from this same object.
 */
const AUDIO = Object.freeze({
  kind: "file",
  mime_types: [...CANONICAL_AUDIO_MIME_TYPES],
  max_bytes: 50 * 1024 * 1024,
  max_count: 128,
  transport: "base64_inline",
  roles: ["user", "tool"],
} satisfies ModelInputClass);

export const CODEX_INPUT_CLASSES: readonly ModelInputClass[] = Object.freeze([AUDIO]);

export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Characters of standard padded base64 for `bytes` decoded bytes. */
function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

/** Strict standard base64 of at most `maxBytes`. The length bound comes before any
 * decoding. Node's decoder skips whitespace and accepts URL-safe spelling and missing
 * padding; a byte-exact round trip refuses all of them and any nonzero unused bits. */
export function decodeStrictBase64(value: string, maxBytes: number): Buffer | null {
  if (!value.length || value.length > base64Length(maxBytes)) return null;
  const bytes = Buffer.from(value, "base64");
  return bytes.length <= maxBytes && bytes.toString("base64") === value ? bytes : null;
}

/** Matched native output replaces the assistant's canonical content. Check both
 * for request-only audio in item/part slots, never inside opaque arguments. */
export function replayHasInputAudio(message: ModelMessage, items: unknown[]): boolean {
  const audio = (value: unknown) => record(value)?.type === "input_audio";
  const parts = (value: unknown) => (Array.isArray(value) ? value.some(audio) : audio(value));
  return (
    parts(message.content) ||
    items.some((item) => {
      const row = record(item);
      return audio(row) || parts(row?.content) || parts(row?.output);
    })
  );
}

/** Why one content block cannot go: its place, a source reason in the Claude transport's
 * terms, and `modelInput`, the word callers use to ask again without that input. */
type InputRefusal = {
  messageIndex: number;
  partIndex: number;
  reason: string;
  modelInput: "encoding_invalid" | "limit_exceeded" | "role_unsupported" | "source_undeclared";
} & Record<string, string | number>;

/** One projection per request: the audio count covers all caller-supplied history. */
export function createContentProjection(
  Refusal: new (code: string, message: string, context?: Record<string, unknown>) => Error,
) {
  /** The request's own structure is at fault. */
  function invalid(message: string): never {
    throw new Refusal("invalid_request", message);
  }
  /** One input this source cannot take, refused before dispatch and never stripped here. */
  function unsupported(message: string, context: InputRefusal): never {
    throw new Refusal("unsupported_input", `${message} Nothing was sent.`, context);
  }
  let audioBlocks = 0;
  function audio(
    block: Record<string, unknown>,
    role: string,
    position: Pick<InputRefusal, "messageIndex" | "partIndex">,
  ) {
    const at = `messages[${position.messageIndex}].content[${position.partIndex}]`;
    if (!(AUDIO.roles as readonly string[]).includes(role))
      unsupported(`Audio at ${at} is supported only in user and tool messages.`, {
        ...position,
        reason: "audio_role",
        modelInput: "role_unsupported",
      });
    const parsed = ModelAudioInput.safeParse(block);
    if (!parsed.success)
      unsupported(
        `Audio at ${at} must be { type: "input_audio", input_audio: { format: "wav" | "mp3" | "m4a" | "webm" | "ogg", data } }.`,
        { ...position, reason: "audio_form", modelInput: "source_undeclared" },
      );
    if (++audioBlocks > AUDIO.max_count)
      unsupported(
        `Audio at ${at} is block ${audioBlocks}; Codex accepts at most ${AUDIO.max_count} audio blocks per request, history included.`,
        {
          ...position,
          reason: "too_many_audio",
          modelInput: "limit_exceeded",
          maxCount: AUDIO.max_count,
        },
      );
    const { format, data } = parsed.data.input_audio;
    const limit = AUDIO.max_bytes;
    if (data.length > base64Length(limit))
      unsupported(
        `Audio at ${at} has ${data.length} base64 characters; ${limit} decoded bytes allow at most ${base64Length(limit)}.`,
        { ...position, reason: "audio_too_large", modelInput: "limit_exceeded", maxBytes: limit },
      );
    const bytes = decodeStrictBase64(data, limit);
    if (!bytes)
      unsupported(
        `Audio at ${at} is not canonical standard base64 of at most ${limit} decoded bytes.`,
        { ...position, reason: "audio_encoding", modelInput: "encoding_invalid" },
      );
    if (format === "wav" && !isPcm16Wav(bytes)) {
      const recorded = pcm16WavFrames(bytes);
      if (recorded)
        unsupported(
          `Audio at ${at} lasts ${Math.ceil((recorded.frames * 1000) / recorded.rate) / 1000} seconds; Codex accepts at most ${MAX_WAV_SECONDS} seconds (${MAX_WAV_SECONDS / 60} minutes) per recording.`,
          { ...position, reason: "audio_too_long", modelInput: "limit_exceeded" },
        );
      unsupported(`Audio at ${at} is not a complete 16-bit PCM WAV.`, {
        ...position,
        reason: "audio_type",
        modelInput: "encoding_invalid",
        mimeType: AUDIO_FORMAT_MIME[format],
      });
    }
    if (!audioContainerMatches(format, bytes))
      unsupported(`Audio at ${at} does not begin with a valid ${format} container.`, {
        ...position,
        reason: "audio_type",
        modelInput: "encoding_invalid",
        mimeType: AUDIO_FORMAT_MIME[format],
      });
    return { type: "input_audio", audio_url: `data:${AUDIO_FORMAT_MIME[format]};base64,${data}` };
  }
  return function content({ content: value, role }: ModelMessage, index: number): unknown[] {
    if (value === null) return [];
    if (typeof value === "string")
      return [{ type: role === "assistant" ? "output_text" : "input_text", text: value }];
    return value.map((block, partIndex) => {
      const position = { messageIndex: index, partIndex };
      if (block.type === "text" || block.type === "input_text" || block.type === "output_text") {
        if (typeof block.text !== "string") invalid("Text content requires a string.");
        return { type: role === "assistant" ? "output_text" : "input_text", text: block.text };
      }
      if (block.type === "refusal") {
        if (role !== "assistant" || typeof block.refusal !== "string")
          invalid("A refusal must be an assistant content part with a string refusal.");
        return { type: "refusal", refusal: block.refusal };
      }
      if (block.type === "input_audio") return audio(block, role, position);
      if (block.type === "image_url" || block.type === "input_image") {
        if (role !== "user" && role !== "tool")
          unsupported("Images are supported in user messages and tool results.", {
            ...position,
            reason: "image_role",
            modelInput: "role_unsupported",
          });
        const image = record(block.image_url);
        const url = typeof block.image_url === "string" ? block.image_url : image?.url;
        const detail = image?.detail ?? block.detail;
        if (typeof url !== "string" || !url)
          unsupported("Image content requires an image URL or data URL.", {
            ...position,
            reason: "image_form",
            modelInput: "source_undeclared",
          });
        if (detail !== undefined && !["auto", "low", "high", "original"].includes(String(detail)))
          unsupported("Image detail is not supported.", {
            ...position,
            reason: "image_detail",
            modelInput: "source_undeclared",
          });
        return { type: "input_image", image_url: url, ...(detail !== undefined ? { detail } : {}) };
      }
      unsupported("This content block is not supported by the Codex model transport.", {
        ...position,
        reason: "content_type",
        modelInput: "source_undeclared",
        blockType: String(block.type),
      });
    });
  };
}
