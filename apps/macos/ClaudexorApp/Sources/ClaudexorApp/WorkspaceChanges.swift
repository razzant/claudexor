import SwiftUI
import ClaudexorKit

// MARK: - Thread workspace · Changes tab (D42)
//
// The thread-cumulative change surface: the isolated-thread apply-thread action
// (the whole thread's diff → project) plus the per-run diffs listed beneath.
// Selecting a receipt scopes this to that one run and adds its server-eligibility
// gated Apply / Revert. Apply BUTTONS are HIDDEN unless the server says the run
// is eligible (batch-6 item f); a decision-flow run applies from its chat receipt
// instead, never twice (D42).

struct WorkspaceChangesView: View {
    let scope: WorkspaceChangesScope
    let isolated: Bool
    let runIds: [String]
    let opensScopedRun: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.lg) {
            // The thread-cumulative apply (isolated threads) rides the whole-thread
            // view; when filtered to one run its own apply/revert takes over.
            if isolated && scope.runID == nil {
                Panel(padding: 0) { ApplyThreadBar(threadId: scope.threadID) }
            }
            if runIds.isEmpty {
                EmptyStateView(
                    title: "No project output in this thread",
                    message: "No run in this thread produced a patch.",
                    systemImage: "plusminus.circle")
            } else {
                ForEach(runIds, id: \.self) { runId in
                    WorkspaceRunChanges(scope: scope, runID: runId, opensOnDemand: opensScopedRun)
                }
            }
        }
    }
}

/// List cold runs honestly, without treating unrequested content as empty.
/// The scoped run's Apply / Revert follow the server facts of its detail read,
/// which opening the run already made; they never wait for the patch text.
private struct WorkspaceRunChanges: View {
    let scope: WorkspaceChangesScope
    let runID: String
    let opensOnDemand: Bool
    @State private var opened = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
            if opensOnDemand || opened {
                RunDiffSection(scope: scope, runId: runID)
            } else {
                SectionLabel("Run \(String(runID.suffix(6)))", systemImage: "plusminus.circle")
                Button("Show changes") { opened = true }
                    .buttonStyle(.bordered).controlSize(.small)
                    .accessibilityLabel("Show changes for run \(String(runID.suffix(6)))")
            }
            if scope.runID == runID {
                RunChangeActions(locationID: scope.locationID, runId: runID)
            }
        }
    }
}

/// The scoped run's server-eligibility gated Apply / Revert (item f). Apply is
/// HIDDEN unless the server says the run is eligible; a decision-flow run
/// applies from its chat receipt instead, never twice (D42).
struct RunChangeActions: View {
    @Environment(AppModel.self) private var model
    let locationID: ExecutionLocationID
    let runId: String
    @State private var actionError: String?
    @State private var applied = false
    @State private var reverting = false

    private var run: TaskRun? { model.task(runId, at: locationID) }

    /// A decision-flow run applies from its CHAT RECEIPT (decide → apply inline),
    /// never here — so the workspace never duplicates its apply (D42).
    private var isDecisionFlow: Bool {
        guard let run else { return false }
        return run.reviewNeedsDecision || run.operatorDecisionAction != nil
    }

    /// Item f: Apply is shown ONLY when the server-owned eligibility says the run
    /// can be applied now, it is still `not_applied` (INV-093: a CLI apply/revert
    /// projected onto the list summary retires the affordance even if the
    /// detail-only eligibility is stale), and it is not a decision-flow run.
    /// Nil eligibility is no patch or not loaded, not permission to infer apply.
    private var canApply: Bool {
        !isDecisionFlow && run?.applyEligibility?.eligible == true
            && run?.applyState == "not_applied" && !applied
    }

    var body: some View {
        if let run {
            VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                if applied {
                    Label("Applied to project", systemImage: "checkmark.seal.fill")
                        .font(.caption).foregroundStyle(Theme.status(.positive))
                } else if canApply {
                    HStack(spacing: Theme.Spacing.sm) {
                        Button("Apply patch") { apply(mode: "apply") }
                        Button("Apply as branch") { apply(mode: "branch") }
                        Spacer()
                    }
                    .buttonStyle(.borderedProminent).tint(Theme.accentSolid).controlSize(.small)
                }
                if run.revertable && !applied {
                    Button(reverting ? "Reverting…" : "Revert") { revert() }
                        .buttonStyle(.bordered).controlSize(.small).disabled(reverting)
                        .help("Restore the project to this run's pre-turn state (server refuses if you've edited since).")
                }
                if let actionError {
                    Text(actionError).font(.caption).foregroundStyle(Theme.status(.negative))
                }
            }
        }
    }

    private func apply(mode: String) {
        Task {
            actionError = await model.applyRun(
                runId: runId,
                mode: mode,
                locationID: locationID)
            if actionError == nil { applied = true }
        }
    }

    private func revert() {
        reverting = true
        Task {
            let outcome = await model.revertRun(
                runId: runId,
                locationID: locationID)
            reverting = false
            switch outcome {
            case .reverted: actionError = nil; applied = false
            case .diverged(let m), .error(let m): actionError = m
            }
        }
    }
}

/// One run's diff section inside the Changes tab. Loads the run's patch into an
/// identity-keyed slot (D15 — a run switch never paints another run's diff).
/// When the panel is scoped to this run it first joins the workspace's shared
/// addressed detail read. Full Changes can cache files until the client at
/// this location changes.
struct RunDiffSection: View {
    @Environment(AppModel.self) private var model
    @Environment(\.workspaceRunDetailReads) private var panelReads
    let scope: WorkspaceChangesScope
    let runId: String

    @State private var diffSlot = PayloadSlot<[DiffFile]>()
    @State private var retryRevision = 0
    @State private var automaticReadKey: String?
    @State private var terminalWithoutPatch = false
    @State private var pendingPatchFactsKey: String?
    /// A reader mounted outside the workspace panel keeps its own join.
    @State private var ownReads = WorkspaceRunDetailReads()

    private var locationID: ExecutionLocationID { scope.locationID }
    /// The scoped run's section owns the detail read behind its facts.
    private var ownsRunDetail: Bool { scope.runID == runId }
    private var waitingForPatch: Bool { pendingPatchFactsKey != nil }
    private var run: TaskRun? { model.task(runId, at: locationID) }
    private var reads: WorkspaceRunDetailReads { panelReads ?? ownReads }
    /// The row's current addressed read, phase included: a newer success
    /// changes it even when an older read of this connection was already held.
    private var detailProof: AddressedDetailStamp? {
        reads.holds(runId, locationID: locationID, in: model) ? run?.addressedDetail : nil
    }

    var body: some View {
        let key = loadKey
        VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
            header
            diffBody
        }
        .task(id: key) { await loadDiff(at: key) }
        // Our own metadata write may change patch facts. Do not cancel the
        // reader mid-load; only a settled pending or no-patch view follows
        // new facts (a run that finished while open lands its patch later).
        .onChange(of: patchFactsKey) { _, current in
            if let pendingPatchFactsKey, pendingPatchFactsKey != current {
                self.pendingPatchFactsKey = nil
                reloadFromFacts()
            }
        }
        // A failed detail read that another surface's Retry or a stream
        // refresh has since satisfied reloads without a second click. A failed
        // patch read keeps its own Retry.
        .onChange(of: detailProof) { _, proof in
            if proof != nil, case .failed(let error) = diffSlot.state, Self.recoversWithDetail(error) {
                reloadFromFacts()
            }
        }
    }

    private var header: some View {
        HStack(spacing: Theme.Spacing.sm) {
            SectionLabel("Run \(String(runId.suffix(6)))", systemImage: "plusminus.circle")
            if case .loaded(let files) = diffSlot.state, !files.isEmpty {
                let adds = files.reduce(0) { $0 + $1.added }
                let dels = files.reduce(0) { $0 + $1.removed }
                Text("\(files.count) file\(files.count == 1 ? "" : "s") · +\(adds) −\(dels)")
                    .font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
            Spacer()
        }
    }

    @ViewBuilder private var diffBody: some View {
        switch diffSlot.state {
        case .loaded(let files):
            DiffView(files: files)
        case .failed(let error):
            Panel {
                VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
                    Label(error.message, systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(Theme.status(.caution))
                    if let path = Self.disclosedPath(for: error) {
                        Text(path).font(.caption.monospaced()).foregroundStyle(.secondary)
                    }
                    // The same typed absence the quick look shows: a retry
                    // would read the same bytes. Apply/Revert stay below.
                    if Self.offersRetry(error) {
                        Button("Retry") { retryRevision += 1 }
                            .buttonStyle(.bordered).controlSize(.small)
                    }
                }
            }
        case .empty:
            Text(terminalWithoutPatch ? RunChangesRead<[DiffFile]>.noPatchMessage : RunChangesRead<[DiffFile]>.noChangesMessage)
                .font(.caption).foregroundStyle(.secondary)
        case .idle, .loading:
            // QA-069: an active run has no final patch yet — say so honestly
            // instead of borrowing the terminal "No changes" copy. The final diff
            // is finalization output; its absence mid-run is not a no-change fact.
            if waitingForPatch || run?.phase.isActive == true {
                HStack(spacing: Theme.Spacing.sm) {
                    ProgressView().controlSize(.small)
                    Text(RunChangesRead<[DiffFile]>.pendingMessage)
                        .font(.caption).foregroundStyle(.secondary)
                    if waitingForPatch { Button("Retry") { retryRevision += 1 }.controlSize(.small) }
                }
            } else {
                ProgressView().controlSize(.small)
            }
        }
    }

    private var loadKey: String {
        "\(model.detailReadConnection(at: locationID))|\(model.threadLoadGeneration)|\(retryRevision)"
    }

    private var patchFactsKey: String {
        let base = Self.diffLoadKey(locationID: locationID, runId: runId,
            hasPatchArtifact: run?.hasPatchArtifact == true, phase: run?.phase)
        let detailFailed = ownsRunDetail && model.currentAddressedRunDetail(runId, at: locationID)?.failed == true
        return "\(base)|\(run?.outcomeFacts?.noChanges == true)|\(run?.outputReadyState ?? "")|\(detailFailed)"
    }

    private func reloadFromFacts() {
        retryRevision += 1
        automaticReadKey = loadKey
    }

    private func stillRequested() -> Bool {
        guard model.inspectorPresented, model.selectedThreadId == scope.threadID,
              model.selectedExecutionLocation == locationID else { return false }
        let selectedRun: String?
        if case .task(let id) = model.route, model.workspaceRunIDs.contains(id) { selectedRun = id }
        else { selectedRun = nil }
        return selectedRun == scope.runID
    }

    private func loadDiff(at key: String) async {
        guard key == loadKey, stillRequested(), !Task.isCancelled else { return }
        let id = PayloadIdentity(runId: "\(locationID.rawValue)|\(runId)", plane: .diff)
        diffSlot.begin(id)
        pendingPatchFactsKey = nil
        // The scoped section's facts come from the shared addressed read.
        // Only a successful read on this connection can prove patch absence.
        if ownsRunDetail {
            guard let client = model.gateway(for: locationID) else {
                diffSlot.commit(.failed(.transport(AppModel.turnChangesOffline)), for: id)
                return
            }
            // Join the panel's read of this opened run instead of racing it.
            let hydrated = await reads.ensure(runId, locationID: locationID, in: model,
                                              retryAfterFailure: key != automaticReadKey)
            guard key == loadKey, stillRequested(), !Task.isCancelled,
                  model.isCurrentGateway(client, at: locationID) else { return }
            guard hydrated else {
                diffSlot.commit(.failed(.transport(AppModel.missingChangesDetail)), for: id)
                return
            }
        }
        let factsBeforeRead = patchFactsKey
        let result = await model.readFullRunChanges(runId, locationID: locationID,
            useHydratedMetadata: ownsRunDetail, isStillRequested: { key == loadKey && stillRequested() })
        guard key == loadKey, stillRequested(), !Task.isCancelled else { return }
        terminalWithoutPatch = false
        switch result {
        case .loaded(let files): diffSlot.commit(.loaded(files), for: id)
        case .noChanges: diffSlot.commit(.empty, for: id)
        case .noPatch:
            terminalWithoutPatch = true
            // Keep following the facts: a patch listed later replaces this.
            if factsBeforeRead != patchFactsKey { reloadFromFacts() }
            else { pendingPatchFactsKey = factsBeforeRead }
            diffSlot.commit(.empty, for: id)
        case .pending:
            if factsBeforeRead != patchFactsKey { reloadFromFacts() }
            else { pendingPatchFactsKey = factsBeforeRead }
            diffSlot.commit(.loading, for: id)
        case .notRenderable(let message): diffSlot.commit(.failed(.notRenderable(message)), for: id)
        case .failed(let message): diffSlot.commit(.failed(.transport(message)), for: id)
        case .cancelled: break
        }
    }

    /// A permanent typed absence (413 patch view or text cap, malformed UTF-8,
    /// a non-diff body) offers no Retry; offline, a failed detail read, a 500
    /// or a listed 404 does.
    nonisolated static func offersRetry(_ error: PayloadError) -> Bool {
        if case .notRenderable = error { return false }
        return true
    }

    /// A failure of the run's DETAIL read (the shared addressed read or the
    /// Changes fallback read), which a newer addressed success satisfies.
    static func recoversWithDetail(_ error: PayloadError) -> Bool {
        guard case .transport(let message) = error else { return false }
        return message == AppModel.missingChangesDetail || message.hasPrefix(AppModel.changesDetailFailurePrefix)
    }

    /// A permanent absence names the artifact that stays in the run folder.
    nonisolated static func disclosedPath(for error: PayloadError) -> String? {
        guard case .notRenderable(let message) = error,
              !message.contains(RunChangesFacts.patch) else { return nil }
        return RunChangesFacts.patch
    }

    /// The diff loader's invalidation key. It MUST include the full lifecycle
    /// `phase` (not just terminality): `running` and `unknown` are BOTH
    /// non-terminal, so a lost-stream `running → unknown` regression would never
    /// change a terminality-only key and the loader would never re-run.
    static func diffLoadKey(
        locationID: ExecutionLocationID = .local,
        runId: String,
        hasPatchArtifact: Bool,
        phase: RunPhase?
    ) -> String {
        "\(locationID.rawValue):\(runId):\(hasPatchArtifact):\(phase?.rawValue ?? "nil")"
    }

    /// The pure pre-fetch decision the diff loader makes (unit-tested). Ordered so
    /// a hydrated patch wins first, an active run stays PENDING, a lost-stream
    /// `.unknown` with no patch becomes a disclosed FAILURE (not a false empty),
    /// and only a captured patch proceeds to the async fetch.
    static func diffLoadStep(
        runExists: Bool, diffIsEmpty: Bool, phase: RunPhase?, hasPatchArtifact: Bool
    ) -> DiffLoadStep {
        AppModel.diffLoadStep(runExists: runExists, diffIsEmpty: diffIsEmpty,
                              phase: phase, hasPatchArtifact: hasPatchArtifact)
    }

}
