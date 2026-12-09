import { HarnessSpeech } from "@claudexor/schema";
import { StreamEcho } from "@claudexor/util";
import { sealedReviewTranscriptChunk } from "./sealedReviewEnvelope.js";

/** One transcript append, the complete current parser input, and the settled
 * parser input (excluding keyed draft fragments whose speech has not completed
 * yet, so timeout/cancel recovery never turns unfinished speech into a verdict). */
export interface ReviewerTextChunk {
  transcript: string;
  parsed: string;
  settled: string;
}

/**
 * One reviewer try's message text, projected twice. The saved transcript keeps
 * every byte (`sealedReviewTranscriptChunk`): stream fragments join exactly and
 * every complete message (whole, buffered or the typed final) has its own line.
 * The parser input is the same text without an exact repetition, so one answer
 * is parsed once: a complete message that repeats streamed text, as the
 * retained-output projection decides it too (`StreamEcho`: the unkeyed fragments
 * since the last complete message from the start of one run, across tool calls
 * and other events, or the previous complete message), adds only its line end.
 * Its streamed copy then starts its own parser-input line where the repeated
 * text began, which is always where a run began, as the complete message would
 * have. Text a speech key identifies is linked by its key, never by this rule:
 * it is parsed as captured, unless the harness states that the speech will never
 * be completed: its fragments then leave the parser input, so their unfinished
 * syntax cannot hold a later response, while the transcript keeps them. Only
 * identical text collapses: a final that differs from its draft is parsed as well.
 */
export class ReviewerTextProjection {
  private readonly echo = new StreamEcho();
  /** Parser-input offset where each unkeyed fragment since the last complete message began. */
  private fragmentAt: number[] = [];
  /** Per-key echo tracker so a keyed `complete` message repeating its own keyed
   * fragments collapses once into parser input while keeping the transcript verbatim. */
  private readonly keyedEcho = new Map<string, { echo: StreamEcho; fragmentAt: number[] }>();
  /** Parser-input ranges of keyed fragments whose speech is neither complete nor abandoned. */
  private openSpeech: { key: string; start: number; end: number }[] = [];
  private openLine = false;
  private parsedText = "";

  next(event: unknown): ReviewerTextChunk | null {
    const record = isRecord(event) ? event : {};
    const payload = isRecord(record["payload"]) ? record["payload"] : {};
    const speech = HarnessSpeech.safeParse(record["speech"]).data;
    if (record["type"] !== "message" || payload["auth_switched"] === true) {
      this.echo.interrupt();
      for (const entry of this.keyedEcho.values()) entry.echo.interrupt();
      return speech?.op === "abandoned" ? this.abandon(speech.key) : null;
    }
    const transcript = sealedReviewTranscriptChunk(event, this.openLine);
    if (transcript === null) return null;
    const text = record["text"] as string;
    let parsed = transcript;
    if (speech && speech.op !== "abandoned") {
      this.echo.reset();
      this.fragmentAt = [];
      const start = this.parsedText.length;
      if (speech.op === "complete") {
        this.openSpeech = this.openSpeech.filter((r) => r.key !== speech.key);
        const entry = this.keyedEcho.get(speech.key);
        this.keyedEcho.delete(speech.key);
        const repeated =
          entry?.echo.complete(text, {
            buffered: payload["buffered"] === true,
            final: record["final"] === true,
          }) ?? null;
        if (repeated !== null) {
          // Parser input only: the captured transcript bytes stay unchanged.
          if (repeated !== "previous") this.startLineAt(entry!.fragmentAt[repeated]!);
          parsed = this.openLine ? "\n" : "";
        }
      } else {
        const last = this.openSpeech.at(-1);
        if (last?.key === speech.key && last.end === start) last.end += parsed.length;
        else this.openSpeech.push({ key: speech.key, start, end: start + parsed.length });
        if (payload["delta"] === true) {
          let entry = this.keyedEcho.get(speech.key);
          if (!entry) {
            entry = { echo: new StreamEcho(), fragmentAt: [] };
            this.keyedEcho.set(speech.key, entry);
          }
          entry.echo.fragment(text);
          entry.fragmentAt.push(start);
        }
      }
    } else if (payload["delta"] === true) {
      this.echo.fragment(text);
      this.fragmentAt.push(this.parsedText.length);
    } else {
      const repeated = this.echo.complete(text, {
        buffered: payload["buffered"] === true,
        final: record["final"] === true,
      });
      if (repeated !== null) {
        // Parser input only: the captured transcript bytes stay unchanged.
        if (repeated !== "previous") this.startLineAt(this.fragmentAt[repeated]!);
        parsed = this.openLine ? "\n" : "";
      }
      this.fragmentAt = [];
    }
    this.openLine = !transcript.endsWith("\n");
    this.parsedText += parsed;
    return { transcript, parsed: this.parsedText, settled: this.settledParsed() };
  }

  /** Parser input with any still-open (uncompleted, unabandoned) keyed speech removed. */
  private settledParsed(): string {
    if (this.openSpeech.length === 0) return this.parsedText;
    const ranges = [...this.openSpeech].sort((a, b) => a.start - b.start);
    let out = "";
    let pos = 0;
    for (const { start, end } of ranges) {
      if (start > pos) out += this.parsedText.slice(pos, start);
      if (end > pos) pos = end;
    }
    return out + this.parsedText.slice(pos);
  }

  /** Start a parser-input line at `offset` unless one already starts there. */
  private startLineAt(offset: number): void {
    const prefix = this.parsedText.slice(0, offset);
    if (prefix !== "" && !prefix.endsWith("\n")) {
      this.parsedText = `${prefix}\n${this.parsedText.slice(offset)}`;
      const shift = (at: number) => (at >= offset ? at + 1 : at);
      this.fragmentAt = this.fragmentAt.map(shift);
      for (const range of this.openSpeech) {
        range.start = shift(range.start);
        range.end = shift(range.end);
      }
      for (const entry of this.keyedEcho.values()) {
        entry.fragmentAt = entry.fragmentAt.map(shift);
      }
    }
  }

  /** Remove an abandoned speech's open fragments from the parser input (never
   * from the transcript); every later offset moves back with them. */
  private abandon(key: string): ReviewerTextChunk | null {
    this.keyedEcho.delete(key);
    const cut = this.openSpeech.filter((range) => range.key === key);
    if (cut.length === 0) return null;
    for (const { start, end } of cut.reverse()) {
      const shift = (at: number) => (at >= end ? at - (end - start) : at > start ? start : at);
      this.parsedText = this.parsedText.slice(0, start) + this.parsedText.slice(end);
      this.fragmentAt = this.fragmentAt.map(shift);
      for (const range of this.openSpeech)
        [range.start, range.end] = [shift(range.start), shift(range.end)];
      for (const entry of this.keyedEcho.values()) entry.fragmentAt = entry.fragmentAt.map(shift);
    }
    this.openSpeech = this.openSpeech.filter((range) => range.key !== key);
    return { transcript: "", parsed: this.parsedText, settled: this.settledParsed() };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
