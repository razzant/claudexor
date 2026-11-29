import AppKit
import ClaudexorKit
import SwiftUI

/// The Run Detail "Evidence" tab: artifacts gallery + diagnostics summary +
/// retry / run-again actions. Extracted from `TaskDetailView` (the readability
/// ratchet) into its own view that owns the diagnostics/run-again state — the
/// controls here are only reachable from this tab, so the state, the Run-Again
/// sheet, and the copy/retry helpers live with them, not on the detail shell.
struct RunEvidenceView: View {
    @Environment(AppModel.self) private var model
    let locationID: ExecutionLocationID
    let task: TaskRun
    let detailPhase: WorkspaceRunDetailReads.Phase

    @State private var actionError: String?
    @State private var retrying = false
    @State private var runAgainDraft: RunAgainDraft?
    @State private var runAgainPrompt = ""
    @State private var runAgainAccess: AccessProfile?
    @State private var showRunAgain = false
    @State private var runningAgain = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.lg) {
            VStack(alignment: .leading, spacing: Theme.Spacing.md) {
                SectionLabel("Artifacts", systemImage: "photo.on.rectangle.angled")
                ArtifactGalleryView(
                    locationID: locationID,
                    runId: task.id)
                    .frame(minHeight: 160)
            }
            diagnosticsContent(task)
        }
        .sheet(isPresented: $showRunAgain) { runAgainSheet }
    }

    private func diagnosticsContent(_ task: TaskRun) -> some View {
        let runID = RunInspectCommand.diagnosticRunID(
            stableID: task.id, resolvedRunID: task.resolvedRunId)
        return VStack(alignment: .leading, spacing: Theme.Spacing.md) {
            SectionLabel("Diagnostics summary", systemImage: "stethoscope")
            FlowLayout(spacing: Theme.Spacing.sm) {
                Button {
                    copyToPasteboard(runID)
                } label: {
                    Label("Copy Run ID", systemImage: "number")
                }
                .buttonStyle(.bordered)
                .help("Copy the full run id used by inspect, follow, apply, and decision commands.")
                Button {
                    if let command = RunInspectCommand.command(
                        runID: runID, locationID: locationID) {
                        copyToPasteboard(command)
                    }
                } label: {
                    Label("Copy Inspect Command", systemImage: "terminal")
                }
                .buttonStyle(.bordered)
                .disabled(RunInspectCommand.command(
                    runID: runID, locationID: locationID) == nil)
                .help(RunInspectCommand.command(
                    runID: runID, locationID: locationID) == nil
                    ? "The SwiftPM development build has no bundled CLI; copy the run id instead."
                    : "Copy a directly runnable command using the full run id.")
                Button {
                    copyToPasteboard(Self.diagnosticsCopyText(task, detailPhase: detailPhase))
                } label: {
                    Label("Copy Summary", systemImage: "doc.on.doc")
                }
                .buttonStyle(.bordered)
                .help("Copy the bounded diagnostics summary and run metadata.")
                Button {
                    if locationID == .local {
                        if let runDir = task.runDir {
                            NSWorkspace.shared.open(URL(fileURLWithPath: runDir))
                        }
                    } else if let directory = task.runDir ?? task.repoRoot {
                        Task {
                            await model.openRemoteTerminal(
                                directory: directory, title: "Run folder")
                        }
                    }
                } label: {
                    Label(
                        locationID == .local
                            ? "Open Run Folder" : "Open Terminal Here",
                        systemImage: locationID == .local
                            ? "folder" : "terminal")
                }
                .buttonStyle(.bordered)
                .disabled(task.runDir == nil)
                .help(
                    task.runDir.map {
                        locationID == .local
                            ? $0 : "Open an SSH shell in \($0)"
                    } ?? "Run folder is not available yet.")
                Button {
                    if locationID == .local {
                        NSWorkspace.shared.open(
                            URL(fileURLWithPath: NSHomeDirectory())
                                .appendingPathComponent(
                                    ".claudexor/v3/daemon/claudexord.log"))
                    } else {
                        Task { await model.openRemoteDaemonLog() }
                    }
                } label: {
                    Label(
                        locationID == .local
                            ? "Open Daemon Log" : "Tail Daemon Log",
                        systemImage: "terminal")
                }
                .buttonStyle(.bordered)
                .help(
                    locationID == .local
                        ? "Open ~/.claudexor/v3/daemon/claudexord.log."
                        : "Tail the daemon log over the existing SSH connection.")
                Button {
                    retrying = true
                    Task {
                        actionError = await model.retryRunExact(
                            task.id,
                            locationID: locationID)
                        retrying = false
                    }
                } label: { Label(retrying ? "Retrying…" : "Retry Exact", systemImage: "arrow.clockwise") }
                .buttonStyle(.borderedProminent)
                .tint(Theme.accentSolid)
                .disabled(retrying)
                .help("Create a new attempt from the immutable original request and run a fresh preflight.")
                Button {
                    Task {
                        guard let draft = await model.loadRunAgainDraft(
                            task.id,
                            locationID: locationID
                        ) else {
                            actionError = "Could not load the editable run draft."
                            return
                        }
                        runAgainDraft = draft
                        runAgainPrompt = draft.request["prompt"]?.stringValue ?? task.prompt
                        runAgainAccess = draft.accessChoice.required
                            ? nil
                            : draft.request["access"]?.stringValue.flatMap(AccessProfile.init(wire:))
                        showRunAgain = true
                    }
                } label: { Label("Run Again…", systemImage: "square.and.pencil") }
                .buttonStyle(.bordered)
                .help("Open a new editable draft; this is not an exact retry.")
            }
            if let actionError {
                Text(actionError).font(.caption).foregroundStyle(Theme.status(.negative)).textSelection(.enabled)
            }
            if let error = Self.presentedEngineError(task, detailPhase: detailPhase) {
                Panel(padding: Theme.Spacing.md) {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .font(.callout)
                        .foregroundStyle(Theme.status(.negative))
                        .textSelection(.enabled)
                }
            }
            Panel {
                Text(Self.presentedDiagnostics(task, detailPhase: detailPhase)
                    ?? "Diagnostics are not loaded yet. Refresh this run or reconnect the engine.")
                    .font(.system(.caption, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if !task.artifactPaths.isEmpty {
                Panel {
                    VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                        SectionLabel("All artifact paths", systemImage: "folder")
                        ForEach(task.artifactPaths, id: \.self) { path in
                            Text(path)
                                .font(.system(.caption, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                        }
                    }
                }
            }
        }
    }

    private var runAgainSheet: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.md) {
            Text("Run Again").font(.title2.bold())
            Text("This creates a new editable run. Exact Retry is the immutable replay action.")
                .font(.callout).foregroundStyle(.secondary)
            TextEditor(text: $runAgainPrompt)
                .font(.body)
                .frame(minHeight: 180)
                .padding(Theme.Spacing.sm)
                .background(Theme.surfaceRaisedHi, in: RoundedRectangle(cornerRadius: Theme.Radius.control))
            if runAgainDraft?.accessChoice.required == true {
                Picker("Access", selection: $runAgainAccess) {
                    Text("Choose access…").tag(nil as AccessProfile?)
                    Text(AccessProfile.workspaceWrite.label)
                        .tag(AccessProfile.workspaceWrite as AccessProfile?)
                    Text(AccessProfile.full.label)
                        .tag(AccessProfile.full as AccessProfile?)
                }
                .help("Choose workspace write, or Full after explicitly trusting this repository.")
            }
            if let draft = runAgainDraft, !draft.differences.isEmpty {
                ForEach(Array(draft.differences.enumerated()), id: \.offset) { _, difference in
                    Text("\(difference.field): \(difference.change) — \(difference.reason)")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            HStack {
                Spacer()
                Button("Cancel") { showRunAgain = false }
                Button(runningAgain ? "Starting…" : "Start New Run") {
                    guard let draft = runAgainDraft else { return }
                    runningAgain = true
                    Task {
                        actionError = await model.startRunAgain(
                            draft,
                            prompt: runAgainPrompt,
                            access: runAgainAccess,
                            locationID: locationID)
                        runningAgain = false
                        if actionError == nil { showRunAgain = false }
                    }
                }
                .buttonStyle(.borderedProminent)
                .tint(Theme.accentSolid)
                .disabled(
                    runningAgain
                    || runAgainPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || (runAgainDraft?.accessChoice.required == true && runAgainAccess == nil))
            }
        }
        .padding(Theme.Spacing.xl)
        .frame(width: 560)
    }

    /// A blocked reader (e.g. offline) offers Retry but does not prove a new
    /// detail read failed or that an error from the earlier row is current.
    static func diagnosticReadPhase(_ phase: WorkspaceRunDetailReads.Phase,
                                    hasCurrentFailure: Bool) -> WorkspaceRunDetailReads.Phase {
        phase == .failed && !hasCurrentFailure ? .idle : phase
    }

    /// Do not claim a carried summary describes a new phase, connection or opening.
    /// A current failed detail read can still report its own error directly.
    static func presentedDiagnostics(_ task: TaskRun, detailPhase: WorkspaceRunDetailReads.Phase) -> String? {
        guard let text = task.diagnosticText else { return nil }
        if detailPhase == .loaded || (detailPhase == .failed && text == task.engineError) { return text }
        return "Last available diagnostics (not confirmed for the current run state).\n\n\(text)"
    }

    private static func presentedEngineError(_ task: TaskRun, detailPhase: WorkspaceRunDetailReads.Phase) -> String? {
        guard let error = task.engineError, !error.isEmpty else { return nil }
        if detailPhase == .loaded || detailPhase == .failed { return error }
        return "Last available engine error (not confirmed for the current run state).\n\n\(error)"
    }

    /// A standalone snapshot may already come from a completed detail read;
    /// a mounted workspace always passes its current addressed read state.
    static func diagnosticsCopyText(_ task: TaskRun, detailPhase: WorkspaceRunDetailReads.Phase = .loaded) -> String {
        var text = [
            "run: \(task.id)",
            "mode: \(task.mode.apiValue)",
            "phase: \(task.phase.label)",
            "project: \(task.project)",
        ].joined(separator: "\n")
        if let runDir = task.runDir { text += "\nrunDir: \(runDir)" }
        if let error = presentedEngineError(task, detailPhase: detailPhase) {
            text += "\n\n# Engine Error\n\(error)"
        }
        if let diagnostics = presentedDiagnostics(task, detailPhase: detailPhase) {
            text += "\n\n# Diagnostics\n\(diagnostics)"
        }
        return text
    }

    private func copyToPasteboard(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }
}
