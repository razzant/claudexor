import type { HarnessEvent, ToolKind, ToolRef, VendorFailureEvidence } from "@claudexor/schema";
import { nowIso, redactSecrets } from "@claudexor/util";
import { agyInferenceQuotaSignal } from "./quota-signal.js";

type Json = any;

type AgyFailedToolStep = {
  name: string;
  kind: ToolKind;
  isWrite: boolean;
  seq: number;
};

/**
 * What one vendor turn's `result` decision needs from the steps before it:
 * whether the model made progress (a new tool call or non-blank text) after
 * the last failed tool step matching each action in `result.denied_actions`.
 * Recorded on agy 1.5.25: a call that needed an approval nobody can give ends
 * in an ERROR step and the result follows at once, with `denied_actions`; a
 * call a deny rule refused also ends in ERROR, but the turn goes on (and a
 * later unrelated tool ERROR such as `read_file` on a directory does not erase
 * progress after the refused action).
 */
export type AgyTurnState = {
  progressSeq: number;
  failedTools: AgyFailedToolStep[];
};
export function newAgyTurnState(): AgyTurnState {
  return { progressSeq: 0, failedTools: [] };
}

/** One parser per vendor process: the state lives exactly one turn. */
export function createAgyTurnParser(): (obj: Json, sessionId: string) => HarnessEvent[] | null {
  const turn = newAgyTurnState();
  return (obj, sessionId) => parseAgyEvent(obj, sessionId, turn);
}

/**
 * Map an Antigravity CLI (`agy --output-format stream-json`, piped stdin) ND-JSON event
 * to normalized events. Field shapes are pinned by RECORDED fixtures captured
 * on agy 1.1.13 (fixtures/manifest.yaml): `init` / `step_update` / `result`,
 * with `step_update.step_type` an OPEN vocabulary
 * (user_input | agent_response | tool | checkpoint | finish | unknown | …).
 * Unknown step types are recognized no-ops (empty array, never a drop);
 * unknown TOP-LEVEL events return `null` so the run loop counts them.
 * Without a turn state (a single frame) a result with `denied_actions` is
 * judged as a turn that ended on the refusal.
 */
export function parseAgyEvent(
  obj: Json,
  sessionId: string,
  turn: AgyTurnState = newAgyTurnState(),
): HarnessEvent[] | null {
  const ts = nowIso();
  // A non-string `event` must not be COERCED: an object whose `toString` is
  // not callable throws, and the run loop would report a mid-stream parse
  // failure as "the harness failed to start" and drop the rest of the run.
  const event = typeof obj?.event === "string" ? obj.event : "";

  if (event === "init") {
    const nativeId = stringOrUndef(obj.conversation_id);
    const model = stringOrUndef(obj.init?.model);
    return [
      {
        type: "started",
        session_id: sessionId,
        ts,
        ...(model ? { observed_model: model } : {}),
        // The vendor conversation id IS the resumable native session
        // (`agy --conversation <id>`); surface it for INV-137 lane resume.
        ...(nativeId ? { payload: { native_session_id: nativeId } } : {}),
      },
    ];
  }

  if (event === "step_update") {
    const step = obj.step_update ?? {};
    const stepType = typeof step.step_type === "string" ? step.step_type : "";
    const events: HarnessEvent[] = [];

    if (stepType === "tool") {
      const info = step.tool_info ?? {};
      const name =
        typeof info.name === "string" && info.name
          ? info.name
          : typeof step.tool_name === "string" && step.tool_name
            ? step.tool_name
            : "tool";
      const target = boundedTarget(primaryToolTarget(info.parameters));
      // The recorded step_index is the same on a call's ACTIVE and DONE frames:
      // it is the invocation id that pairs them (and keys INV-043 recovery).
      const useId = Number.isInteger(step.step_index) ? `step-${step.step_index}` : undefined;
      const tool: ToolRef = {
        name,
        kind: toolKindFor(name),
        ...(useId ? { use_id: useId } : {}),
        target,
      };
      const state = typeof step.state === "string" ? step.state : "";
      if (state === "ACTIVE") turn.progressSeq += 1;
      if (state === "ERROR") {
        turn.failedTools.push({
          name,
          kind: tool.kind,
          isWrite: isWriteTool(name),
          seq: turn.progressSeq,
        });
      }
      if (state === "ACTIVE") {
        // ACTIVE/DONE arrive as a pair per call (fixture-pinned): ACTIVE is
        // the call, DONE the result.
        events.push({ type: "tool_call", session_id: sessionId, ts, text: name, tool });
      } else if (state === "ERROR") {
        // The step's own failure, returned to the model as its tool result, for
        // every cause: a refused call (recorded 1.5.0: a matching deny rule
        // ends the call, not the turn, #653) or any other failed step. A failed
        // step confirms no completed change, so a writer gets no file_change.
        const errorDetail = summarize(info.error) || "agy reported the tool step as ERROR";
        events.push({
          type: "tool_result",
          session_id: sessionId,
          ts,
          text: `tool_result: error: ${errorDetail}`,
          tool: { ...tool, status: "error", error_summary: errorDetail },
        });
      } else if (state === "DONE") {
        const errorDetail = summarize(info.error);
        if (errorDetail) {
          events.push({
            type: "tool_result",
            session_id: sessionId,
            ts,
            text: `tool_result: error: ${errorDetail}`,
            tool: { ...tool, status: "error", error_summary: errorDetail },
          });
        } else if (info.output === undefined || info.output === null) {
          // DONE is a lifecycle state, not proof a read returned content. Native
          // soft-denials have produced DONE without output before exiting zero.
          events.push({
            type: "status",
            session_id: sessionId,
            ts,
            text: `${name}: completed without reported output`,
            tool,
            payload: { native_tool_state: "DONE" },
          });
        } else {
          const output = summarize(info.output);
          events.push({
            type: "tool_result",
            session_id: sessionId,
            ts,
            text: "tool_result",
            tool: { ...tool, status: "ok", content_summary: output || undefined },
          });
          if (isWriteTool(name)) {
            // The write's companion of its own DONE result: the same step, completed.
            events.push({
              type: "file_change",
              session_id: sessionId,
              ts,
              tool: { ...tool, kind: "file", phase: "completed", status: "ok" },
              payload: { path: target, tool: name },
            });
          }
        }
      }
      // Any OTHER state (PENDING/CANCELLED/absent, or a future value) is a
      // recognized lifecycle no-op: claiming success for it would fabricate a
      // completed tool call — and, for a write-named tool, a file change that
      // never happened (Ф0 review #1).
    } else if (typeof step.text_delta === "string" && step.text_delta) {
      if (step.text_delta.trim()) turn.progressSeq += 1;
      // agent_response text is a stream FRAGMENT: across recorded tries every
      // typed final equals the exact concatenation of its narration frames,
      // across steps and tools, whitespace-only and repeated frames included.
      // Kept verbatim as non-final evidence; finality comes only from `result`.
      events.push({
        type: "message",
        session_id: sessionId,
        ts,
        text: step.text_delta,
        payload: { delta: true },
      });
    } else if (stepType === "error" || step.state === "ERROR") {
      // Non-tool error step (provisional until a terminal `result` or exit).
      // Emit structured non-quota error steps too so a later non-quota step
      // supersedes an earlier quota step when the process exits without
      // `result`, while a subsequent `result: SUCCESS` still clears both.
      // Tool steps stay in the branch above, and model prose in text_delta
      // never enters here.
      const stepError = step.error ?? step.error_message ?? step.error_details;
      const rateLimit = agyInferenceQuotaSignal(stepError, ts);
      const stepCode = typeof step.state === "string" && step.state ? step.state : "ERROR";
      events.push({
        type: "error",
        session_id: sessionId,
        ts,
        error: summarize(stepError) || "agy reported an error step",
        payload: { vendor_failure: agyVendorFailure(stepCode, stepError, "agy_step") },
        ...(rateLimit ? { rate_limit: rateLimit } : {}),
      });
    }
    // user_input / checkpoint / finish / unknown / future types: recognized
    // lifecycle no-ops. Step usage is deliberately NOT emitted: the recorded
    // fixtures prove the per-step usages sum EXACTLY to the terminal
    // aggregate, so emitting both counted every token twice (sol review).
    // The one authoritative usage event rides `result`.
    return events;
  }

  if (event === "result") {
    const r = obj.result ?? {};
    const status = typeof r.status === "string" ? r.status : "";
    const events: HarnessEvent[] = [];
    const usage = stepUsage(r.usage);
    const denied = status === "SUCCESS" ? deniedActionNames(r.denied_actions) : [];

    if (denied.length > 0 && !survivedDeniedActions(denied, turn)) {
      // The vendor ended this turn on an approval nobody could give (#818):
      // decided before any final, so the partial response never becomes one.
      events.push(...nonSuccessEvidence(r, sessionId, ts), {
        type: "error",
        session_id: sessionId,
        ts,
        error: `agy headless tool permission refused: ${denied.join(", ")}`,
        permission_denial: { permission: denied.join(","), source: AGY_RESULT_DENIAL_SOURCE },
        payload: { code: "permission_denied", denied_actions: denied },
      });
    } else if (status === "SUCCESS") {
      if (denied.length > 0)
        events.push(refusedActionsNote(sessionId, ts, denied, "the model continued and answered"));
      // Л-20: with a schema envelope the parsed object rides
      // `structured_output` while `response` concatenates prose AND the JSON;
      // serialize the parsed object as the typed final (codex model) instead
      // of parsing mixed text. Without a schema the final is `response`.
      // Only an OBJECT envelope is a structured final: `false`/`0`/`""` are
      // not envelopes and must fall through to the prose response (review #7).
      const structured =
        r.structured_output !== null && typeof r.structured_output === "object"
          ? r.structured_output
          : null;
      const finalText =
        structured !== null
          ? JSON.stringify(structured)
          : typeof r.response === "string"
            ? r.response
            : "";
      if (finalText.trim()) {
        events.push({
          type: "message",
          session_id: sessionId,
          ts,
          text: finalText,
          final: true,
          payload: {
            final_source: structured !== null ? "structured_output" : "result",
            ...(denied.length > 0 ? { refused_actions: denied } : {}),
          },
        });
      } else {
        // Empty output alone does not establish why the vendor gave no answer.
        events.push({
          type: "error",
          session_id: sessionId,
          ts,
          error: "agy reported SUCCESS with an empty response (no output produced; cause unknown)",
          payload: { code: "agy_empty_success" },
        });
      }
    } else {
      // A non-SUCCESS result is failure evidence, never answer material: the
      // model's own text rides exact, non-final retained evidence; the
      // vendor's status and error ride the error as its typed diagnostic.
      const rateLimit = agyInferenceQuotaSignal(r.error, ts);
      events.push(...nonSuccessEvidence(r, sessionId, ts), {
        type: "error",
        session_id: sessionId,
        ts,
        error: summarize(r.error) || `agy terminal status ${status || "unknown"}`,
        payload: { vendor_failure: agyVendorFailure(status, r.error) },
        ...(rateLimit ? { rate_limit: rateLimit } : {}),
      });
    }
    if (usage) events.push({ type: "usage", session_id: sessionId, ts, usage });
    return events;
  }

  return null;
}

/** The `permission_denial.source` of a turn the vendor ended on a refusal. */
export const AGY_RESULT_DENIAL_SOURCE = "agy_result_denied_actions";

/** Only a named file read establishes a refusal for the input watcher. */
export function isFileReadAction(action: string): boolean {
  return ["read_file", "read", "file_read", "readfile", "view_file"].includes(action.toLowerCase());
}

/** Match a `result.denied_actions` entry to a failed tool step by typed tool
 * kind/name only (INV-049: never by parsing error prose). Unknown action labels
 * match any failed step conservatively so an unrecognized refusal fails closed. */
function matchesDeniedAction(action: string, step: AgyFailedToolStep): boolean {
  const a = action.toLowerCase();
  const n = step.name.toLowerCase();
  if (a === n) return true;
  if (a === "command" || a === "run_command" || a === "shell" || a === "bash" || a === "terminal")
    return step.kind === "command";
  if (
    a === "write_file" ||
    a === "edit_file" ||
    a === "write" ||
    a === "edit" ||
    a === "file_write"
  )
    return step.isWrite;
  if (isFileReadAction(a) || a === "list_dir" || a === "search")
    return (step.kind === "file" && !step.isWrite) || step.kind === "search";
  if (a === "mcp" || a.startsWith("mcp_") || a.startsWith("mcp:") || a.startsWith("mcp/"))
    return step.kind === "mcp" || step.kind === "other";
  if (
    a === "read_url" ||
    a === "execute_url" ||
    a === "web" ||
    a === "browser" ||
    a === "fetch_url"
  )
    return step.kind === "web";
  return true;
}

/** True only when every listed denied action has a matching failed tool step in
 * this turn AND the model made progress (a later tool call or non-blank text)
 * after that action's last matching failed step. */
function survivedDeniedActions(denied: readonly string[], turn: AgyTurnState): boolean {
  return denied.every((action) => {
    let lastSeq = -1;
    for (const step of turn.failedTools) {
      if (matchesDeniedAction(action, step)) lastSeq = step.seq;
    }
    return lastSeq >= 0 && turn.progressSeq > lastSeq;
  });
}

/** The action names of `result.denied_actions`, read defensively, unique. */
export function deniedActionNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names = raw.map((item) => {
    const record = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    for (const key of ["action", "display_name"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.trim().slice(0, 64);
    }
    return "unknown";
  });
  return [...new Set(names)];
}

/** A non-error note naming actions agy refused in a run that still answered. */
export function refusedActionsNote(
  sessionId: string,
  ts: string,
  denied: readonly string[],
  how: string,
  extra: Record<string, unknown> = {},
): HarnessEvent {
  return {
    type: "status",
    session_id: sessionId,
    ts,
    text: `agy refused ${denied.join(", ")} in this run (not executed); ${how} without it`,
    payload: { code: "agy_permission_refused_actions", denied_actions: [...denied], ...extra },
  };
}

/** The `response` and object `structured_output` of a result that is no answer,
 * verbatim, as buffered (retained, never final or displayed) messages. */
export function nonSuccessEvidence(r: Json, sessionId: string, ts: string): HarnessEvent[] {
  const texts = [
    typeof r.response === "string" && r.response.trim() ? r.response : null,
    r.structured_output !== null && typeof r.structured_output === "object"
      ? JSON.stringify(r.structured_output)
      : null,
  ];
  return texts.flatMap((text, index) =>
    text === null
      ? []
      : [
          {
            type: "message" as const,
            session_id: sessionId,
            ts,
            text,
            payload: {
              buffered: true,
              non_success_result: true,
              ...(index === 1 ? { structured_output: true } : {}),
            },
          },
        ],
  );
}

/** The result's own terminal status (machine-readable, verbatim) and its error
 * words. Opaque evidence: nothing branches on either (VendorFailureEvidence). */
function agyVendorFailure(
  status: string,
  error: unknown,
  source = "agy_result",
): VendorFailureEvidence {
  const words =
    typeof error === "string"
      ? error
      : error === undefined || error === null
        ? ""
        : summarize(error);
  return {
    code: status && status.length <= 128 ? status : null,
    message: words.trim() ? redactSecrets(words).slice(0, 4000) : null,
    source,
  };
}

/** Tools that MUTATE the workspace. The regex catches the vendor's naming
 * convention; the allowlist covers proven writers whose names do not match
 * (`generate_image` writes an image file — Ф0 review #5). `sed_file` is
 * deliberately absent: whether it mutates on 1.1.13 is unverified, and
 * claiming a file change we cannot prove is the same defect class as #1. */
const WRITE_TOOL_NAMES = new Set(["generate_image"]);
const WRITE_TOOLS_RE = /write|edit|replace|apply|patch/i;
function isWriteTool(name: string): boolean {
  return WRITE_TOOL_NAMES.has(name) || WRITE_TOOLS_RE.test(name);
}

function toolKindFor(name: string): ToolKind {
  const n = name.toLowerCase();
  if (n.includes("command") || n.includes("shell") || n.includes("bash")) return "command";
  if (n.includes("search") || n.includes("grep") || n.includes("glob") || n.includes("list_dir"))
    return "search";
  if (n.includes("browser") || n.includes("url") || n.includes("web")) return "web";
  if (isWriteTool(n) || n.includes("read") || n.includes("file") || n.includes("view"))
    return "file";
  if (n.includes("mcp")) return "mcp";
  return "other";
}

/** The one human-meaningful target among agy's PascalCase tool parameters. */
function primaryToolTarget(parameters: unknown): string | undefined {
  if (!parameters || typeof parameters !== "object") return undefined;
  const p = parameters as Record<string, unknown>;
  for (const key of [
    "TargetFile",
    "AbsolutePath",
    "Path",
    "DirectoryPath",
    "CommandLine",
    "Query",
    "Url",
  ]) {
    const v = p[key];
    if (typeof v === "string" && v) return v;
  }
  return undefined;
}

/**
 * agy usage: {input_tokens, output_tokens, thinking_tokens, cache_read_tokens,
 * total_tokens}. `thinking_tokens` has no schema home and is deliberately
 * DROPPED (disclosed absence), never folded into output (PLAN R-9).
 */
export function parseAgyUsage(raw: unknown): HarnessEvent["usage"] | null {
  return stepUsage(raw);
}

function stepUsage(raw: unknown): HarnessEvent["usage"] | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const usage: NonNullable<HarnessEvent["usage"]> = {};
  if (typeof u.input_tokens === "number") usage.input_tokens = u.input_tokens;
  if (typeof u.output_tokens === "number") usage.output_tokens = u.output_tokens;
  if (typeof u.cache_read_tokens === "number") usage.cached_input_tokens = u.cache_read_tokens;
  return Object.keys(usage).length ? usage : null;
}

/** Bounded tool output or terminal detail. Tool output is what the model saw
 * and stays unmasked (INV-146); a terminal error is masked by the journal seam. */
function summarize(value: unknown): string {
  if (typeof value === "string")
    return value.trim() ? value.trim().replace(/\s+/g, " ").slice(0, 1000) : "";
  // A non-string detail (the vendor sometimes nests an object) must not be
  // silently dropped into a generic message (Ф0 review #7).
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value).trim().slice(0, 1000);
  } catch {
    return "";
  }
}

function boundedTarget(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  // The agent's own tool input (INV-146): bounded for display, never masked.
  return value.slice(0, 500);
}

function stringOrUndef(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}
