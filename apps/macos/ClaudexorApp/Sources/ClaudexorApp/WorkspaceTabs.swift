import Foundation
import Observation
import ClaudexorKit

// MARK: - Thread workspace tabs (D42)
//
// The right panel is the THREAD WORKSPACE, not a per-run inspector: Changes /
// Artifacts / Evidence on every thread, plus Terminal for remote threads.
// Activity is no longer a tab: a run's live activity is INLINE in its chat
// receipt now (D42). This is the PURE selection logic behind the tab bar so the
// default + no-auto-jump-after-manual-selection guard are unit-testable without
// standing up a SwiftUI View. `ThreadWorkspacePanel` renders these; the state
// machine lives here.

enum WorkspaceTab: String, CaseIterable, Identifiable, Equatable {
    case changes, artifacts, evidence, terminal
    var id: String { rawValue }
    var label: String {
        switch self {
        case .changes: return "Changes"
        case .artifacts: return "Artifacts"
        case .evidence: return "Evidence"
        case .terminal: return "Terminal"
        }
    }
    var glyph: String {
        switch self {
        case .changes: return "plusminus.circle"
        case .artifacts: return "photo.on.rectangle.angled"
        case .evidence: return "stethoscope"
        case .terminal: return "terminal"
        }
    }
}

/// The inputs the default-tab choice depends on — named so the rule reads as
/// English. Only meaningful when a receipt is selected (the filtered state);
/// the whole-thread view always defaults to Changes.
struct WorkspaceTabInputs: Equatable {
    /// A receipt is selected (the panel is filtered to one run).
    let runSelected: Bool
    /// The selected run's lifecycle terminal is failure-shaped and it produced
    /// no primary output — its diagnostics ARE the deliverable, so open Evidence.
    let selectedRunFailedNoOutput: Bool
}

enum WorkspaceTabPolicy {
    /// A tab may be location-specific (Terminal exists only for remote
    /// threads). Never carry an unavailable selection into a newly selected
    /// located thread, where it would render a blank panel.
    static func validated(
        current: WorkspaceTab,
        available: [WorkspaceTab]
    ) -> WorkspaceTab {
        available.contains(current) ? current : (available.first ?? .changes)
    }

    /// The default tab for the panel's current state:
    /// - a selected receipt that failed with no output → Evidence (diagnostics
    ///   are the deliverable)
    /// - everything else (whole-thread, or a receipt with output) → Changes,
    ///   because a run's live Activity is now INLINE in its chat receipt (D42),
    ///   so the panel never opens on a live-timeline tab.
    static func defaultTab(_ i: WorkspaceTabInputs) -> WorkspaceTab {
        if i.runSelected, i.selectedRunFailedNoOutput { return .evidence }
        return .changes
    }

    /// The no-auto-jump guard: once the user has manually chosen a tab, a state
    /// change must NOT yank them elsewhere; until then the tab tracks the
    /// computed default. Returns the tab that should be shown after `inputs`.
    static func resolve(current: WorkspaceTab, userSelected: Bool, inputs: WorkspaceTabInputs) -> WorkspaceTab {
        userSelected ? current : defaultTab(inputs)
    }
}

struct WorkspaceChangesScope: Hashable {
    let locationID: ExecutionLocationID
    let threadID: String
    let runID: String?
}

/// A manual tab holds while the panel stays on its run or thread (closing and
/// reopening the panel keeps it); another run or thread returns to the
/// computed default, as before. Demand to read patch bytes never follows.
struct WorkspaceTabSelection {
    private var manualTab: WorkspaceTab?
    private var manualScope: WorkspaceChangesScope?
    private var changesRequest: WorkspaceChangesScope?

    func tab(available: [WorkspaceTab], inputs: WorkspaceTabInputs) -> WorkspaceTab {
        if let manualTab, available.contains(manualTab) { return manualTab }
        return WorkspaceTabPolicy.defaultTab(inputs)
    }

    mutating func move(to scope: WorkspaceChangesScope?, available: [WorkspaceTab]) {
        if changesRequest != scope { changesRequest = nil }
        // nil is a closed panel, not a navigation.
        if let scope, scope != manualScope { manualTab = nil; manualScope = nil }
        if let manualTab, !available.contains(manualTab) { self.manualTab = nil }
    }

    mutating func select(_ tab: WorkspaceTab, at scope: WorkspaceChangesScope?) {
        manualTab = tab
        manualScope = scope
        // A whole-thread roster offers its own action per run; its tab is not a bulk read.
        changesRequest = tab == .changes && scope?.runID != nil ? scope : nil
    }

    func requestsChanges(at scope: WorkspaceChangesScope) -> Bool { changesRequest == scope }
}

/// Readers of an opened run share one addressed detail read per location, run,
/// connection, thread open and phase. The result belongs to the AppModel row
/// so a stream refresh or a Retry in another tab settles every reader. This
/// reads earlier assistant text and a patch reference, never the patch body.
@MainActor @Observable
final class WorkspaceRunDetailReads {
    fileprivate struct Key: Hashable {
        let locationID: ExecutionLocationID
        let runID: String
        let connection: UUID
        let threadGeneration: Int
    }

    /// With no row to stamp, the denial belongs to this absence, not the run.
    /// AppModel watches the row collections directly: SwiftUI may coalesce a
    /// restoration and eviction into one redraw with no visible occupied state.
    @MainActor @Observable
    final class ColdAttempts {
        private struct Attempt {
            let token: UUID
            var failed = false
        }

        private var attempts: [Key: Attempt] = [:]

        fileprivate func hasFailed(_ key: Key) -> Bool { attempts[key]?.failed == true }

        fileprivate func begin(_ key: Key, token: UUID) {
            attempts = attempts.filter { previous, _ in
                previous.threadGeneration == key.threadGeneration
                    && (previous.locationID != key.locationID || previous.connection == key.connection)
            }
            attempts[key] = Attempt(token: token)
        }

        fileprivate func settle(_ key: Key, token: UUID, failed: Bool) {
            guard attempts[key]?.token == token else { return }
            attempts[key] = failed ? Attempt(token: token, failed: true) : nil
        }

        func observeRestored(_ rowsAt: (ExecutionLocationID) -> [TaskRun]?) {
            guard !attempts.isEmpty else { return }
            let restored = attempts.keys.filter { key in
                rowsAt(key.locationID)?.contains { $0.id == key.runID } == true
            }
            for key in restored { attempts[key] = nil }
        }
    }

    private struct AttemptKey: Hashable {
        let open: Key
        let phase: RunPhase?
    }

    enum Phase: Equatable { case idle, loading, loaded, failed }

    @ObservationIgnored private var inFlight: [AttemptKey: (token: UUID, task: Task<Bool, Never>)] = [:]
    private var loading: Set<AttemptKey> = []
    /// An unsuccessful join may have no stamp even when the row exists.
    private var failed: Set<AttemptKey> = []

    private func key(_ runID: String, _ locationID: ExecutionLocationID, _ model: AppModel) -> Key? {
        guard let client = model.gateway(for: locationID) else { return nil }
        return Key(locationID: locationID, runID: runID, connection: client.connectionIdentity,
                   threadGeneration: model.threadLoadGeneration)
    }

    private func attemptKey(_ runID: String, _ locationID: ExecutionLocationID, _ model: AppModel) -> AttemptKey? {
        key(runID, locationID, model).map { AttemptKey(open: $0, phase: model.task(runID, at: locationID)?.phase) }
    }

    /// A phase change or eviction rekeys both mounts even on the same client.
    /// A settled cold failure can also retire during a coalesced restoration
    /// and eviction. Recording that failure rekeys the mount but cannot retry it.
    func mountKey(_ runID: String, locationID: ExecutionLocationID, in model: AppModel) -> String {
        let connection = model.detailReadConnection(at: locationID)
        let phase = model.task(runID, at: locationID)?.phase
        let held = holds(runID, locationID: locationID, in: model)
        let coldFailed = phase == nil && key(runID, locationID, model).map {
            model.workspaceColdRunDetails.hasFailed($0)
        } == true
        return "\(locationID.rawValue)|\(runID)|\(connection)|\(model.threadLoadGeneration)|\(phase?.rawValue ?? "missing")|\(held)|\(coldFailed)"
    }

    func holds(_ runID: String, locationID: ExecutionLocationID, in model: AppModel) -> Bool {
        model.holdsAddressedRunDetail(runID, at: locationID)
    }

    func phase(_ runID: String, locationID: ExecutionLocationID, in model: AppModel) -> Phase {
        let stamp = model.currentAddressedRunDetail(runID, at: locationID)
        if stamp?.failed == false { return .loaded }
        guard let key = attemptKey(runID, locationID, model) else { return .failed }
        if loading.contains(key) { return .loading }
        let failedHere = key.phase == nil ? model.workspaceColdRunDetails.hasFailed(key.open) : failed.contains(key)
        return stamp?.failed == true || failedHere ? .failed : .idle
    }

    @discardableResult
    func ensure(_ runID: String, locationID: ExecutionLocationID, in model: AppModel,
                retryAfterFailure: Bool = true) async -> Bool {
        guard !Task.isCancelled, let key = attemptKey(runID, locationID, model) else { return false }
        let pending: (token: UUID, task: Task<Bool, Never>)
        if let existing = inFlight[key] {
            pending = existing
        } else {
            let state = phase(runID, locationID: locationID, in: model)
            if state == .loaded { return true }
            if state == .failed, !retryAfterFailure { return false }
            let read = Task { @MainActor () -> Bool in
                guard self.attemptKey(runID, locationID, model) == key else { return false }
                // A milestone can settle between mount admission and this task.
                if !retryAfterFailure, model.currentAddressedRunDetail(runID, at: locationID)?.failed == true {
                    return false
                }
                await model.ensureAddressedRunDetail(
                    runID, locationID: locationID, insertingIfMissing: key.phase == nil)
                return self.holds(runID, locationID: locationID, in: model)
            }
            let token = UUID()
            if key.phase == nil { model.workspaceColdRunDetails.begin(key.open, token: token) }
            pending = (token, read)
            inFlight[key] = pending
            failed.remove(key)
            loading.insert(key)
        }
        let succeeded = await pending.task.value
        if inFlight[key]?.token == pending.token {
            inFlight[key] = nil
            loading.remove(key)
            let failedHere = !succeeded && self.attemptKey(runID, locationID, model) == key
                && model.currentAddressedRunDetail(runID, at: locationID) == nil
            if key.phase == nil {
                model.workspaceColdRunDetails.settle(key.open, token: pending.token, failed: failedHere)
            } else if failedHere {
                failed.insert(key)
            }
        }
        return !Task.isCancelled && self.key(runID, locationID, model) == key.open
            && holds(runID, locationID: locationID, in: model)
    }
}

extension AppModel {
    /// A selected receipt can be present in history before the run list has a
    /// live row. Its existing metadata suffices to select default Evidence.
    func workspaceTabInputs(for runId: String?) -> WorkspaceTabInputs {
        guard let runId else { return WorkspaceTabInputs(runSelected: false, selectedRunFailedNoOutput: false) }
        let run = task(runId, at: selectedExecutionLocation) ?? selectedHistory.flatMap { history -> TaskRun? in
            guard history.locationID == selectedExecutionLocation, history.threadID == selectedThreadId,
                  let row = history.rows.first(where: { $0.runId == runId }) else { return nil }
            return HistoryRunPresentation.task(row, thread: history.header?.thread)
        }
        let failedNoOutput = run.map { $0.phase.isFailureShaped && $0.answerText == nil && !$0.hasPatchArtifact } ?? false
        return WorkspaceTabInputs(runSelected: true, selectedRunFailedNoOutput: failedNoOutput)
    }
}
