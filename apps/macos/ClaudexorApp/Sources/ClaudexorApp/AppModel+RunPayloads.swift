import Foundation
import ClaudexorKit

enum RunDiffLoadOutcome {
    case loaded, unavailable, empty, pending, cancelled
    case tooLarge(String), failed(String)
}

/// Both Changes surfaces consume the same evidence; only the workspace keeps
/// files. A quick look stores its small projection, not the parsed source.
enum RunChangesRead<Value: Sendable>: Sendable {
    case loaded(Value), noChanges, noPatch, pending, cancelled
    case notRenderable(String), failed(String)
}

extension RunChangesRead: Equatable where Value: Equatable {}

extension RunChangesRead {
    static var noChangesMessage: String { "No changes in this run." }
    static var noPatchMessage: String { "This run has no patch to show." }
    static var pendingMessage: String { "Changes will appear after the run captures its final patch." }
    /// The engine's typed retention diagnostic, not a readable patch: the
    /// artifacts were reclaimed and a Retry cannot bring them back. It names the
    /// file and carries the same meaning as `ArtifactFetchError`'s 410 reason,
    /// so both routes that learn about retention read the same way.
    static var artifactsRetainedOutMessage: String {
        "This run's artifacts were reclaimed by retention — final/patch.diff is no longer on the engine."
    }
}

struct RunChangesFacts {
    static let patch = "final/patch.diff"
    let phase: RunPhase
    let noChanges: Bool?
    let outputReadyState: String?
    let paths: [String]
    /// The run's primary output path as the addressed detail recorded it. A
    /// list projection or a summary carries none, and neither does the narrow
    /// `RunChangesDetail` — it has no primary output field at all.
    let primaryOutputPath: String?

    /// The producer's reserved path for a retention tombstone. Together with a
    /// typed `diagnostic` readiness it is the exact pruned-run shape; an
    /// ordinary diagnostic output (a retained answer, another produced path)
    /// and an empty summary are not retention.
    static let retentionTombstonePath = "tombstone.yaml"

    /// This row's own typed retention fact. It is detail evidence only where the
    /// row was hydrated from the addressed detail of this same (location, run,
    /// connection, phase); the caller that trusts a hydrated row is the one that
    /// proved that, so the read never infers retention from a sparse summary.
    var recordsRetentionTombstone: Bool {
        outputReadyState == "diagnostic" && primaryOutputPath == Self.retentionTombstonePath
    }

    var listsPatch: Bool { paths.contains(Self.patch) }
    var offersPatchRead: Bool {
        listsPatch || (noChanges == false && paths.contains("final/work_product.yaml"))
    }

    init(_ run: TaskRun) {
        phase = run.phase
        noChanges = run.outcomeFacts?.noChanges
        outputReadyState = run.outputReadyState
        paths = run.artifactPaths
        primaryOutputPath = run.primaryOutputPath
    }

    init(_ detail: GatewayClient.RunChangesDetail) {
        phase = RunPhase(api: detail.summary.state)
        noChanges = detail.summary.outcomeFacts?.noChanges
        outputReadyState = detail.summary.outputReadyState
        paths = detail.artifacts.map(\.path)
        primaryOutputPath = nil
    }
}

extension TaskRun {
    var hasPatchArtifact: Bool { !diff.isEmpty || RunChangesFacts(self).offersPatchRead }

    func diffBelongs(to client: GatewayClient?) -> Bool {
        // Read-only/in-memory rows may carry their own already projected diff.
        diffConnectionIdentity == nil || diffConnectionIdentity == client?.connectionIdentity
    }
}

extension AppModel {
    static let diffConnectionChanged =
        "final/patch.diff: the engine connection changed — retry to load this diff."
    static let turnChangesOffline = "final/patch.diff: Engine offline — reconnect to load this diff."
    static let lostChanges = "Lost the engine connection before this run's changes were captured — retry to reload."
    static let missingChangesDetail = "Could not load this projected run's detail. Check the engine connection and retry."
    static let changesRunNotFound = "This run was not found on the selected engine. Check the connection and retry."
    /// Every failure of the detail read behind Changes starts with this; a
    /// newer addressed read can satisfy those, never a failed patch read.
    static let changesDetailFailurePrefix = "Run detail"
    /// The connection identity a mounted Changes reader keys its load on.
    /// `remoteClients` is not observed, so this reads the client through the
    /// state every replacement or (dis)connect touches (`detailReadConnection`):
    /// that is the signal that retires a mounted preview after an SSH client
    /// swap. Offline has no identity; a host string alone never becomes one.
    func changesReadConnectionIdentity(at locationID: ExecutionLocationID) -> UUID? {
        UUID(uuidString: detailReadConnection(at: locationID))
    }

    static func diffLoadStep(runExists: Bool, diffIsEmpty: Bool, phase: RunPhase?, hasPatchArtifact: Bool) -> DiffLoadStep {
        if !runExists { return .noRun }
        if !diffIsEmpty { return .hydrated }
        if phase?.isActive == true && !hasPatchArtifact { return .pending }
        if phase == .unknown && !hasPatchArtifact { return .lostEngineState }
        if !hasPatchArtifact { return .noPatch }
        return .fetch
    }

    /// User-demand read, not activity/head hydration. A sparse row (or a row
    /// evicted from the runs page) is not negative artifact evidence. Read its
    /// detail directly, without starting, joining or superseding an independent
    /// hydration writer or following a legacy answer artifact. The response is
    /// private to this reader and only the requested projection is returned.
    func readRunChanges<Value: Sendable>(
        _ runId: String, locationID: ExecutionLocationID,
        historyNoChanges: Bool = false, historyTerminal: Bool = false,
        trustHydratedRow: Bool = false,
        isStillRequested: @MainActor () -> Bool = { true },
        project: @escaping @Sendable ([DiffFile]) -> Value
    ) async -> RunChangesRead<Value> {
        guard !Task.isCancelled, isStillRequested() else { return .cancelled }
        let row = task(runId, at: locationID)
        let client = gateway(for: locationID)
        if let row, !row.diff.isEmpty, row.diffBelongs(to: client) { return .loaded(project(row.diff)) }
        if row?.outcomeFacts?.noChanges == true || (row?.outcomeFacts?.noChanges == nil && historyNoChanges) {
            return .noChanges
        }
        if let row, row.phase.isActive, !historyTerminal, !row.hasPatchArtifact { return .pending }
        guard let requestClient = client else { return .failed(Self.turnChangesOffline) }
        let selection = selectedLocatedThreadID
        let selectionWasAtLocation = selectedExecutionLocation == locationID
        guard row != nil || (selectionWasAtLocation && selectedThreadAuthorizesColdRun(runId)) else {
            return .failed(Self.missingChangesDetail)
        }
        func interrupted() -> RunChangesRead<Value>? {
            if Task.isCancelled || !isStillRequested() || (selectionWasAtLocation &&
                (selectedLocatedThreadID != selection || selectedExecutionLocation != locationID)) {
                return .cancelled
            }
            return isCurrentGateway(requestClient, at: locationID) ? nil : .failed(Self.diffConnectionChanged)
        }

        let facts: RunChangesFacts
        /// The cold detail itself carried the typed retention diagnostic as its
        /// primary output — no patch body was decoded or retained for this read.
        var artifactsExpiredByRetention = false
        if let row, RunChangesFacts(row).offersPatchRead {
            facts = RunChangesFacts(row)
        } else if trustHydratedRow, let row, row.phase.isTerminal, row.diffBelongs(to: requestClient),
                  addressedDetailMatchesPhase(row, at: locationID) {
            // The full-read owner (workspace RunDiffSection) has awaited the
            // addressed detail of this exact (location, run, current gateway,
            // thread open), and that read saw the row's present terminal phase.
            // Only then are its typed facts detail evidence for a noPatch with no
            // second GET. A phase a stream event or list refresh flipped later
            // (with the pre-terminal artifact list) reads the detail below.
            // The inline quick look never sets this.
            facts = RunChangesFacts(row)
            // The same addressed detail that proved this row also carried the
            // provenance, so a pruned run reads as retention here too, not as a
            // run with no patch. No second GET: the fact is the row's.
            artifactsExpiredByRetention = facts.recordsRetentionTombstone
        } else {
            do {
                let detail = try await requestClient.runChangesDetail(runId: runId)
                artifactsExpiredByRetention = detail.artifactsExpiredByRetention
                if let stopped = interrupted() { return stopped }
                guard detail.summary.runId == runId else { return .failed(Self.missingChangesDetail) }
                // Completion/artifact evidence may have arrived while this
                // snapshot was in flight. Never regress positive local facts.
                if let now = task(runId, at: locationID) {
                    if !now.diff.isEmpty, now.diffBelongs(to: requestClient) { return .loaded(project(now.diff)) }
                    if now.outcomeFacts?.noChanges == true { return .noChanges }
                    if RunChangesFacts(now).offersPatchRead { facts = RunChangesFacts(now) }
                    else { facts = RunChangesFacts(detail) }
                } else { facts = RunChangesFacts(detail) }
            } catch {
                if let stopped = interrupted() { return stopped }
                if case GatewayError.http(410, let body) = error,
                   let expired = ArtifactFetchError.retentionExpiredMessage(body: body, path: RunChangesFacts.patch) {
                    return .notRenderable(expired)
                }
                if case GatewayError.http(404, let body) = error {
                    if case .run = ArtifactFetchError.notFound(body: body) { return .failed(Self.changesRunNotFound) }
                    return .failed("\(Self.changesDetailFailurePrefix) could not be read (HTTP 404). Check the engine connection and retry.")
                }
                return .failed("\(Self.changesDetailFailurePrefix): \(userMessage(for: error))")
            }
        }
        if facts.noChanges == true { return .noChanges }
        // Exact cold-detail fact, not an inference from an empty list: retention
        // reclaimed the artifacts, so the absence is permanent and named. A row
        // that still lists a readable patch keeps the ordinary fetch (and its
        // typed 410 message when that read itself reports retention).
        if artifactsExpiredByRetention, !facts.offersPatchRead {
            return .notRenderable(RunChangesRead<Value>.artifactsRetainedOutMessage)
        }
        let finalizing = facts.outputReadyState == "finalizing"
            || task(runId, at: locationID)?.outputReadyState == "finalizing"
        switch Self.diffLoadStep(runExists: true, diffIsEmpty: true, phase: facts.phase,
                                 hasPatchArtifact: facts.offersPatchRead) {
        case .pending: return .pending
        case .lostEngineState: return .failed(Self.lostChanges)
        case .noPatch: return finalizing ? .pending : .noPatch
        case .noRun, .hydrated: return .failed(Self.missingChangesDetail)
        case .fetch: break
        }

        let patch: String
        do {
            patch = try await requestClient.uncachedArtifactText(runId: runId, path: RunChangesFacts.patch)
        } catch {
            if let stopped = interrupted() { return stopped }
            // A 413 is a PERMANENT typed absence of the view, never a retryable
            // transport failure: the typed patch_view_unavailable reason, or the
            // ordinary text/binary size cap. Neither echoes the daemon's raw host
            // path nor offers an endless Retry (the bytes stay on disk).
            if case GatewayError.http(413, let body) = error {
                if let message = ArtifactFetchError.unrenderedPatchMessage(body: body) {
                    return .notRenderable(message)
                }
                return .notRenderable(ArtifactFetchError.oversizeArtifactMessage(path: RunChangesFacts.patch))
            }
            // Retention reclaimed the artifacts after they were listed: permanent,
            // with its reason. Any other failure (a 500 included) stays retryable.
            if case GatewayError.http(410, let body) = error,
               let expired = ArtifactFetchError.retentionExpiredMessage(body: body, path: RunChangesFacts.patch) {
                return .notRenderable(expired)
            }
            // Malformed (non-UTF-8) patch bytes are a permanent shape problem too.
            if case GatewayError.decoding = error {
                return .notRenderable("\(RunChangesFacts.patch) is not valid UTF-8 text. Open the run folder for the exact bytes.")
            }
            if case GatewayError.http(404, let body) = error {
                switch ArtifactFetchError.notFound(body: body) {
                case .run: return .failed(Self.changesRunNotFound)
                case .artifact:
                    // A manifest-backed folder result can lack a Git patch.
                    // A listed patch may have disappeared, but that is a read failure.
                    if !facts.listsPatch, task(runId, at: locationID)?.artifactPaths.contains(RunChangesFacts.patch) != true {
                        return .noPatch
                    }
                    return .failed("\(RunChangesFacts.patch) was listed but could not be found. Retry to load it.")
                case .unknown:
                    return .failed("\(RunChangesFacts.patch) could not be read (HTTP 404). Check the engine connection and retry.")
                }
            }
            return .failed("\(RunChangesFacts.patch): \(userMessage(for: error))")
        }
        if let stopped = interrupted() { return stopped }
        if patch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return .noChanges }
        let projection = Task.detached { () -> Value? in
            guard !Task.isCancelled else { return nil }
            let files = Self.parseUnifiedDiff(patch)
            return files.isEmpty || Task.isCancelled ? nil : project(files)
        }
        let value = await withTaskCancellationHandler {
            await projection.value
        } onCancel: { projection.cancel() }
        if let stopped = interrupted() { return stopped }
        guard let value else {
            return .notRenderable("\(RunChangesFacts.patch) is not a renderable text diff. Open the run folder for the full artifact.")
        }
        return .loaded(value)
    }

    // The workspace alone may keep the complete files on the scoped run row.
    // The return also covers cold reads that have no mounted row to cache into.
    // `useHydratedMetadata` is the full-read owner's opt-in (seam with the
    // workspace RunDiffSection author): true ONLY after it has awaited a
    // successful current-gateway detail hydration of this exact (location, run),
    // so the read trusts the row's typed facts without a second GET. Default
    // false keeps the prior behaviour; the inline quick look never passes it.
    func readFullRunChanges(_ runId: String, locationID: ExecutionLocationID,
        useHydratedMetadata: Bool = false,
        isStillRequested: @MainActor () -> Bool = { true }) async -> RunChangesRead<[DiffFile]> {
        let reader = gateway(for: locationID)
        let outcome = await readRunChanges(runId, locationID: locationID,
            trustHydratedRow: useHydratedMetadata, isStillRequested: isStillRequested, project: { $0 })
        guard !Task.isCancelled, isStillRequested() else { return .cancelled }
        guard gateway(for: locationID) === reader else { return .failed(Self.diffConnectionChanged) }
        if case .loaded(let files) = outcome {
            mutateTask(runId, at: locationID) {
                if $0.diff.isEmpty || !$0.diffBelongs(to: reader) {
                    $0.diff = files
                    $0.diffConnectionIdentity = reader?.connectionIdentity
                }
            }
        }
        return outcome
    }

    func loadRunDiff(_ runId: String, locationID: ExecutionLocationID? = nil) async -> RunDiffLoadOutcome {
        switch await readFullRunChanges(runId, locationID: locationID ?? selectedExecutionLocation) {
        case .loaded: return .loaded
        case .noPatch: return .unavailable
        case .noChanges: return .empty
        case .pending: return .pending
        case .notRenderable(let message): return .tooLarge(message)
        case .failed(let message): return .failed(message)
        case .cancelled: return .cancelled
        }
    }
}

/// The shared pre-fetch decision, after obtaining any missing run metadata.
enum DiffLoadStep: Equatable {
    case noRun, hydrated, pending, lostEngineState, noPatch, fetch
}
