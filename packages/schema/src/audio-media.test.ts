import { describe, expect, it } from "vitest";
import {
  AUDIO_FORMAT_MIME,
  AUDIO_MIME_TYPES,
  AudioFormat,
  CANONICAL_AUDIO_MIME_TYPES,
  audioContainerMatches,
  audioFormatOfMime,
} from "./audio-media.js";
import { ModelAudioInput } from "./model-operation.js";

const bytes = (...parts: Array<string | number[]>) =>
  Buffer.concat(
    parts.map((part) =>
      typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part),
    ),
  );

const EBML = [0x1a, 0x45, 0xdf, 0xa3];

describe("audio media contract", () => {
  it("names five formats, one canonical type each, and every spelling Codex canonicalizes", () => {
    expect(AudioFormat.options).toEqual(["wav", "mp3", "m4a", "webm", "ogg"]);
    expect(CANONICAL_AUDIO_MIME_TYPES).toEqual([
      "audio/wav",
      "audio/mpeg",
      "audio/mp4",
      "audio/webm",
      "audio/ogg",
    ]);
    expect(
      Object.fromEntries(
        AUDIO_MIME_TYPES.map((mime) => [mime, AUDIO_FORMAT_MIME[audioFormatOfMime(mime)!]]),
      ),
    ).toEqual({
      "audio/wav": "audio/wav",
      "audio/x-wav": "audio/wav",
      "audio/wave": "audio/wav",
      "audio/vnd.wave": "audio/wav",
      "audio/mpeg": "audio/mpeg",
      "audio/mp3": "audio/mpeg",
      "audio/mp4": "audio/mp4",
      "audio/m4a": "audio/mp4",
      "audio/x-m4a": "audio/mp4",
      "audio/webm": "audio/webm",
      "audio/ogg": "audio/ogg",
    });
    for (const mime of AUDIO_MIME_TYPES)
      expect(audioFormatOfMime(mime.toUpperCase())).toBe(audioFormatOfMime(mime));
    for (const other of [
      "audio/ogg; codecs=opus",
      "audio/flac",
      "audio/aac",
      "audio/aiff",
      "audio/x-aiff",
      "video/webm",
      "video/mp4",
      "audio/",
      "",
      "constructor",
      "__proto__",
      "toString",
    ])
      expect(audioFormatOfMime(other)).toBe(null);
  });

  it("names the container on the model-operation wire", () => {
    const audio = (format: unknown) => ({
      type: "input_audio",
      input_audio: { format, data: "AA==" },
    });
    for (const format of AudioFormat.options)
      expect(ModelAudioInput.safeParse(audio(format)).success).toBe(true);
    for (const format of ["WAV", "flac", "aac", "pcm16", "opus", "audio/wav", ""])
      expect(ModelAudioInput.safeParse(audio(format)).success).toBe(false);
  });

  it("matches each container by its own signature and no other", () => {
    const samples: Record<AudioFormat, Buffer[]> = {
      wav: [bytes("RIFF", [4, 0, 0, 0], "WAVE")],
      mp3: [
        bytes([0xff, 0xfb, 0x90, 0x64]), // MPEG-1 Layer III
        bytes([0xff, 0xf3, 0x48, 0xc4]), // MPEG-2 Layer III
        bytes([0xff, 0xe3, 0x18, 0xc4]), // MPEG-2.5 Layer III
        bytes("ID3", [3, 0, 0, 0, 0, 0x02, 0x01]),
      ],
      m4a: [
        bytes([0, 0, 0, 0x18], "ftypM4A "),
        bytes([0, 0, 0, 0x08], "free"),
        bytes([0, 0, 0, 0x01], "mdat"),
      ],
      webm: [bytes(EBML, [0x87, 0x42, 0x82, 0x84], "webm"), bytes(EBML)],
      ogg: [bytes("OggS", [0, 2])],
    };
    for (const format of AudioFormat.options)
      for (const sample of samples[format])
        for (const candidate of AudioFormat.options)
          expect([format, candidate, audioContainerMatches(candidate, sample)]).toEqual([
            format,
            candidate,
            candidate === format,
          ]);
  });

  it("refuses near misses from signatures alone", () => {
    const misses: Array<[AudioFormat, Buffer]> = [
      ["wav", bytes("RIFF", [4, 0, 0, 0], "AVI ")],
      ["wav", bytes("RIFF")],
      ["mp3", bytes([0xff, 0xf1, 0x50, 0x80])], // ADTS AAC: layer 0
      ["mp3", bytes([0xff, 0xeb, 0x90, 0x64])], // reserved MPEG version
      ["mp3", bytes([0xff, 0xfb, 0xf0, 0x64])], // bitrate index 15
      ["mp3", bytes([0xff, 0xfb, 0x9c, 0x64])], // sample-rate index 3
      ["mp3", bytes([0xff, 0xdb, 0x90, 0x64])], // ten sync bits
      ["mp3", bytes([0xff, 0xfb, 0x90])],
      ["mp3", bytes("ID3", [0xff, 0, 0, 0, 0, 0, 0])],
      ["mp3", bytes("ID3", [4, 0xff, 0, 0, 0, 0, 0])],
      ["mp3", bytes("ID3", [4, 0, 0, 0x80, 0, 0, 0])], // size byte not syncsafe
      ["mp3", bytes("ID3", [4, 0, 0, 0, 0, 0])],
      ["m4a", bytes([0, 0, 0, 4], "ftyp")],
      ["m4a", bytes([0, 0, 0, 0x18], "FTYP")],
      ["m4a", bytes([0, 0, 0, 0x0c], "jP  ")], // JPEG 2000
      ["m4a", bytes([0, 0, 0, 0x18], "fty")],
      ["ogg", bytes("OggS", [1])],
      ["ogg", bytes("OggS")],
      ["webm", bytes([0x1a, 0x45, 0xdf])],
    ];
    for (const [format, sample] of misses)
      expect([format, sample.toString("hex"), audioContainerMatches(format, sample)]).toEqual([
        format,
        sample.toString("hex"),
        false,
      ]);
    for (const format of AudioFormat.options)
      expect(audioContainerMatches(format, Buffer.alloc(0))).toBe(false);
  });
});
