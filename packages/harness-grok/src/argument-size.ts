import { readFileSync } from "node:fs";
import { endianness } from "node:os";
import type { HarnessRequestRefusal } from "@claudexor/schema";

type ProcessArgumentRefusal = Extract<
  HarnessRequestRefusal,
  { kind: "process_argument_too_large" }
>;
type ArgumentLimit = Pick<ProcessArgumentRefusal, "unit" | "limit" | "source">;

/** /proc/self/auxv contains native-word pairs, terminated by AT_NULL. */
export function linuxPageSize(
  data: Buffer,
  wordBytes: 4 | 8,
  order: "LE" | "BE",
): number | undefined {
  const stride = 2 * wordBytes;
  if (data.length % stride !== 0) return undefined;
  const word = (offset: number) =>
    wordBytes === 8
      ? order === "LE"
        ? data.readBigUInt64LE(offset)
        : data.readBigUInt64BE(offset)
      : BigInt(order === "LE" ? data.readUInt32LE(offset) : data.readUInt32BE(offset));
  let page: bigint | undefined;
  for (let offset = 0; offset < data.length; offset += stride) {
    const tag = word(offset);
    const value = word(offset + wordBytes);
    if (tag === 0n) {
      if (
        offset === data.length - stride &&
        value === 0n &&
        page !== undefined &&
        page >= 4096n &&
        (page & (page - 1n)) === 0n &&
        Number.isSafeInteger(Number(page * 32n))
      ) {
        return Number(page);
      }
      return undefined;
    }
    if (tag === 6n) {
      // AT_PAGESZ
      if (page !== undefined) return undefined;
      page = value;
    }
  }
  return undefined;
}

export function grokArgumentLimit(
  platform = process.platform,
  arch: string = process.arch,
  readAuxv = () => readFileSync("/proc/self/auxv"),
): ArgumentLimit | undefined {
  if (platform === "win32") {
    return { unit: "utf16_code_units", limit: 32_767, source: "windows_create_process_w" };
  }
  if (platform !== "linux") return undefined;
  const wordBytes = ["x64", "arm64", "ppc64", "s390x", "riscv64", "loong64"].includes(arch)
    ? 8
    : ["arm", "ia32"].includes(arch)
      ? 4
      : undefined;
  if (wordBytes === undefined) return undefined;
  let data: Buffer;
  try {
    data = readAuxv();
  } catch {
    // Procfs can be missing or unreadable in a container. No guessed page size.
    return undefined;
  }
  const page = linuxPageSize(data, wordBytes, endianness());
  return page === undefined
    ? undefined
    : { unit: "utf8_bytes", limit: 32 * page, source: "linux_max_arg_strlen" };
}

export function grokArgumentRefusal(
  bound: ArgumentLimit | undefined,
  args: readonly (readonly [ProcessArgumentRefusal["argument"], string | undefined])[],
): ProcessArgumentRefusal | undefined {
  if (!bound) return undefined;
  for (const [argument, value] of args) {
    if (!value || value.includes("\0")) continue; // Node's invalid-argv check still owns embedded NULs.
    // On Windows this is only a lower bound on the total command line, not a
    // per-argument limit or an estimate of quoting/escaping overhead.
    const actual =
      (bound.unit === "utf8_bytes" ? Buffer.byteLength(value, "utf8") : value.length) + 1;
    if (actual > bound.limit)
      return { kind: "process_argument_too_large", argument, actual, ...bound };
  }
  return undefined;
}
