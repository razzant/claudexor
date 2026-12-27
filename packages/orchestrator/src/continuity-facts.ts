/**
 * Continuity FACTS (INV-137): the I/O-bearing helpers that feed the pure packet
 * builder (`continuity.ts`) — a thread turn's packet request, each earlier
 * turn's recorded output, the active-plan pointer, the git workspace anchor,
 * and the cached-or-fresh LLM summary resolution. Split out of the orchestrator
 * so the engine's chat surface stays under the readability ratchet; each is a
 * free function taking explicit, already-resolved inputs (no orchestrator
 * `this`), so they are directly unit-testable.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PlanQuestionsArtifact,
  RunFacts,
  RunOutcomeFacts,
  RunTelemetry,
  derivePlanReadiness,
  type CredentialProfile,
} from "@claudexor/schema";
import { readTextSafe } from "@claudexor/util";
import type { ArtifactStore } from "@claudexor/artifact-store";
import { supportsModelFamilySelectors } from "@claudexor/core";
import type { HarnessAdapter, ProcessingAdmission } from "@claudexor/core";
import {
  readSessionCapsule,
  readThreadSummary,
  recordedOutput,
  revParse,
  statusPorcelain,
  writeThreadSummary,
} from "@claudexor/workspace";
import {
  deltaTurns,
  planContinuation,
  summaryKey,
  type ContinuityAnchor,
  type ContinuityLane,
  type ContinuityPlanPointer,
  type ContinuityRequest,
  type ContinuityTurn,
  type ResolvedSummary,
} from "./continuity.js";
import { summarizeThreadPrefix, type SummaryRunParams } from "./continuity-summary.js";
import {
  hasMoveThreadCorrections,
  readRunExchanges,
  threadReversalCorrections,
  unheardAnswers,
} from "./continuation-evidence-io.js";
import { standardPrimaryCandidates } from "./runFactsPresentation.js";
import type { ThreadContinuityContext } from "./orchestrator.js";

type PriorRuns = Pick<ThreadContinuityContext, "priorTurns" | "recordedRunDir">;

/** Where a prior run's files are: this project's store, else the one that recorded
 * them (`recordedRunDir`). A run neither holds is named where this store would keep it. */
export function priorRunDir(ctx: PriorRuns, runId: string, store: ArtifactStore): string {
  const { root } = store.runPaths(runId);
  return existsSync(root) ? root : (ctx.recordedRunDir?.(runId) ?? root);
}

/** The run folders of a thread's earlier turns. */
export function priorRunDirs(ctx: PriorRuns | undefined, store: ArtifactStore): string[] {
  return (ctx?.priorTurns ?? []).flatMap(({ runId }) =>
    ctx && runId ? [priorRunDir(ctx, runId, store)] : [],
  );
}

/** Where a run leaves its answer: `answer.md` first, else a Deep Scan's report or a plan. */
const ANSWER_FILES = [...standardPrimaryCandidates("ask"), ...standardPrimaryCandidates("plan")]
  .filter(({ kind }) => kind !== "structured_output")
  .map(({ path }) => path);
/** What a run without a text writes there. An answer may say the same: only the run's own
 * `deliverable` fact tells them apart. */
const NO_OUTPUT = /^(# .+\s+)?\(no output\)$/;

/** A recorded file's text: null when there is none, undefined when it is there and could not
 * be read. */
function recordedText(path: string): string | null | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR" ? null : undefined;
  }
}

/** How a run ended, by its terminal facts (`final/run_facts.yaml`). */
function runEnd(root: string, store: ArtifactStore) {
  const path = join(root, "final", "run_facts.yaml");
  // Missing and unparsable facts claim nothing.
  const facts = store.readYaml<{
    run_id?: unknown;
    mode?: unknown;
    outcome?: { lifecycle?: unknown; reason?: unknown };
    deliverable?: { present?: unknown; path?: unknown; producer_attempt_id?: unknown };
  }>(path);
  const lifecycle = RunOutcomeFacts.shape.lifecycle.safeParse(facts?.outcome?.lifecycle).data;
  return {
    lifecycle,
    facts,
    unread: facts === null && recordedText(path) === undefined,
    expected: facts?.deliverable?.present === true ? facts.deliverable.path : null,
    // An answer that was written before the engine died is whole.
    cutOff:
      lifecycle === "cancelled" ||
      (lifecycle === "interrupted" && facts?.outcome?.reason !== "crash_interrupted"),
    /** The file holds an answer, not what stands there without one. */
    isAnswer: (answer: string) =>
      answer.trim() !== "" &&
      !(facts?.deliverable?.present === false && NO_OUTPUT.test(answer.trim())),
  };
}

/**
 * An earlier turn's recorded output for the packet (#405): its answer, when the
 * run wrote one (`ANSWER_FILES`) and no Stop or limit cut it off. Otherwise the
 * run's recorded output by the rule a `continueFrom` successor reads it by
 * (`recordedOutput`): its `final/retained-output.md` exactly as stored, else the
 * same projection of its event log when its terminal never wrote the file. It is
 * flagged so it is never shown as an answer: `ended` when the run's terminal
 * facts say it did not succeed, `unknown` when they cannot be read (missing or
 * unparsable), which claims nothing about how it ended. A successful run without
 * an answer has none to show. The file the text came from is named wherever the
 * packet cuts it; a turn that stopped without any text names its event log,
 * where any commands it ran are. A file that is there and cannot be read is named
 * as such (`unread`), never passed off as a turn that recorded nothing.
 */
function priorTurnOutput(
  root: string | null,
  end: ReturnType<typeof runEnd> | null,
): Omit<ContinuityTurn, "id" | "prompt"> {
  if (!root || !end) return { outputText: "" };
  const unread = (outputSource: string) =>
    ({ outputText: "", outputSource, noFinalAnswer: "unread", incomplete: true }) as const;
  // Its facts could not be read, or its whole folder is out of reach (an expired run keeps one).
  const incomplete = end.unread || !existsSync(root) ? { incomplete: true as const } : {};
  for (const file of end.cutOff ? [] : ANSWER_FILES) {
    const outputSource = join(root, file);
    const outputText = recordedText(outputSource);
    if (outputText === undefined || (file === end.expected && !outputText?.trim()))
      return unread(outputSource);
    if (outputText !== null && end.isAnswer(outputText))
      return { outputText, outputSource, ...incomplete };
  }
  if (end.lifecycle === "succeeded") return { outputText: "" };
  const recorded = recordedOutput(root);
  // A late Stop can leave the selected text in place. If neither retention
  // source has it, preserve the named artifact as unfinished evidence.
  if (!recorded && end.cutOff) {
    const file = ANSWER_FILES.find((path) => path === end.expected);
    if (file) {
      const outputSource = join(root, file);
      const outputText = recordedText(outputSource);
      if (!outputText?.trim()) return unread(outputSource);
      return { outputText, outputSource, noFinalAnswer: "ended", ...incomplete };
    }
  }
  const log = join(root, "events.jsonl");
  if (!recorded && recordedText(log) === undefined) return unread(log);
  const outputSource = recorded?.source ?? (existsSync(log) ? log : undefined);
  return {
    outputText: recorded?.text ?? "",
    ...(outputSource ? { outputSource } : {}),
    noFinalAnswer: end.lifecycle ? "ended" : "unknown",
    ...incomplete,
  };
}

/** The run's copy of the plan it was sent to implement (INV-081): the thread may have a later one. */
function implementedPlan(root: string | null): Pick<ContinuityTurn, "implementedPlan"> {
  const path = root && join(root, "context", "PLAN.md");
  return path && existsSync(path) ? { implementedPlan: path } : {};
}

/** What a told turn's agents asked the user (INV-137), without what the lane's own `session` is
 * known to have already. An unread log is told as such each time. It does not make the turn
 * `incomplete`: no summary is made from exchanges, so a kept one hides nothing of them. */
async function askedInTurn(
  root: string | null,
  session: string | null,
  harness: string,
): Promise<Pick<ContinuityTurn, "exchanges">> {
  const exchanges = root ? await readRunExchanges(root, { session, harness }) : null;
  return exchanges && (exchanges.items.length || exchanges.unread) ? { exchanges } : {};
}

/** The thread's most recent plan (INV-137 packet section), by the rule its turn is told by. One
 * that cannot be read now is still the latest: an older one never stands in for it. */
function activePlanPointer(ctx: PriorRuns, store: ArtifactStore): ContinuityPlanPointer | null {
  for (let i = ctx.priorTurns.length - 1; i >= 0; i -= 1) {
    const runId = ctx.priorTurns[i].runId;
    if (!runId) continue;
    const root = priorRunDir(ctx, runId, store);
    const finalDir = join(root, "final");
    const planText = recordedText(join(finalDir, "plan.md"));
    if (planText === null) continue;
    const end = runEnd(root, store);
    if (end.cutOff || (planText !== undefined && !end.isAnswer(planText))) continue;
    const questions = readTextSafe(join(finalDir, "questions.json"));
    let readiness = "unverified";
    if (questions) {
      try {
        readiness = derivePlanReadiness(PlanQuestionsArtifact.parse(JSON.parse(questions))).state;
      } catch {
        readiness = "unverified";
      }
    }
    return { path: join(finalDir, "plan.md"), readiness, planRunId: runId };
  }
  return null;
}

type RecordedFacts = ReturnType<typeof runEnd>["facts"];

/** Deep Scan leaves final_attempt_id empty. Its report can still have one
 * producer (a reducer or a sole scout), named in the packet's terminal facts. */
function answerOwner(runId: string, root: string, store: ArtifactStore, recorded?: RecordedFacts) {
  const read = (name: string) => store.readYaml(join(root, "final", name));
  const telemetry = RunTelemetry.safeParse(read("telemetry.yaml")).data;
  const facts = telemetry ? null : RunFacts.safeParse(recorded ?? read("run_facts.yaml")).data;
  const id = telemetry
    ? (telemetry.final_attempt_id ?? recorded?.deliverable?.producer_attempt_id)
    : facts?.deliverable.producer_attempt_id;
  if (typeof id !== "string" || !id || (telemetry ?? facts)?.run_id !== runId) return null;
  const winner = telemetry?.attempts.findLast((a) => a.attempt_id === id);
  const producer = facts?.participants.attempts.find((a) => a.attempt_id === id);
  const harness = winner?.harness_id ?? producer?.harness_id;
  if (!harness || !(winner?.outcome.deliverable_present ?? producer?.deliverable_present))
    return null;
  return { attemptId: id, harness, profileId: winner?.profile_id ?? null };
}

/** Older releases marked a start as seen. Keep the capsule for checking that
 * mark only. A later try of the same attempt can answer without naming a session,
 * leaving the earlier try's holder in the capsule. */
function checkpointAnswer(runId: string, root: string, store: ArtifactStore) {
  const owner = answerOwner(runId, root, store);
  if (!owner) return null;
  const { attemptId: id, harness, profileId } = owner;
  const capsule = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)
    ? readSessionCapsule(join(root, "attempts", id))
    : null;
  const differentTry =
    profileId && capsule?.holderProfileId && profileId !== capsule.holderProfileId;
  const session = !differentTry && capsule?.harness === harness ? capsule : null;
  return {
    owner,
    harness,
    profileId: profileId ?? session?.holderProfileId ?? null,
    sessionId: session?.nativeSessionId,
  };
}

/** Migration can leave the same turn marked both with and without its login's id. */
function answeringMark(at: ContinuityLane[]): ContinuityLane | null {
  if (at.length === 1) return at[0];
  if (at.length !== 2 || at[0].harness !== at[1].harness) return null;
  const named = at.filter((c) => c.profileId !== null);
  return named.length === 1 ? named[0] : null;
}

/**
 * The packet request of a thread turn on its resolved lane (INV-137): that
 * lane's checkpoint, the lane that ran the prior head, the active plan and the
 * workspace anchor. A prior turn's recorded output is read only for the turns
 * the lane is told about (`deltaTurns`); reading it can parse a whole event log,
 * and a turn the lane's native session already holds is never rendered (#405).
 * `otherFolder`: this harness's saved session does not belong to `repoRoot`; a
 * told turn another project's store holds says the same of its work.
 * `startAnchor`: the anchor a later try keeps from the attempt's start; unset, it is read here.
 * `session`: the native session the lane resumes. It may lack an answer to its own question.
 */
export async function threadContinuityRequest(
  ctx: PriorRuns & Pick<ThreadContinuityContext, "laneCheckpoints" | "incompleteOrder">,
  lane: ContinuityLane,
  nativeResumeAvailable: boolean,
  store: ArtifactStore,
  repoRoot: string,
  otherFolder = false,
  startAnchor?: ContinuityAnchor | null,
  session: string | null = null,
): Promise<ContinuityRequest> {
  const checkpoint = ctx.laneCheckpoints.find(
    (c) => c.harness === lane.harness && (c.profileId ?? null) === lane.profileId,
  );
  const marked = checkpoint ? ctx.priorTurns.findIndex((t) => t.id === checkpoint.turnId) : -1;
  const markedRun = nativeResumeAvailable ? ctx.priorTurns[marked]?.runId : null;
  const answered = markedRun
    ? checkpointAnswer(markedRun, priorRunDir(ctx, markedRun, store), store)
    : null;
  const headTurnId = ctx.priorTurns.at(-1)?.id;
  // A later turn can move the same session. Without a recorded session id
  // (e.g. Plan), trust an account conflict only at the head or while the
  // other account still holds its own mark at that turn.
  const otherAccount =
    answered?.profileId &&
    lane.profileId &&
    answered.profileId !== lane.profileId &&
    (checkpoint?.turnId === headTurnId ||
      ctx.laneCheckpoints.some(
        (c) =>
          c.turnId === checkpoint?.turnId &&
          c.harness === answered.harness &&
          c.profileId === answered.profileId,
      ));
  const missed =
    answered &&
    (answered.harness !== lane.harness ||
      (answered.sessionId && session ? answered.sessionId !== session : otherAccount));
  // This turn itself was missed. Keep the native prefix before it.
  const laneCheckpointTurnId = missed
    ? (ctx.priorTurns[marked - 1]?.id ?? null)
    : (checkpoint?.turnId ?? null);
  const delta = deltaTurns({
    priorTurns: ctx.priorTurns,
    laneCheckpointTurnId,
    nativeResumeAvailable,
  });
  const told = new Set(delta.map((t) => t.id));
  const currentCheckpoint = nativeResumeAvailable && laneCheckpointTurnId === headTurnId;
  const correctionEvidence = ctx.priorTurns.flatMap((turn) => {
    if (!turn.runId || (!told.has(turn.id) && turn.id !== laneCheckpointTurnId)) return [];
    const root = priorRunDir(ctx, turn.runId, store);
    if (currentCheckpoint && !told.has(turn.id) && !hasMoveThreadCorrections(root)) return [];
    const corrections = threadReversalCorrections(root);
    return corrections.length
      ? [
          {
            source: join(root, "events.jsonl"),
            text: corrections.map((entry) => entry.text).join("\n\n"),
          },
        ]
      : [];
  });
  const moved = ({ runId }: { runId: string | null }) =>
    runId !== null && priorRunDir(ctx, runId, store) !== store.runPaths(runId).root;
  const priorTurns: ContinuityTurn[] = [];
  let unheard: ContinuityRequest["unheardAnswers"];
  // Rejecting a resume can erase the answering lane's mark. Locate the last delivery
  // in execution order using the terminal facts the packet already reads. A gap
  // without a mark cannot establish that an older account still answered last.
  const marks = new Set(ctx.laneCheckpoints.map((c) => c.turnId));
  type Source = { index: number; root?: string | null; facts?: RecordedFacts };
  const readTurn = (index: number) => {
    const { id, runId } = ctx.priorTurns[index];
    const root = runId && priorRunDir(ctx, runId, store);
    const end = root ? runEnd(root, store) : null;
    const present = end?.facts?.deliverable?.present;
    // Only a known non-delivery (undefined) lets us look past this turn. A gap (null) stops us.
    let source: Source | null | undefined;
    if (
      !end?.lifecycle ||
      end.facts?.run_id !== runId ||
      (end.lifecycle === "succeeded" && typeof present !== "boolean")
    )
      source = marks.has(id) ? { index, root } : null;
    else if (end.lifecycle === "succeeded") {
      if (present) source = { index, root, facts: end.facts };
      // Ask (including Deep Scan) can finish empty with noChanges=false.
      else if (end.facts?.mode !== "ask" && marks.has(id)) source = { index };
    }
    return { root, end, source };
  };
  let last: Source | null | undefined;
  // One log at a time: a new lane is told every turn.
  for (const [index, { id, prompt, runId }] of ctx.priorTurns.entries()) {
    if (!told.has(id)) {
      if (marks.has(id)) last = { index };
      priorTurns.push({ id, prompt, outputText: "" });
      if (runId && session && id === laneCheckpointTurnId) {
        const root = priorRunDir(ctx, runId, store);
        const text = await unheardAnswers(root, { session, harness: lane.harness });
        if (text) unheard = { source: join(root, "events.jsonl"), text };
      }
      continue;
    }
    const { root, end, source } = readTurn(index);
    if (source !== undefined) last = source;
    priorTurns.push({
      id,
      prompt,
      ...priorTurnOutput(root, end),
      ...implementedPlan(root),
      ...(await askedInTurn(root, session, lane.harness)),
    });
  }
  // If the packet would rely on an unconfirmed start mark, check its receipt.
  // Only a proven non-delivery warrants looking further back, for disclosure alone.
  if (delta.length && !ctx.incompleteOrder && markedRun && !answered && last?.index === marked) {
    for (let i = marked; i >= 0; i -= 1) {
      last = readTurn(i).source;
      if (last !== undefined) break;
    }
  }
  // At most one selected attempt beyond the resumed lane's own checkpoint.
  let headOwner: ContinuityLane | null = null;
  if (last && !ctx.incompleteOrder) {
    const { index, root, facts } = last;
    const producer = facts?.deliverable?.producer_attempt_id;
    const { id, runId } = ctx.priorTurns[index];
    const mark = answeringMark(ctx.laneCheckpoints.filter((c) => c.turnId === id));
    const resumed = index === marked && nativeResumeAvailable;
    const owner = resumed
      ? answered?.owner
      : runId && root
        ? answerOwner(runId, root, store, facts)
        : null;
    // A mark follows a moved session. Its original account is not another switch.
    if (!owner || (resumed && mark && !missed)) headOwner = mark;
    else if (producer == null || owner.attemptId === producer)
      headOwner = !owner.profileId && mark?.harness === owner.harness ? mark : owner;
  }
  return {
    lane,
    correctionEvidence,
    ...(unheard ? { unheardAnswers: unheard } : {}),
    otherFolder: otherFolder || delta.some(moved),
    priorTurns,
    laneCheckpointTurnId,
    nativeResumeAvailable,
    // An undisclosed profile alone cannot prove a switch within one harness.
    priorHeadLane:
      headOwner && (headOwner.profileId || headOwner.harness !== lane.harness)
        ? { harness: headOwner.harness, profileId: headOwner.profileId ?? null }
        : null,
    activePlan: delta.length ? activePlanPointer(ctx, store) : null,
    anchor: startAnchor === undefined ? await workspaceAnchor(repoRoot) : startAnchor,
  };
}

/** Best-effort workspace observations: an unread HEAD or dirty count is null,
 * never proof of an unborn or clean tree, and never a reason to drop the packet. */
export async function workspaceAnchor(repoRoot: string): Promise<ContinuityAnchor> {
  let headSha: string | null = null;
  try {
    headSha = await revParse(repoRoot, "HEAD");
  } catch {
    headSha = null;
  }
  let dirtyCount: number | null = null;
  try {
    dirtyCount = (await statusPorcelain(repoRoot)).split("\n").filter((l) => l.trim()).length;
  } catch {
    dirtyCount = null;
  }
  return { headSha, dirtyCount };
}

export interface ContinuitySummaryInputs {
  req: ContinuityRequest;
  /** The lane's own model, on a route whose request must name one (#395), or
   * the lane's `family/<key>` selector (resolved only when a summary is sent). */
  model?: string | undefined;
  /** The lane's effective effort; read only with a `family/<key>` model. */
  effort?: string | null | undefined;
  /** Present only for a thread turn; a non-thread run gets no summary. */
  threadId: string | undefined;
  /** Project root that keys the summary cache (matches the lane-home keying). */
  projectRoot: string;
  /** Read-only working directory for the bounded pass (the execution root). */
  cwd: string;
  /** The enclosing run's own `context/`, for a transcript a lane's stdin cannot carry. */
  inputFileDir?: string | null;
  /** The lane's harness adapter, or undefined when unavailable (→ fallback). */
  adapter: HarnessAdapter | undefined;
  credentialProfile: CredentialProfile | null;
  authPreference: "subscription" | "api_key" | "auto";
  /** Scoped lane-home env so the pass authenticates on the lane's own account. */
  laneEnv: Record<string, string>;
  envInheritance: "mirror_native" | "clean";
  signal?: AbortSignal;
  processing?: Pick<
    import("@claudexor/schema").HarnessRunSpec,
    | "processing_preference"
    | "processing"
    | "processing_cost_basis"
    | "processing_allow_paid"
    | "prompt_cache_ttl"
  >;
  processingAdmission?: ProcessingAdmission;
  physicalDispatchStarted?: () => void;
  credentialObserverFactory?: import("@claudexor/core").CredentialExecutionObserverFactory;
  billingVerificationForProfile?: import("./modelGovernance.js").ModelGovernedRoute["billingVerificationForProfile"];
  paidFallback?: import("./modelGovernance.js").ModelGovernedRoute["paidFallback"];
  /** A withheld $0 Ask's mode and pin, carried to the summary's own send gate. */
  diagnosticGeneration?: import("./modelGovernance.js").ModelGovernedRoute["diagnosticGeneration"];
  quotaAdmission?: import("./modelGovernance.js").ModelGovernedRoute["quotaAdmission"];
  familyMemberBlock?: SummaryRunParams["familyMemberBlock"];
  quotaSnapshots?: () => readonly import("@claudexor/schema").QuotaSnapshot[];
  authRouteEstimate?: import("./modelGovernance.js").ModelGovernedRoute["authRouteEstimate"];
  authModes?: import("./family-account-admission.js").DeclaredAuthModes;
}

/**
 * Resolve the cached-or-fresh LLM summary for a packet's `summaryPrefix`
 * (INV-137, V9c). Returns the summary to inject, or null when that prefix is
 * empty, no adapter is available, or summarization fails/times out — in
 * every null case the caller keeps the mechanical one-liner collapse. Owns its
 * OWN try/catch: a summary failure must never drop the whole packet.
 */
export async function resolveContinuitySummary(
  inputs: ContinuitySummaryInputs,
): Promise<ResolvedSummary | null> {
  if (!inputs.threadId) return null;
  try {
    const plan = planContinuation(inputs.req);
    if (!plan.summaryPrefix.length) return null;
    const { threadId, projectRoot } = inputs;
    // Cache hit: a summary made from exactly these turns.
    const key = summaryKey(plan.summaryPrefix);
    const cached = readThreadSummary(projectRoot, threadId, key);
    if (cached) return { key, text: cached };
    if (!inputs.adapter) return null;
    const text = await summarizeThreadPrefix({
      adapter: inputs.adapter,
      ...(inputs.model ? { model: inputs.model } : {}),
      ...(inputs.effort ? { effort: inputs.effort } : {}),
      turns: plan.summaryPrefix,
      cwd: inputs.cwd,
      inputFileDir: inputs.inputFileDir ?? null,
      env: inputs.laneEnv,
      credentialProfile: inputs.credentialProfile,
      authPreference: inputs.authPreference,
      envInheritance: inputs.envInheritance,
      signal: inputs.signal,
      processing: inputs.processing,
      processingAdmission: inputs.processingAdmission,
      physicalDispatchStarted: inputs.physicalDispatchStarted,
      credentialObserverFactory: inputs.credentialObserverFactory,
      billingVerificationForProfile: inputs.billingVerificationForProfile,
      paidFallback: inputs.paidFallback,
      diagnosticGeneration: inputs.diagnosticGeneration,
      quotaAdmission: inputs.quotaAdmission,
      familyMemberBlock: inputs.familyMemberBlock,
      quotaSnapshots: inputs.quotaSnapshots,
      authRouteEstimate: inputs.authRouteEstimate,
      authModes: inputs.authModes,
    });
    if (!text) return null;
    // Kept, it would stand for these turns after what is missing can be read again.
    if (!plan.summaryPrefix.some((turn) => turn.incomplete))
      writeThreadSummary(projectRoot, threadId, key, text);
    return { key, text };
  } catch {
    return null;
  }
}

/** The lane facts a summary send is judged by at its own gate: an Ask's
 * withheld-$0 mode and pin, and the quota projection for a family member
 * keyed by the lane's own route estimate and declared modes. */
export function summaryRouteFacts(
  route: SummaryRoute | undefined,
  quotaSnapshots: ContinuitySummaryInputs["quotaSnapshots"],
): Pick<ContinuitySummaryInputs, SummaryRouteFact | "quotaSnapshots"> {
  return {
    diagnosticGeneration: route?.diagnosticGeneration,
    quotaAdmission: route?.quotaAdmission,
    familyMemberBlock: route?.familyMemberBlock,
    authRouteEstimate: route?.authRouteEstimate,
    authModes: route?.authModes,
    quotaSnapshots,
  };
}
type SummaryRouteFact =
  | "diagnosticGeneration"
  | "quotaAdmission"
  | "authRouteEstimate"
  | "authModes"
  | "familyMemberBlock";
type SummaryRoute = Pick<import("./orchestrator.js").RoutedAdapter, SummaryRouteFact>;

/** The model (and, on a route whose id carries the level, its effort) a thread
 * summary send names: the CURRENT attempt's effective model and effort when the
 * caller has them (a fallback from a native id to a family, or back, included),
 * else the run's. Such a route's id is prepared only on a cache miss, on the
 * summary's own account, never taken from an earlier receipt. */
export function continuitySummaryModel(
  adapter: HarnessAdapter | undefined,
  runInput: { models?: Record<string, string>; effort?: string; efforts?: Record<string, string> },
  harnessId: string,
  attempt?: { model_hint?: string | null; effort_hint?: string | null },
): { model?: string | undefined; effort?: string | null } {
  const current = attempt !== undefined && "model_hint" in attempt;
  const model = (current ? attempt.model_hint : runInput.models?.[harnessId]) ?? undefined;
  // A route whose id carries the level names its model and level, native or family.
  if (adapter && supportsModelFamilySelectors(adapter) && model)
    // run-input-resolution already folds the harness config default into efforts.
    return {
      model,
      effort: current
        ? (attempt.effort_hint ?? null)
        : (runInput.efforts?.[harnessId] ?? runInput.effort ?? null),
    };
  return { model: adapter?.modelRequirement && model };
}
