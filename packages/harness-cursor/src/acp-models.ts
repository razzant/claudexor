import { spawnProcess, type ChildStdin } from "@claudexor/core";
import {
  EFFORT_PREFERENCE_ORDER,
  HarnessModelContext,
  MODEL_CONTEXT_SELECTOR_PREFIX,
  effortVariantFamily,
  parseModelContextSelector,
  type HarnessModel,
} from "@claudexor/schema";
import { CURSOR_PROGRAM } from "./program.js";

type CursorEnvMap = Record<string, string | null | undefined>;

/**
 * cursor-agent's own parameter definitions, read through its ACP server
 * (`cursor-agent acp`): `initialize`, then the vendor method
 * `cursor/list_available_models`, with no session and no generation. Each
 * model answers its base name (`value`) and its parameters as select options
 * (`configOptions`). The read only proves what this account's vendor declares;
 * it never confirms that a composed id runs, and the vendor answers an empty
 * list when its own fetch failed, so an empty list proves nothing.
 */
export interface CursorAcpOption {
  id: string;
  type: string;
  values: { value: string; name: string | null }[];
}
export interface CursorAcpModel {
  value: string;
  /** null = the parameters could not be read, so no offer may rest on them. */
  configOptions: CursorAcpOption[] | null;
}
export type CursorAcpModelLister = (
  env: CursorEnvMap,
  cwd: string | undefined,
  abortSignal?: AbortSignal,
) => Promise<CursorAcpModel[] | null>;

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function readOption(raw: unknown): CursorAcpOption | null {
  const option = record(raw);
  const values = option?.["options"];
  if (typeof option?.["id"] !== "string" || typeof option["type"] !== "string") return null;
  if (!Array.isArray(values)) return null;
  const read = values.map((entry) => {
    const value = record(entry)?.["value"];
    const name = record(entry)?.["name"];
    return typeof value === "string" && value
      ? { value, name: typeof name === "string" ? name : null }
      : null;
  });
  return read.every((entry) => entry !== null)
    ? { id: option["id"], type: option["type"], values: read }
    : null;
}

/** The models of one `cursor/list_available_models` result; null for another
 * shape or an empty list. One unreadable parameter voids its model's options,
 * so a parameter the reader missed can never make a model look simpler. */
export function parseCursorAcpModels(result: unknown): CursorAcpModel[] | null {
  const models = record(result)?.["models"];
  if (!Array.isArray(models) || models.length === 0) return null;
  const parsed: CursorAcpModel[] = [];
  for (const raw of models) {
    const value = record(raw)?.["value"];
    if (typeof value !== "string" || !value) return null;
    const options = record(raw)?.["configOptions"] ?? [];
    const read = Array.isArray(options) ? options.map(readOption) : [null];
    parsed.push({
      value,
      configOptions: read.every((option) => option !== null) ? read : null,
    });
  }
  return parsed;
}

const request = (id: number, method: string, params: object) =>
  `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

/** One stdout line's effect: a frame to write, or the end of the exchange. */
export type CursorAcpStep = { write: string } | { answer: CursorAcpModel[] | null } | null;

/**
 * The read's two requests as a pure exchange: `initialize`, then, on its one
 * well-formed reply, `cursor/list_available_models` exactly once. The first
 * reply to that list request is the only answer taken. A malformed initialize
 * reply, or a list reply before the list was asked, ends the read with no
 * answer; a repeated initialize reply never asks the list again. Vendor
 * requests, notifications and other lines change nothing.
 */
export function cursorAcpExchange() {
  let listing = false;
  return {
    first: request(1, "initialize", { protocolVersion: 1, clientCapabilities: {} }),
    receive(line: string): CursorAcpStep {
      let frame: Record<string, unknown> | null;
      try {
        frame = record(JSON.parse(line));
      } catch {
        return null;
      }
      if (frame?.["jsonrpc"] !== "2.0" || "method" in frame) return null;
      const ok = frame["error"] === undefined && "result" in frame;
      if (frame["id"] === 1) {
        if (listing) return null;
        if (!ok || !record(frame["result"])) return { answer: null };
        listing = true;
        return { write: request(2, "cursor/list_available_models", {}) };
      }
      if (frame["id"] !== 2) return null;
      return { answer: listing && ok ? parseCursorAcpModels(frame["result"]) : null };
    },
  };
}

const ACP_READ_TIMEOUT_MS = 30_000;
const ACP_EXIT_GRACE_MS = 3_000;

/** Test seams only; production passes none. */
export interface CursorAcpReadSeams {
  spawn?: typeof spawnProcess;
  timeoutMs?: number;
  graceMs?: number;
}

/**
 * One bounded ACP read in the exact environment of the account's model list
 * read. After the one accepted answer it closes stdin (EOF) and waits for the
 * process to end by itself: no tree reap is then needed, which is the proof
 * Windows cannot give. One that stays is stopped after a short grace and
 * counts only on a confirmed stop. null when nothing may be published: no
 * login, an error, the deadline, a cancel, an output drain cut short, or an
 * unconfirmed end of its own process tree. Ends only its own process.
 */
export async function queryCursorAcpModels(
  bin: string,
  env: CursorEnvMap,
  cwd: string | undefined,
  abortSignal?: AbortSignal,
  seams: CursorAcpReadSeams = {},
): Promise<CursorAcpModel[] | null> {
  if (abortSignal?.aborted) return null;
  const exchange = cursorAcpExchange();
  // Boxed: assigned in onSpawn, which control-flow narrowing cannot see.
  const session: { io: ChildStdin | null } = { io: null };
  const stop = new AbortController();
  const facts = { timedOut: false, unconfirmed: false, truncated: false };
  const deadline = setTimeout(() => {
    facts.timedOut = true;
    stop.abort();
  }, seams.timeoutMs ?? ACP_READ_TIMEOUT_MS);
  let grace: NodeJS.Timeout | undefined;
  let answer: CursorAcpModel[] | null = null;
  try {
    for await (const event of (seams.spawn ?? spawnProcess)(
      bin,
      [...(CURSOR_PROGRAM.childUpdateArgs ?? []), "acp"],
      {
        env,
        ...(cwd ? { cwd } : {}),
        abortSignal: abortSignal ? AbortSignal.any([abortSignal, stop.signal]) : stop.signal,
        allowUnconfirmedReadEnd: true,
        onTerminationUnconfirmed: () => {
          facts.unconfirmed = true;
        },
        keepStdinOpen: true,
        stdoutFraming: "lf",
        streamLimits: {
          stdoutFrameBytes: 8 * 1024 * 1024,
          queuedFrames: 16,
          stderrBytes: 64 * 1024,
        },
        onSpawn: (io) => {
          session.io = io;
          io.write(exchange.first);
        },
      },
    )) {
      if (event.type === "termination_unconfirmed") facts.unconfirmed = true;
      if (event.type === "exit") facts.truncated = event.drain === "truncated";
      if (event.type !== "stdout" || grace) continue;
      const step = exchange.receive(event.line);
      if (step && "write" in step) session.io?.write(step.write);
      else if (step) {
        answer = step.answer;
        if (!answer) break;
        session.io?.end();
        grace = setTimeout(() => stop.abort(), seams.graceMs ?? ACP_EXIT_GRACE_MS);
      }
    }
  } catch {
    answer = null;
  } finally {
    clearTimeout(deadline);
    clearTimeout(grace);
    session.io?.end();
  }
  const published = !facts.timedOut && !facts.unconfirmed && !facts.truncated;
  return published && !abortSignal?.aborted ? answer : null;
}

/**
 * The context-window requests one account may be offered: a model whose
 * parameters are exactly a `context` select then a `reasoning_effort` select,
 * each without a repeated value, whose base name carries no level token, and
 * each of whose effort values names exactly one listed live id
 * `<value>-<level>`. Every context value the codec can spell becomes one offer
 * for that id, in the vendor's order. A model with any other parameter (Fast,
 * Thinking, an unreadable one), a duplicated name or an ambiguous id is not
 * offered, and a selector composed twice is dropped: nothing is glued or doubled.
 */
export function cursorModelContextOffers(
  models: readonly CursorAcpModel[],
  rows: readonly HarnessModel[],
): HarnessModelContext[] {
  const byLevel = new Map<string, string | null>();
  for (const row of rows) {
    const family = row.origin === "hint" ? null : effortVariantFamily(row.id);
    if (!family?.level) continue;
    const key = `${family.key}\u0000${family.level}`;
    byLevel.set(key, byLevel.has(key) ? null : row.id);
  }
  const names = new Map<string, number>();
  for (const { value } of models) names.set(value, (names.get(value) ?? 0) + 1);
  const distinct = (option: CursorAcpOption) =>
    new Set(option.values.map((entry) => entry.value)).size === option.values.length;
  // A duplicate invalidates every occurrence but keeps first-insertion order
  // for the surviving offers.
  const offers = new Map<string, HarnessModelContext | null>();
  for (const model of models) {
    const [context, effort, ...other] = model.configOptions ?? [];
    if (!context || !effort || other.length > 0) continue;
    if (context.id !== "context" || effort.id !== "reasoning_effort") continue;
    if (context.type !== "select" || effort.type !== "select") continue;
    if (!distinct(context) || !distinct(effort)) continue;
    if (names.get(model.value) !== 1) continue;
    if (effortVariantFamily(model.value)?.level !== null) continue;
    for (const level of effort.values) {
      if (!EFFORT_PREFERENCE_ORDER.includes(level.value)) continue;
      const modelId = `${model.value}-${level.value}`;
      if (byLevel.get(`${model.value}\u0000${level.value}`) !== modelId) continue;
      for (const option of context.values) {
        const selection = parseModelContextSelector(
          `${MODEL_CONTEXT_SELECTOR_PREFIX}${option.value}/${modelId}`,
        );
        if (!selection || selection.context !== option.value) continue;
        const { selector, nativeId, effort } = selection;
        offers.set(
          selector,
          offers.has(selector)
            ? null
            : HarnessModelContext.parse({
                selector,
                modelId,
                nativeId,
                context: option.value,
                label: option.name?.trim() || option.value,
                effort,
              }),
        );
      }
    }
  }
  return [...offers.values()].filter((offer) => offer !== null);
}
