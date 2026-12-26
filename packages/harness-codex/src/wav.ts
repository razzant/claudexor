/** KSDATAFORMAT_SUBTYPE_PCM after its two-byte format tag (WAVE_FORMAT_EXTENSIBLE). */
const PCM_SUBTYPE_TAIL = Buffer.from([
  0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);
/** A writer that cannot seek (FFmpeg to a pipe) leaves the RIFF and data sizes unknown. */
const UNKNOWN_SIZE = 0xffff_ffff;
/**
 * The longest single recording Responses accepts; it refuses a longer one with
 * `audio_too_large` (openai/codex rust-v0.179.0, codex-rs/utils/audio/src/lib.rs
 * MAX_AUDIO_SECONDS and codex-rs/codex-api/src/error.rs). Measured as frames over
 * the recorded sample rate; nothing is resampled here.
 */
export const MAX_WAV_SECONDS = 20 * 60;

/** A complete 16-bit PCM WAV (see `pcm16WavFrames`) of at most MAX_WAV_SECONDS. */
export function isPcm16Wav(wav: Buffer): boolean {
  const audio = pcm16WavFrames(wav);
  return audio !== undefined && audio.frames <= MAX_WAV_SECONDS * audio.rate;
}

/**
 * Frames and sample rate of one complete RIFF/WAVE file of 16-bit integer PCM,
 * any channel count and sample rate: one `fmt ` chunk (plain PCM or
 * WAVE_FORMAT_EXTENSIBLE with the PCM subtype) before one nonempty `data` chunk
 * of whole frames. Other chunks, such as FFmpeg's `LIST`, may appear anywhere.
 * Every declared size must match the bytes present; only a streamed writer's
 * unknown sizes are exempt, and an unknown `data` size then runs to the end of
 * the file. Undefined for any other bytes.
 */
export function pcm16WavFrames(wav: Buffer): { frames: number; rate: number } | undefined {
  if (wav.length < 12 || wav.toString("latin1", 0, 4) !== "RIFF") return undefined;
  if (wav.toString("latin1", 8, 12) !== "WAVE") return undefined;
  const riff = wav.readUInt32LE(4);
  if (riff !== UNKNOWN_SIZE && riff !== wav.length - 8) return undefined;
  let align = 0;
  let rate = 0;
  let frames = 0;
  for (let at = 12; at < wav.length;) {
    if (wav.length - at < 8) return undefined;
    const id = wav.toString("latin1", at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    const body = at + 8;
    const streamed = id === "data" && size === UNKNOWN_SIZE;
    const end = streamed ? wav.length : body + size;
    if (end > wav.length) return undefined;
    if (id === "fmt ") {
      if (align !== 0 || frames !== 0) return undefined;
      align = pcm16Align(wav.subarray(body, end));
      if (align === 0) return undefined;
      rate = wav.readUInt32LE(body + 4);
    } else if (id === "data") {
      const bytes = end - body;
      if (align === 0 || frames !== 0 || bytes === 0 || bytes % align !== 0) return undefined;
      frames = bytes / align;
    }
    // A pad byte follows an odd-sized chunk; only the final chunk may omit it.
    at = end + (end % 2 === 1 && end < wav.length ? 1 : 0);
  }
  return frames === 0 ? undefined : { frames, rate };
}

/** Block alignment of a 16-bit PCM `fmt ` chunk, or 0 when it is anything else.
 * Past the 16-byte WAVEFORMAT, the extension size (cbSize) must cover the rest exactly. */
function pcm16Align(fmt: Buffer): number {
  if (fmt.length !== 16 && (fmt.length < 18 || fmt.length !== 18 + fmt.readUInt16LE(16))) return 0;
  const tag = fmt.readUInt16LE(0);
  const channels = fmt.readUInt16LE(2);
  const rate = fmt.readUInt32LE(4);
  const align = fmt.readUInt16LE(12);
  if (fmt.readUInt16LE(14) !== 16 || channels === 0 || rate === 0) return 0;
  if (align !== channels * 2 || fmt.readUInt32LE(8) !== rate * align) return 0;
  if (tag === 1) return align;
  const extensible =
    tag === 0xfffe &&
    fmt.length >= 40 &&
    fmt.readUInt16LE(18) === 16 &&
    fmt.readUInt16LE(24) === 1 &&
    fmt.subarray(26, 40).equals(PCM_SUBTYPE_TAIL);
  return extensible ? align : 0;
}
