import AppKit
import SwiftUI
import ClaudexorKit

// MARK: - Thread workspace panel (D42)
//
// The right panel's IDENTITY is the CURRENT THREAD's workspace, not a per-run
// inspector. Three tabs — Changes / Artifacts / Evidence — aggregate across the
// whole thread's runs. Selecting a chat receipt FILTERS the panel to that run (a
// "run: <id> ×" chip clears back to whole-thread) and renders that run's Outcome
// facts at the top. Run detail is DEMOTED, not deleted: it is the run-filtered
// state of this panel. A run's live Activity lives INLINE in its chat receipt.

struct ThreadWorkspacePanel: View {
    @Environment(AppModel.self) private var model
    @State private var tabSelection = WorkspaceTabSelection()
    @State private var showPreview = false
    /// The run-filtered facts are a COMPACT COLLAPSIBLE header (not a static
    /// upper floor): collapsed by default so the per-tab content is visible
    /// without scrolling; expanding reveals the full run Outcome section.
    @State private var runFactsExpanded = false
    /// One addressed detail read per explicitly opened run, shared with the
    /// scoped Evidence and Changes readers mounted inside this panel.
    @State private var detailReads = WorkspaceRunDetailReads()

    private var detail: ThreadDetailResponse? {
        guard model.selectedThreadDetail?.thread.id == model.selectedThreadId else { return nil }
        return model.selectedThreadDetail
    }

    /// Project identity is not an execution address for caller-owned workspaces.
    static func executionRoot(for thread: ThreadSummary) -> String? {
        let root = thread.workspaceMode == "delegated" ? thread.workspaceRoot : thread.repoRoot
        return root.flatMap { $0.isEmpty ? nil : $0 }
    }

    enum PreviewAvailability: Equatable {
        case available(root: String)
        case missingWorkspace
        case absent
    }

    static func localPreview(for thread: ThreadSummary) -> PreviewAvailability {
        guard let root = executionRoot(for: thread) else {
            return thread.workspaceMode == "delegated" ? .missingWorkspace : .absent
        }
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: root, isDirectory: &isDirectory),
              isDirectory.boolValue else {
            return thread.workspaceMode == "delegated" ? .missingWorkspace : .absent
        }
        return FileManager.default.fileExists(
            atPath: (root as NSString).appendingPathComponent("index.html"))
            ? .available(root: root) : .absent
    }

    private var missingWorkspace: some View {
        EmptyStateView(
            title: "Workspace unavailable",
            message: "This thread's caller-owned workspace is missing or unavailable.",
            systemImage: "folder.badge.questionmark")
    }

    /// The thread's runs in conversation order, de-duplicated (a run appears once
    /// even if referenced by more than one turn).
    static func threadRunIds(_ detail: ThreadDetailResponse) -> [String] {
        var seen = Set<String>()
        var ordered: [String] = []
        for turn in detail.turns {
            guard let runId = turn.runId else { continue }
            if seen.insert(runId).inserted { ordered.append(runId) }
            for childRunId in (turn.run?.delegatedChildRunIds ?? []).prefix(8)
                where seen.insert(childRunId).inserted {
                ordered.append(childRunId)
            }
        }
        return ordered
    }

    /// Add real Claudexor Delegate children immediately after their parent.
    /// The result stays a FLAT list; depth is engine-capped at one and the UI
    /// does not create a second run-tree model.
    static func workspaceRunIds(parentRunIds: [String], tasks: [TaskRun]) -> [String] {
        var seen = Set<String>()
        var ordered: [String] = []
        let projectedIds = Set(parentRunIds)
        for parentRunId in parentRunIds {
            if seen.insert(parentRunId).inserted { ordered.append(parentRunId) }
            // Current runtimes already project bounded child ids in canonical
            // server order. Task discovery is only the legacy fallback for a
            // child absent from that projection; it must never reorder c1/c2
            // according to the unrelated global runs page.
            for child in tasks
                where !projectedIds.contains(child.id)
                    && DelegationPresentation.isChild(child, of: parentRunId) {
                if seen.insert(child.id).inserted { ordered.append(child.id) }
            }
        }
        return ordered
    }

    private var runIds: [String] {
        model.workspaceRunIDs
    }

    /// The receipt filter: the run the panel is scoped/highlighted to, or nil for
    /// the whole-thread view. Reuses the existing `.task(id)` route (openRun) so
    /// no new app state is invented — a run from ANOTHER thread reads as no filter.
    private var filterRunId: String? {
        if case .task(let id) = model.route, runIds.contains(id) { return id }
        return nil
    }

    private var filteredRun: TaskRun? { filterRunId.flatMap { model.task($0) } }

    private func tabInputs() -> WorkspaceTabInputs {
        model.workspaceTabInputs(for: filterRunId)
    }

    private var tab: WorkspaceTab {
        requestedScopedChanges ? .changes : tabSelection.tab(available: availableTabs, inputs: tabInputs())
    }

    private var changesScope: WorkspaceChangesScope? {
        guard let detail else { return nil }
        return WorkspaceChangesScope(locationID: model.selectedExecutionLocation,
            threadID: detail.thread.id, runID: filterRunId)
    }

    private var requestedScopedChanges: Bool {
        guard let request = model.workspaceChangesRequest else { return false }
        guard model.inspectorPresented, let scope = changesScope,
              request.threadID == scope.threadID, request.run.locationID == scope.locationID,
              request.run.runId == scope.runID else { return false }
        return true
    }

    private func selectRequestedChanges() {
        guard requestedScopedChanges, let scope = changesScope else { return }
        tabSelection.select(.changes, at: scope)
        model.workspaceChangesRequest = nil
    }

    /// Opening a receipt (click, workspace button, "Open full changes") is the
    /// explicit action that reads that run's detail; a closed panel, a thread
    /// switch or the whole-thread view reads nothing. The key follows the
    /// row's proof, so an evicted or summary-restored opened run reads again.
    private var scopedDetailKey: String? {
        guard let id = filterRunId, detail != nil else { return nil }
        return detailReads.mountKey(id, locationID: model.selectedExecutionLocation, in: model)
    }

    private func loadScopedRunDetail(retryAfterFailure: Bool = false) async {
        guard model.inspectorPresented, let id = filterRunId, detail != nil else { return }
        await detailReads.ensure(id, locationID: model.selectedExecutionLocation, in: model,
                                retryAfterFailure: retryAfterFailure)
    }

    var body: some View {
        // A native inspector can mount its content while closed. Keep the tab
        // choice in this shell; only a presented workspace mounts its readers.
        Group {
            if model.inspectorPresented {
                panel.task(id: model.selectedLocatedThreadID) {
                    await model.loadWorkspaceHistory()
                }
                .task(id: scopedDetailKey) {
                    await loadScopedRunDetail()
                }
                .environment(\.workspaceRunDetailReads, detailReads)
            }
        }
        .onChange(of: model.selectedLocatedThreadID) { _, _ in
            if let request = model.workspaceChangesRequest,
               request.threadID != model.selectedThreadId || request.run.locationID != model.selectedExecutionLocation {
                model.workspaceChangesRequest = nil
            }
            tabSelection.move(to: changesScope, available: availableTabs)
        }
        .onChange(of: model.inspectorPresented) { _, presented in
            if !presented { tabSelection.move(to: nil, available: availableTabs) }
        }
    }

    @ViewBuilder private var panel: some View {
        if let detail {
            // WHOLE-PANEL tabs (round-3 item 2): the tab bar sits at the very top
            // (directly under the panel title) and EVERYTHING below it switches
            // per tab. The run-filtered facts are no longer a static upper floor
            // above the tabs — they are a compact collapsible strip inside the
            // scrolling content, so switching a tab changes the whole panel.
            VStack(alignment: .leading, spacing: 0) {
                title(detail)
                tabBar
                Divider().overlay(Theme.separator)
                ScrollView {
                    VStack(alignment: .leading, spacing: Theme.Spacing.lg) {
                        // A cold opened run (no row yet) keeps its chip and
                        // details toggle; its facts arrive with the scoped read.
                        if let id = filterRunId {
                            runFilterHeader(id: id, run: filteredRun)
                        }
                        content(detail)
                    }
                    .padding(Theme.Spacing.xxl)
                    // Reading-surface width cap (Layout.contentMaxWidth) so a wide
                    // inspector never stretches diffs/prose edge-to-edge.
                    .frame(maxWidth: Theme.Layout.contentMaxWidth, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    // Root-level text selection for the workspace panel (item c).
                    .textSelection(.enabled)
                }
                .scrollContentBackground(.hidden)
            }
            .onChange(of: changesScope, initial: true) { _, scope in
                tabSelection.move(to: scope, available: availableTabs)
                runFactsExpanded = false
                selectRequestedChanges()
            }
            .onChange(of: model.workspaceChangesRequest) { _, value in
                if value != nil { selectRequestedChanges() }
            }
        } else if model.selectedThreadId != nil {
            VStack {
                Text(model.workspaceHistoryError ?? "Loading workspace…")
                if model.workspaceHistoryError != nil {
                    Button("Retry loading workspace") { Task { await model.loadWorkspaceHistory() } }
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            EmptyStateView(
                title: "No thread open",
                message: "Open a thread to see its changes, artifacts, and evidence.",
                systemImage: "sidebar.trailing")
        }
    }

    // MARK: Panel title (the tab bar sits directly below it)

    private func title(_ detail: ThreadDetailResponse) -> some View {
        Text("Thread workspace — \(detail.thread.title ?? "Untitled thread")")
            .font(.headline)
            .lineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Theme.Spacing.xxl)
            .padding(.top, Theme.Spacing.sm)
            .padding(.bottom, Theme.Spacing.xs)
    }

    // MARK: Run-filtered facts — compact COLLAPSIBLE strip (not a static floor)

    /// The compact strip shown INSIDE the content area when a receipt filters the
    /// panel to one run: the filter chip + a disclosure toggle. Collapsed by
    /// default (the per-tab content stays visible without scrolling); expanding
    /// reveals the full run Outcome facts. Keeps the filter chip (round-3 item 2).
    private func runFilterHeader(id: String, run: TaskRun?) -> some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
            HStack(spacing: Theme.Spacing.sm) {
                filterChip(run.map {
                    RunInspectCommand.diagnosticRunID(stableID: $0.id, resolvedRunID: $0.resolvedRunId)
                } ?? id)
                Spacer()
                Button {
                    withAnimation(.easeInOut(duration: 0.15)) { runFactsExpanded.toggle() }
                } label: {
                    HStack(spacing: Theme.Spacing.xxs) {
                        Text(runFactsExpanded ? "Hide run details" : "Run details")
                        Image(systemName: runFactsExpanded ? "chevron.up" : "chevron.down")
                            .imageScale(.small)
                    }
                    .font(.caption)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .help("Show or hide this run's Outcome, answer, plan, candidates, and review")
            }
            if runFactsExpanded {
                runFacts(run)
            }
        }
    }

    /// List-only facts are not the run's detail: before the scoped read lands
    /// they would claim "No answer artifact" for a run that has an answer. The
    /// state is the shared read's, so a Retry in Changes or Evidence clears an
    /// old failure here too.
    @ViewBuilder private func runFacts(_ run: TaskRun?) -> some View {
        let phase = filterRunId.map {
            detailReads.phase($0, locationID: model.selectedExecutionLocation, in: model)
        } ?? .idle
        if let run, phase == .loaded {
            RunOutcomeSection(task: run, locationID: model.selectedExecutionLocation)
        } else if phase == .failed {
            VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
                Label("Could not load this run's details. Check the engine connection.",
                      systemImage: "exclamationmark.triangle.fill")
                    .font(.caption).foregroundStyle(Theme.status(.caution))
                Button("Retry") {
                    let opening = scopedDetailKey
                    Task {
                        guard scopedDetailKey == opening else { return }
                        await loadScopedRunDetail(retryAfterFailure: true)
                    }
                }.buttonStyle(.bordered).controlSize(.small)
            }
        } else {
            HStack(spacing: Theme.Spacing.sm) {
                ProgressView().controlSize(.small)
                Text("Loading run details…").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    /// The receipt filter chip: shows the scoped run and clears back to the whole
    /// thread (× → the `.threads` route). Chip text never wraps (round-3 item 4).
    private func filterChip(_ id: String) -> some View {
        Button {
            model.route = .threads
        } label: {
            HStack(spacing: Theme.Spacing.xxs) {
                Image(systemName: "line.3.horizontal.decrease.circle").imageScale(.small)
                Text("run: \(String(id.suffix(6)))").font(.caption.weight(.medium))
                    .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                Image(systemName: "xmark").imageScale(.small)
            }
            .padding(.horizontal, Theme.Spacing.sm)
            .padding(.vertical, Theme.Controls.chipVPadding)
            .background(Theme.accent.opacity(0.14), in: Capsule())
            .foregroundStyle(Theme.accent)
        }
        .buttonStyle(.plain)
        .fixedSize()
        // QA-003: the chip's action is to CLEAR the run filter — name it so, so
        // the trailing `xmark` glyph doesn't become the AX name.
        .accessibilityLabel("Clear run filter")
        .help("Filtered to full run id \(id) — clear to see the whole thread's workspace")
        .contextMenu {
            Button("Copy Full Run ID") { copyRunReference(id) }
            if let command = RunInspectCommand.command(
                runID: id, locationID: model.selectedExecutionLocation) {
                Button("Copy Inspect Command") { copyRunReference(command) }
            }
        }
    }

    private func copyRunReference(_ value: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(value, forType: .string)
    }

    private var tabBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            SegmentedTabs(items: availableTabs.map { ($0, $0.label, $0.glyph) },
                          selection: Binding(get: { tab }, set: { newValue in
                              tabSelection.select(newValue, at: changesScope)
                          }),
                          badge: { _ in nil })
                .padding(.horizontal, Theme.Spacing.xxl)
                .padding(.vertical, Theme.Spacing.sm)
        }
    }

    private var availableTabs: [WorkspaceTab] {
        model.selectedExecutionLocation == .local
            ? [.changes, .artifacts, .evidence]
            : [.changes, .artifacts, .evidence, .terminal]
    }

    @ViewBuilder
    private func content(_ detail: ThreadDetailResponse) -> some View {
        if tab == .terminal, model.selectedExecutionLocation != .local {
            if let root = Self.executionRoot(for: detail.thread) {
                RemoteThreadTerminalView(repoRoot: root)
            } else if detail.thread.workspaceMode == "delegated" {
                missingWorkspace
            } else {
                EmptyStateView(
                    title: "No project selected",
                    message: "This thread has no project directory for Terminal.",
                    systemImage: "terminal")
            }
        // A trivial thread (no runs at all) has nothing to show — be honest.
        } else if runIds.isEmpty {
            EmptyStateView(
                title: "No project output in this thread",
                message: "This thread hasn't produced changes, artifacts, or evidence yet.",
                systemImage: "tray")
        } else {
            // Scope: the selected receipt narrows every tab to that one run.
            let scope = filterRunId.map { [$0] } ?? runIds
            switch tab {
            case .changes:
                if let changesScope {
                    WorkspaceChangesView(scope: changesScope,
                        isolated: detail.thread.workspaceMode == "isolated", runIds: scope,
                        opensScopedRun: requestedScopedChanges || tabSelection.requestsChanges(at: changesScope))
                        .id(changesScope)
                }
            case .artifacts:
                artifactsTab(detail, scope: scope)
            case .evidence:
                WorkspaceEvidenceView(
                    locationID: model.selectedExecutionLocation,
                    runIds: scope,
                    scopedRun: filterRunId != nil)
                    .id(changesScope)
            case .terminal:
                EmptyView()
            }
        }
    }

    /// Artifacts gallery + the "Open preview" affordance (D42): BrowserView is no
    /// longer a competing Canvas mode — it opens on demand for the thread project's
    /// index.html (rendered-output / localhost preview).
    @ViewBuilder
    private func artifactsTab(_ detail: ThreadDetailResponse, scope: [String]) -> some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.md) {
            if model.selectedExecutionLocation == .local {
                switch Self.localPreview(for: detail.thread) {
                case .available(let root):
                    HStack {
                        Button { showPreview = true } label: {
                            Label("Open preview", systemImage: "safari")
                        }
                        .buttonStyle(.bordered).controlSize(.small)
                        .help("Open the workspace's index.html in a preview browser")
                        Spacer()
                    }
                    .sheet(isPresented: $showPreview) { PreviewSheet(repoRoot: root) }
                case .missingWorkspace:
                    missingWorkspace
                case .absent:
                    EmptyView()
                }
            }
            if model.selectedExecutionLocation != .local {
                Text(
                    "Remote static files are not copied to this Mac. Start a dev server in Terminal, then open its port from the Terminal tab.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            ArtifactGalleryView(
                locationID: model.selectedExecutionLocation,
                runIds: scope,
                produced: true,
                executionRoot: Self.executionRoot(for: detail.thread),
                savedImagesRunID: filterRunId)
                .frame(minHeight: 200)
        }
    }
}

extension EnvironmentValues {
    /// Set only inside a presented `ThreadWorkspacePanel`; a reader mounted
    /// elsewhere falls back to its own addressed read.
    @Entry var workspaceRunDetailReads: WorkspaceRunDetailReads? = nil
}
