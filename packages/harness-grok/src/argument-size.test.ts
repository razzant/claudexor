import { endianness } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { grokArgumentLimit, grokArgumentRefusal, linuxPageSize } from "./argument-size.js";

function auxv(wordBytes: 4 | 8, endian: "LE" | "BE", words: number[]) {
  const bytes = Buffer.alloc(wordBytes * words.length);
  words.forEach((word, index) => {
    const offset = wordBytes * index;
    if (wordBytes === 8) {
      if (endian === "LE") bytes.writeBigUInt64LE(BigInt(word), offset);
      else bytes.writeBigUInt64BE(BigInt(word), offset);
    } else if (endian === "LE") bytes.writeUInt32LE(word, offset);
    else bytes.writeUInt32BE(word, offset);
  });
  return bytes;
}

describe("Grok process-argument evidence", () => {
  it.each([
    [4, "LE", 4096],
    [4, "BE", 16_384],
    [8, "LE", 16_384],
    [8, "BE", 65_536],
  ] as const)("reads AT_PAGESZ with %s-byte %s native words", (size, endian, page) => {
    expect(linuxPageSize(auxv(size, endian, [3, 41, 6, page, 0, 0]), size, endian)).toBe(page);
  });

  it("does not infer a limit from missing, malformed or unreadable auxv", () => {
    for (const words of [
      [3, 42, 0, 0],
      [6, 0, 0, 0],
      [6, 42, 0, 0],
      [6, 4096],
      [6, 4096, 6, 4096, 0, 0],
    ]) {
      expect(linuxPageSize(auxv(8, "LE", words), 8, "LE")).toBeUndefined();
    }
    expect(linuxPageSize(auxv(8, "LE", [6, 4096, 0, 0]).subarray(0, -1), 8, "LE")).toBeUndefined();
    const unavailable = () => {
      throw new Error("No procfs");
    };
    expect(grokArgumentLimit("linux", "x64", unavailable)).toBeUndefined();
    const read = vi.fn(unavailable);
    expect(grokArgumentLimit("linux", "unknown-abi", read)).toBeUndefined();
    expect(grokArgumentLimit("darwin", "arm64", read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(grokArgumentRefusal(undefined, [["--rules", "x".repeat(155_000)]])).toBeUndefined();
  });

  it.each([4096, 16_384, 65_536])("measures the Linux boundary on %i-byte pages", (page) => {
    const max = page * 32;
    const bound = grokArgumentLimit("linux", "x64", () => auxv(8, endianness(), [6, page, 0, 0]));
    expect(bound).toEqual({ unit: "utf8_bytes", limit: max, source: "linux_max_arg_strlen" });
    const exact = "π".repeat((max - 2) / 2) + "z"; // max - 1 bytes plus the terminating NUL
    expect(grokArgumentRefusal(bound, [["--rules", exact]])).toBeUndefined();
    expect(grokArgumentRefusal(bound, [["--rules", exact + "a"]])).toEqual({
      ...bound,
      kind: "process_argument_too_large",
      argument: "--rules",
      actual: max + 1,
    });
  });

  it("only proves Windows overflow when a value alone exceeds the entire UTF-16 line limit", () => {
    const bound = grokArgumentLimit("win32");
    const maybeFits = "🙂".repeat(16_383);
    expect(grokArgumentRefusal(bound, [["--json-schema", maybeFits]])).toBeUndefined();
    expect(grokArgumentRefusal(bound, [["--json-schema", maybeFits + "!"]])).toEqual({
      kind: "process_argument_too_large",
      argument: "--json-schema",
      actual: 32_768,
      limit: 32_767,
      source: "windows_create_process_w",
      unit: "utf16_code_units",
    });
  });
});
