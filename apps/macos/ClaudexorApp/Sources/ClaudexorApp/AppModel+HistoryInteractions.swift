import ClaudexorKit

extension AppModel {
    /// Both delivery modes acknowledge the engine's acceptance before the
    /// adapter can report what the native session received.
    static func interactionResolutionActivityTitle(
        type: String, reason: String?, delivery: InteractionDelivery = .blocking, title: String? = nil
    ) -> String {
        if type == "interaction.answered" { return "Answer accepted by Claudexor" }
        if type == "interaction.answer_discarded" {
            return title ?? "Answer discarded (\(reason ?? "reason unknown"))"
        }
        if type == "interaction.withdrawn" {
            if reason == "declined" { return "Question declined" }
            if reason == "run_cancelled" { return "Question closed because the run was cancelled" }
            return "Question withdrawn by the agent — no answer needed"
        }
        if reason == "cancelled" { return "Question closed — run cancelled" }
        return delivery == .async
            ? "Question expired — nothing was sent to the agent"
            : "Question timed out — continuing with assumptions"
    }

    /// The transcript and the restored timeline use the same receipt identity.
    /// An accepted answer and a later discard have distinct event types.
    static func interactionNotice(type: String, title: String, detail: String?) -> (id: String, notice: TranscriptNotice)? {
        guard let detail, ["interaction.answered", "interaction.answer_discarded", "interaction.withdrawn"].contains(type)
        else { return nil }
        return ("\(type)-\(detail)", TranscriptNotice(title: title, text: detail, warning: type == "interaction.answer_discarded"))
    }

    func recordInteractionActivity(type: String, payload: JSONValue, runID: String, at location: ExecutionLocationID) {
        let title = Self.interactionResolutionActivityTitle(type: type, reason: payload["reason"]?.stringValue,
            delivery: Self.interactionDelivery(from: payload), title: payload["title"]?.stringValue)
        let detail = payload["interaction_id"]?.stringValue.map { "Interaction \($0)" }
        let receipt = Self.interactionNotice(type: type, title: title, detail: detail)
        if location == .local {
            let box = ensureLiveBox(runID)
            box.appendActivity(ActivityEvent(.system, title, detail: detail,
                severity: receipt?.notice.warning == true ? "warning" : "info"))
            if let receipt { box.transcript.applyNotice(id: receipt.id, receipt.notice) }
        } else if let receipt {
            remoteTranscripts[RunDetailLoadKey(locationID: location, runId: runID), default: TranscriptReducer()]
                .applyNotice(id: receipt.id, receipt.notice)
        }
    }

    func resolveHistoryInteraction(runID: String, interactionID: String, at location: ExecutionLocationID) {
        guard let history = selectedHistory, history.locationID == location else { return }
        history.resolvedInteractions[runID, default: []].insert(interactionID)
        history.interactionRequestSequences[runID]?[interactionID] = nil
        history.presentation.resolveInteraction(runID: runID, interactionID: interactionID)
    }

    func recordHistoryInteractionRequest(runID: String, interactionID: String, seq: Int, at location: ExecutionLocationID) {
        guard let history = selectedHistory, history.locationID == location else { return }
        history.resolvedInteractions[runID]?.remove(interactionID)
        history.interactionRequestSequences[runID, default: [:]][interactionID] = seq
    }

    /// Snapshot lastSeq owns questions through that sequence. Only a newer
    /// request may override its pending list; an acknowledged answer still wins
    /// over a delayed snapshot. Covered resolutions clean presentation state
    /// without replaying covered spend/timeline events from the snapshot fence.
    func reconcileHistoryInteractions(_ task: inout TaskRun, lastSeq: Int, at location: ExecutionLocationID) {
        let current = self.task(task.id, at: location)
        let history = selectedHistory?.locationID == location ? selectedHistory : nil
        let requests = history?.interactionRequestSequences[task.id] ?? [:]
        if location == .local {
            for event in deferredEnvelopes[task.id] ?? [] where event.seq > 0 && event.seq <= lastSeq {
                let type = event.event["type"]?.stringValue ?? event.kind
                let payload = event.event["payload"] ?? event.event
                if ["interaction.answered", "interaction.withdrawn", "interaction.timeout"].contains(type),
                   let id = payload["interaction_id"]?.stringValue, (requests[id] ?? 0) <= lastSeq {
                    resolveHistoryInteraction(runID: task.id, interactionID: id, at: location)
                }
            }
        }
        let resolved = history?.resolvedInteractions[task.id] ?? []
        let previous = current?.pendingInteractions ?? []
        let candidates = previous + task.pendingInteractions
        let newer = previous.filter { (requests[$0.interactionId] ?? 0) > lastSeq }
        var seen = Set<String>()
        task.pendingInteractions = (newer + task.pendingInteractions).filter {
            !resolved.contains($0.interactionId) && seen.insert($0.interactionId).inserted
        }
        if task.phase.isTerminal { task.pendingInteractions = [] }
        let pending = Set(task.pendingInteractions.map(\.interactionId))
        for question in candidates where !pending.contains(question.interactionId) {
            resolveHistoryInteraction(runID: task.id, interactionID: question.interactionId, at: location)
        }
        if !task.pendingInteractions.isEmpty { task.waitingOnUser = true }
        else if !resolved.isEmpty || task.phase.isTerminal { task.waitingOnUser = false }
        task.attentionNote = current?.attentionNote ?? task.attentionNote
    }

    /// A job key can address the stream before a run ID is available.
    func replyRunID(_ key: String, at location: ExecutionLocationID) -> String? {
        if let id = task(key, at: location)?.resolvedRunId { return id }
        guard let history = selectedHistory, history.locationID == location,
              history.threadID == selectedThreadId else { return nil }
        if history.header?.headRun?.runId == key { return key }
        return history.rows.contains {
            $0.runId == key || ($0.run?.delegatedChildRunIds ?? []).contains(key)
        } ? key : nil
    }

    /// Remote card-visible events must not wait behind a throttled detail read.
    func applyRemoteHistoryCardEvent(_ event: BusEnvelope, runID: String, at location: ExecutionLocationID) {
        // Remote engine notices and Claude turn replies share the card reducer.
        let type = event.event["type"]?.stringValue ?? event.kind
        let notice = type == "workspace.prepared" || TranscriptNotice.workspaceWarning(event.event["payload"]) != nil
        if location != .local, notice || ClaudeTurnReplies.journalReply(in: event) != nil {
            let owner = replyRunID(runID, at: location)
            guard notice || ClaudeTurnReplies.matchesAddress(event, runID: owner) else { return }
            remoteTranscripts[RunDetailLoadKey(locationID: location, runId: runID), default: TranscriptReducer()]
                .apply(event, replyRunID: owner)
            return
        }
        let payload = event.event["payload"] ?? event.event
        if type == "interaction.answer_discarded" {
            recordInteractionActivity(type: type, payload: payload, runID: runID, at: location)
            return
        }
        guard var task = task(runID, at: location) else { return }
        if let count = AttachmentReadWarning.count(in: event) {
            guard count > (task.agyUnconfirmedAttachmentReadCount ?? 0) else { return }
            task.agyUnconfirmedAttachmentReadCount = count
        } else if type == "interaction.requested", let question = Self.pendingInteraction(from: payload, runId: runID) {
            recordHistoryInteractionRequest(runID: runID, interactionID: question.interactionId, seq: event.seq, at: location)
            task.pendingInteractions.removeAll { $0.interactionId == question.interactionId }
            task.pendingInteractions.append(question)
            task.waitingOnUser = true
        } else if ["interaction.answered", "interaction.timeout", "interaction.withdrawn"].contains(type),
                  let id = payload["interaction_id"]?.stringValue {
            recordInteractionActivity(type: type, payload: payload, runID: runID, at: location)
            resolveHistoryInteraction(runID: runID, interactionID: id, at: location)
            task.pendingInteractions.removeAll { $0.interactionId == id }
            task.waitingOnUser = !task.pendingInteractions.isEmpty
        } else if type == "route.profile.rotated" {
            let harness = payload["harness_id"]?.stringValue ?? ""
            let account = payload["to_profile_id"]?.stringValue ?? "default account"
            task.attentionNote = "Switched to account \(account)\(harness.isEmpty ? "" : " (\(harness))") — quota limit"
        } else if type == "route.profile.rotation_exhausted" {
            let harness = payload["harness_id"]?.stringValue ?? ""
            task.attentionNote = "No eligible account has quota headroom\(harness.isEmpty ? "" : " (\(harness))")"
        } else { return }
        mutateTask(runID, at: location) { $0 = task }
        publishHistoryLive(task, locationID: location)
    }
}
