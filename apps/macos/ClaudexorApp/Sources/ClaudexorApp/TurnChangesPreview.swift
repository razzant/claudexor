import SwiftUI
import ClaudexorKit

typealias TurnChangesOutcome = RunChangesRead<TurnChangesPreview>

/// Only bounded, literal display data survives the demand read. Excluded rows
/// remain in final/patch.diff and in the separate workspace Changes view.
struct TurnChangesPreview: Equatable, Sendable {
    struct Row: Identifiable, Equatable, Sendable {
        enum Kind: Equatable, Sendable { case file(added: Int, removed: Int), hunk, line }
        let id: Int
        let kind: Kind
        let text: String
        let line: DiffLine?
    }

    static let maxRows = 24
    static let maxLineBytes = 400
    let rows: [Row]
    let fileCount: Int
    let added: Int
    let removed: Int
    let omittedLines: Int
    let omittedFiles: Int
    let omittedPaths: [String]
    let shortenedLines: Int
    let shortenedLabels: Int

    var isComplete: Bool { omittedLines == 0 && omittedFiles == 0 && shortenedLines == 0 && shortenedLabels == 0 }
    var firstChangedRowID: Int? {
        rows.first { $0.line?.kind == .add || $0.line?.kind == .remove }?.id
    }

    init(files: [DiffFile], maxRows: Int = Self.maxRows, maxLineBytes: Int = Self.maxLineBytes) {
        var rows: [Row] = []
        var shownFiles = 0, drawnLines = 0, shortenedLines = 0, shortenedLabels = 0
        var omittedPaths: [String] = []
        func bounded(_ text: String, isLine: Bool = false) -> String {
            guard text.utf8.count > maxLineBytes else { return text }
            if isLine { shortenedLines += 1 } else { shortenedLabels += 1 }
            return AppModel.boundedUTF8Prefix(text, maxBytes: maxLineBytes) + "…"
        }
        func append(_ kind: Row.Kind, _ text: String, line: DiffLine? = nil) {
            rows.append(Row(id: rows.count, kind: kind, text: text, line: line))
        }
        // Lead with the first textual change, even behind metadata-only files or
        // a long prelude of context. Totals still cover the unchanged full order.
        let firstText = files.firstIndex { $0.added > 0 || $0.removed > 0 }
        func drawFile(_ index: Int, leadWithChange: Bool = false) {
            let file = files[index]
            let text = file.hunks.contains { !$0.lines.isEmpty }
            guard maxRows - rows.count >= (text ? 3 : 1) else {
                if omittedPaths.count < 3 { omittedPaths.append(bounded(file.path)) }
                return
            }
            shownFiles += 1
            append(.file(added: file.added, removed: file.removed), bounded(file.path))
            var firstHunk = file.hunks.startIndex
            if leadWithChange, let changedHunk = file.hunks.firstIndex(where: {
                $0.lines.contains { $0.kind == .add || $0.kind == .remove }
            }) { firstHunk = changedHunk }
            for index in file.hunks.indices.dropFirst(firstHunk) {
                guard maxRows - rows.count >= 2 else { break }
                let hunk = file.hunks[index]
                guard !hunk.lines.isEmpty else { continue }
                let firstChange = leadWithChange && index == firstHunk
                    ? (hunk.lines.firstIndex { $0.kind == .add || $0.kind == .remove } ?? 0) : 0
                let start = max(0, firstChange - (maxRows - rows.count - 2))
                append(.hunk, bounded(hunk.header))
                for var line in hunk.lines.dropFirst(start).prefix(maxRows - rows.count) {
                    line.text = bounded(line.text, isLine: true)
                    append(.line, line.text, line: line)
                    drawnLines += 1
                }
            }
        }
        if let firstText { drawFile(firstText, leadWithChange: true) }
        for index in files.indices where index != firstText { drawFile(index) }
        self.rows = rows
        fileCount = files.count
        added = files.reduce(0) { $0 + $1.added }
        removed = files.reduce(0) { $0 + $1.removed }
        omittedLines = files.reduce(0) { count, file in
            count + file.hunks.reduce(0) { $0 + $1.lines.count }
        } - drawnLines
        omittedFiles = files.count - shownFiles
        self.omittedPaths = omittedPaths
        self.shortenedLines = shortenedLines
        self.shortenedLabels = shortenedLabels
    }

    var omissionNote: String? {
        var parts: [String] = []
        if omittedLines > 0 { parts.append("\(omittedLines) more line\(omittedLines == 1 ? "" : "s")") }
        if omittedFiles > 0 {
            // Name at most the first three omitted paths; the COMPLETE list (the
            // fourth file and beyond) is reached only through the explicit
            // "Open full changes" transition, never stored inline. The note says
            // exactly how many are named so "…" is never read as a full list.
            let named = omittedPaths.joined(separator: ", ")
            if omittedFiles > omittedPaths.count {
                parts.append("\(omittedFiles) more file\(omittedFiles == 1 ? "" : "s") (first \(omittedPaths.count): \(named); open full changes for the complete list)")
            } else {
                parts.append("\(omittedFiles) more file\(omittedFiles == 1 ? "" : "s") (\(named))")
            }
        }
        if shortenedLines > 0 { parts.append("\(shortenedLines) long line\(shortenedLines == 1 ? "" : "s") shortened") }
        if shortenedLabels > 0 { parts.append("\(shortenedLabels) long path or header label\(shortenedLabels == 1 ? "" : "s") shortened") }
        return parts.isEmpty ? nil : "Preview: " + parts.joined(separator: " · ")
            + ". Open full changes for every file and the unclipped text."
    }
}

extension TaskRun {
    var offersTurnChanges: Bool {
        guard phase.isTerminal else { return false }
        return hasPatchArtifact || ![.ask, .plan, .readOnlyAudit].contains(mode)
    }
}

extension AppModel {
    func loadTurnChanges(_ runId: String, locationID: ExecutionLocationID, historyNoChanges: Bool = false,
                         isStillRequested: @MainActor () -> Bool = { true }) async -> TurnChangesOutcome {
        await readRunChanges(runId, locationID: locationID, historyNoChanges: historyNoChanges, historyTerminal: true,
                             isStillRequested: isStillRequested, project: { TurnChangesPreview(files: $0) })
    }
}

struct TurnChangesLoadKey: Equatable {
    struct Identity: Equatable {
        let locationID: ExecutionLocationID
        let runId: String
        let revision: Int
        let client: UUID?
    }

    let identity: Identity
    let phase: RunPhase?
    let readiness: String?
    let patch: Bool
    let noChanges: Bool?
    let historyNoChanges: Bool

    func retains(_ outcome: TurnChangesOutcome, readWith previous: Self) -> Bool {
        guard identity == previous.identity else { return false }
        // Detail hydration / opening the full tab can add metadata after the
        // quick look already read this run. Only an unsettled or earlier
        // negative lookup should read again as new evidence arrives.
        switch outcome {
        case .loaded, .noChanges, .notRenderable: return true
        case .noPatch, .pending, .failed, .cancelled: return false
        }
    }
}

/// The quick look itself. Collapsed it renders nothing and requests nothing.
struct TurnChangesPreviewView: View {
    @Environment(AppModel.self) private var model
    let runId: String
    let locationID: ExecutionLocationID
    let turnID: String
    var historyNoChanges = false
    var revealToken: UUID?
    var isRevealPending: @MainActor (UUID) -> Bool = { _ in true }
    let openFullChanges: () -> Void
    @Environment(\.conversationReadingPosition) private var readingPosition

    @State private var result: (key: TurnChangesLoadKey, outcome: TurnChangesOutcome)?
    @State private var attempt = 0
    @State private var retryReveal: UUID?

    private var loadKey: TurnChangesLoadKey {
        let row = model.task(runId, at: locationID)
        let identity = TurnChangesLoadKey.Identity(locationID: locationID, runId: runId, revision: attempt,
                                                   client: model.changesReadConnectionIdentity(at: locationID))
        return TurnChangesLoadKey(identity: identity, phase: row?.phase, readiness: row?.outputReadyState,
                                  patch: row?.hasPatchArtifact == true, noChanges: row?.outcomeFacts?.noChanges,
                                  historyNoChanges: historyNoChanges)
    }

    var body: some View {
        let key = loadKey
        // Do not paint the prior engine/run's answer even for the frame before
        // SwiftUI begins the new task.
        content(result?.key.identity == key.identity ? result?.outcome : nil)
            .task(id: key) {
                guard !Task.isCancelled, key == loadKey else { return }
                if let result, key.retains(result.outcome, readWith: result.key) { return }
                result = nil
                let outcome = await model.loadTurnChanges(runId, locationID: locationID,
                    historyNoChanges: key.historyNoChanges, isStillRequested: { key == loadKey })
                guard outcome != .cancelled, !Task.isCancelled, key == loadKey else { return }
                result = (key, outcome)
                settleRevealIfImpossible(outcome)
            }
            .onDisappear {
                if let token = retryReveal ?? revealToken { readingPosition?.cancelChangesReveal(token) }
            }
    }

    @ViewBuilder private func content(_ outcome: TurnChangesOutcome?) -> some View {
        switch outcome {
        case nil, .cancelled:
            HStack(spacing: Theme.Spacing.sm) {
                ProgressView().controlSize(.small)
                Text("Loading changes…").font(.caption).foregroundStyle(.secondary)
            }
        case .loaded(let slice):
            preview(slice)
        case .noChanges:
            note(TurnChangesOutcome.noChangesMessage, systemImage: "checkmark.circle")
        case .noPatch:
            note(TurnChangesOutcome.noPatchMessage, systemImage: "doc")
        case .pending:
            VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                note(TurnChangesOutcome.pendingMessage, systemImage: "clock")
                Button("Retry", action: retryLoad).buttonStyle(.bordered).controlSize(.small)
            }
        case .notRenderable(let message):
            failure(message, retry: false)
        case .failed(let message):
            failure(message, retry: true)
        }
    }

    private func retryLoad() {
        retryReveal = readingPosition?.requestChangesReveal(turnID)
        attempt += 1
    }

    /// A settled outcome that can never lay out a first changed line (an error,
    /// a confirmed no-change/no-patch, or a rename/metadata-only preview with no
    /// +/- row) must clear the pending reveal through the existing seam, so the
    /// feed does not keep waiting for a geometry that will not arrive. A loaded
    /// preview WITH a first changed row keeps the reveal for its laid-out frame.
    private func settleRevealIfImpossible(_ result: TurnChangesOutcome) {
        let canReveal: Bool
        if case .loaded(let slice) = result { canReveal = slice.firstChangedRowID != nil }
        else { canReveal = false }
        if !canReveal, let token = retryReveal ?? revealToken {
            readingPosition?.cancelChangesReveal(token)
        }
    }

    private struct RevealGeometry: Equatable, Sendable {
        let viewportFrame: CGRect
        let contentY: CGFloat
    }

    private func measuredLine(_ line: DiffLine, reveal: Bool) -> some View {
        let token = reveal ? (retryReveal ?? revealToken).flatMap { isRevealPending($0) ? $0 : nil } : nil
        return DiffLineRow(line: line, maxTextLines: 2).background {
            // Drop the observation after the feed consumes or cancels it;
            // keep the selectable row mounted on the same view identity.
            if let token {
                Color.clear.onGeometryChange(for: RevealGeometry.self) { proxy in
                    RevealGeometry(viewportFrame: proxy.frame(in: .named(ConversationFeedState.changesViewport)),
                                   contentY: proxy.frame(in: .named(ConversationFeedState.changesContent)).minY)
                } action: { geometry in
                    readingPosition?.changesLaidOut(token, frame: geometry.viewportFrame, contentY: geometry.contentY)
                }
                .allowsHitTesting(false).accessibilityHidden(true)
            }
        }
    }

    private func preview(_ preview: TurnChangesPreview) -> some View {
        let firstChange = preview.firstChangedRowID
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(preview.rows) { row in
                switch row.kind {
                case .file(let added, let removed):
                    HStack(spacing: Theme.Spacing.sm) {
                        Image(systemName: "doc.text").foregroundStyle(.secondary)
                        Text(row.text).font(.system(.caption, design: .monospaced))
                            .lineLimit(1).truncationMode(.middle)
                        Spacer()
                        Text("+\(added)").font(.caption.weight(.medium)).foregroundStyle(Theme.status(.positive))
                        Text("−\(removed)").font(.caption.weight(.medium)).foregroundStyle(Theme.status(.negative))
                    }
                    .padding(.horizontal, Theme.Spacing.md).padding(.vertical, Theme.Spacing.xs)
                    .background(Theme.surfaceRaised)
                case .hunk:
                    Text(row.text)
                        .font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, Theme.Spacing.md).padding(.vertical, 2)
                        .background(Theme.surfaceRaisedHi.opacity(0.5))
                case .line:
                    if let line = row.line { measuredLine(line, reveal: row.id == firstChange) }
                }
            }
            footer(preview)
        }
        .background(Theme.surfaceCode, in: RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous).stroke(Theme.separator, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Changes in this run")
    }

    private var fullChangesButton: some View {
        Button("Open full changes", action: openFullChanges)
            .buttonStyle(.link).font(.caption)
            .lineLimit(1).fixedSize(horizontal: true, vertical: false)
            .help("Open this run’s complete final/patch.diff in the workspace Changes tab")
    }

    private func footer(_ preview: TurnChangesPreview) -> some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
            HStack(spacing: Theme.Spacing.sm) {
                Text("\(preview.fileCount) file\(preview.fileCount == 1 ? "" : "s") · +\(preview.added) −\(preview.removed)")
                    .font(.caption).foregroundStyle(.secondary).monospacedDigit().lineLimit(1)
                Spacer(minLength: Theme.Spacing.sm)
                fullChangesButton
            }
            if let omission = preview.omissionNote {
                Text(omission).font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, Theme.Spacing.md).padding(.vertical, Theme.Spacing.xs)
    }

    private func note(_ text: String, systemImage: String) -> some View {
        Label(text, systemImage: systemImage).font(.caption).foregroundStyle(.secondary)
    }

    private func failure(_ message: String, retry: Bool) -> some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
            Label(message, systemImage: "exclamationmark.triangle.fill")
                .font(.caption).foregroundStyle(Theme.status(.caution))
                .textSelection(.enabled)
            HStack(spacing: Theme.Spacing.sm) {
                if retry { Button("Retry", action: retryLoad).buttonStyle(.bordered).controlSize(.small) }
                fullChangesButton
            }
        }
    }
}
