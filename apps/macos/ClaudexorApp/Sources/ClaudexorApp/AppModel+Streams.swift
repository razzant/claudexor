import Foundation
import ClaudexorKit

// MARK: - Live SSE streams (per-run + global journal)
//
// Extracted from `AppModel.swift` (INV-124 readability ratchet): per-run event
// streams with Last-Event-ID resume, adaptive flush coalescing, the global
// journal stream, and the event->UI-state translation. Pure move — zero
// behavior change (stored stream-state properties stay declared on the class;
// their `private` became module-internal because this extension now lives in
// its own file).

extension AppModel {
    // MARK: Live SSE stream

    /// Attach (idempotently) a live stream for a run. Reconnects with
    /// Last-Event-ID after transient drops instead of dying silently, and only
    /// stops on the server's terminal `end` frame or repeated failures.
    func stream(runId: String) {
        guard client != nil else { return }
        guard streamTasks[runId] == nil else { return } // already attached; never restart a live stream
        streamTasks[runId] = Task { [weak self] in
            var attempt = 0
            var lostStream = false
            while !Task.isCancelled {
                guard let self, let client = self.client else { break }
                let resumeFrom = self.lastEventIds[runId]
                if resumeFrom == nil {
                    // Cash is NOT seeded as a known $0.00: whether the total is
                    // exact or unknown (an included subscription without a debit
                    // receipt) is disclosed only by a settle. budget.cash carries
                    // the CUMULATIVE ledger truth, so replay/reattach cannot double
                    // the money — last wins — and the box starts from the hydrated task.
                    _ = self.ensureLiveBox(runId)
                }
                do {
                    for try await env in client.events(runId: runId, lastEventId: resumeFrom) {
                        // A delivering stream is a HEALTHY stream: reset the
                        // reconnect budget so a long run with occasional
                        // transient drops never falsely reports a lost stream.
                        attempt = 0
                        self.ingestStreamEnvelope(env, to: runId)
                    }
                    self.drainBuffer(runId) // flush the tail before terminal reconciliation
                    break // clean end frame: the run is terminal
                } catch {
                    if Task.isCancelled { break }
                    attempt += 1
                    if attempt > 5 {
                        lostStream = true
                        break
                    }
                    try? await Task.sleep(for: .seconds(min(Double(attempt) * 2.0, 10.0)))
                }
            }
            // One reducer path for terminal reconciliation: re-snapshot the FULL
            // detail (status + content together). A status-only patch is exactly
            // the "Succeeded with no answer" bug class this replaced.
            await self?.finalizeStream(runId: runId, lostStream: lostStream)
            self?.streamTasks[runId] = nil
            self?.lastEventIds[runId] = nil
        }
    }

    /// Advance the resume cursor and enqueue one delivered SSE envelope.
    func ingestStreamEnvelope(_ env: BusEnvelope, to runId: String) {
        if env.seq > 0, env.seq <= (lastEventIds[runId] ?? 0) { return }
        if env.seq > 0 { lastEventIds[runId] = env.seq }
        eventBuffers[runId, default: []].append(env)
        scheduleFlush(runId)
    }

    /// Schedule a coalesced flush of this run's buffered SSE events. The window
    /// ADAPTS to the event rate: 64ms when calm (snappy live feel), stretching
    /// toward 250ms under sustained bursts (a racing multi-harness run emits
    /// 20+ events/sec; four renders per second read the same as fifteen but
    /// cost a quarter of the compositing). The batch applies synchronously, so
    /// SwiftUI renders the whole batch once.
    /// Adaptive-coalescing tuning: the flush window starts snappy
    /// and widens exponentially under sustained bursts, capped so the feed
    /// still repaints ~4x/second at worst.
    private static let flushWindowCalm: TimeInterval = 0.064
    private static let flushWindowMax: TimeInterval = 0.25
    /// Arrivals closer than this are a burst (widen); gaps beyond the reset
    /// threshold mean the storm passed (snap back to calm).
    private static let flushBurstGap: TimeInterval = 0.05
    private static let flushCalmGap: TimeInterval = 0.3
    private static let flushWidenFactor = 1.25

    private func scheduleFlush(_ runId: String) {
        // Rate estimate OUTSIDE the single-flight guard: every arrival shapes
        // the window, not just the first event of a window.
        let now = Date()
        var rate = flushRates[runId] ?? (window: Self.flushWindowCalm, lastAt: now)
        let gap = now.timeIntervalSince(rate.lastAt)
        if gap < Self.flushBurstGap {
            rate.window = min(rate.window * Self.flushWidenFactor, Self.flushWindowMax)
        } else if gap > Self.flushCalmGap {
            rate.window = Self.flushWindowCalm
        }
        rate.lastAt = now
        flushRates[runId] = rate
        guard flushTasks[runId] == nil else { return }
        let window = rate.window
        flushTasks[runId] = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(window))
            guard let self else { return }
            self.flushTasks[runId] = nil
            self.drainBuffer(runId)
        }
    }

    /// Apply all buffered envelopes for a run in one synchronous batch.
    private func drainBuffer(_ runId: String) {
        let batch = eventBuffers[runId] ?? []
        guard !batch.isEmpty else { return }
        eventBuffers[runId] = []
        for env in batch { apply(env, to: runId) }
    }

    /// Coalesce ping-driven refetches: schedule ONE authoritative listThreads
    /// call after a short window instead of one per ping (a fresh global
    /// stream replays the journal, so pings arrive in bursts). Single-flight:
    /// while a refetch is pending, further pings fold into it. The
    /// invalidation is DURABLE: `threadsListDirty` holds until a refetch
    /// succeeds, retrying with bounded backoff — the cursor consumed the ping,
    /// so nothing else would replay it (sol review #3).
    func scheduleThreadsRefresh() {
        threadsRefresh.dirty = true
        guard threadsRefreshTask == nil else { return }
        let delay = threadsRefresh.delay
        threadsRefreshTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard let self, !Task.isCancelled else { return }
            // Clear `dirty` BEFORE the await so a ping landing DURING the in-flight
            // refetch re-arms it (its revision may postdate the read); the TASK ref
            // clears only AFTER the await so that ping folds into this run instead
            // of passing the nil-guard and racing a second concurrent refetch
            // (round-5 #4).
            self.threadsRefresh.dirty = false
            let refreshed = await self.refreshThreads()
            self.threadsRefreshTask = nil
            if refreshed {
                self.threadsRefresh.delay = ThreadsRefreshState.coalesce
                // QA-072: a thread mutation (incl. a NEW thread on a freshly
                // registered project) is the moment the project registry can
                // change, so refresh it here too — otherwise the composer's
                // nesting hint stayed stale until the next reconnect (it was
                // loaded ONLY from connect()). Best-effort, coalesced with the
                // single-flight thread refetch.
                await self.refreshProjects()
            } else {
                // The watermark promises "revisions REFLECTED": a failed
                // refetch must surrender it so a replayed ping retries instead
                // of being dropped against a never-applied revision — and the
                // dirty flag re-arms the refetch itself with backoff.
                self.threadHeadRevisions.removeAll()
                self.threadsRefresh.delay = min(self.threadsRefresh.delay * 2, ThreadsRefreshState.maxBackoff)
                self.threadsRefresh.dirty = true
            }
            // A ping folded in during the refetch (or a failure re-arm) now chases
            // a follow-up — the task ref is clear, and the coalescing guard in
            // scheduleThreadsRefresh collapses any burst into one.
            if self.threadsRefresh.dirty { self.scheduleThreadsRefresh() }
        }
    }

    /// A cursor reset means the global partition's epoch may have changed —
    /// e.g. a journal quarantine restarted the emitter's revision counter at 1
    /// while our watermarks still hold the OLD epoch's high marks. Keeping
    /// them would silently drop every new ping (the W16 fix would regress),
    /// so surrender the watermarks and refetch the authoritative list once.
    private func resetGlobalCursorState() {
        globalEventCursor = nil
        threadHeadRevisions.removeAll()
        scheduleThreadsRefresh()
    }

    /// Cancel every live stream (daemon/client about to be replaced).
    func cancelAllStreams() {
        suspendAccountsQuotaObserver(at: .local, discardCursor: true)
        retireAccountsRequests(at: .local)
        retireAccountsQuotaDisplayRequest(at: .local, discardProjection: false)
        harnessReadinessFresh = false
        globalStreamTask?.cancel()
        globalStreamTask = nil
        globalEventCursor = nil
        threadsRefreshTask?.cancel()
        threadsRefreshTask = nil
        threadsRefresh = ThreadsRefreshState()   // a fresh client starts with a full snapshot
        threadHeadRevisions.removeAll()
        // Runs-list single-flight fence (QA-052): drop any in-flight/pending
        // refresh so a stale pass can't paint over the new client's snapshot.
        runsRefreshTask?.cancel()
        runsRefreshTask = nil
        runsRefreshPending = false
        for task in streamTasks.values { task.cancel() }
        streamTasks.removeAll()
        lastEventIds.removeAll()
        for task in flushTasks.values { task.cancel() }
        flushTasks.removeAll()
        eventBuffers.removeAll()
        flushRates.removeAll()
        // Fold whatever streamed so far into value-type state (transcripts /
        // spend survive the reconnect); fresh streams re-create boxes.
        for runId in Array(liveBoxes.keys) { foldLiveBox(runId) }
    }

    /// Stream ended (terminal end frame or repeated failures): load the full
    /// snapshot so status and content land atomically, fold the live box back
    /// into value-type state, then notify.
    private func finalizeStream(runId: String, lostStream: Bool) async {
        let before = liveTasks.first(where: { $0.id == runId })?.phase
        await loadRunDetail(runId)
        // Terminal fold AFTER the snapshot: server timeline/spend from the
        // snapshot stay authoritative; the box fills gaps, then retires.
        foldLiveBox(runId)
        flushRates[runId] = nil
        guard let idx = liveTasks.firstIndex(where: { $0.id == runId }) else { return }
        if lostStream, liveTasks[idx].phase.isActive {
            liveTasks[idx].phase = .unknown
            liveTasks[idx].activity.append(ActivityEvent(.system, "Lost engine stream before a terminal status. Reconnect to refresh this run."))
        }
        liveTasks[idx].updatedAt = .now
        if let before {
            Self.notifyTransition(from: before, to: liveTasks[idx].phase, title: liveTasks[idx].title)
        }
    }

    /// Durable global journal stream: keeps the run LIST alive (new runs from the
    /// CLI, terminal flips for rows without an attached detail stream). Per-run
    /// streams remain the gap-free source for open rows.
    func startGlobalStream() {
        globalStreamTask?.cancel()
        globalStreamTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, let client = self.client else { break }
                do {
                    for try await event in client.globalEvents(lastEventId: self.globalEventCursor) {
                        self.globalEventCursor = event.cursor
                        await self.handleGlobalEvent(event)
                    }
                } catch let GatewayError.http(status, _) where status == 400 || status == 409 || status == 410 {
                    self.noteAccountsQuotaStreamFailure(
                        at: .local,
                        reason: "Quota update cursor expired; showing last-known data.",
                        invalidateNextUp: false)
                    // Stale opaque cursor: resnapshot, then restart the partition stream.
                    self.resetGlobalCursorState()
                    await self.refreshRuns()
                } catch is DecodingError {
                    self.noteAccountsQuotaStreamFailure(
                        at: .local,
                        reason: "Quota updates could not be decoded; showing last-known data.",
                        invalidateNextUp: false)
                    self.resetGlobalCursorState()
                    await self.refreshRuns()
                } catch GatewayError.decoding {
                    self.noteAccountsQuotaStreamFailure(
                        at: .local,
                        reason: "Quota updates could not be decoded; showing last-known data.",
                        invalidateNextUp: false)
                    self.resetGlobalCursorState()
                    await self.refreshRuns()
                } catch {
                    if Task.isCancelled { break }
                    self.noteAccountsQuotaStreamFailure(
                        at: .local,
                        reason: "Quota update stream was interrupted; showing last-known data.",
                        invalidateNextUp: false)
                }
                guard !Task.isCancelled else { break }
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    func handleGlobalEvent(_ event: JournalEvent) async {
        // The marker has no run_id, so display recovery must happen before the
        // run/thread guards. No live Accounts/Quota subscriber means no work.
        if event.type == Self.quotaProjectionMarker {
            noteQuotaProjectionMarker(
                at: .local, invalidateNextUp: false, cursor: event.cursor)
            return
        }
        // Sidebar staleness (W12+W16): the engine pings the GLOBAL partition on
        // every thread mutation (create/rename/archive/turn-add/run-terminal —
        // any surface, incl. the CLI). Handled BEFORE the run_id guard below
        // (a ping carries no run_id). Content-free contract: never read thread
        // data off the ping — refetch the authoritative summaries; `revision`
        // (monotonic per thread) drops duplicate deliveries.
        if event.type == "thread.head.updated" {
            guard let threadId = event.payload["thread_id"]?.stringValue, !threadId.isEmpty else { return }
            // Exact conversion: the wire is validated by OUR emitter, but a
            // corrupted frame must degrade (revision 0 = refetch, no dedupe),
            // never trap — and never ROUND into a valid future watermark that
            // would swallow the next genuine revision (sol review #6).
            let revision = event.payload["revision"]?.doubleValue.flatMap { Int(exactly: $0) } ?? 0
            if revision > 0 {
                if revision <= (threadHeadRevisions[threadId] ?? 0) { return }
                threadHeadRevisions[threadId] = revision
            }
            scheduleThreadsRefresh()
            if selectedExecutionLocation == .local, selectedThreadId == threadId {
                Task { await refreshOpenThread(locationID: .local, id: threadId) }
            }
            return
        }
        guard let runId = event.payload["run_id"]?.stringValue, !runId.isEmpty else { return }
        let type = event.payload["type"]?.stringValue ?? ""
        let isTerminalEvent = type == "run.completed" || type == "run.failed" || type == "run.blocked"
        if let threadId = event.payload["thread_id"]?.stringValue, !threadId.isEmpty {
            if selectedExecutionLocation == .local, threadId == selectedThreadId, (type == "run.created" || isTerminalEvent) {
                Task { await refreshOpenThread(locationID: .local, id: threadId) }
                if type == "run.created", streamTasks[runId] == nil { stream(runId: runId) }
            }
            if isTerminalEvent { await refreshThreads() }
        }
        if !liveTasks.contains(where: { $0.id == runId }) { await refreshRuns(); return }
        if streamTasks[runId] == nil, isTerminalEvent || type == "interaction.requested" { await loadRunDetail(runId) }
    }

    /// Native notification when a live run reaches a terminal LIFECYCLE phase.
    /// Outcome-quality notifications (review blocked, exhausted, …) are no longer
    /// keyed off a mixed status enum — they belong to the outcome axes surfaced
    /// in the card/Run Detail; the lifecycle transition is what warrants a push.
    private static func notifyTransition(from: RunPhase, to: RunPhase, title: String) {
        guard from != to else { return }
        switch to {
        case .succeeded: Notifier.post(title: "Run succeeded", body: title)
        case .failed: Notifier.post(title: "Run failed", body: title)
        case .interrupted: Notifier.post(title: "Run interrupted", body: title)
        case .unknown: Notifier.post(title: "Run status unknown", body: title)
        default: break
        }
    }

    /// Translate one canonical run event into UI state. The live daemon path names each
    /// SSE event by its RunEvent `type` (`run.created`, `harness.event`, `gate.completed`,
    /// `review.finding.proposed`, `run.completed`, …) and sends the full record as data;
    /// the in-proc bus uses a normalized kind. We classify off the record's own `type`,
    /// falling back to the SSE kind — so it works against both servers.
    /// Cap deferred rows during a detail load. An overflow triggers a fresh snapshot.
    static let deferredEnvelopeCap = 512

    func apply(_ env: BusEnvelope, to runId: String) {
        // The transcript has its own replay cursor. A detail snapshot covers the
        // activity/spend below, but cannot substitute for a delivered Claude reply.
        let box = ensureLiveBox(runId)
        box.observeAttachmentRead(env)
        let isReply = ClaudeTurnReplies.journalReply(in: env) != nil
        let owner = isReply ? replyRunID(runId, at: .local) : nil
        let belongs = !isReply || ClaudeTurnReplies.matchesAddress(env, runID: owner)
        if belongs { box.transcript.apply(env, replyRunID: owner) }
        // Snapshot fence, write side: never interleave with an in-flight
        // detail load; the load's defer re-applies these in arrival order.
        if snapshotLoadDepth[runId] ?? 0 > 0 {
            if (deferredEnvelopes[runId]?.count ?? 0) >= Self.deferredEnvelopeCap {
                deferredEnvelopes[runId] = []
                deferredOverflow.insert(runId)
            }
            deferredEnvelopes[runId, default: []].append(env)
            return
        }
        guard belongs, env.seq <= 0 || env.seq > (snapshotReplayFences[runId] ?? 0) else { return }
        guard let idx = liveTasks.firstIndex(where: { $0.id == runId }) else { return }
        let type = env.event["type"]?.stringValue ?? env.kind
        let payload = env.event["payload"] ?? env.event
        let before = liveTasks[idx].phase
        var t = liveTasks[idx]
        var taskChanged = false
        var shouldLoadDetail = false
        defer {
            if taskChanged {
                t.updatedAt = .now
                liveTasks[idx] = t
                publishHistoryLive(t, locationID: .local)
                Self.notifyTransition(from: before, to: t.phase, title: t.title)
            }
            if shouldLoadDetail {
                Task { await self.loadRunDetail(runId) }
            }
        }

        if type == "end" {
            return
        }
        if type.hasPrefix("run.") {
            // The wire carries LIFECYCLE only (queued/running/succeeded/failed/
            // cancelled/interrupted). Terminal frames flip the phase optimistically
            // and trigger a snapshot reload, which lands the authoritative
            // outcomeFacts/banner/applyEligibility. `run.blocked` is a review
            // OUTCOME (not a lifecycle) — the reload sets the axes; we only flip
            // the phase when the frame carries a real lifecycle state.
            // The v3 terminal run.* payload carries `lifecycle` (orchestrator
            // log.emit("run.completed"/"run.failed"/"run.blocked", { lifecycle,
            // facts, ... })); `status`/`state` are legacy fallbacks that v3 never
            // emits. Reading only status/state silently ignored the real word —
            // a cancelled/interrupted run (run.failed with lifecycle "cancelled")
            // mis-rendered as .failed.
            let reportedLifecycle = payload["lifecycle"]?.stringValue
                ?? payload["status"]?.stringValue
                ?? payload["state"]?.stringValue
            let eventFacts = Self.terminalOutcomeFacts(
                from: payload, expectedLifecycle: reportedLifecycle)
            let lifecycle = reportedLifecycle ?? eventFacts?.lifecycle
            if type == "run.completed" {
                if let s = lifecycle {
                    t.phase = RunPhase(api: s)
                } else {
                    t.phase = .succeeded
                }
                shouldLoadDetail = true
            } else if type == "run.failed" {
                if let s = lifecycle {
                    t.phase = RunPhase(api: s)
                } else {
                    t.phase = .failed
                }
                shouldLoadDetail = true
            }
            else if type == "run.blocked" {
                if let s = lifecycle, RunPhase(api: s) != .unknown {
                    t.phase = RunPhase(api: s)
                }
                shouldLoadDetail = true
            }
            else if let s = lifecycle { t.phase = RunPhase(api: s) }
            else if t.phase == .queued { t.phase = .running }
            if before.isTerminal && !t.phase.isTerminal { t.phase = before }
            if let eventFacts, t.outcomeFacts != eventFacts {
                t.outcomeFacts = eventFacts
                taskChanged = true
            }
            // A phase change or newly learned terminal facts rewrites the tasks
            // array; a repeated same-phase frame with identical facts is inert.
            if t.phase != before { taskChanged = true }
        } else if type.hasPrefix("harness.") {
            let detail = payload["type"]?.stringValue ?? payload["kind"]?.stringValue ?? ""
            let kind: ActivityKind = detail.contains("file") ? .file
                : detail.contains("tool") ? .tool
                : detail.contains("think") ? .thinking
                : detail == "status" ? .system   // typed transient status (e.g. api_retry)
                : detail.contains("message") ? .message : .tool
            let h = (payload["harness_id"]?.stringValue ?? payload["harness"]?.stringValue).flatMap { HarnessFamily(rawValue: $0) }
            if let h, !t.harnesses.contains(h) {
                t.harnesses.append(h)
                taskChanged = true
            }
            // Typed transient status (W-C2/sol #6): any other harness event clears the
            // retry note as adapter progress; the engine's workspace-release marker (#794) is bookkeeping and keeps it.
            let isEngineWorkspaceReleaseMarker =
                payload["source"]?.stringValue == "claudexor"
                && payload["phase"]?.stringValue == "workspace.release_started"
            if detail == "status", let s = payload["status"], s["kind"]?.stringValue == "api_retry" {
                t.retryStatus = RetryStatusNote(
                    kind: "api_retry",
                    attempt: s["attempt"]?.doubleValue.map { Int($0) },
                    maxRetries: s["max_retries"]?.doubleValue.map { Int($0) },
                    retryDelayMs: s["retry_delay_ms"]?.doubleValue.map { Int($0) },
                    errorCategory: s["error_category"]?.stringValue
                )
                taskChanged = true
            } else if !isEngineWorkspaceReleaseMarker, t.retryStatus != nil {
                t.retryStatus = nil
                taskChanged = true
            }
            box.appendActivity(ActivityEvent(kind, harness: h, Self.title(payload) ?? Self.pretty(type), detail: payload["text"]?.stringValue ?? payload["error"]?.stringValue, code: payload["rawRef"]?.stringValue, at: .now))
            if type == "harness.completed" { shouldLoadDetail = true }
        } else if type.hasPrefix("gate.") {
            box.appendActivity(ActivityEvent(.gate, Self.title(payload) ?? Self.pretty(type), at: .now))
            if type == "gate.completed" { shouldLoadDetail = true }
        } else if type == "plan.progress" {
            if let items = Self.planItems(from: payload) {
                t.plan = items
                taskChanged = true
            }
            box.appendActivity(ActivityEvent(.system, "Plan updated", at: .now))
        } else if type.hasPrefix("review.") || type.hasPrefix("reviewer.") || type.hasPrefix("finding.") {
            box.appendActivity(ActivityEvent(.review, Self.title(payload) ?? Self.pretty(type), at: .now))
            if type == "review.started" {
                t.reviewVerdict = .running
                taskChanged = true
            } else if type == "review.finding.proposed", let f = Self.finding(from: payload, taskTitle: t.title) {
                t.findings.append(f)
                t.reviewVerdict = .findings
                taskChanged = true
            } else if type == "reviewer.failed" || type == "reviewer.timed_out" {
                t.reviewVerdict = type == "reviewer.failed" ? .failed : .error
                taskChanged = true
                shouldLoadDetail = true
            } else if type == "reviewer.completed" || type == "finding.revalidated" {
                shouldLoadDetail = true
            }
        } else if type == "arbitration.completed" {
            box.appendActivity(ActivityEvent(.system, Self.pretty(type), at: .now))
            shouldLoadDetail = true
        } else if type.hasPrefix("budget.") {
            if type == "budget.cash", let cash = payload["cash_spend_usd"]?.doubleValue {
                // THE cash fact (W4.3): the budget ledger discloses cumulative
                // settled cash at every settle — an exact number, or an unknown
                // total when an included subscription reports no debit. Vendor
                // cost ticks (budget.observation) are VALUATION and never move
                // this number; the app renders the engine's cash truth and its
                // cash-specific certainty verbatim, without route inference. The
                // newest disclosure wins, "unknown" included.
                box.cashDisclosed = true
                box.spendUsd = cash
                box.spendKnown = payload["cash_knowledge"]?.stringValue != "unknown"
                // The cap-governed part can stay known beside an unknown total;
                // older engines carry only the reported knowledge.
                let capKnowledge = payload["controllable_cash_knowledge"]?.stringValue
                    ?? payload["cash_knowledge"]?.stringValue
                box.controllableSpendUsd = capKnowledge == "unknown" ? nil : cash
                let estimated = payload["estimated"]?.boolValue ?? false
                let legacyExactZero = payload["valuation_knowledge"] == nil
                    && estimated
                    && cash == 0
                    && (payload["valuation_usd"]?.doubleValue ?? 0) > 0
                box.spendEstimated = estimated && !legacyExactZero
            }
            if let cap = payload["max_usd"]?.doubleValue, cap >= 0, cap != t.capUsd || !t.capKnown {
                t.capUsd = cap
                t.capKnown = true
                taskChanged = true
            }
        } else if type == "output.ready" {
            t.outputReadyState = payload["state"]?.stringValue ?? "ready"
            taskChanged = true
            shouldLoadDetail = true
        } else if type == "interaction.requested" {
            if let pending = Self.pendingInteraction(from: payload, runId: runId) {
                recordHistoryInteractionRequest(runID: runId, interactionID: pending.interactionId, seq: env.seq, at: .local)
                t.pendingInteractions.removeAll { $0.interactionId == pending.interactionId }
                t.pendingInteractions.append(pending)
                t.waitingOnUser = true
                taskChanged = true
                let summary = pending.questions.map(\.question).joined(separator: " | ")
                box.appendActivity(ActivityEvent(.system, "Question: \(String(summary.prefix(200)))", at: .now))
                // An async question leaves the agent working: it asks, it does not wait.
                Notifier.post(
                    title: pending.delivery == .async ? "The agent asked a question" : "Claudexor needs your answer",
                    body: String(summary.prefix(120)))
            }
        } else if ["interaction.answered", "interaction.timeout", "interaction.withdrawn"].contains(type) {
            if let interactionId = payload["interaction_id"]?.stringValue {
                resolveHistoryInteraction(runID: runId, interactionID: interactionId, at: .local)
                t.pendingInteractions.removeAll { $0.interactionId == interactionId }
            }
            t.waitingOnUser = !t.pendingInteractions.isEmpty
            taskChanged = true
            box.appendActivity(ActivityEvent(
                .system,
                Self.interactionResolutionActivityTitle(
                    type: type,
                    reason: payload["reason"]?.stringValue,
                    delivery: Self.interactionDelivery(from: payload)),
                at: .now))
        } else if type == "route.profile.rotated" {
            // Auto-balance (INV-135): the engine hit a quota limit and switched
            // this run to another account. Surface it as a visible, non-blocking
            // note on the turn (attentionNote) plus an activity line — never a
            // modal, no new persistent state.
            let harness = payload["harness_id"]?.stringValue ?? ""
            let to = payload["to_profile_id"]?.stringValue ?? "default account"
            let note = "Switched to account \(to)\(harness.isEmpty ? "" : " (\(harness))") — quota limit"
            t.attentionNote = note
            taskChanged = true
            box.appendActivity(ActivityEvent(.system, note, at: .now))
        } else if type == "route.profile.headroom_exceeded" {
            let harness = payload["harness_id"]?.stringValue ?? ""
            box.appendActivity(ActivityEvent(.system, "Account quota headroom exceeded\(harness.isEmpty ? "" : " (\(harness))")", at: .now))
        } else if type == "route.profile.rotation_exhausted" {
            let harness = payload["harness_id"]?.stringValue ?? ""
            let note = "No eligible account has quota headroom\(harness.isEmpty ? "" : " (\(harness))")"
            t.attentionNote = note
            taskChanged = true
            box.appendActivity(ActivityEvent(.system, note, at: .now))
        } else if type == "route.primary.diverged" {
            // The pinned primary harness never ran (quota-exhausted / unavailable)
            // and the run silently routed elsewhere. Disclose the mismatch LOUDLY
            // on the receipt (attentionNote) — what the chip showed was not what
            // ran, and the user must see why. Built from typed event facts only.
            let requested = payload["requested"]?.stringValue ?? "the primary harness"
            let effective = payload["effective"]?.stringValue
            let note = Self.primaryDivergedNote(
                requested: requested,
                effective: effective,
                reason: payload["reason"]?.stringValue,
                detail: payload["detail"]?.stringValue)
            t.attentionNote = note
            taskChanged = true
            box.appendActivity(ActivityEvent(.system, note, at: .now))
        } else {
            box.appendActivity(ActivityEvent(.system, Self.title(payload) ?? Self.pretty(type), at: .now))
        }
    }
}
