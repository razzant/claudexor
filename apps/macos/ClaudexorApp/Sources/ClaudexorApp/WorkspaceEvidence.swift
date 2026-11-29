import SwiftUI
import ClaudexorKit

// MARK: - Thread workspace · Evidence tab (D42)
//
// Per-run diagnostics/receipts across the thread. Reuses RunEvidenceView (the
// demoted Run Detail Evidence content) per run: the run a receipt opened
// renders its evidence directly; the whole-thread view lists each run in a
// collapsed disclosure section, even when the thread has a single run. Only
// that opening or a disclosure click reads a run's detail, so switching
// threads with Evidence selected reads nothing.

struct WorkspaceEvidenceView: View {
    let locationID: ExecutionLocationID
    let runIds: [String]
    /// A receipt scoped the panel to this one run.
    var scopedRun = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.md) {
            if scopedRun, runIds.count == 1, let runId = runIds.first {
                RunEvidenceSection(
                    locationID: locationID,
                    runId: runId,
                    expandedByDefault: true)
            } else {
                ForEach(runIds, id: \.self) { runId in
                    RunEvidenceSection(
                        locationID: locationID,
                        runId: runId,
                        expandedByDefault: false)
                }
            }
        }
    }
}

/// One run's evidence, either inline (the scoped run) or in a lazy disclosure
/// (whole-thread list). Loads the run's addressed detail when it first opens
/// so the diagnostics blob is present (RunEvidenceView reads `diagnosticText`).
/// Both openings are explicit, so a cold run of the selected thread may be
/// restored; until its read lands it shows a loading or retryable state, never
/// "no longer available". The state is the workspace's shared read: an open
/// section whose row a list refresh evicted reads again, and a failed read
/// stays visible with Retry even beside a summary row.
struct RunEvidenceSection: View {
    @Environment(AppModel.self) private var model
    @Environment(\.workspaceRunDetailReads) private var panelReads
    let locationID: ExecutionLocationID
    let runId: String
    let expandedByDefault: Bool
    @State private var expanded = false
    /// A reader mounted outside the workspace panel keeps its own join.
    @State private var ownReads = WorkspaceRunDetailReads()
    /// The load key at which the run is neither a row here nor a run the
    /// selected thread lists: an absence, not a failure.
    @State private var absentKey: String?

    private var run: TaskRun? { model.task(runId, at: locationID) }
    private var reads: WorkspaceRunDetailReads { panelReads ?? ownReads }
    private var phase: WorkspaceRunDetailReads.Phase { reads.phase(runId, locationID: locationID, in: model) }

    /// Follows the connection, the thread open and the row's proof, so an
    /// eviction or a summary-only reinsertion re-reads once; a failure alone
    /// changes nothing and waits for Retry.
    private var loadKey: String {
        reads.mountKey(runId, locationID: locationID, in: model)
    }

    var body: some View {
        if expandedByDefault {
            content
                .task(id: loadKey) { await loadDetail() }
        } else {
            DisclosureRow(
                accessibilityName: "Run \(String(runId.suffix(6))) evidence",
                isExpanded: $expanded
            ) {
                HStack(spacing: Theme.Spacing.sm) {
                    Image(systemName: "stethoscope").foregroundStyle(.secondary)
                    Text("Run \(String(runId.suffix(6)))").font(.callout.weight(.medium))
                    if let run {
                        Circle().fill(Theme.statusFill(run.terminalTone)).frame(width: 7, height: 7)
                        Text(run.terminalWord).font(.caption2).foregroundStyle(.secondary)
                    }
                }
            } content: {
                content
            }
            .task(id: expanded ? loadKey : "collapsed") {
                if expanded { await loadDetail() }
            }
        }
    }

    @ViewBuilder private var content: some View {
        if let run {
            VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
                let detailPhase = phase
                if detailPhase == .failed { failure }
                let diagnosticPhase = RunEvidenceView.diagnosticReadPhase(detailPhase,
                    hasCurrentFailure: detailPhase == .failed
                        && model.currentAddressedRunDetail(runId, at: locationID)?.failed == true)
                RunEvidenceView(locationID: locationID, task: run, detailPhase: diagnosticPhase)
            }
        } else if phase == .failed {
            failure
        } else if absentKey == loadKey, phase != .loading {
            Text("This run is no longer available.")
                .font(.caption).foregroundStyle(.secondary)
        } else {
            HStack(spacing: Theme.Spacing.sm) {
                ProgressView().controlSize(.small)
                Text("Loading run evidence…").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private var failure: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
            Label("Could not load this run's evidence. Check the engine connection.",
                  systemImage: "exclamationmark.triangle.fill")
                .font(.caption).foregroundStyle(Theme.status(.caution))
            Button("Retry") {
                let opening = loadKey
                Task {
                    guard expandedByDefault || expanded, loadKey == opening else { return }
                    await loadDetail(retryAfterFailure: true)
                }
            }.buttonStyle(.bordered).controlSize(.small)
        }
    }

    private func loadDetail(retryAfterFailure: Bool = false) async {
        guard !Task.isCancelled else { return }
        let key = loadKey
        // A row of this location, or a run the selected thread lists here.
        guard run != nil || (model.selectedExecutionLocation == locationID
                && model.selectedThreadAuthorizesColdRun(runId)) else {
            absentKey = key
            return
        }
        absentKey = nil
        // Success is read back from the row; a read that left none stays
        // retryable through the shared failure.
        await reads.ensure(runId, locationID: locationID, in: model, retryAfterFailure: retryAfterFailure)
    }
}
