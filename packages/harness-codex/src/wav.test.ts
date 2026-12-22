import { describe, expect, it } from "vitest";
import { chunk, fmt, riff, wav } from "./test-support/wav.js";
import { isPcm16Wav, MAX_WAV_SECONDS, pcm16WavFrames } from "./wav.js";

const frames = (count: number, channels = 1) => Buffer.alloc(count * channels * 2, 1);
/** FFmpeg's encoder tag, the metadata its WAV muxer writes before `data`. */
const list = chunk("LIST", Buffer.from("INFOISFT\x0e\x00\x00\x00Lavf62.3.100\x00\x00", "latin1"));
const withFmt = (body: Buffer, channels = 1) =>
  riff([chunk("fmt ", body), chunk("data", frames(2, channels))]);
const patched = (bytes: Buffer, write: (copy: Buffer) => void) => {
  const copy = Buffer.from(bytes);
  write(copy);
  return copy;
};
const good = wav();

describe("isPcm16Wav", () => {
  it.each([
    ["mono 16 kHz", good],
    ["two seconds of mono 48 kHz", wav(96_000, { rate: 48_000 })],
    ["stereo 44.1 kHz", wav(4, { rate: 44_100, channels: 2 })],
    ["FFmpeg metadata before data", riff([chunk("fmt ", fmt()), list, chunk("data", frames(2))])],
    ["metadata after data", riff([chunk("fmt ", fmt()), chunk("data", frames(2)), list])],
    [
      "an odd-sized chunk with its pad byte",
      riff([chunk("fmt ", fmt()), chunk("note", Buffer.from("odd")), chunk("data", frames(2))]),
    ],
    ["WAVE_FORMAT_EXTENSIBLE", withFmt(fmt({ channels: 6, rate: 48_000, extensible: true }), 6)],
    ["an 18-byte fmt with an empty extension", withFmt(Buffer.concat([fmt(), Buffer.alloc(2)]))],
    [
      "a streamed writer's unknown sizes",
      riff([chunk("fmt ", fmt()), list, chunk("data", frames(3), 0xffff_ffff)], { streamed: true }),
    ],
  ])("accepts %s", (_name, bytes) => {
    expect(isPcm16Wav(bytes)).toBe(true);
    expect(pcm16WavFrames(bytes)).toBeDefined();
  });

  it.each([
    ["an empty buffer", Buffer.alloc(0)],
    ["a big-endian RIFX file", Buffer.concat([Buffer.from("RIFX"), good.subarray(4)])],
    ["32-bit float", withFmt(fmt({ bits: 32, tag: 3 }))],
    ["24-bit integer", riff([chunk("fmt ", fmt({ bits: 24 })), chunk("data", Buffer.alloc(6))])],
    ["8-bit integer", riff([chunk("fmt ", fmt({ bits: 8 })), chunk("data", Buffer.alloc(2))])],
    ["an extensible float subtype", withFmt(fmt({ bits: 32, tag: 3, extensible: true }))],
    ["a 17-byte fmt", withFmt(Buffer.concat([fmt(), Buffer.alloc(1)]))],
    ["an extension size past the fmt", withFmt(Buffer.concat([fmt(), Buffer.from([4, 0, 0, 0])]))],
    [
      "an extensible fmt declaring 65535 extension bytes",
      withFmt(patched(fmt({ extensible: true }), (b) => b.writeUInt16LE(65_535, 16))),
    ],
    ["an extensible fmt cut short", withFmt(fmt({ extensible: true }).subarray(0, 39))],
    ["a missing final byte", good.subarray(0, -1)],
    ["trailing bytes", Buffer.concat([good, Buffer.alloc(2)])],
    ["a wrong RIFF size", patched(good, (b) => b.writeUInt32LE(good.length - 6, 4))],
    ["a wrong byte rate", patched(good, (b) => b.writeUInt32LE(64_000, 28))],
    [
      "zero channels",
      patched(good, (b) => {
        b.writeUInt16LE(0, 22);
        b.writeUInt32LE(0, 28);
        b.writeUInt16LE(0, 32);
      }),
    ],
    [
      "a zero sample rate",
      patched(good, (b) => {
        b.writeUInt32LE(0, 24);
        b.writeUInt32LE(0, 28);
      }),
    ],
    ["no data chunk", riff([chunk("fmt ", fmt())])],
    ["an empty data chunk", riff([chunk("fmt ", fmt()), chunk("data", Buffer.alloc(0))])],
    ["data before fmt", riff([chunk("data", frames(2)), chunk("fmt ", fmt())])],
    [
      "two fmt chunks",
      riff([chunk("fmt ", fmt()), chunk("fmt ", fmt()), chunk("data", frames(2))]),
    ],
    [
      "two data chunks",
      riff([chunk("fmt ", fmt()), chunk("data", frames(1)), chunk("data", frames(1))]),
    ],
    ["half a stereo frame", riff([chunk("fmt ", fmt({ channels: 2 })), chunk("data", frames(3))])],
    ["a data chunk past the end", patched(good, (b) => b.writeUInt32LE(6, 40))],
  ])("refuses %s", (_name, bytes) => {
    expect(isPcm16Wav(bytes)).toBe(false);
    expect(pcm16WavFrames(bytes)).toBeUndefined();
  });
});

describe("pcm16WavFrames and the 20-minute recording limit", () => {
  it("counts frames, not samples, at the declared rate", () => {
    expect(pcm16WavFrames(wav(96_000, { rate: 48_000 }))).toEqual({ frames: 96_000, rate: 48_000 });
    expect(pcm16WavFrames(wav(4, { rate: 44_100, channels: 2 }))).toEqual({
      frames: 4,
      rate: 44_100,
    });
  });

  it.each([
    ["mono at 100 Hz", 100, 1],
    ["stereo at 100 Hz", 100, 2],
    ["mono at 8 kHz, far below the 50 MiB block bound", 8_000, 1],
  ])("accepts exactly 20 minutes and refuses one frame more: %s", (_name, rate, channels) => {
    expect(MAX_WAV_SECONDS).toBe(1200);
    const limit = MAX_WAV_SECONDS * rate;
    expect(isPcm16Wav(wav(limit, { rate, channels }))).toBe(true);
    const longer = wav(limit + 1, { rate, channels });
    expect(pcm16WavFrames(longer)).toEqual({ frames: limit + 1, rate });
    expect(isPcm16Wav(longer)).toBe(false);
  });
});
