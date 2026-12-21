/**
 * Launch and follow-up reads of the Cursor plugin integration test
 * (scripts/cursor-itest.mjs), kept apart so both can be checked on scripted
 * replies. They only read the accepted job: nothing here launches again.
 */
import { isDeepStrictEqual } from "node:util";

/** A job or run state while work is still pending or under way. */
const LIVE_STATES = new Set(["queued", "running"]);
/** The states a job or run ends in; together with the live states they are every known state. */
const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
const hasId = (value) => typeof value === "string" && value.length > 0;

function replyTrailer(result) {
  if (result?.isError) return null;
  const text = result?.content?.[0]?.text;
  const summary = result?.structuredContent?.summary;
  if (typeof text !== "string" || typeof summary !== "string" || !summary.trim()) return null;
  const head = `${summary}\n\n`;
  return text.startsWith(head) ? text.slice(head.length).split("\n") : null;
}

/**
 * The handle in a tool reply that accepted a launch, even if the job failed
 * before binding or its latest state could not be read (null). Both known IDs
 * must match the text trailer; an ACK never proves a successful outcome.
 */
export function launchHandle(frame) {
  if (frame?.error) return null;
  const trailer = replyTrailer(frame?.result);
  const data = frame?.result?.structuredContent;
  if (!trailer || !hasId(data?.jobId)) return null;
  if (data.status !== null && !LIVE_STATES.has(data.status) && !TERMINAL_STATES.has(data.status))
    return null;
  if (data.runId != null) {
    if (!hasId(data.runId) || !trailer.includes(`runId: ${data.runId}`)) return null;
  } else if (data.status === "succeeded") {
    return null;
  }
  if (data.jobId !== data.runId && !trailer.includes(`jobId: ${data.jobId}`)) return null;
  return data;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read the accepted job through one read tool until it reaches a terminal
 * state, and return that reply. Until the daemon binds a run, a read of the job
 * id answers with that same id. The server checks the requested job against
 * the run's owner before projecting the canonical runId, with no jobId in
 * the read response. Pin that runId as soon as it is observed, or from the
 * launch itself if already bound. An unbound job can fail but cannot prove a
 * successful run; errors, unknown states and later identity changes stop the watch.
 */
export async function terminal(srv, launch, name, timeout, pause = sleep) {
  if (!launch) return null;
  let runId = launch.runId ?? null;
  const deadline = Date.now() + timeout;
  for (let id = 100; Date.now() < deadline; id++) {
    srv.send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: { runId: runId ?? launch.jobId } },
    });
    const frame = await srv.waitFor((m) => m.id === id, Math.min(30_000, deadline - Date.now()));
    const data = frame?.result?.structuredContent;
    if (frame?.error || frame?.result?.isError) return null;
    if (!hasId(data?.runId) || (runId !== null && data.runId !== runId)) return null;
    if (TERMINAL_STATES.has(launch.status) && data.status !== launch.status) return null;
    if (data.runId !== launch.jobId) runId = data.runId;
    if (LIVE_STATES.has(data.status)) await pause(500);
    else {
      return TERMINAL_STATES.has(data.status) && (data.status !== "succeeded" || runId !== null)
        ? frame.result
        : null;
    }
  }
  return null;
}

function succeededRunFacts(result, mode) {
  const data = result?.structuredContent;
  const facts = data?.runFacts;
  return !result?.isError &&
    data?.status === "succeeded" &&
    hasId(data.runId) &&
    facts?.run_id === data.runId &&
    facts.mode === mode &&
    facts.outcome?.lifecycle === "succeeded" &&
    facts.outcome.reason === null
    ? facts
    : null;
}

/** The fixture's deterministic answer must reach the MCP client as text. */
export function hasAskAnswer(result, expectedLine) {
  const deliverable = succeededRunFacts(result, "ask")?.deliverable;
  const data = result?.structuredContent;
  return (
    deliverable?.present === true &&
    deliverable.kind === "answer" &&
    typeof data.summary === "string" &&
    data.summary.split("\n").includes(expectedLine) &&
    replyTrailer(result)?.includes(`runId: ${data.runId}`) === true
  );
}

/** Check terminal gate execution independently of the argv in the contract. */
export function hasPassedTests(result, expectedCount) {
  const gates = succeededRunFacts(result, "agent")?.gates;
  return (
    gates?.configured === true &&
    gates.executed === true &&
    gates.state === "passed" &&
    gates.required === expectedCount &&
    gates.total === expectedCount
  );
}

/** inspect adds gate metadata to each command; compare only the original argv. */
export function matchesTestArgv(commands, expectedTests) {
  return (
    Array.isArray(commands) &&
    isDeepStrictEqual(
      commands.map(({ program, args }) => ({ program, args })),
      expectedTests,
    )
  );
}
