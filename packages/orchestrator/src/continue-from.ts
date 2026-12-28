/**
 * The first try of a `continueFrom` successor (PLAN §2.3, INTERFACES §1 + §7).
 *
 * The in-run controller (`inrun-continuity.ts`) continues later tries of ONE
 * attempt; a successor run continues a terminal PREDECESSOR. Its first try is
 * planned here, once per run, through the same two planner functions: the
 * predecessor's session capsule, terminal `resumable` facts and evidence
 * decide the carrier; the spec is composed the way the controller composes a
 * continued try (a native carrier never resends the original prompt — the
 * notice plus the caller's text ride the user prompt; a packet re-briefs a
 * fresh session with the evidence index); the capsule is written into the
 * successor's attempt, so its later tries resume the same session; and the
 * controller is seeded with the predecessor's sticky `acted` and this try's
 * receipt (`from` = the predecessor, `same_root` / `different_root`), which
 * it emits when the try settles, with THIS try's attested model.
 *
 * A successor's work order is the chain's: the predecessor's work order plus
 * the caller's continuation text, recorded as `context/work-order.md` so the
 * next link reads one file instead of walking the chain. The receipt names the
 * actual source run, attempt and profile (an ancestor when the requested head
 * left no carrier); the requested head stays in the run's `continueFrom`.
 * Later attempts of the same run continue the recorded plan instead
 * (`continuation-later.ts`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactStore } from "@claudexor/artifact-store";
import { NATIVE_SESSION_SOURCE_CHANGED, supportsModelContextSelectors } from "@claudexor/core";
import {
  HarnessRunSpec as HarnessRunSpecSchema,
  isModelContextSelector,
  isModelFamilySelector,
  type RunResumable,
  type HarnessRunSpec,
  type ContinuationSources,
  type ResumableCause,
  type RunContinuityReceipt,
} from "@claudexor/schema";
import { orderedAppender, readTextSafe } from "@claudexor/util";
import {
  credentialInChain,
  ownsContinuationSource,
  readContinuationEvidence,
  retainedEnvelopeInChain,
  type RecordedCredential,
} from "@claudexor/workspace";
import {
  decideCarrier,
  prepareCarrier,
  type CarrierFacts,
  type CarrierPreference,
} from "./carrier-planner.js";
import type { RunContinuation } from "./continuation-custody.js";
import {
  buildEvidenceIndex,
  readlessWorkOrder,
  type PredecessorEvidenceSource,
} from "./continuation-evidence.js";
import {
  collectEvidenceIndexInput,
  diffStatFromPatch,
  recordedFolderNote,
} from "./continuation-evidence-io.js";
import { continuationNotice, packetContinuationPrompt } from "./continuity-notice.js";
import { unconfirmedContinuationInputs } from "./continuation-input.js";
import { InRunContinuity } from "./inrun-continuity.js";
import { outsideSession, tellEarlierAnswers } from "./inrun-continuity-answers.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";
import { routeListsModel } from "./modelGovernance.js";
import {
  predecessorHolder,
  profileRef,
  retireMovedSource,
  uncertainInputFor,
  type ContinuedTry,
} from "./inrun-continuity-carrier.js";
import {
  claudeMovePreference,
  PendingMove,
  prepareMovedSpec,
  UNCONFIRMED_WRITER_NOTE,
} from "./moved-session.js";
import { claudeSourceWritersGone } from "./claude-writer-proof.js";
import { emitMoveCustodyStatus } from "./laneStreamEvents.js";
import { openLaterAttempt } from "./continuation-later.js";
import {
  discloseRootRefusal,
  resumeRootRefusal,
  sameTree,
  workedElsewhere,
} from "./native-session-root.js";
import type { AttemptTelemetry } from "./attemptTelemetry.js";
import { readSessionCapsule, writeSessionCapsule } from "./session-capsule.js";

/** The predecessor a successor continues, resolved by the daemon from its own records. */
export interface ContinueFromSource {
  runId: string;
  /** Absolute run directory of the predecessor. */
  runDir: string;
  /** The lifecycle the predecessor ended with. */
  state: string;
  /** The predecessor's work order: every prompt of its chain, root first. */
  workOrder: string;
  preference: CarrierPreference;
  /** Earlier chain links, newest first; a refused head may own no carrier yet. */
  ancestors?: ContinuationSources;
  /** Earlier trees already expired; disclosed but never read as evidence. */
  expiredAncestors?: string[];
  /** A command edge without an address; retained journals may still resolve it. */
  unresolvedAncestors?: string[];
  /** Captured before inheritance/defaults; a caller-selected model always wins. */
  inheritModel?: boolean;
  /** Inherited project scope, used only when no capsule/workspace records the root. */
  scopeRoot?: string;
}

const WORK_ORDER_FILE = join("context", "work-order.md");

/** What the predecessor left behind, read from its run directory. */
interface PredecessorFacts {
  /** The run these facts were read from (an ancestor when the head has no carrier). */
  runId: string;
  /** Attempt whose evidence the index reads (the one holding the session, else the final one). */
  attemptId: string;
  /** Every attempt of that run with recorded harness events, in order. */
  attempts: string[];
  /** The attempts whose work the held session never received. */
  uncovered: string[];
  runDir: string;
  capsule: ReturnType<typeof readSessionCapsule>;
  /** Recorded history quality of the capsule's session (null without a capsule). */
  sessionMemory: RunContinuityReceipt["memory"] | null;
  /** The credential that session started on, when this very run recorded its start. */
  credential: RecordedCredential | null;
  /** The run and attempt that session was resumed from, when this run never started it. */
  resumedFrom: RunContinuityReceipt["from"] | null;
  resumable: RunResumable | null;
  cause: ResumableCause;
  acted: boolean;
  hasEvidence: boolean;
  /** This run is its own continuation source (`ownsContinuationSource`). */
  ownsSource: boolean;
  observedModel: string | null;
  profileId: string | null;
  workOrder: string;
  output: string;
  diffStat: string | null;
  /** Where the predecessor's work lived, by name, when known: a link in it may lead elsewhere
   * by now. The real folder recorded with `capsule` comes first (`sameTree`). */
  root: string | null;
}

function readSource(from: ContinueFromSource): PredecessorFacts {
  const evidence = readContinuationEvidence(from.runDir);
  const {
    resumable,
    held,
    sessionMemory,
    credential,
    resumedFrom,
    attemptId,
    attempts,
    uncovered,
    attempt,
    observedModel,
    patch,
    output,
    hasEvidence,
  } = evidence;
  const cause: ResumableCause =
    resumable?.cause ??
    (from.state === "interrupted"
      ? "host_restart"
      : from.state === "cancelled"
        ? "cancelled"
        : "other");
  return {
    runId: from.runId,
    attemptId,
    attempts,
    uncovered,
    runDir: from.runDir,
    capsule: held?.capsule ?? null,
    sessionMemory,
    credential,
    resumedFrom,
    resumable: resumable ?? null,
    cause,
    // Sticky `acted` of the predecessor: its terminal block lists `packet`
    // exactly when it acted; without the block, the evidence decides.
    acted: resumable
      ? resumable.carriers.includes("packet")
      : hasEvidence || from.state === "succeeded",
    hasEvidence,
    ownsSource: ownsContinuationSource(evidence),
    observedModel,
    profileId: held?.capsule.holderProfileId ?? attempt?.profile_id ?? null,
    // Remove only the newline the work-order writer adds to the caller's text.
    workOrder:
      readTextSafe(join(from.runDir, WORK_ORDER_FILE))?.replace(/\n$/, "") || from.workOrder,
    output,
    diffStat: diffStatFromPatch(patch),
    root: held?.capsule.cwd ?? resumable?.workspace.root ?? from.scopeRoot ?? null,
  };
}

/** Every readable run of the chain, newest first, each read once. */
function readChain(from: ContinueFromSource): PredecessorFacts[] {
  return [from, ...(from.ancestors ?? [])].map((source) =>
    readSource({ ...from, ...source, scopeRoot: source.scopeRoot }),
  );
}

/**
 * Open the attempt's continuation controller. For the first candidate attempt
 * of a `continueFrom` successor, plan the carrier of its first try and return
 * the composed spec. `continuation.from` is consumed here, so nothing re-plans
 * the predecessor's carrier: a later fallback or D-16d checkpoint attempt
 * (`deps.later`) continues the recorded plan through the evidence index, and
 * every other attempt (synthesis, repair) gets the controller for its own prompt,
 * which tells what the attempts before it asked the user.
 */
export async function openContinuity(
  deps: InRunContinuityDeps,
  first: {
    spec: HarnessRunSpec;
    continuation: RunContinuation | undefined;
    store: ArtifactStore;
    telemetry: Pick<AttemptTelemetry, "requestedModel">;
  },
): Promise<{ continuity: InRunContinuity; spec: HarnessRunSpec }> {
  const { spec, continuation, store } = first;
  const from = continuation?.from;
  if (continuation?.planned && !from && deps.later) {
    // The plan's evidence index reads this run's journals raw: they land first.
    await orderedAppender.settledUnder(deps.runDir);
    return openLaterAttempt(deps, { spec, later: deps.later }, continuation.planned);
  }
  if (!continuation || !from) {
    const told = await tellEarlierAnswers(deps, spec);
    return { continuity: new InRunContinuity(told.deps), spec: told.spec };
  }
  continuation.from = null;
  const chain = readChain(from);
  // A head that left no source of its own defers to its nearest ancestor that did.
  const owner = chain.find((facts) => facts.ownsSource) ?? chain[0]!;
  const pred: PredecessorFacts = { ...owner, workOrder: chain[0]!.workOrder };
  const completed = pred.resumable === null && from.state === "succeeded";
  const route = deps.route;
  const model = await continuationModel({
    explicitModel: Boolean(deps.explicitModel),
    inheritModel: Boolean(from.inheritModel),
    requested: spec.model_hint,
    contextSelectors: supportsModelContextSelectors(deps.adapter),
    observed: pred.observedModel,
    listed: route ? (observed) => routeListsModel(route, spec, observed) : null,
  });
  const callerText = deps.workOrder;
  const workOrder = [pred.workOrder, callerText].filter((text) => text.trim()).join("\n\n");
  await store.writeTextAsync(join(deps.runDir, WORK_ORDER_FILE), `${workOrder}\n`);
  // Another harness cannot resume this session: the evidence index carries it.
  const priorCapsule = pred.capsule?.harness === deps.adapter.id ? pred.capsule : null;
  // A terminal may hide the carrier while custody is unresolved. The exact
  // attempt's private capsule still identifies the journal; it never grants resume on its own.
  const custodyCapsule =
    priorCapsule ??
    (deps.adapter.continuity?.settledMove
      ? readSessionCapsule(join(pred.runDir, "attempts", pred.attemptId))
      : null);
  const settled =
    custodyCapsule?.harness === deps.adapter.id
      ? await deps.adapter.continuity?.settledMove?.({
          nativeSessionId: custodyCapsule.nativeSessionId,
          runId: pred.runId,
          attemptId: pred.attemptId,
        })
      : undefined;
  const targetId = spec.credential_profile?.profile_id ?? null;
  const handover = settled?.kind === "verified" ? settled : null;
  const unverified =
    settled?.kind === "unverified" &&
    (settled.code !== NATIVE_SESSION_SOURCE_CHANGED ||
      !priorCapsule ||
      priorCapsule.holderProfileId !== targetId);
  const capsule: PredecessorFacts["capsule"] =
    handover && (priorCapsule || handover.outcome === "reversed")
      ? handover.capsule
      : unverified
        ? null
        : priorCapsule;
  if (unverified) {
    if (custodyCapsule) deps.withholdNativeSession?.(custodyCapsule.nativeSessionId);
    emitMoveCustodyStatus(
      deps.emit,
      deps.adapter.id,
      settled.note,
      { code: settled.code ?? "native_session_move_source_unverified" },
      deps.attemptId,
    );
  } else if (handover?.note)
    emitMoveCustodyStatus(
      deps.emit,
      "claude",
      handover.note,
      { code: "claude_custody_reconciled" },
      deps.attemptId,
    );
  const holder = predecessorHolder(
    deps,
    spec,
    capsule,
    capsule === priorCapsule ? credentialInChain(chain.slice(chain.indexOf(owner))) : null,
  );
  const kept = continuation.adopt ?? retainedEnvelopeInChain([from, ...(from.ancestors ?? [])]);
  // A kept copy is the work of the run that holds it, which an Ask may have followed.
  const keptWork = kept && {
    capsule: chain.find(({ runId }) => runId === kept.holder_run_id)?.capsule ?? null,
    root: kept.envelope.worktree_path,
  };
  // About the work's tree only: the session itself may be bound to another folder.
  const sameRoot = (keptWork !== null && sameTree(keptWork, deps.cwd)) || sameTree(pred, deps.cwd);
  const elsewhere = capsule && resumeRootRefusal(deps.adapter, capsule.originCwd, deps.cwd);
  const previousFolder = !sameRoot ? "tree" : elsewhere ? "session" : undefined;
  const evidenceSources: PredecessorEvidenceSource[] = chain.toReversed().map((facts) => ({
    runDir: facts.runDir,
    attemptId: facts.attemptId,
    attemptIds: facts.attempts,
    workOrder: facts.workOrder,
    steering: [],
    retainedOutput: facts.output,
    diffStat: facts.diffStat,
    otherFolder:
      facts === owner
        ? previousFolder !== undefined
        : facts.hasEvidence && workedElsewhere(deps.adapter, facts, deps.cwd),
  }));
  const facts: CarrierFacts = {
    capsule,
    acted: pred.acted || unverified,
    cause: pred.cause,
    sourceProfile: holder.profile,
    targetProfile: profileRef(deps, spec, targetId),
    effectiveModel: pred.observedModel ?? spec.model_hint ?? null,
    preference:
      from.preference === "packet"
        ? "packet"
        : claudeMovePreference(deps, capsule, targetId, "auto"),
    adapter: deps.adapter,
    nativeRejected: unverified || holder.refused !== undefined || elsewhere !== null,
  };
  // A route that cannot read files gets the complete work order the index cuts inline.
  const wholeWorkOrder = readlessWorkOrder(deps.route, pred.workOrder, spec.prompt);
  const evidence = {
    runDir: pred.runDir,
    attemptId: pred.attemptId,
    attemptIds: pred.attempts,
    workOrder: pred.workOrder,
    workOrderPath: wholeWorkOrder ? null : join(deps.runDir, WORK_ORDER_FILE),
    workOrderInPrompt: wholeWorkOrder !== null,
    steering: [],
    otherFolder: previousFolder !== undefined,
    predecessors: evidenceSources.filter((source) => source.runDir !== pred.runDir),
  };
  const extras = {
    cause: pred.cause,
    retainedOutput: pred.output,
    diffStat: pred.diffStat,
    completed,
  };
  const decision = decideCarrier(facts);
  const rootRefused = decision.reason === "native_rejected" ? elsewhere : null;
  if (rootRefused) discloseRootRefusal(deps.emit, deps.adapter.id, rootRefused, deps.attemptId);
  const writerUnconfirmed =
    deps.adapter.id === "claude" &&
    decision.ladder[0] === "native_moved" &&
    capsule !== null &&
    !claudeSourceWritersGone(deps, capsule, {
      runDir: pred.runDir,
      runDirs: evidenceSources.map(({ runDir }) => runDir),
      settledWriter: handover?.writerLaunchId
        ? { runDir: pred.runDir, attemptId: pred.attemptId, launchId: handover.writerLaunchId }
        : undefined,
    });
  if (writerUnconfirmed)
    emitMoveCustodyStatus(
      deps.emit,
      "claude",
      UNCONFIRMED_WRITER_NOTE,
      {
        code: "native_session_writer_unconfirmed",
      },
      deps.attemptId,
    );
  const prepared = await prepareCarrier(
    writerUnconfirmed ? { ...decision, ladder: ["packet"] } : decision,
    {
      facts,
      evidence,
      targetCwd: deps.cwd,
      disposableRoot: deps.disposableRoot,
      runId: deps.runId,
      expectedMoveSource:
        decision.ladder.includes("native_moved") && !writerUnconfirmed
          ? handover?.sourceProof
          : undefined,
      retainedOutput: pred.output,
      diffStat: pred.diffStat,
      completed,
    },
  );
  const moveCode = "moveCode" in prepared ? prepared.moveCode : undefined;
  if (moveCode === NATIVE_SESSION_SOURCE_CHANGED || (moveCode && deps.adapter.resumeStore))
    emitMoveCustodyStatus(
      deps.emit,
      deps.adapter.id,
      ("moveNote" in prepared && prepared.moveNote) || `${deps.adapter.id} session history changed`,
      { code: moveCode },
      deps.attemptId,
    );
  const priorLimit = handover
    ? handover.limit
    : pred.resumable && (pred.resumable.limitEvidence || pred.resumable.resetsAt)
      ? {
          resetsAt: pred.resumable.resetsAt,
          retryDelayMs: null,
          constraintId: pred.resumable.limitWindow ?? null,
        }
      : null;
  const limit =
    priorLimit && (!priorLimit.resetsAt || Date.parse(priorLimit.resetsAt) > Date.now())
      ? priorLimit
      : null;
  const move =
    "move" in prepared && prepared.move
      ? new PendingMove(prepared.move.source, prepared.capsule, prepared.move.custody, limit)
      : undefined;
  return prepareMovedSpec(deps, move, async () => {
    const uncertainInput = uncertainInputFor(
      pred.runDir,
      unconfirmedContinuationInputs([from, ...(from.ancestors ?? [])]),
      undefined,
      deps.runDir,
    );
    const expiredNote = from.expiredAncestors?.length
      ? `Earlier continuation evidence expired by retention: ${from.expiredAncestors.join(", ")}. Continue using the intact predecessor's evidence; the expired trees are unavailable.`
      : "";
    const native = prepared.carrier === "native" || prepared.carrier === "native_moved";
    const folderNote = recordedFolderNote(deps.cwd, evidenceSources, previousFolder, native);
    // Native sessions need the work and replies they may lack. A packet carries them all.
    const outside =
      "resumeRef" in prepared && native
        ? await outsideSession(
            chain,
            owner,
            prepared.resumeRef.nativeSessionId,
            deps.adapter.id,
            uncertainInput !== null,
          )
        : "";
    const withNote = (text: string) =>
      [expiredNote, folderNote, outside, text].filter((part) => part.trim()).join("\n\n");
    let composed: HarnessRunSpec;
    if (prepared.carrier === "native" || prepared.carrier === "native_moved") {
      if (!move) writeSessionCapsule(deps.attemptDir, prepared.capsule);
      // A follow-up on finished work is the caller's text alone; unfinished
      // work, or work its session never received, gets the continuation notice
      // (cause, undelivered input, that work) first.
      const followUp = completed && callerText.trim() && uncertainInput === null && !outside;
      composed = HarnessRunSpecSchema.parse({
        ...spec,
        model_hint: model,
        resume_session_id: prepared.resumeRef.nativeSessionId,
        prompt: followUp
          ? withNote(callerText)
          : continuationNotice({
              cause: pred.cause,
              completed,
              otherFolder: folderNote !== "",
              uncertainInput,
              callerText: withNote(callerText),
            }),
      });
    } else {
      // `fresh` (the predecessor did not act) still needs the work order: the
      // same index is the brief, it simply carries no work.
      const index =
        prepared.carrier === "packet"
          ? prepared.packet
          : buildEvidenceIndex(collectEvidenceIndexInput(evidence, extras));
      const dir = join(deps.attemptDir, "continuation");
      mkdirSync(dir, { recursive: true });
      const evidencePath = join(dir, "evidence-index-try0.md");
      writeFileSync(evidencePath, index.markdown);
      composed = HarnessRunSpecSchema.parse({
        ...spec,
        resume_session_id: null,
        model_hint: model,
        prompt: packetContinuationPrompt({
          originalPrompt: spec.prompt,
          notice: continuationNotice({
            cause: pred.cause,
            completed,
            otherFolder: folderNote !== "",
            uncertainInput,
            callerText: withNote(""),
          }),
          evidencePath,
          evidenceMarkdown: index.markdown,
          completed,
          workOrder: wholeWorkOrder,
        }),
      });
    }
    const continued: ContinuedTry = {
      carrier: prepared.carrier,
      summarized: prepared.carrier === "packet" && prepared.packet.summarized,
      cause: pred.cause,
      fromProfileId: capsule
        ? capsule.holderProfileId
        : unverified && custodyCapsule
          ? custodyCapsule.holderProfileId
          : pred.profileId,
      toProfileId: targetId,
      // History quality follows the chosen session's own record, never the carrier word.
      memory: native ? (pred.sessionMemory ?? "unknown") : "partial",
      inputDelivery: uncertainInput === null ? "confirmed" : "uncertain",
      from: { runId: pred.runId, attemptId: pred.attemptId },
      workspace: sameRoot ? "same_root" : "different_root",
      ...(writerUnconfirmed
        ? { moveNote: UNCONFIRMED_WRITER_NOTE }
        : unverified
          ? { moveNote: settled.note, moveCode: settled.code }
          : decision.reason === "native_rejected"
            ? { moveNote: holder.refused ?? rootRefused?.note }
            : "moveNote" in prepared
              ? { moveNote: prepared.moveNote, moveCode: prepared.moveCode }
              : {}),
      ...(move ? { pendingMove: move } : {}),
      ...(prepared.carrier === "fresh" &&
      (handover || rootRefused || moveCode || (decision.hop && prepared.moveNote))
        ? { freshAfterMove: true }
        : {}),
      ...("retire" in prepared ? await retireMovedSource(prepared.retire) : {}),
    };
    first.telemetry.requestedModel = composed.model_hint ?? null;
    continuation.planned = {
      workOrder,
      evidenceSources,
      acted: pred.acted,
      cause: pred.cause,
      completed,
      from: continued.from!,
      fromProfileId: continued.fromProfileId,
      workspace: continued.workspace!,
      previousFolder,
    };
    return {
      continuity: new InRunContinuity({
        ...deps,
        workOrder,
        seed: {
          acted: pred.acted,
          completed,
          continued,
          holderRoute: holder.route,
          evidenceSources,
          previousFolder,
          outside,
        },
      }),
      spec: composed,
    };
  });
}

/**
 * The successor's model: an inherited native hint is pinned to the predecessor's
 * attested model when the route still lists it. An inherited `family/<key>`
 * selector keeps its meaning: the successor's own account preparation picks the
 * member for the successor's effective effort (or refuses before the task is sent); it is
 * never pinned to the predecessor's member, and no listing is read for it. An
 * inherited `context/` selector (where the adapter expands it) is kept the same
 * way: pinning it to an observed id would drop the chosen context.
 */
export async function continuationModel(input: {
  explicitModel: boolean;
  inheritModel: boolean;
  requested: string | null | undefined;
  contextSelectors?: boolean;
  observed: string | null;
  listed: ((observed: string) => Promise<boolean>) | null;
}): Promise<string | null | undefined> {
  if (input.explicitModel || !input.inheritModel) return input.requested;
  if (isModelFamilySelector(input.requested)) return input.requested;
  if (input.contextSelectors && isModelContextSelector(input.requested)) return input.requested;
  if (!input.observed || !input.listed) return input.requested;
  return (await input.listed(input.observed)) ? input.observed : input.requested;
}
