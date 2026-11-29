import ClaudexorKit
import Foundation
import Testing
@testable import ClaudexorApp

/// The opened run's addressed detail is proven on the AppModel row it wrote,
/// not in a view: every surface reads one result, a stream refresh or a Retry
/// elsewhere satisfies it, and reconnect, A→B→A, eviction or a summary-only
/// reinsertion drops it. No path here reads patch text before Changes.
@MainActor
@Suite(.serialized) struct WorkspaceRunDetailProofTests {
    private static let detailPath = "/v2/runs/run-1"
    private static let patchPath = "/v2/runs/run-1/artifacts/final/patch.diff"

    private func row(_ id: String = "run-1", phase: RunPhase = .succeeded) -> TaskRun {
        TaskRun(id: id, title: "Run", prompt: "p", mode: .agent, phase: phase, project: "p",
            harnesses: [], n: 1, createdAt: Date(timeIntervalSince1970: 0),
            updatedAt: Date(timeIntervalSince1970: 0), spendUsd: 0, capUsd: 0,
            spendKnown: false, capKnown: false, routeProof: .unverified, attentionNote: nil,
            plan: [], activity: [], candidates: [], findings: [], diff: [])
    }

    private static func client(_ host: String) -> GatewayClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [TurnChangesStubURLProtocol.self]
        return GatewayClient(baseURL: URL(string: "http://\(host)")!, token: "fixture",
            session: URLSession(configuration: config))
    }

    private func model(host: String?) -> AppModel {
        AppModel(client: host.map(Self.client), requestNotificationAuthorization: false, loadPersistedState: false)
    }

    private static func detail(state: String = "succeeded", earlier: Bool = true, patch: Bool = true,
                               answer: String = "Final answer.", mode: String = "agent") -> String {
        let earlierJSON = earlier
            ? #","earlierAssistantOutput":{"path":"final/earlier-assistant-output.md","text":"Initial report.","bytes":15,"truncated":false}"#
            : ""
        let artifacts = patch ? #"[{"path":"final/patch.diff","kind":"file","bytes":180}]"# : "[]"
        return #"{"summary":{"runId":"run-1","state":"\#(state)","mode":"\#(mode)","outputReadyState":"ready"},"primaryOutput":{"kind":"answer","path":"final/answer.md","text":"\#(answer)"\#(earlierJSON)},"artifacts":\#(artifacts),"lastSeq":4}"#
    }

    private static func summary(_ state: String) throws -> RunSummary {
        try JSONDecoder().decode(RunSummary.self, from: Data(#"{"runId":"run-1","state":"\#(state)","mode":"agent"}"#.utf8))
    }

    private static func waitForRequests(_ host: String, count: Int) async -> Bool {
        for _ in 0..<400 {
            if TurnChangesStubURLProtocol.paths(host).count >= count { return true }
            try? await Task.sleep(for: .milliseconds(5))
        }
        Issue.record("Expected \(count) request(s) for \(host)")
        return false
    }

    private func install(_ run: TaskRun, on host: String, remote: Bool) -> (AppModel, ExecutionLocationID) {
        let model = model(host: remote ? nil : host)
        if !remote {
            model.liveTasks = [run]
            return (model, .local)
        }
        let location = ExecutionLocationID.remote(UUID())
        model.remoteClients[location] = Self.client(host)
        model.selectedExecutionLocation = location
        model.remoteTasks[location] = [run]
        return (model, location)
    }

    // MARK: identity of the proof

    @Test func proofFollowsConnectionThreadOpenPhaseAndRowReplacement() throws {
        let model = model(host: "proof-local.invalid")
        let client = try #require(model.client)
        var local = row()
        local.addressedDetail = AddressedDetailStamp(
            connection: client.connectionIdentity, threadGeneration: model.threadLoadGeneration, phase: .succeeded)
        model.liveTasks = [local]
        #expect(model.holdsAddressedRunDetail("run-1", at: .local))
        #expect(model.addressedDetailMatchesPhase(model.liveTasks[0], at: .local))

        // A list refresh keeps the same row's read, but a later phase is not
        // what that read observed: its artifact list no longer proves absence.
        let refreshed = AppModel.mergeRefreshedTask(summary: try Self.summary("succeeded"),
            existing: { var r = local; r.addressedDetail = AddressedDetailStamp(
                connection: client.connectionIdentity, threadGeneration: model.threadLoadGeneration,
                phase: .running); return r }())
        model.liveTasks = [refreshed]
        #expect(!model.holdsAddressedRunDetail("run-1", at: .local))
        #expect(!model.addressedDetailMatchesPhase(refreshed, at: .local))

        // Reconnect without hard-offline: the same rows, a new client.
        // (A→B→A and live reconnect reads: the tests below.)
        model.liveTasks = [local]
        model.adoptClientForReconnect(Self.client("proof-local-next.invalid"))
        #expect(!model.holdsAddressedRunDetail("run-1", at: .local))

        // Remote: eviction, then a summary-only reinsertion carries no proof.
        let remote = ExecutionLocationID.remote(UUID())
        let remoteClient = Self.client("proof-remote.invalid")
        model.remoteClients[remote] = remoteClient
        var remoteRow = row()
        remoteRow.addressedDetail = AddressedDetailStamp(
            connection: remoteClient.connectionIdentity, threadGeneration: model.threadLoadGeneration, phase: .succeeded)
        model.remoteTasks[remote] = [remoteRow]
        #expect(model.holdsAddressedRunDetail("run-1", at: remote))
        model.remoteTasks[remote] = []
        #expect(!model.holdsAddressedRunDetail("run-1", at: remote))
        model.remoteTasks[remote] = [AppModel.liveTask(from: try Self.summary("succeeded"))]
        #expect(!model.holdsAddressedRunDetail("run-1", at: remote))
        let reads = WorkspaceRunDetailReads()
        #expect(reads.phase("run-1", locationID: remote, in: model) == .idle)
    }

    // MARK: preterminal open → terminal flip with stale facts

    /// A running Ask has been opened and read. The mounted readers must
    /// follow a terminal update, join the already-running metadata GET, and
    /// expose its 500 rather than treating the old proof as a terminal answer.
    @Test(arguments: [false, true])
    func terminalMilestoneFailureNeedsOneSharedRetryAndRestoresBothAnswers(remote: Bool) async throws {
        let host = remote ? "terminal-remote-detail.invalid" : "terminal-local-detail.invalid"
        let id = "run-1"
        TurnChangesStubURLProtocol.reset(host)
        defer { TurnChangesStubURLProtocol.release(host) }
        TurnChangesStubURLProtocol.route(host, Self.detailPath,
            body: Self.detail(state: "running", earlier: false, patch: false, answer: "Working…", mode: "ask"))
        let (model, location) = install(row(phase: .running), on: host, remote: remote)
        let reads = WorkspaceRunDetailReads()
        try #require(await reads.ensure(id, locationID: location, in: model))
        let running = try #require(model.task(id, at: location))
        let runningDiagnostics = try #require(running.diagnosticText)
        let runningKey = reads.mountKey(id, locationID: location, in: model)
        #expect(reads.phase(id, locationID: location, in: model) == .loaded)
        TurnChangesStubURLProtocol.route(host, Self.detailPath, status: 500, body: #"{"error":"fixture"}"#)
        TurnChangesStubURLProtocol.hold(host, path: Self.detailPath)
        if remote {
            // SSH also receives the phase from its ordinary run-list projection.
            TurnChangesStubURLProtocol.route(host, "/v2/runs",
                body: #"{"runs":[{"runId":"run-1","state":"succeeded","mode":"ask"}]}"#)
            await model.refreshRemoteRuns(location)
            Task { await model.loadRunDetail(id, locationID: location) }
        } else {
            // The actual local terminal-event consumer starts the milestone.
            model.apply(BusEnvelope(seq: 5, kind: "run", event: .object([
                "type": .string("run.completed"), "payload": .object(["lifecycle": .string("succeeded")]),
            ])), to: id)
        }
        try #require(await Self.waitForRequests(host, count: remote ? 3 : 2))
        try #require(model.task(id, at: location)?.phase == .succeeded)
        #expect(reads.mountKey(id, locationID: location, in: model) != runningKey)
        try #require(reads.phase(id, locationID: location, in: model) != .loaded)

        let mount = Task { await reads.ensure(id, locationID: location, in: model, retryAfterFailure: false) }
        // The shared reader's loading state shows that it actually entered
        // ensure while the failing milestone was held, before we let it settle.
        for _ in 0..<400 {
            if reads.phase(id, locationID: location, in: model) == .loading { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        let pendingState = reads.phase(id, locationID: location, in: model)
        try #require(pendingState == .loading)
        let pending = try #require(model.task(id, at: location))
        #expect(pending.phase == .succeeded && pending.diagnosticText == runningDiagnostics)
        let pendingCopy = RunEvidenceView.diagnosticsCopyText(pending, detailPhase: pendingState)
        let pendingPanel = try #require(RunEvidenceView.presentedDiagnostics(pending, detailPhase: pendingState))
        #expect(pendingPanel == "Last available diagnostics (not confirmed for the current run state).\n\n" + runningDiagnostics)
        #expect(pendingCopy.contains("\nphase: \(pending.phase.label)\n"))
        #expect(pendingCopy.hasSuffix("\n\n# Diagnostics\n" + pendingPanel))
        TurnChangesStubURLProtocol.hold(host, path: "-")
        TurnChangesStubURLProtocol.release(host)
        #expect(!(await mount.value))
        #expect(reads.phase(id, locationID: location, in: model) == .failed)
        #expect(WorkspaceRunDetailReads().phase(id, locationID: location, in: model) == .failed)
        let failed = try #require(model.task(id, at: location))
        let readError = try #require(failed.engineError)
        #expect(readError.contains("Could not load run detail"))
        let diagnosticState = RunEvidenceView.diagnosticReadPhase(reads.phase(id, locationID: location, in: model),
            hasCurrentFailure: model.currentAddressedRunDetail(id, at: location)?.failed == true)
        let failedCopy = RunEvidenceView.diagnosticsCopyText(failed, detailPhase: diagnosticState)
        #expect(RunEvidenceView.presentedDiagnostics(failed, detailPhase: diagnosticState) == readError)
        #expect(failedCopy.hasSuffix("\n\n# Diagnostics\n" + readError))
        #expect(!failedCopy.contains(runningDiagnostics))
        #expect(!(await reads.ensure(id, locationID: location, in: model, retryAfterFailure: false)))
        #expect(TurnChangesStubURLProtocol.paths(host).filter { $0 == Self.detailPath }.count == 2)

        TurnChangesStubURLProtocol.route(host, Self.detailPath, body: Self.detail(patch: false, mode: "ask"))
        #expect(await reads.ensure(id, locationID: location, in: model))
        #expect(reads.phase(id, locationID: location, in: model) == .loaded)
        #expect(model.task(id, at: location)?.earlierAnswerText == "Initial report.")
        #expect(model.task(id, at: location)?.answerText == "Final answer.")
        #expect(TurnChangesStubURLProtocol.paths(host).filter { $0 == Self.detailPath }.count == 3)
        #expect(!TurnChangesStubURLProtocol.paths(host).contains { $0.hasSuffix("/artifacts/final/patch.diff") })
    }

    /// Only the opener still present after the plain head GET may follow it
    /// with the addressed GET. Switching to B leaves A's original read alone.
    @Test(arguments: [false, true])
    func plainHeadJoinFollowsUpOnlyForTheSameThreadOpen(switchThread: Bool) async throws {
        let host = switchThread ? "plain-head-switch.invalid" : "plain-head-stay.invalid"
        TurnChangesStubURLProtocol.reset(host)
        defer { TurnChangesStubURLProtocol.release(host) }
        TurnChangesStubURLProtocol.route(host, Self.detailPath,
            body: Self.detail(state: "running", earlier: false, patch: false, answer: "Plain."))
        TurnChangesStubURLProtocol.hold(host, path: Self.detailPath)
        let (model, _) = install(row(phase: .running), on: host, remote: false)
        model.selectedThreadId = "thread-a"
        let plain = Task { await model.ensureRunDetail("run-1") }
        try #require(await Self.waitForRequests(host, count: 1))
        #expect(TurnChangesStubURLProtocol.requestQueries(host) == ["patchReferenceOnly=true"])
        let joined = Task { await model.ensureAddressedRunDetail("run-1", locationID: .local) }
        for _ in 0..<400 {
            if model.addressedRunDetails["run-1"] != nil { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        try #require(model.addressedRunDetails["run-1"] != nil)
        if switchThread {
            await model.openThread(locationID: .local, id: "thread-b")
            try #require(model.selectedThreadId == "thread-b" && model.task("run-1", at: .local) != nil)
            TurnChangesStubURLProtocol.route(host, Self.detailPath, status: 500, body: #"{"error":"late GET"}"#)
        } else {
            TurnChangesStubURLProtocol.route(host, Self.detailPath,
                body: Self.detail(state: "running", patch: false, answer: "Addressed."))
        }
        TurnChangesStubURLProtocol.hold(host, path: "-")
        TurnChangesStubURLProtocol.release(host)
        await plain.value
        await joined.value
        let requests = zip(TurnChangesStubURLProtocol.paths(host), TurnChangesStubURLProtocol.requestQueries(host))
        let details = requests.filter { $0.0 == Self.detailPath }.map { $0.1 }
        let run = try #require(model.task("run-1", at: .local))
        if switchThread {
            #expect(details == ["patchReferenceOnly=true"])
            #expect(run.answerText == "Plain." && run.engineError == nil && run.addressedDetail == nil)
        } else {
            #expect(details == ["patchReferenceOnly=true", "includeEarlierAssistantOutput=true&patchReferenceOnly=true"])
            #expect(run.answerText == "Addressed." && run.earlierAnswerText == "Initial report.")
        }
    }

    /// A same-phase runs-list refresh contributes a diagnostic receipt but
    /// never replaces a full inventory with that one path. Run this through
    /// the real local/SSH list merge and the first explicit full Changes read.
    @Test(arguments: [false, true])
    func deliveryDiagnosticSummaryKeepsTheAddressedPatchInventory(remote: Bool) async throws {
        let host = remote ? "patch-summary-remote.invalid" : "patch-summary-local.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, Self.detailPath, body: Self.detail())
        TurnChangesStubURLProtocol.route(host, "/v2/runs", body: #"{"runs":[{"runId":"run-1","state":"succeeded","mode":"agent","failure":{"phase":"delivery","category":"validation","safeMessage":"delivery refused after fresh verification","rawDetailRef":"final/delivery_receipt.yaml"}}]}"#)
        let (model, location) = install(row(), on: host, remote: remote)
        let reads = WorkspaceRunDetailReads()
        try #require(await reads.ensure("run-1", locationID: location, in: model))
        let previousDiagnostics = try #require(model.task("run-1", at: location)?.diagnosticText)
        if remote { await model.refreshRemoteRuns(location) } else { await model.refreshRuns() }
        let merged = try #require(model.task("run-1", at: location))
        #expect(merged.artifactPaths == [RunChangesFacts.patch, "final/delivery_receipt.yaml"])
        #expect(model.addressedDetailMatchesPhase(merged, at: location))
        let mergedState = reads.phase("run-1", locationID: location, in: model)
        try #require(mergedState == .loaded)
        let panelText = try #require(RunEvidenceView.presentedDiagnostics(merged, detailPhase: mergedState))
        let copiedText = RunEvidenceView.diagnosticsCopyText(merged, detailPhase: mergedState)
        #expect(panelText == "delivery refused after fresh verification")
        #expect(copiedText.hasSuffix("\n\n# Diagnostics\n" + panelText))
        #expect(!(copiedText.components(separatedBy: "\n\n# Diagnostics\n").last ?? "").contains(previousDiagnostics))
        #expect(TurnChangesStubURLProtocol.paths(host) == [Self.detailPath, "/v2/runs"])
        guard case .loaded(let files) = await model.readFullRunChanges(
            "run-1", locationID: location, useHydratedMetadata: true) else {
            Issue.record("the first explicit read must still have the addressed patch reference"); return
        }
        #expect(!files.isEmpty)
        #expect(TurnChangesStubURLProtocol.paths(host) == [Self.detailPath, "/v2/runs", Self.patchPath])
    }

    @Test func refreshedReferencesKeepFullDiagnosticsButChangedFailureCodeReplacesThem() throws {
        func delivery(_ code: String, reference: String) throws -> RunSummary {
            try JSONDecoder().decode(RunSummary.self, from: Data(#"{"runId":"run-1","state":"succeeded","mode":"agent","failure":{"phase":"delivery","category":"validation","code":"\#(code)","safeMessage":"Delivery refused","rawDetailRef":"\#(reference)"}}"#.utf8))
        }
        var hydrated = AppModel.liveTask(from: try delivery("old-code", reference: "first.yaml"))
        hydrated.diagnosticText = "# Failure\ncode: old-code\nmessage: Delivery refused\n# Full context"
        let sameCause = try delivery("old-code", reference: "updated.yaml")
        #expect(AppModel.mergeRefreshedTask(summary: sameCause, existing: hydrated).diagnosticText == hydrated.diagnosticText)
        let differentCause = try delivery("new-code", reference: "updated.yaml")
        let merged = AppModel.mergeRefreshedTask(summary: differentCause, existing: hydrated)
        #expect(merged.failureRecord?.code == "new-code")
        #expect(merged.diagnosticText == "Delivery refused")
        #expect(RunEvidenceView.diagnosticsCopyText(merged, detailPhase: .loaded).hasSuffix("\n\n# Diagnostics\nDelivery refused"))
    }

    @Test func offlineRetryDoesNotPresentAnEarlierReadErrorAsCurrent() {
        let model = model(host: nil)
        var saved = row()
        saved.engineError = "Earlier phase could not be read."
        saved.diagnosticText = saved.engineError
        model.liveTasks = [saved]
        let reader = WorkspaceRunDetailReads()
        let phase = reader.phase(saved.id, locationID: .local, in: model)
        #expect(phase == .failed)
        let presentation = RunEvidenceView.diagnosticReadPhase(phase,
            hasCurrentFailure: model.currentAddressedRunDetail(saved.id, at: .local)?.failed == true)
        let panel = RunEvidenceView.presentedDiagnostics(saved, detailPhase: presentation)
        let copy = RunEvidenceView.diagnosticsCopyText(saved, detailPhase: presentation)
        #expect(panel?.hasPrefix("Last available diagnostics") == true)
        #expect(copy.contains("# Engine Error\nLast available engine error"))
        #expect(copy.hasSuffix("\n\n# Diagnostics\n" + (panel ?? "")))
    }

    /// The addressed read happened while the run was running; a stream event
    /// then flipped the row to succeeded with the pre-terminal artifact list.
    /// The full tab reads the detail again and lands the materialized patch
    /// instead of a false "no patch".
    @Test func terminalFlipWithStaleFactsReadsDetailAndLandsThePatch() async throws {
        let host = "patch-flip.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, Self.detailPath, body: Self.detail())
        let model = model(host: host)
        var stale = row(phase: .succeeded)
        stale.addressedDetail = AddressedDetailStamp(connection: model.client!.connectionIdentity,
            threadGeneration: model.threadLoadGeneration, phase: .running)
        model.liveTasks = [stale]
        guard case .loaded(let files) = await model.readFullRunChanges(
            "run-1", locationID: .local, useHydratedMetadata: true) else {
            Issue.record("a phase the addressed read never saw must not prove patch absence"); return
        }
        #expect(!files.isEmpty)
        #expect(TurnChangesStubURLProtocol.paths(host) == [Self.detailPath, Self.patchPath])
    }

    // MARK: retention 410 is permanent in both Changes; 500 stays retryable

    @Test func retentionGoneIsPermanentInQuickLookAndFullChangesButA500Retries() async {
        let host = "retention.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, Self.patchPath, status: 410,
            body: #"{"code":"run_expired_by_retention","message":"run artifacts were reclaimed by retention on 2026-11-20T00:00:00Z","context":{"deleted_at":"2026-11-20T00:00:00Z"}}"#)
        let model = model(host: host)
        var listed = row(); listed.artifactPaths = [RunChangesFacts.patch]
        model.liveTasks = [listed]
        guard case .notRenderable(let quick) = await model.loadTurnChanges("run-1", locationID: .local),
              case .notRenderable(let full) = await model.readFullRunChanges("run-1", locationID: .local) else {
            Issue.record("a retention 410 is a typed permanent absence in both Changes"); return
        }
        for message in [quick, full] {
            #expect(message.contains(RunChangesFacts.patch) && message.contains("retention"))
            #expect(message.contains("2026-11-20"))
            #expect(!RunDiffSection.offersRetry(.notRenderable(message)))
        }
        TurnChangesStubURLProtocol.route(host, Self.patchPath, status: 500, body: #"{"error":"fixture"}"#)
        guard case .failed(let quickFailure) = await model.loadTurnChanges("run-1", locationID: .local),
              case .failed(let fullFailure) = await model.readFullRunChanges("run-1", locationID: .local) else {
            Issue.record("a 500 remains a retryable failure in both Changes"); return
        }
        // A failed PATCH read keeps its own Retry; a newer detail read does not satisfy it.
        for message in [quickFailure, fullFailure] {
            #expect(RunDiffSection.offersRetry(.transport(message)))
            #expect(!RunDiffSection.recoversWithDetail(.transport(message)))
        }
    }

    /// A stale-phase row falls back to the Changes detail read. Its 500 is a
    /// DETAIL failure that a newer addressed read satisfies; the shared read's
    /// own failure is the same class. Both differ from a patch failure (above).
    @Test func detailFallbackFailureRecoversWithANewerAddressedRead() async {
        let host = "detail-fallback-500.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, Self.detailPath, status: 500, body: #"{"error":"fixture"}"#)
        let model = model(host: host)
        var stale = row(phase: .succeeded)
        stale.addressedDetail = AddressedDetailStamp(connection: model.client!.connectionIdentity,
            threadGeneration: model.threadLoadGeneration, phase: .running)
        model.liveTasks = [stale]
        guard case .failed(let message) = await model.readFullRunChanges(
            "run-1", locationID: .local, useHydratedMetadata: true) else {
            Issue.record("the fallback detail 500 is a retryable failure"); return
        }
        #expect(RunDiffSection.recoversWithDetail(.transport(message)))
        #expect(RunDiffSection.recoversWithDetail(.transport(AppModel.missingChangesDetail)))
        #expect(TurnChangesStubURLProtocol.paths(host) == [Self.detailPath])
        // The newer addressed read the stream's milestone makes: now the row
        // is trusted for this phase and the retry reads only the patch.
        TurnChangesStubURLProtocol.route(host, Self.detailPath, body: Self.detail(patch: false))
        #expect(await model.loadRunDetail("run-1", locationID: .local))
        #expect(model.liveTasks[0].addressedDetail?.phase == .succeeded)
        #expect(await model.readFullRunChanges("run-1", locationID: .local, useHydratedMetadata: true) == .noPatch)
        #expect(TurnChangesStubURLProtocol.paths(host) == [Self.detailPath, Self.detailPath])
    }

    // MARK: live reads across reconnect and A→B→A

    /// Soft reconnect keeps rows and the old hydration markers; only a read on
    /// the NEW client proves the detail. One GET there, none for a held proof.
    @Test func localSoftReconnectReadsOnTheNewClientOnce() async {
        let first = "soft-first.invalid", next = "soft-next.invalid"
        for host in [first, next] { TurnChangesStubURLProtocol.reset(host) }
        TurnChangesStubURLProtocol.route(first, Self.detailPath, body: Self.detail(answer: "First answer."))
        TurnChangesStubURLProtocol.route(next, Self.detailPath, body: Self.detail(answer: "Next answer."))
        let model = model(host: first)
        model.liveTasks = [row()]
        let reads = WorkspaceRunDetailReads()
        #expect(await reads.ensure("run-1", locationID: .local, in: model))
        #expect(model.liveTasks[0].answerText == "First answer.")
        model.adoptClientForReconnect(Self.client(next))
        #expect(model.hydratedRunDetails.contains("run-1")) // the stale marker the early return trusted
        #expect(!reads.holds("run-1", locationID: .local, in: model))
        #expect(await reads.ensure("run-1", locationID: .local, in: model))
        #expect(model.liveTasks[0].answerText == "Next answer.")
        #expect(await reads.ensure("run-1", locationID: .local, in: model))
        #expect(await model.loadRunDetail("run-1", locationID: .local)) // milestone: one more, still proven
        #expect(TurnChangesStubURLProtocol.paths(first) == [Self.detailPath])
        #expect(TurnChangesStubURLProtocol.paths(next) == [Self.detailPath, Self.detailPath])
    }

    /// Local: an addressed body or HTTP 500 admitted in thread open #1 lands
    /// after a real A→B→A. It writes nothing (answer, diagnostics, markers)
    /// and is no earlier success; the new open's addressed read is the proof.
    @Test(arguments: [false, true])
    func localOldAddressedResponseAfterThreadReopenIsInert(failing: Bool) async throws {
        let host = failing ? "abba-local-500.invalid" : "abba-local.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, Self.detailPath, status: failing ? 500 : 200,
            body: failing ? #"{"error":"fixture"}"# : Self.detail(answer: "Stale answer."))
        TurnChangesStubURLProtocol.hold(host, path: Self.detailPath)
        let model = model(host: host)
        model.selectedThreadId = "thread-a"
        model.liveTasks = [row()]
        let old = Task { await model.loadRunDetail("run-1", locationID: .local) }
        guard await Self.waitForRequests(host, count: 1) else { old.cancel(); return }
        model.startDraftThread()
        await model.openThread(locationID: .local, id: "thread-a")
        TurnChangesStubURLProtocol.route(host, Self.detailPath, body: Self.detail(answer: "Fresh answer."))
        TurnChangesStubURLProtocol.hold(host, path: "-")
        TurnChangesStubURLProtocol.release(host)
        #expect(!(await old.value))
        let after = try #require(model.task("run-1", at: .local))
        #expect(after.answerText == nil && after.engineError == nil && after.diagnosticText == nil)
        #expect(after.addressedDetail == nil)
        #expect(!model.hydratedRunDetails.contains("run-1"))
        let reads = WorkspaceRunDetailReads()
        #expect(reads.phase("run-1", locationID: .local, in: model) == .idle)
        #expect(await reads.ensure("run-1", locationID: .local, in: model))
        #expect(model.task("run-1", at: .local)?.answerText == "Fresh answer.")
        #expect(TurnChangesStubURLProtocol.paths(host).filter { $0 == Self.detailPath }.count == 2)
    }

    /// A reader joining an in-flight addressed read of the same open adopts its
    /// proof: no trailing snapshot, one GET.
    @Test func localJoinOfAnInFlightAddressedReadAddsNoTrailingRead() async {
        let host = "join-local.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, Self.detailPath, body: Self.detail())
        TurnChangesStubURLProtocol.hold(host, path: Self.detailPath)
        let model = model(host: host)
        model.liveTasks = [row()]
        let first = Task { await model.loadRunDetail("run-1", locationID: .local) }
        guard await Self.waitForRequests(host, count: 1) else { first.cancel(); return }
        let joiner = Task { await model.ensureAddressedRunDetail("run-1", locationID: .local) }
        await Task.yield()
        TurnChangesStubURLProtocol.release(host)
        #expect(await first.value)
        await joiner.value
        #expect(model.holdsAddressedRunDetail("run-1", at: .local))
        #expect(TurnChangesStubURLProtocol.paths(host) == [Self.detailPath])
    }

    /// SSH, through the stream's writer (`loadRunDetail`): a body or an error
    /// admitted in thread open #1 is inert after A→B→A on the same gateway.
    @Test(arguments: [false, true])
    func remoteOldResponseAfterThreadReopenIsInert(failing: Bool) async throws {
        let host = failing ? "abba-remote-500.invalid" : "abba-remote.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, Self.detailPath, status: failing ? 500 : 200,
            body: failing ? #"{"error":"fixture"}"# : Self.detail(answer: "Stale answer."))
        TurnChangesStubURLProtocol.hold(host, path: Self.detailPath)
        let model = model(host: nil)
        let remote = ExecutionLocationID.remote(UUID())
        model.remoteClients[remote] = Self.client(host)
        model.selectedExecutionLocation = remote
        model.selectedThreadId = "thread-a"
        model.remoteTasks[remote] = [row()]
        let old = Task { await model.loadRunDetail("run-1", locationID: remote) }
        guard await Self.waitForRequests(host, count: 1) else { old.cancel(); return }
        model.startDraftThread()
        await model.openThread(locationID: remote, id: "thread-a")
        TurnChangesStubURLProtocol.route(host, Self.detailPath, body: Self.detail(answer: "Fresh answer."))
        TurnChangesStubURLProtocol.hold(host, path: "-")
        TurnChangesStubURLProtocol.release(host)
        #expect(!(await old.value))
        let after = try #require(model.task("run-1", at: remote))
        #expect(after.answerText == nil && after.addressedDetail == nil && after.engineError == nil)
        #expect(await model.loadRunDetail("run-1", locationID: remote))
        #expect(model.task("run-1", at: remote)?.answerText == "Fresh answer.")
    }

    /// SSH: the old client's response after a replacement is inert; the new
    /// client's read is the proof.
    @Test func remoteOldResponseAfterClientReplacementIsInert() async throws {
        let old = "replaced-old.invalid", fresh = "replaced-new.invalid"
        for host in [old, fresh] { TurnChangesStubURLProtocol.reset(host) }
        TurnChangesStubURLProtocol.route(old, Self.detailPath, body: Self.detail(answer: "Stale answer."))
        TurnChangesStubURLProtocol.route(fresh, Self.detailPath, body: Self.detail(answer: "Fresh answer."))
        TurnChangesStubURLProtocol.hold(old, path: Self.detailPath)
        let model = model(host: nil)
        let remote = ExecutionLocationID.remote(UUID())
        model.remoteClients[remote] = Self.client(old)
        model.selectedExecutionLocation = remote
        model.remoteTasks[remote] = [row()]
        let stale = Task { await model.loadRunDetail("run-1", locationID: remote) }
        guard await Self.waitForRequests(old, count: 1) else { stale.cancel(); return }
        let epoch = model.runApplicabilityGenerations[remote] ?? 0
        model.adoptRemoteClientForReconnect(Self.client(fresh), at: remote)
        // The observable boundary mounted readers key on moved with the client.
        #expect((model.runApplicabilityGenerations[remote] ?? 0) != epoch)
        TurnChangesStubURLProtocol.release(old)
        #expect(!(await stale.value))
        let after = try #require(model.task("run-1", at: remote))
        #expect(after.answerText == nil && after.addressedDetail == nil)
        #expect(await model.loadRunDetail("run-1", locationID: remote))
        #expect(model.task("run-1", at: remote)?.answerText == "Fresh answer.")
        #expect(TurnChangesStubURLProtocol.paths(fresh) == [Self.detailPath])
    }

    // MARK: a stream refresh supersedes the panel's remote read

    /// SSH: the panel's read is in flight when the event stream's refresh of
    /// the same run (its writer, `loadRunDetail`) supersedes it and succeeds
    /// first. The panel reports the newer read's success — no false "Could not
    /// load" — and the older body never overwrites the newer one.
    @Test func streamRefreshThatSupersedesThePanelReadSatisfiesIt() async throws {
        let host = "supersede-remote.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, Self.detailPath, body: Self.detail(answer: "Panel answer."))
        TurnChangesStubURLProtocol.hold(host, path: Self.detailPath)
        let model = model(host: nil)
        let remote = ExecutionLocationID.remote(UUID())
        model.remoteClients[remote] = Self.client(host)
        model.selectedExecutionLocation = remote
        model.remoteTasks[remote] = [row(phase: .running)]
        let reads = WorkspaceRunDetailReads()
        let panel = Task { await reads.ensure("run-1", locationID: remote, in: model) }
        guard await Self.waitForRequests(host, count: 1) else { panel.cancel(); return }
        #expect(reads.phase("run-1", locationID: remote, in: model) == .loading)
        TurnChangesStubURLProtocol.hold(host, path: "-")
        TurnChangesStubURLProtocol.route(host, Self.detailPath, body: Self.detail(answer: "Stream answer."))
        #expect(await model.loadRunDetail("run-1", locationID: remote))
        TurnChangesStubURLProtocol.release(host)
        #expect(await panel.value)
        #expect(reads.phase("run-1", locationID: remote, in: model) == .loaded)
        #expect(model.task("run-1", at: remote)?.answerText == "Stream answer.")
        #expect(model.task("run-1", at: remote)?.earlierAnswerText == "Initial report.")
        #expect(TurnChangesStubURLProtocol.paths(host) == [Self.detailPath, Self.detailPath])
    }

    // MARK: one failure, cleared by whichever writer succeeds next

    /// An addressed 500 beside a summary row is one shared failure. A Retry
    /// through another surface's writer clears it for every reader, with the
    /// early and final answers, without a second click here.
    @Test(arguments: [true, false])
    func anotherSurfacesRetryClearsTheSharedFailure(remoteLocation: Bool) async throws {
        let host = remoteLocation ? "shared-retry-remote.invalid" : "shared-retry-local.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, Self.detailPath, status: 500, body: #"{"error":"fixture"}"#)
        let location: ExecutionLocationID = remoteLocation ? .remote(UUID()) : .local
        let model = model(host: remoteLocation ? nil : host)
        if remoteLocation {
            model.remoteClients[location] = Self.client(host)
            model.selectedExecutionLocation = location
            model.remoteTasks[location] = [row()]
        } else {
            model.liveTasks = [row()]
        }
        let reads = WorkspaceRunDetailReads()
        #expect(!(await reads.ensure("run-1", locationID: location, in: model)))
        #expect(reads.phase("run-1", locationID: location, in: model) == .failed)
        #expect(model.task("run-1", at: location) != nil) // the summary row stays

        TurnChangesStubURLProtocol.route(host, Self.detailPath, body: Self.detail())
        #expect(await model.loadRunDetail("run-1", locationID: location))
        #expect(reads.phase("run-1", locationID: location, in: model) == .loaded)
        let restored = try #require(model.task("run-1", at: location))
        #expect(restored.earlierAnswerText == "Initial report.")
        #expect(restored.answerText == "Final answer.")
        #expect(!TurnChangesStubURLProtocol.paths(host).contains(Self.patchPath))
    }
}
