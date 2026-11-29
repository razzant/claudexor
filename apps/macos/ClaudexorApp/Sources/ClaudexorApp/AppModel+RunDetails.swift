import Foundation
import ClaudexorKit

struct RunDetailLoadKey: Hashable {
    let locationID: ExecutionLocationID
    let runId: String
}

enum RemoteDetailAttempt { case loaded, failed, superseded }

/// The one registration of the newest remote detail read of a run, with the
/// scope (client, thread open) it was admitted in.
struct RemoteDetailLoad {
    let token: UUID
    let connection: UUID
    let threadGeneration: Int
    let requestedPhase: RunPhase?
    let task: Task<RemoteDetailAttempt, Never>
}

/// The row's addressed read, including a failure to read its requested phase.
/// Neither a read in a previous thread open nor pre-terminal detail can settle
/// the present phase. A summary-only row cannot manufacture a stamp.
struct AddressedDetailStamp: Hashable {
    let connection: UUID
    let threadGeneration: Int
    let phase: RunPhase
    var failed = false

    func matches(_ phase: RunPhase, connection: UUID, threadGeneration: Int) -> Bool {
        self.phase == phase && self.connection == connection && self.threadGeneration == threadGeneration
    }
}

extension AppModel {
    func holdsAddressedRunDetail(_ runID: String, at locationID: ExecutionLocationID) -> Bool {
        currentAddressedRunDetail(runID, at: locationID)?.failed == false
    }

    func currentAddressedRunDetail(_ runID: String, at locationID: ExecutionLocationID) -> AddressedDetailStamp? {
        guard let row = task(runID, at: locationID), let stamp = row.addressedDetail,
              let client = gateway(for: locationID),
              stamp.matches(row.phase, connection: client.connectionIdentity, threadGeneration: threadLoadGeneration)
        else { return nil }
        return stamp
    }

    /// The client a mounted reader keys on. `remoteClients` is not observed, so
    /// read it through state every replacement or (dis)connect touches: the
    /// applicability epoch a replacement retires and the connection record.
    func detailReadConnection(at locationID: ExecutionLocationID) -> String {
        _ = runApplicabilityGenerations[locationID]
        _ = remoteConnection(for: locationID)
        return gateway(for: locationID)?.connectionIdentity.uuidString ?? "offline"
    }

    /// The artifact inventory may stand in for a new GET only with a successful
    /// addressed read of this phase on this client and thread open.
    func addressedDetailMatchesPhase(_ row: TaskRun, at locationID: ExecutionLocationID) -> Bool {
        currentAddressedRunDetail(row.id, at: locationID) == row.addressedDetail
            && row.addressedDetail?.failed == false && row.addressedDetail?.phase == row.phase
    }
}

extension AppModel {
    /// Load run detail from the daemon that owns the execution location.
    ///
    /// Local detail hydration stays on the mainline request owner in
    /// `AppModel+RunDetailLoading`; remote rows are kept in their location-scoped
    /// collection so identical daemon run ids can never collide. Both are
    /// addressed reads that ask for earlier assistant text; true means the row
    /// now carries that read for the current client and thread open.
    @discardableResult
    func loadRunDetail(_ id: String, locationID: ExecutionLocationID, joiningExisting: Bool = false) async -> Bool {
        if locationID == .local {
            // The answer belongs to the client and thread open that asked, even
            // if a newer reader proved the row meanwhile.
            let askedClient = client, askedGeneration = threadLoadGeneration
            addressRunDetail(id)
            await loadRunDetail(id)
            guard !Task.isCancelled, client === askedClient, threadLoadGeneration == askedGeneration else { return false }
            return holdsAddressedRunDetail(id, at: .local)
        }
        return await performRemoteRunDetailLoad(id, locationID: locationID, joiningExisting: joiningExisting)
    }

    /// Newest wins, as before: a later reader (the event stream, a Retry)
    /// supersedes an earlier one. The superseded caller then waits for that
    /// newer read of the SAME admission scope (client and thread open) and
    /// reports its outcome, so a stream refresh that hydrated the row never
    /// turns an open panel's read into a false failure. Success is always read
    /// back from the row's current proof.
    private func performRemoteRunDetailLoad(
        _ id: String,
        locationID: ExecutionLocationID,
        joiningExisting: Bool
    ) async -> Bool {
        guard !Task.isCancelled, let admitted = gateway(for: locationID) else { return false }
        let loadKey = RunDetailLoadKey(locationID: locationID, runId: id)
        let generation = threadLoadGeneration
        let requestedPhase = task(id, at: locationID)?.phase
        let pending: RemoteDetailLoad
        let ownsAttempt: Bool
        if joiningExisting, let existing = remoteRunDetailLoads[loadKey],
           existing.connection == admitted.connectionIdentity, existing.threadGeneration == generation,
           existing.requestedPhase == requestedPhase {
            pending = existing
            ownsAttempt = false
        } else {
            let token = UUID()
            let attempt = Task { @MainActor in
                await self.attemptRemoteRunDetailLoad(
                    id, locationID: locationID, loadKey: loadKey, loadToken: token,
                    requestClient: admitted, threadGeneration: generation, requestedPhase: requestedPhase)
            }
            pending = RemoteDetailLoad(token: token, connection: admitted.connectionIdentity,
                threadGeneration: generation, requestedPhase: requestedPhase, task: attempt)
            remoteRunDetailLoads[loadKey] = pending
            ownsAttempt = true
        }
        var token = pending.token
        // A joined workspace reader cannot cancel the stream's own request.
        let attempt = pending.task
        var outcome = if ownsAttempt {
            await withTaskCancellationHandler { await attempt.value } onCancel: { attempt.cancel() }
        } else {
            await attempt.value
        }
        while outcome == .superseded, !Task.isCancelled,
              let newer = remoteRunDetailLoads[loadKey], newer.token != token,
              newer.connection == admitted.connectionIdentity, newer.threadGeneration == generation {
            token = newer.token
            outcome = await newer.task.value
        }
        guard !Task.isCancelled, outcome != .failed, isCurrentGateway(admitted, at: locationID),
              threadLoadGeneration == generation else { return false }
        return holdsAddressedRunDetail(id, at: locationID)
    }

    private func attemptRemoteRunDetailLoad(
        _ id: String,
        locationID: ExecutionLocationID,
        loadKey: RunDetailLoadKey,
        loadToken: UUID,
        requestClient: GatewayClient,
        threadGeneration: Int,
        requestedPhase: RunPhase?
    ) async -> RemoteDetailAttempt {
        defer {
            if remoteRunDetailLoads[loadKey]?.token == loadToken { remoteRunDetailLoads[loadKey] = nil }
        }
        func superseded() -> Bool { remoteRunDetailLoads[loadKey]?.token != loadToken }
        // The admitted client, location and thread open; a response after any
        // of them changed (reconnect, A→B→A) writes and reports nothing.
        func admitted() -> Bool {
            isCurrentGateway(requestClient, at: locationID) && selectedExecutionLocation == locationID
                && threadLoadGeneration == threadGeneration
        }
        guard admitted() else { return .failed }
        let original = remoteTasks[locationID]?.first { $0.id == id || $0.resolvedRunId == id }
        guard original != nil || selectedThreadAuthorizesColdRun(id) else { return .failed }
        do {
            let detail = try await requestClient.runDetail(
                runId: id, includeEarlierAssistantOutput: true, patchReferenceOnly: true)
            // A cancelled reader neither fetches the answer fallback nor writes.
            if superseded() { return .superseded }
            guard !Task.isCancelled, admitted() else { return .failed }
            var task = Self.liveTask(from: detail.summary)
            task.operatorDecisionAction = detail.operatorDecisionAction
            task.outcomeBanner = detail.outcomeBanner
            task.applyEligibility = detail.applyEligibility
            task.planReadiness = detail.planReadiness
            task.planQuestions = detail.planQuestions
            task.council = detail.council
            task.pendingInteractions = detail.pendingInteractions
            task.waitingOnUser =
                detail.summary.waitingOnUser ?? !detail.pendingInteractions.isEmpty
            task.artifactPaths = detail.artifacts.map(\.path)
            if let planItems = RunDetailMapping.planItems(detail.planProgress) {
                task.plan = planItems
            }
            task.candidates = RunDetailMapping.candidates(
                detail.candidates, runPhase: task.phase)
            if let budget = detail.budget {
                if let cap = budget.maxUsd { task.capUsd = cap }
                if let spend = budget.spendUsd { task.spendUsd = spend }
                task.capKnown = budget.maxUsd != nil
                task.spendKnown = budget.spendUsd != nil
                task.spendEstimated = budget.estimated
                task.controllableSpendUsd = budget.controllableSpendUsd
                task.valuationUsd = budget.knownValuationUsd
            }
            if !detail.timeline.isEmpty {
                task.activity = detail.timeline.map(Self.activityEvent(from:))
            }
            task.adoptPrimaryOutput(detail)
            task.earlierAnswerText = Self.earlierAnswerText(for: detail.primaryOutput)
            task.earlierAnswerNote = Self.earlierAnswerNote(for: detail.primaryOutput)
            task.answerText = await answerText(
                for: detail, client: requestClient, runId: id)
            // The fallback read swallows its own cancellation into nil: without
            // this check a cancelled reader would overwrite the row's answer.
            if superseded() { return .superseded }
            guard !Task.isCancelled, admitted(), detail.summary.runId == id else { return .failed }
            if remoteTasks[locationID]?.contains(where: { $0.id == id }) != true {
                guard selectedThreadAuthorizesColdRun(id) else { return .failed }
                remoteTasks[locationID, default: []].append(task)
            }
            guard let index = remoteTasks[locationID]?.firstIndex(where: { $0.id == id }) else { return .failed }
            guard let current = remoteTasks[locationID]?[index],
                  current.resolvedRunId == nil || current.resolvedRunId == id,
                  !current.phase.isTerminal || !task.phase.isActive else { return .failed }
            task.carryDemandIndependentOutput(from: current, detail: detail, on: requestClient)
            let failure = detail.failure ?? detail.summary.failure
            let findings = detail.reviewFindings.compactMap {
                Self.finding(from: $0, taskTitle: task.title)
            }
            if !findings.isEmpty { task.findings = findings }
            task.reviewVerdict = RunDetailMapping.reviewVerdict(
                decision: detail.decision,
                candidates: detail.candidates,
                findings: task.findings,
                failure: failure,
                phase: task.phase,
                outcomeFacts: task.outcomeFacts)
            task.diagnosticText = RunDiagnosticsPresentation.summary(
                detail: detail, error: task.engineError)
            reconcileHistoryInteractions(&task, lastSeq: detail.lastSeq, at: locationID)
            foldTimelineNotices(id, detail.timeline, at: locationID)
            // Every remote read is addressed: record it on the row it wrote.
            task.addressedDetail = AddressedDetailStamp(
                connection: requestClient.connectionIdentity,
                threadGeneration: threadGeneration, phase: task.phase)
            remoteTasks[locationID]?[index] = task
            remoteTasks[locationID] = Self.mergingDelegatedChildren(
                detail.children, parentRunId: detail.summary.runId, into: remoteTasks[locationID] ?? [])
            publishHistoryLive(task, locationID: locationID)
            return .loaded
        } catch {
            // As the local loader: a cancelled reader (thread switch, collapse,
            // retry) records nothing on the row.
            if superseded() { return .superseded }
            guard !Task.isCancelled, admitted(), let requestedPhase,
                  let index = remoteTasks[locationID]?.firstIndex(where: {
                      ($0.id == id || $0.resolvedRunId == id) && $0.phase == requestedPhase
                  })
            else { return .failed }
            let message = "Could not load run detail: \(error)"
            remoteTasks[locationID]?[index].engineError = message
            remoteTasks[locationID]?[index].diagnosticText = message
            remoteTasks[locationID]?[index].addressedDetail = AddressedDetailStamp(
                connection: requestClient.connectionIdentity, threadGeneration: threadGeneration,
                phase: requestedPhase, failed: true)
            return .failed
        }
    }
}

extension TaskRun {
    /// Detail never owns a diff. Carry the current row's pair, not the copy
    /// captured before `answerText` might have suspended.
    mutating func carryDemandIndependentOutput(from current: Self, detail: RunDetail, on client: GatewayClient) {
        let sameRun = (current.resolvedRunId ?? current.id) == detail.summary.runId
        let keepDiff = sameRun && current.diffBelongs(to: client)
        diff = keepDiff ? current.diff : []
        diffConnectionIdentity = keepDiff ? current.diffConnectionIdentity : nil
        // A patch receipt supplies no prose, but does not revoke an answer
        // already projected for this run. Keep that answer's artifact binding.
        if sameRun, detail.primaryOutput?.kind == "patch", let answer = current.answerText,
           current.primaryOutputPath != RunChangesFacts.patch {
            answerText = answer
            primaryOutputPath = current.primaryOutputPath
            primaryOutputTruncated = current.primaryOutputTruncated
            // #787's earlier view belongs to that kept answer.
            earlierAnswerText = current.earlierAnswerText
            earlierAnswerNote = current.earlierAnswerNote
        }
    }
}
