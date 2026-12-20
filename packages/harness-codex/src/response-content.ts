import { ModelAudioInput, type AudioInputCapability, type ModelMessage } from "@claudexor/schema";

// Adapter limits for one caller-prepared soundtrack, not provider limits.
export const CODEX_AUDIO_INPUT = Object.freeze({
  format: "wav",
  encoding: "pcm_s16le",
  sampleRateHz: 16_000,
  channels: 1,
  maxSeconds: 600,
  maxBlocks: 1,
} satisfies AudioInputCapability);

export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Only canonical PCM WAV: one 16-byte fmt chunk, then one nonempty data chunk.
 * Bound allocation before decoding. Node's base64 decoder also accepts whitespace,
 * URL-safe spelling and missing padding, so require a byte-exact round trip. */
function canonicalWav(data: string): boolean {
  const { sampleRateHz, channels, maxSeconds } = CODEX_AUDIO_INPUT;
  const align = channels * 2;
  const rate = sampleRateHz * align;
  const maxBytes = 44 + rate * maxSeconds;
  if (data.length > 4 * Math.ceil(maxBytes / 3)) return false;
  const wav = Buffer.from(data, "base64");
  return (
    wav.length > 44 &&
    wav.length <= maxBytes &&
    (wav.length - 44) % align === 0 &&
    wav.toString("latin1", 0, 4) === "RIFF" &&
    wav.readUInt32LE(4) === wav.length - 8 &&
    wav.toString("latin1", 8, 16) === "WAVEfmt " &&
    wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 &&
    wav.readUInt16LE(22) === channels &&
    wav.readUInt32LE(24) === sampleRateHz &&
    wav.readUInt32LE(28) === rate &&
    wav.readUInt16LE(32) === align &&
    wav.readUInt16LE(34) === 16 &&
    wav.toString("latin1", 36, 40) === "data" &&
    wav.readUInt32LE(40) === wav.length - 44 &&
    wav.toString("base64") === data
  );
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

/** One projection per request, including all caller-supplied message history. */
export function createContentProjection(invalid: (message: string) => never) {
  let audioBlocks = 0;
  return function content(value: ModelMessage["content"], role: string): unknown[] {
    if (value === null) return [];
    if (typeof value === "string")
      return [{ type: role === "assistant" ? "output_text" : "input_text", text: value }];
    return value.map((block) => {
      if (block.type === "text" || block.type === "input_text" || block.type === "output_text") {
        if (typeof block.text !== "string") invalid("Text content requires a string.");
        return { type: role === "assistant" ? "output_text" : "input_text", text: block.text };
      }
      if (block.type === "refusal") {
        if (role !== "assistant" || typeof block.refusal !== "string")
          invalid("A refusal must be an assistant content part with a string refusal.");
        return { type: "refusal", refusal: block.refusal };
      }
      if (block.type === "input_audio") {
        if (role !== "user") invalid("Audio is supported only in user messages.");
        if (++audioBlocks > CODEX_AUDIO_INPUT.maxBlocks)
          invalid("Codex accepts only one audio block per request.");
        const audio = ModelAudioInput.safeParse(block);
        if (!audio.success || !canonicalWav(audio.data.input_audio.data))
          invalid(
            "Audio requires a canonical base64 mono 16 kHz PCM16 WAV of at most 600 seconds.",
          );
        return {
          type: "input_audio",
          audio_url: "data:audio/wav;base64," + audio.data.input_audio.data,
        };
      }
      if (block.type === "image_url" || block.type === "input_image") {
        if (role !== "user" && role !== "tool")
          invalid("Images are supported in user messages and tool results.");
        const image = record(block.image_url);
        const url = typeof block.image_url === "string" ? block.image_url : image?.url;
        const detail = image?.detail ?? block.detail;
        if (typeof url !== "string" || !url)
          invalid("Image content requires an image URL or data URL.");
        if (detail !== undefined && !["auto", "low", "high", "original"].includes(String(detail))) {
          invalid("Image detail is not supported.");
        }
        return { type: "input_image", image_url: url, ...(detail !== undefined ? { detail } : {}) };
      }
      invalid("This content block is not supported by the Codex model transport.");
    });
  };
}
