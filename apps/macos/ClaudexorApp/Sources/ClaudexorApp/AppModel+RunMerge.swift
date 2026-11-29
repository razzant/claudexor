import Foundation
import ClaudexorKit

extension AppModel {
    /// Rebuild a live `TaskRun` from a fresh `GET /v2/runs` summary while PRESERVING
    /// the truth only Run Detail hydrates. A list summary carries the terminal axes
    /// but never the detail-only satellites, so a `loadRunDetail → refreshRuns`
    /// sequence would otherwise WIPE visible receipts (round-3 crit #1): the
    /// subscription valuation, council roster, server outcome banner, single-producer
    /// apply eligibility, plan readiness/questions, candidate cards, the operator
    /// decision gate, and the last delivery receipt. EVERY detail-only projection is
    /// carried forward from `existing` when the summary offers no replacement — the
    /// same last-hydrated-wins rule the answerText/applyState fields already use.
    static func mergeRefreshedTask(summary: RunSummary, existing: TaskRun?) -> TaskRun {
        var task = liveTask(from: summary)
        guard let existing else { return task }
        if existing.phase.isTerminal && task.phase.isActive { return existing }
        // Locally-hydrated payloads the summary never re-sends.
        if !existing.activity.isEmpty { task.activity = existing.activity }
        if !existing.diff.isEmpty {
            task.diff = existing.diff
            task.diffConnectionIdentity = existing.diffConnectionIdentity
        }
        if !existing.findings.isEmpty { task.findings = existing.findings }
        task.reviewVerdict = existing.reviewVerdict
        if !existing.plan.isEmpty { task.plan = existing.plan }
        task.answerText = existing.answerText ?? task.answerText
        // Earlier assistant text rides only the addressed detail, never a list summary.
        task.earlierAnswerText = existing.earlierAnswerText
        task.earlierAnswerNote = existing.earlierAnswerNote
        // A list row can add diagnostic references (e.g. a delivery receipt),
        // but it cannot replace the inventory vouched for by an addressed read.
        // The read and its inventory move together, only for the same run.
        if (existing.resolvedRunId ?? existing.id) == summary.runId {
            task.addressedDetail = existing.addressedDetail
        }
        task.capturedArtifactPaths = existing.capturedArtifactPaths
        task.primaryOutputPath = existing.primaryOutputPath
        task.primaryOutputTruncated = existing.primaryOutputTruncated
        // Keep the richer detail across routine refreshes, but do not retain
        // an older cause when the summary actually supplies a new one.
        if summary.failure.map({ sameDiagnosticCause($0, existing.failureRecord) }) != false {
            task.diagnosticText = existing.diagnosticText ?? task.diagnosticText
        }
        if let proof = task.addressedDetail, !proof.failed, proof.phase == task.phase {
            var seen = Set(existing.artifactPaths)
            task.artifactPaths = existing.artifactPaths + task.artifactPaths.filter { seen.insert($0).inserted }
        } else if task.artifactPaths.isEmpty {
            task.artifactPaths = existing.artifactPaths
        }
        // Carry hydrated questions only while the daemon still says the run waits on
        // the user; otherwise an answered/timed-out interaction would resurrect on
        // every list refresh.
        if task.pendingInteractions.isEmpty, task.waitingOnUser { task.pendingInteractions = existing.pendingInteractions }
        task.observedModel = task.observedModel ?? existing.observedModel
        if task.routeProof == .unverified, existing.routeProof != .unverified { task.routeProof = existing.routeProof }
        task.authRoute = task.authRoute ?? existing.authRoute
        task.failureCategory = task.failureCategory ?? existing.failureCategory
        task.failureCode = task.failureCode ?? existing.failureCode
        task.failureRecord = task.failureRecord ?? existing.failureRecord
        task.rawContext = task.rawContext ?? existing.rawContext
        // Delegation lineage/outcome rides the list summary in current engines.
        // Preserve the last engine-owned projection across a skewed/older
        // summary rather than making a durable warning or child link flicker.
        task.parentRunId = task.parentRunId ?? existing.parentRunId
        task.resolvedRunId = task.resolvedRunId ?? existing.resolvedRunId
        task.delegatedFromRunId = task.delegatedFromRunId ?? existing.delegatedFromRunId
        task.delegation = task.delegation ?? existing.delegation
        // Detail-only truth the list summary NEVER carries (crit #1): the summary
        // build resets these to nil/empty, so a refresh mid-thread would blank the
        // Run Detail receipts unless the last hydrated value is kept.
        task.valuationUsd = task.valuationUsd ?? existing.valuationUsd
        // The cap-governed cash rides Run Detail only (the list summary has the total).
        task.controllableSpendUsd = task.controllableSpendUsd ?? existing.controllableSpendUsd
        task.council = task.council ?? existing.council
        task.outcomeBanner = task.outcomeBanner ?? existing.outcomeBanner
        task.applyEligibility = task.applyEligibility ?? existing.applyEligibility
        task.planReadiness = task.planReadiness ?? existing.planReadiness
        task.operatorDecisionAction = task.operatorDecisionAction ?? existing.operatorDecisionAction
        task.deliveryReceipt = task.deliveryReceipt ?? existing.deliveryReceipt
        // SSE-only live disclosures the list summary NEVER carries (round-4 #6):
        // `attentionNote` is a rotation/diverged receipt the user MUST keep seeing
        // ("the user must see why"), so it survives any list refresh; `retryStatus`
        // is the W-C2 api_retry note — transient, carried only while the run is still
        // ACTIVE (a run that has gone terminal is no longer retrying, so it clears).
        task.attentionNote = task.attentionNote ?? existing.attentionNote
        if task.phase.isActive { task.retryStatus = task.retryStatus ?? existing.retryStatus }
        if task.planQuestions.isEmpty { task.planQuestions = existing.planQuestions }
        if task.candidates.isEmpty { task.candidates = existing.candidates }
        // INV-093: when the summary CARRIES `result`, `liveTask(from:)` already
        // projected the server-owned apply truth and it WINS over stale local
        // hydration (a CLI apply/revert must not be masked). Only when the summary
        // omits `result` do we keep the last hydrated apply truth as ONE unit
        // (no flicker) so a mid-thread list refresh does not blank it.
        if summary.result == nil,
           existing.applyState != "not_applied" || existing.adopted || existing.revertable {
            task.applyState = existing.applyState
            task.adopted = existing.adopted
            task.revertable = existing.revertable
        }
        return task
    }

    private static func sameDiagnosticCause(_ fresh: RunFailureInfo, _ old: RunFailureInfo?) -> Bool {
        fresh.phase == old?.phase && fresh.category == old?.category && fresh.code == old?.code
            && fresh.harnessId == old?.harnessId && fresh.attemptId == old?.attemptId
            && fresh.safeMessage == old?.safeMessage
    }
}
