import Foundation
import ClaudexorKit

extension AppModel {
    func performRunDetailLoad(
        _ id: String,
        insertingIfMissing: Bool,
        loadToken: UUID
    ) async {
        guard let requestClient = client else { return }
        let requestGeneration = connectionGeneration
        let requestThreadGeneration = threadLoadGeneration
        // A cold insert/restoration belongs to one selected thread generation.
        // Capture that authority before the request and re-prove it after every
        // suspension so a late response from thread A cannot repopulate rows or
        // start child streams after the user has switched to thread B.
        let insertionThreadFence: (id: String, generation: Int)?
        if insertingIfMissing {
            guard let selectedThreadId,
                  selectedThreadAuthorizesColdRun(id) else { return }
            insertionThreadFence = (selectedThreadId, threadLoadGeneration)
        } else {
            insertionThreadFence = nil
        }
        guard insertingIfMissing || liveTasks.contains(where: { $0.id == id }) else { return }
        let includeEarlier = addressedRunDetails[id] != nil
        let requestedPhase = task(id, at: .local)?.phase
        // Addressed demand belongs to the thread open that asked for it: after
        // A→B→A its body or error writes nothing (no row, diagnostics, markers
        // or history publish); a new addressed read brings the current one.
        // Plain milestone/head/Delegate reads keep serving the row.
        func addressedScopeLeft() -> Bool { includeEarlier && threadLoadGeneration != requestThreadGeneration }
        // Snapshot fence, write side: stream events arriving DURING this load
        // are deferred and re-applied after the snapshot lands. Without this,
        // the final `liveTasks[writeIdx] = task` write (built from a pre-await
        // copy) would erase them — and lastEventIds has already advanced past
        // their seq, so they would never be replayed.
        snapshotLoadDepth[id, default: 0] += 1
        defer {
            // A pre-reconnect request must not decrement/replay the NEW
            // connection's same-id snapshot state.
            if connectionGeneration == requestGeneration,
               runDetailLoadTokens[id] == loadToken {
                snapshotLoadDepth[id, default: 1] -= 1
                if snapshotLoadDepth[id] ?? 0 <= 0 {
                    snapshotLoadDepth[id] = nil
                    let deferred = deferredEnvelopes[id] ?? []
                    deferredEnvelopes[id] = nil
                    for env in deferred { apply(env, to: id) }
                    if deferredOverflow.remove(id) != nil {
                        // W23: envelopes were dropped at the cap — a replay would be
                        // incomplete, so a FRESH snapshot supersedes them instead.
                        Task { await self.loadRunDetail(id) }
                    }
                }
            }
        }
        do {
            let detail = try await requestClient.runDetail(
                runId: id, includeEarlierAssistantOutput: includeEarlier, patchReferenceOnly: true)
            guard !Task.isCancelled,
                  connectionGeneration == requestGeneration,
                  client === requestClient,
                  runDetailLoadTokens[id] == loadToken, !addressedScopeLeft() else { return }
            if let fence = insertionThreadFence {
                guard selectedThreadId == fence.id,
                      threadLoadGeneration == fence.generation,
                      selectedThreadAuthorizesColdRun(id) else { return }
            }
            // A targeted detail response may create the missing parent row.
            // Bind that authority to the exact run id. The one valid mismatch
            // is an existing optimistic row keyed by jobId until list refresh
            // remaps it; a missing alias can never authorize a foreign insert.
            let existingBaseIdx = liveTasks.firstIndex(where: { $0.id == id })
            let exactIdentity = detail.summary.runId == id
            let boundRun = existingBaseIdx.flatMap { liveTasks[$0].resolvedRunId }
            let queuedAlias = detail.summary.jobId == id && existingBaseIdx != nil
            guard exactIdentity || queuedAlias, boundRun == nil || boundRun == detail.summary.runId
            else { return }
            if existingBaseIdx == nil {
                let belongsToSelectedThread = selectedThreadAuthorizesColdRun(id)
                guard exactIdentity, insertingIfMissing, belongsToSelectedThread else { return }
                liveTasks.append(Self.liveTask(from: detail.summary))
            }
            // Re-resolve the row BY ID after the await: refreshes/inserts may
            // have reordered liveTasks, and a stale index would merge this
            // snapshot into (and copy hydrated fields from) a DIFFERENT run.
            guard let baseIdx = liveTasks.firstIndex(where: { $0.id == id }) else { return }
            let previous = liveTasks[baseIdx].phase
            let phase = RunPhase(api: detail.summary.state)
            let fence = snapshotReplayFences[id] ?? 0
            // The command can finish even when its journal no longer yields a cursor.
            // Positive regressing cursors still identify stale reads.
            guard !previous.isTerminal || phase.isTerminal,
                  detail.lastSeq >= fence ||
                    (detail.lastSeq == 0 && phase.isTerminal && (!previous.isTerminal || previous == phase))
            else { return }
            let existingIds = Set(liveTasks.map(\.id))
            let resolvedParentRunId = detail.summary.runId
            let activeRestoredChildren = Self.restoredActiveChildIds(
                detail.children, parentRunId: resolvedParentRunId, existingIds: existingIds)
            liveTasks = Self.mergingDelegatedChildren(
                detail.children, parentRunId: resolvedParentRunId, into: liveTasks)
            for childRunId in activeRestoredChildren { stream(runId: childRunId) }
            var task = liveTasks[baseIdx]
            task.resolvedRunId = detail.summary.boundRunID ?? boundRun
            task.phase = phase
            task.mode = RunMode(apiValue: detail.summary.mode, strategy: detail.summary.strategy)
            task.operatorDecisionAction = detail.operatorDecisionAction
            task.parentRunId = detail.summary.parentRunId ?? task.parentRunId
            task.delegatedFromRunId = detail.summary.delegatedFromRunId ?? task.delegatedFromRunId
            task.delegation = detail.summary.delegation ?? task.delegation
            // v3 terminal-truth axes + Run Detail satellites (D8/D17/D18/D31):
            // the outcome facts, the server-owned banner rendered verbatim, the
            // single-producer apply eligibility, and plan/council projections.
            task.outcomeFacts = detail.summary.outcomeFacts ?? task.outcomeFacts
            task.outcomeBanner = detail.outcomeBanner
            task.applyEligibility = detail.applyEligibility
            task.planReadiness = detail.planReadiness
            task.planQuestions = detail.planQuestions
            task.council = detail.council
            if let result = detail.summary.result {
                task.applyState = result.applyState
                task.revertable = result.revertable
                task.adopted = result.adopted == true
            }
            task.prompt = detail.summary.prompt ?? task.prompt
            if !task.prompt.isEmpty { task.title = String(task.prompt.prefix(64)) }
            task.project = detail.summary.project?.projectName ?? detail.summary.project?.root.map { URL(fileURLWithPath: $0).lastPathComponent } ?? task.project
            task.repoRoot = detail.summary.project?.root ?? task.repoRoot
            task.executionRoot = detail.summary.executionRoot ?? task.executionRoot
            task.harnesses = (detail.summary.harnesses ?? []).compactMap { HarnessFamily(rawValue: $0) }
            task.applyPaidBudget(detail.summary.paidBudget)
            task.spendUsd = detail.summary.spendUsd ?? task.spendUsd
            task.spendKnown = detail.summary.spendUsd != nil || task.spendKnown
            task.spendEstimated = detail.summary.spendEstimated ?? task.spendEstimated
            let failure = detail.failure ?? detail.summary.failure
            task.engineError = failure?.safeMessage ?? detail.summary.error
            task.failureCategory = failure?.category
            task.failureCode = failure?.code
            task.failureRecord = failure
            task.rawContext = detail.summary.rawContext
            task.runDir = detail.summary.runDir ?? failure?.runDir ?? task.runDir
            task.outputReadyState = detail.summary.outputReadyState
            task.pendingInteractions = detail.pendingInteractions
            task.waitingOnUser = detail.summary.waitingOnUser ?? !detail.pendingInteractions.isEmpty
            task.serverAsyncQuestionsOnly = detail.summary.asyncQuestionsOnly ?? false
            if let route = detail.summary.route {
                task.observedModel = route.observedModel
                task.routeProof = route.verified == true ? .verified : .unverified
            }
            task.authRoute = detail.summary.authRoute ?? task.authRoute
            task.requestedAccess = detail.summary.requestedAccess
            task.effectiveAccess = detail.summary.effectiveAccess
            task.externalContextPolicy = detail.summary.externalContextPolicy
            task.tests = detail.summary.tests ?? task.tests
            task.reviewRequested = detail.summary.review
            task.reviewerPanel = detail.summary.reviewerPanel
            task.protectedPathApprovals = detail.summary.protectedPathApprovals
            task.browserRequirementDetail = browserRequirementDetail(detail.summary.requestRequirements,
                                                                     routes: detail.summary.routeControls ?? [])
            task.applyRouteFacts(detail.summary)
            if detail.summary.webEvidence?.available == false {
                task.webEvidenceStatus = nil
                task.webEvidenceDetail = RouteControlsPresentation.telemetryUnavailable
            } else {
                task.webEvidenceStatus = detail.summary.webEvidence?.status
                task.webEvidenceDetail = Self.webEvidenceDetail(detail.summary.webEvidence)
            }
            task.artifactPaths = detail.artifacts.map(\.path)
            // Live plan checklist + candidate cards: mapping owned
            // by RunDetailMapping.swift.
            if let planItems = RunDetailMapping.planItems(detail.planProgress) { task.plan = planItems }
            task.candidates = RunDetailMapping.candidates(detail.candidates, runPhase: task.phase)
            if let budget = detail.budget {
                if let cap = budget.maxUsd { task.capUsd = cap }
                if let spend = budget.spendUsd { task.spendUsd = spend }
                task.capKnown = budget.maxUsd != nil
                task.spendKnown = budget.spendUsd != nil
                task.spendEstimated = budget.estimated
                // Known beside an unknown total when an included subscription
                // reports no debit; the finite cap is governed by this part.
                task.controllableSpendUsd = budget.controllableSpendUsd
                // QA-023c: the KNOWN subscription valuation only (unknown stays
                // absent, never a fabricated $0). Rendered beside cash so a $0
                // cash subscription run still shows what the work was worth.
                task.valuationUsd = budget.knownValuationUsd
            }
            // Seed the live box's spend from the snapshot (authoritative up to
            // lastSeq): post-fence budget.observation increments then add ON
            // TOP — same "seed from replay OR summary, never both" rule.
            if let box = liveBoxes[id] {
                if task.spendKnown {
                    box.spendUsd = task.spendUsd
                    box.spendKnown = true
                    box.spendEstimated = task.spendEstimated
                    box.cashDisclosed = true
                }
                // A fresh budget snapshot may also say the total is unknown (or the
                // cap-governed part is): that replaces an earlier exact box value.
                if let budget = detail.budget { box.adopt(budget) }
            }
            if let final = detail.finalSummary, !final.isEmpty,
               !task.activity.contains(where: { $0.title == "Final summary" }) {
                task.activity.append(ActivityEvent(.message, "Final summary", detail: final))
            }
            task.adoptPrimaryOutput(detail)
            // A plain read says nothing about earlier text: it keeps the last
            // addressed view beside the same answer. An addressed read replaces it.
            if includeEarlier || detail.primaryOutput?.kind != "answer" {
                task.earlierAnswerText = Self.earlierAnswerText(for: detail.primaryOutput)
                task.earlierAnswerNote = Self.earlierAnswerNote(for: detail.primaryOutput)
            }
            task.answerText = await answerText(
                for: detail, client: requestClient, runId: id)
            // The fallback artifact fetch above is the final suspension point
            // in this load. A disconnect can retire the request while it is
            // awaiting bytes, so re-validate before any new-connection state
            // (live boxes, rows, or the hydration cache) can be mutated.
            guard !Task.isCancelled,
                  connectionGeneration == requestGeneration,
                  client === requestClient,
                  runDetailLoadTokens[id] == loadToken, !addressedScopeLeft() else { return }
            if let fence = insertionThreadFence {
                guard selectedThreadId == fence.id,
                      threadLoadGeneration == fence.generation,
                      selectedThreadAuthorizesColdRun(id) else { return }
            }
            // INV-136: hydration records artifact metadata; Changes owns patch text.
            if !detail.timeline.isEmpty {
                foldTimelineNotices(id, detail.timeline)
                task.activity = detail.timeline.map(Self.activityEvent(from:))
                // A STREAMING run's feed lives in its box (views read the box
                // overlay): the snapshot timeline is authoritative up to
                // lastSeq, so it replaces the SSE-accumulated feed (the ring
                // counter resets with it — the server snapshot carries its own
                // truncation marker); deferred envelopes past the fence
                // re-append after this load.
                if let box = liveBoxes[id] {
                    box.activity = task.activity
                    box.activityDropped = 0
                }
            }
            task.diagnosticText = RunDiagnosticsPresentation.summary(
                detail: detail, error: task.engineError)
            let persistedFindings = detail.reviewFindings.compactMap { Self.finding(from: $0, taskTitle: task.title) }
            if !persistedFindings.isEmpty {
                task.findings = persistedFindings
            }
            task.reviewVerdict = RunDetailMapping.reviewVerdict(
                decision: detail.decision, candidates: detail.candidates,
                findings: task.findings, failure: failure, phase: task.phase, outcomeFacts: task.outcomeFacts
            )
            if !detail.artifacts.isEmpty, task.plan.isEmpty, task.mode == .plan {
                // Only the canonical final plan artifact is a "plan" row; arbitrary
                // nested paths must not be synthesized into plan steps.
                task.plan = detail.artifacts
                    .filter { $0.kind == "file" && $0.path == "final/plan.md" }
                    .map { PlanItem($0.path, .done, note: $0.bytes.map { "\($0) bytes" }) }
            }
            // Re-resolve the row index at WRITE time: streams/refreshes may have
            // inserted or removed rows during the awaits above.
            if let writeIdx = liveTasks.firstIndex(where: { $0.id == id }),
               !liveTasks[writeIdx].phase.isTerminal || phase.isTerminal {
                let current = liveTasks[writeIdx]
                guard current.resolvedRunId == nil || current.resolvedRunId == detail.summary.runId else { return }
                // Only delivered SSE advances Last-Event-ID. The snapshot owns
                // spend and lifecycle through lastSeq, including on reconnect.
                snapshotReplayFences[id] = max(fence, detail.lastSeq)
                reconcileHistoryInteractions(&task, lastSeq: detail.lastSeq, at: .local)
                task.carryDemandIndependentOutput(from: current, detail: detail, on: requestClient)
                // Only an addressed read is the opened run's detail; a plain
                // milestone read keeps whatever read the row already carries.
                task.addressedDetail = includeEarlier && addressedRunDetails[id] != nil
                    ? AddressedDetailStamp(connection: requestClient.connectionIdentity,
                                           threadGeneration: requestThreadGeneration, phase: task.phase)
                    : current.addressedDetail
                liveTasks[writeIdx] = task
                hydratedRunDetails.insert(id)
                // Mark, never resurrect: a thread switch may have retired the address.
                if includeEarlier, addressedRunDetails[id] != nil { addressedRunDetails[id] = true }
                publishHistoryLive(task, locationID: .local)
            }
        } catch {
            guard !Task.isCancelled,
                  connectionGeneration == requestGeneration,
                  client === requestClient,
                  runDetailLoadTokens[id] == loadToken, !addressedScopeLeft() else { return }
            if let requestedPhase,
               let idx = liveTasks.firstIndex(where: { $0.id == id && $0.phase == requestedPhase }) {
                liveTasks[idx].engineError = "Could not load run detail: \(error)"
                liveTasks[idx].diagnosticText = liveTasks[idx].engineError
                if includeEarlier, addressedRunDetails[id] != nil {
                    liveTasks[idx].addressedDetail = AddressedDetailStamp(
                        connection: requestClient.connectionIdentity,
                        threadGeneration: requestThreadGeneration, phase: requestedPhase, failed: true)
                }
                liveTasks[idx].updatedAt = .now
            }
        }
    }

    static func activityEvent(from event: TimelineEvent) -> ActivityEvent {
        let kind: ActivityKind
        if event.type.contains("review") || event.type.contains("finding") {
            kind = .review
        } else if event.type.contains("gate") {
            kind = .gate
        } else if event.type.contains("harness") {
            let lowered = (event.detail ?? event.title).lowercased()
            kind = lowered.contains("file") ? .file : lowered.contains("tool") ? .tool : lowered.contains("think") ? .thinking : .message
        } else {
            kind = .system
        }
        // QA-070: disclose unsupported per-harness knobs the route could NOT honor
        // (INV-105) as a warning-shaped Activity detail — the wire already sets
        // severity=warning on the harness.started row, so a dropped max_turns /
        // tools / effort limit is visible, not a benign-looking start.
        let ignored = (event.ignoredSettings ?? []).isEmpty
            ? nil
            : "Ignored (unsupported by this harness): " + (event.ignoredSettings ?? []).joined(separator: "; ")
        let detailParts = [event.detail, ignored, event.target.map { "target: \($0)" }, event.errorSummary.map { "error: \($0)" }]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
        return ActivityEvent(
            kind,
            harness: event.harnessId.flatMap { HarnessFamily(rawValue: $0) },
            event.title,
            detail: detailParts.isEmpty ? nil : detailParts.joined(separator: "\n"),
            severity: event.severity,
            code: event.rawRef,
            at: parseEventDate(event.ts) ?? .now
        )
    }
}
