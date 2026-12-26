import { usageError } from "./cli-error.js";
import { BOOLEAN_FLAGS } from "./command-registry.js";

const ATTACHMENT_FLAGS = ["attach", "image", "attach-resource"] as const;
type AttachmentFlag = (typeof ATTACHMENT_FLAGS)[number];

export interface ParsedArgs {
  _: string[];
  flags: Record<string, string | boolean | Array<string | boolean>>;
  attachmentFlagOrder?: readonly AttachmentFlag[];
}

// Flags that never take a value (`--flag token` must leave `token` a
// positional instead of eating it; `--flag=value` still works for explicit
// `true`/`false`) are a PROJECTION of the command registry — see
// command-registry.ts, the one owner of the CLI surface.

/** Minimal, dependency-free arg parser: supports `--k v`, `--k=v`, and boolean `--k`. */
export function parseArgs(argv: string[]): ParsedArgs {
  const _: string[] = [];
  const flags: Record<string, string | boolean | Array<string | boolean>> = Object.create(
    null,
  ) as Record<string, string | boolean | Array<string | boolean>>;
  let attachmentFlagOrder: AttachmentFlag[] | undefined;
  const setFlag = (key: string, value: string | boolean): void => {
    const attachment = ATTACHMENT_FLAGS.find((flag) => flag === key);
    if (attachment) (attachmentFlagOrder ??= []).push(attachment);
    const existing = flags[key];
    if (Array.isArray(existing)) {
      existing.push(value);
    } else if (existing !== undefined) {
      flags[key] = [existing, value];
    } else {
      flags[key] = value;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq >= 0) {
        setFlag(a.slice(2, eq), a.slice(eq + 1));
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--") && !BOOLEAN_FLAGS.has(key)) {
          setFlag(key, next);
          i++;
        } else {
          setFlag(key, true);
        }
      }
    } else {
      _.push(a);
    }
  }
  return attachmentFlagOrder ? { _, flags, attachmentFlagOrder } : { _, flags };
}

export function flagValues(args: ParsedArgs, key: string): Array<string | boolean> {
  const v = args.flags[key];
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

export function flagStr(args: ParsedArgs, key: string): string | undefined {
  const values = flagValues(args, key);
  const v = values[values.length - 1];
  return typeof v === "string" ? v : undefined;
}

export function flagStringList(args: ParsedArgs, key: string): string[] {
  return stringListEntries(key, flagValues(args, key));
}

function stringListEntries(key: string, values: Array<string | boolean | undefined>): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const part of value.split(",")) {
      const token = part.trim();
      if (!token) throw new Error(`invalid --${key} value (empty comma-separated entry)`);
      out.push(token);
    }
  }
  return out;
}

/** Same comma/value grammar as flagStringList, unless the caller recognizes a whole value. */
export function orderedAttachmentFlags(
  args: ParsedArgs,
  preferWhole: (key: AttachmentFlag, value: string) => boolean,
) {
  const lists = new Map(ATTACHMENT_FLAGS.map((key) => [key, flagValues(args, key).values()]));
  const order =
    args.attachmentFlagOrder ??
    ATTACHMENT_FLAGS.flatMap((key) => flagValues(args, key).map(() => key));
  const out: Array<{ key: AttachmentFlag; value: string }> = [];
  for (const key of order) {
    const raw = lists.get(key)?.next().value;
    if (typeof raw === "string" && raw.includes(",")) {
      const trimmed = raw.trim();
      if (preferWhole(key, trimmed)) {
        out.push({ key, value: trimmed });
        continue;
      }
    }
    for (const value of stringListEntries(key, [raw])) out.push({ key, value });
  }
  return out;
}

export function flagBool(args: ParsedArgs, key: string): boolean {
  const values = flagValues(args, key);
  const v = values[values.length - 1];
  return v === true || v === "true";
}

export function requiredStringFlagError(args: ParsedArgs, keys: readonly string[]): string | null {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(args.flags, key)) continue;
    for (const value of flagValues(args, key)) {
      if (typeof value !== "string" || value.trim() === "")
        return `claudexor: --${key} requires a value`;
    }
  }
  return null;
}

/** A non-negative decimal integer flag (no sign, exponent, radix prefix or leading zero). */
export function decimalFlag(args: ParsedArgs, key: string, usage: string): number | undefined {
  const value = flagStr(args, key);
  if (value === undefined) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw usageError(usage, { code: "invalid_argument" });
  return Number(value);
}
