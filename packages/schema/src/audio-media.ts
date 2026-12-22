import { z } from "zod/v3";

/**
 * Recorded audio a native transport carries unchanged, never transcoded, and the
 * canonical media type of each format. Source-established (openai/codex
 * rust-v0.179.0): codex-rs/user-input/src/local_media.rs `audio_mime_for_path`
 * names the five formats, and codex-rs/utils/audio/src/lib.rs
 * `canonical_audio_mime` accepts exactly the spellings in `AUDIO_MIME_FORMATS`
 * and rewrites each data URL to its canonical type. A lane declares which of
 * them it forwards; this module only names and recognizes them.
 */
export const AudioFormat = z.enum(["wav", "mp3", "m4a", "webm", "ogg"]);
export type AudioFormat = z.infer<typeof AudioFormat>;

export const AUDIO_FORMAT_MIME: Readonly<Record<AudioFormat, string>> = Object.freeze({
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  webm: "audio/webm",
  ogg: "audio/ogg",
});

const AUDIO_MIME_FORMATS: ReadonlyMap<string, AudioFormat> = new Map([
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/wave", "wav"],
  ["audio/vnd.wave", "wav"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/mp4", "m4a"],
  ["audio/m4a", "m4a"],
  ["audio/x-m4a", "m4a"],
  ["audio/webm", "webm"],
  ["audio/ogg", "ogg"],
]);

/** Every accepted spelling in lower case, each canonical type before its aliases. */
export const AUDIO_MIME_TYPES: readonly string[] = Object.freeze([...AUDIO_MIME_FORMATS.keys()]);

/** The five canonical types, in `AudioFormat` order. */
export const CANONICAL_AUDIO_MIME_TYPES: readonly string[] = Object.freeze(
  AudioFormat.options.map((format) => AUDIO_FORMAT_MIME[format]),
);

/** The format a bare media type names, compared case-insensitively; null otherwise.
 * Parameters such as `;codecs=opus` are not part of a declared attachment type. */
export function audioFormatOfMime(mime: string): AudioFormat | null {
  return AUDIO_MIME_FORMATS.get(mime.toLowerCase()) ?? null;
}

function ascii(bytes: Uint8Array, at: number, text: string): boolean {
  if (bytes.length < at + text.length) return false;
  for (let index = 0; index < text.length; index++)
    if (bytes[at + index] !== text.charCodeAt(index)) return false;
  return true;
}

/** An ID3v2 tag header: version and revision below 0xFF, syncsafe size bytes. */
function id3v2(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 10 &&
    ascii(bytes, 0, "ID3") &&
    bytes[3]! < 0xff &&
    bytes[4]! < 0xff &&
    [6, 7, 8, 9].every((at) => bytes[at]! < 0x80)
  );
}

/** An MPEG audio frame header: 11 sync bits, no reserved version, layer (ADTS AAC
 * uses layer 0), bitrate index or sample-rate index. */
function mpegAudioFrame(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || (bytes[1]! & 0xe0) !== 0xe0) return false;
  const version = (bytes[1]! >> 3) & 3;
  const layer = (bytes[1]! >> 1) & 3;
  return version !== 1 && layer !== 0 && bytes[2]! >> 4 !== 15 && ((bytes[2]! >> 2) & 3) !== 3;
}

/** Top-level ISO base media (MP4/QuickTime) boxes a file can begin with. */
const ISO_LEADING_BOXES = new Set(["ftyp", "styp", "moov", "mdat", "free", "skip", "wide"]);

function isoMediaBox(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  const size = bytes[0]! * 0x1000000 + bytes[1]! * 0x10000 + bytes[2]! * 0x100 + bytes[3]!;
  const type = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!);
  return (size === 0 || size === 1 || size >= 8) && ISO_LEADING_BOXES.has(type);
}

const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3];

/**
 * Whether `bytes` begin with the container `format` names: RIFF/WAVE, an ID3v2
 * tag or MPEG audio frame, an ISO base media box, an Ogg page, or an EBML
 * (WebM/Matroska) header. Only signatures are read; no stream is decoded, so a
 * match says nothing about its codec, duration or whether a provider accepts it.
 */
export function audioContainerMatches(format: AudioFormat, bytes: Uint8Array): boolean {
  switch (format) {
    case "wav":
      return ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WAVE");
    case "mp3":
      return id3v2(bytes) || mpegAudioFrame(bytes);
    case "m4a":
      return isoMediaBox(bytes);
    case "ogg":
      return ascii(bytes, 0, "OggS") && bytes[4] === 0;
    case "webm":
      return EBML_MAGIC.every((value, at) => bytes[at] === value);
  }
}
