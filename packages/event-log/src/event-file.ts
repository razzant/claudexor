import type { RunEvent } from "@claudexor/schema";
import { RunEvent as RunEventSchema } from "@claudexor/schema";
import { closeSync, createReadStream, fstatSync, openSync, readSync } from "node:fs";
import { readTextSafe } from "@claudexor/util";
import type { TerminalRunEventType } from "./types.js";

/* Readers of a run's events.jsonl file: no live writer state is consulted. */

export function terminalTypeOf(type: unknown): TerminalRunEventType | null {
  return type === "run.completed" || type === "run.failed" || type === "run.blocked" ? type : null;
}

export interface EventFileRead {
  events: RunEvent[];
  malformed: number;
  /** The file ends in a line that has no newline and does not parse: torn,
   * or still being written. It is counted in `malformed`. */
  tornTail: boolean;
}

/** The raw reader, for a path without a live writer. */
export function readEventFile(path: string): EventFileRead {
  const text = readTextSafe(path);
  if (text === null) return { events: [], malformed: 0, tornTail: false };
  const events: RunEvent[] = [];
  let malformed = 0;
  let tornTail = false;
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(RunEventSchema.parse(JSON.parse(trimmed)));
    } catch {
      malformed += 1;
      tornTail = index === lines.length - 1;
    }
  }
  return { events, malformed, tornTail };
}

/**
 * A live writer's file followed by its stamped events that have not landed:
 * those with a higher seq than any line on disk, so a line already written is
 * not repeated. A torn last line is the start of one of them and is replaced
 * by its in-memory copy.
 */
export function withUnlanded(
  read: EventFileRead,
  unlanded: readonly RunEvent[],
): { events: RunEvent[]; malformed: number } {
  if (unlanded.length === 0) return { events: read.events, malformed: read.malformed };
  let onDisk = 0;
  for (const event of read.events) if ((event.seq ?? 0) > onDisk) onDisk = event.seq ?? 0;
  return {
    events: [...read.events, ...unlanded.filter((event) => (event.seq ?? 0) > onDisk)],
    malformed: read.malformed - (read.tornTail ? 1 : 0),
  };
}

/** How much of a log's end answers for it, before `lastSeqInFile` scans the whole file. */
const TAIL_BYTES = 64 * 1024;

/** The end of a file, and whether that is all of it. */
function tailOf(path: string): { bytes: Buffer; whole: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const window = Buffer.alloc(size - start);
    const end = readSync(fd, window, 0, window.length, start);
    return { bytes: window.subarray(0, end), whole: start === 0 };
  } finally {
    closeSync(fd);
  }
}

/**
 * Highest `seq` already present in an events.jsonl file (0 for missing/empty).
 * Legacy lines without seq count by position so a continued log never reuses
 * a line number an SSE replayer may have already served as a fallback id.
 *
 * Seqs only grow within a log (its writer is the one owner and continues from
 * the tail when reopened), so the last line carries the highest one. When the
 * last 64 KiB hold that whole line and it carries a numeric seq, the tail
 * answers; a legacy or torn last line (valued by its position), a last line
 * longer than the window, or a read failure takes the full scan.
 */
export function lastSeqInFile(path: string): number {
  try {
    return lastSeqFromTail(path) ?? lastSeqByScan(path);
  } catch {
    return lastSeqByScan(path);
  }
}

/** The last non-blank line's numeric seq, or null when only a scan can tell. */
function lastSeqFromTail(path: string): number | null {
  const { bytes, whole } = tailOf(path);
  let end = bytes.length;
  for (;;) {
    const newline = end > 0 ? bytes.lastIndexOf(0x0a, end - 1) : -1;
    // Without a newline in the window the line may begin before it.
    if (newline < 0 && !whole) return null;
    const line = bytes.toString("utf8", newline + 1, end).trim();
    if (line) return finiteSeq(line);
    if (newline < 0) return 0;
    end = newline;
  }
}

function finiteSeq(line: string): number | null {
  try {
    const seq = (JSON.parse(line) as { seq?: unknown }).seq;
    return typeof seq === "number" && Number.isFinite(seq) ? seq : null;
  } catch {
    return null;
  }
}

function lastSeqByScan(path: string): number {
  const text = readTextSafe(path);
  if (text === null) return 0;
  let last = 0;
  let lineNo = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    lineNo += 1;
    try {
      const parsed = JSON.parse(trimmed) as { seq?: unknown };
      const seq =
        typeof parsed.seq === "number" && Number.isFinite(parsed.seq) ? parsed.seq : lineNo;
      if (seq > last) last = seq;
    } catch {
      if (lineNo > last) last = lineNo;
    }
  }
  return last;
}

/**
 * What the terminal of a finished run says, from the last 64 KiB of its log. Only
 * audits and message receipts follow a terminal, so it stands near the end. Null
 * when that part does not hold it whole: the run goes on or was cut off, the row
 * is longer, or the file is gone or cannot be read. Null proves nothing.
 */
export function terminalInTail(path: string): Record<string, unknown> | null {
  let lines: string[];
  try {
    const { bytes, whole } = tailOf(path);
    lines = bytes.toString("utf8").split("\n");
    if (!whole) lines.shift(); // The window may start inside a row.
  } catch {
    return null;
  }
  for (const line of lines.reverse()) {
    try {
      const row = JSON.parse(line) as { type?: unknown; payload?: Record<string, unknown> } | null;
      if (terminalTypeOf(row?.type)) return row?.payload ?? null;
    } catch {
      /* blank or torn */
    }
  }
  return null;
}

export function terminalEventInFile(path: string): boolean {
  const text = readTextSafe(path);
  if (text === null) return false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const event = RunEventSchema.parse(JSON.parse(trimmed));
      if (terminalTypeOf(event.type)) return true;
    } catch {
      /* malformed evidence cannot establish a terminal fence */
    }
  }
  return false;
}

/** What `eventRowsWith` reads and searches at once. The process is held for one
 * piece, about a millisecond, and serves its other runs before the next one. */
const PIECE_BYTES = 256 * 1024;
const NEWLINE = 0x0a;

/**
 * The rows of an events.jsonl file whose line contains one of `texts`, in file
 * order. No other line is parsed: the log of a long run is long, and one process
 * serves every live run. A text written with the quotes of a JSON key or value,
 * such as `"type":"interaction.`, never matches inside a message, where quotes
 * are escaped. A line that does not parse is left out. An absent file has no
 * rows; one that is there and cannot be read rejects, for "no such rows" would
 * then be a guess.
 */
export async function eventRowsWith(
  path: string,
  texts: readonly string[],
): Promise<Record<string, unknown>[]> {
  const wanted = texts.filter(Boolean).map((text) => Buffer.from(text));
  const rows: Record<string, unknown>[] = [];
  const search = (lines: Buffer): void => {
    /** Start and end of each matching line; two texts can stand in one. */
    const found = new Map<number, number>();
    for (const text of wanted)
      for (let at = lines.indexOf(text); at >= 0;) {
        const newline = lines.indexOf(NEWLINE, at);
        const end = newline < 0 ? lines.length : newline;
        found.set(lines.lastIndexOf(NEWLINE, at) + 1, end);
        at = lines.indexOf(text, end);
      }
    for (const [start, end] of [...found].sort(([a], [b]) => a - b)) {
      try {
        const row: unknown = JSON.parse(lines.toString("utf8", start, end));
        if (row && typeof row === "object" && !Array.isArray(row))
          rows.push(row as Record<string, unknown>);
      } catch {
        /* a torn line says nothing */
      }
    }
  };
  /** The pieces of a line whose end is not read yet, joined once it is. */
  let open: Buffer[] = [];
  try {
    for await (const chunk of createReadStream(path, { highWaterMark: PIECE_BYTES })) {
      const piece = chunk as Buffer;
      const last = piece.lastIndexOf(NEWLINE);
      if (last < 0) {
        open.push(piece);
        continue;
      }
      const first = open.length > 0 ? piece.indexOf(NEWLINE) + 1 : 0;
      if (first > 0) search(Buffer.concat([...open, piece.subarray(0, first)]));
      search(piece.subarray(first, last + 1));
      open = last + 1 < piece.length ? [piece.subarray(last + 1)] : [];
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  search(Buffer.concat(open));
  return rows;
}
