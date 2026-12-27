import SwiftUI
import ClaudexorKit

/// The live working-progress feed of a turn (reasoning + narration + tools),
/// extracted from `TurnCard` so the transcript rendering has one owner
/// (INV-124). F2.5 W-C3/W-C6: reasoning segments disclose their observed
/// duration, mid-run narration reads DIMMED (the final answer is the W22
/// bubble — it never appears here), and tool rows lead with a humane short
/// title; the raw command/target stays one disclosure away, never lost.
///
/// `Equatable` (D-13 E): the transcript is the dominant per-card re-layout cost
/// (up to the reducer's 200-block cap). Conforming lets the call site guard it
/// with `.equatable()` so an UNRELATED AppModel invalidation (a background
/// threads/quota/other-run write that re-runs `TurnCard.body`) does NOT re-lay
/// out this transcript when its blocks are unchanged — the body is skipped.
struct TranscriptView: View, Equatable {
    let blocks: [TranscriptBlock]
    /// Oldest blocks the reducer's cap dropped (honest truncation marker).
    var trimmedOlder: Int = 0
    /// Characters the reducer's per-block byte bound cut (W23) — disclosed.
    var truncatedChars: Int = 0
    /// Image/file scope for narration markdown (thread execution root / run dir).
    var fileScopeRoots: [String] = []
    var remoteFileScope: RemoteFileScope? = nil

    var body: some View {
        // D-13 E: debug-only render-count hook (no-op unless CLAUDEXOR_RENDER_PROBE
        // is set). With the `.equatable()` guard above, this fires only when the
        // blocks actually changed — the measurable proof that unrelated card
        // invalidations no longer re-lay-out every mounted transcript.
        let _ = RenderProbe.record("TranscriptView")
        let chat = TranscriptPresentation.chatRows(blocks)
        // W4.4 (V9a): a FLAT log — one line per tool, grouped runs, a single
        // timer line for thinking. Zero inline chevrons; the raw reasoning
        // text and full tool output live in the run inspector only.
        //
        // D-13 A: a PLAIN VStack — NOT LazyVStack. This is a per-turn transcript
        // and the reducer hard-caps it at 200 blocks, so laziness buys nothing;
        // the inner LazyVStack nested inside the conversation's outer LazyVStack
        // was the nested-lazy pattern behind GH #23's runaway layout loop.
        VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
            if trimmedOlder > 0 || truncatedChars > 0 || chat.omitted > 0 {
                Text(truncationNote(chatOmitted: chat.omitted))
                    .font(.caption2).foregroundStyle(.tertiary)
            }
            ForEach(chat.rows) { row in
                switch row {
                case .thinking(_, let seconds):
                    Label(Self.thinkingLabel(seconds: seconds), systemImage: "circle.lefthalf.filled")
                        .font(.caption).foregroundStyle(.secondary)
                case .tool(_, let tool):
                    ToolRow(tool: tool)
                case .toolGroup(_, let name, let kind, let count):
                    HStack(spacing: 6) {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(Theme.status(.positive))
                            .font(.caption2)
                        Image(systemName: ToolRow.kindGlyph(kind))
                            .foregroundStyle(.secondary)
                            .font(.caption2)
                        Text("\(name) · \(count) calls")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                    }
                case .message(_, let text):
                    // Mid-run NARRATION (a typed final never reaches the
                    // transcript): markdown, but dimmed — the finish must not
                    // compete with its own progress notes.
                    MarkdownOutputView(
                        markdown: TranscriptPresentation.chatMessage(text).text,
                        fileScopeRoots: fileScopeRoots,
                        remoteFileScope: remoteFileScope)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .opacity(0.7)
                case .notice(_, let notice):
                    // Engine-authored (not the model's words, not a tool):
                    // the warning tint marks nothing copied, a selected path not
                    // found (every path is in the text, selectable) or an earlier
                    // run that may still have a process in the folder.
                    VStack(alignment: .leading, spacing: 2) {
                        Label(notice.title,
                              systemImage: notice.warning ? "exclamationmark.triangle.fill" : "info.circle")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(notice.warning ? Theme.status(.caution) : .secondary)
                        Text(TranscriptPresentation.chatNotice(notice.text))
                            .font(.caption).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .padding(.vertical, Theme.Spacing.xxs)
    }

    /// "Thinking · 12s" / "Thinking · 2m 05s" once the segment's span is
    /// known from event timestamps; a plain "Thinking" while unknown (0).
    static func thinkingLabel(seconds: Double) -> String {
        guard seconds >= 1 else { return "Thinking" }
        let s = Int(seconds)
        return s < 60
            ? "Thinking · \(s)s"
            : "Thinking · \(s / 60)m \(String(format: "%02d", s % 60))s"
    }

    private func truncationNote(chatOmitted: Int) -> String {
        var parts: [String] = []
        if trimmedOlder > 0 { parts.append("\(trimmedOlder) earlier transcript blocks collapsed") }
        if truncatedChars > 0 { parts.append("\(truncatedChars) characters of overlong blocks bounded") }
        if chatOmitted > 0 { parts.append("\(chatOmitted) earlier chat rows hidden") }
        return parts.joined(separator: " · ") + " — the full stream lives in the run's events.jsonl artifact."
    }
}

/// One tool call/result row (W-C6/W4.4): a kind icon + short humane title
/// lead — ONE line, no chevron; the full output lives in the run inspector.
/// A FAILED tool carries its error summary as a second dimmed line (its
/// status is the information); an UNCONFIRMED command (#450/#546: handed to a
/// background shell, timed out, a completion reported without an exit code,
/// or unknown) carries its typed state as a secondary line under the caution
/// glyph; everything else stays a single quiet row.
struct ToolRow: View {
    let tool: ToolBlock

    var body: some View {
        if tool.status == .error, let error = errorLine {
            secondLine(error, font: .caption.monospaced(),
                       style: Theme.status(.negative).opacity(0.85))
        } else if tool.status == .unconfirmed {
            secondLine(Self.commandNote(tool.commandOutcome), font: .caption, style: .secondary)
        } else {
            header
        }
    }

    private func secondLine(_ text: String, font: Font, style: some ShapeStyle) -> some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.xxs) {
            header
            Text(text)
                .font(font)
                .foregroundStyle(style)
                .lineLimit(3)
                .textSelection(.enabled)
                .padding(.leading, Theme.Spacing.lg)
        }
    }

    /// The typed command state in the engine's words (schema
    /// `commandOutcomeLabel`, the ACP/timeline owner): one vocabulary. A
    /// handoff never claims the command is still running; a reported
    /// completion keeps the exit code unknown and the handoff as history (#546).
    static func commandNote(_ outcome: ToolBlock.CommandOutcome?) -> String {
        guard let outcome, [.timedOut, .backgrounded, .completionReported].contains(outcome.state) else {
            return "Command outcome not reported"
        }
        let handle = [outcome.shellId.map { "shell \($0)" }, outcome.pid.map { "pid \($0)" }].compactMap { $0 }
        let seconds = outcome.timeoutMs.map { TurnCard.durationLabel(seconds: ($0 + 500) / 1000) }
        if outcome.state == .timedOut {
            return ([seconds.map { "Timed out after \($0)" } ?? "Timed out", "exit status unknown"] + handle)
                .joined(separator: " · ")
        }
        let after = outcome.backgroundReason == .timeout && outcome.timeoutMs != 0
            ? seconds.map { " after its \($0) timeout" } ?? " after its timeout" : ""
        if outcome.state == .backgrounded {
            return (["Handed off to background\(after); completion not observed"] + handle).joined(separator: " · ")
        }
        let vendor = outcome.completionStatus.flatMap { $0 == .success ? nil : " (\($0.rawValue))" } ?? ""
        return (["Completion reported\(vendor); exit code unknown", "handed off to background\(after)"] + handle)
            .joined(separator: " · ")
    }

    /// The failed tool's honest reason (bounded by the reducer upstream).
    private var errorLine: String? {
        let detail = (tool.detail ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !detail.isEmpty { return detail }
        if let code = tool.exitCode, code != 0 { return "exit \(code)" }
        return nil
    }

    private var header: some View {
        HStack(spacing: 6) {
            Image(systemName: statusGlyph)
                .foregroundStyle(statusColor)
                .font(.caption2)
            Image(systemName: Self.kindGlyph(tool.kind))
                .foregroundStyle(.secondary)
                .font(.caption2)
            Text(Self.title(tool))
                .font(.caption.weight(.medium))
                .textSelection(.enabled)
            if let subtitle = Self.subtitle(tool), !subtitle.isEmpty {
                Text(subtitle)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .textSelection(.enabled)
            }
            Spacer()
            if let code = tool.exitCode, code != 0 {
                Text("exit \(code)").font(.caption2).foregroundStyle(Theme.status(.negative))
            }
        }
    }

    /// Short humane title. For a command, the binary's basename from the
    /// TYPED target (first whitespace token) — presentation shortening of a
    /// typed field, not prose governance. Other kinds keep the tool name.
    nonisolated static func title(_ tool: ToolBlock) -> String {
        guard tool.kind == "command",
              let target = tool.target?.trimmingCharacters(in: .whitespaces),
              !target.isEmpty
        else { return tool.name }
        let first = target.split(separator: " ", maxSplits: 1).first.map(String.init) ?? target
        return first.split(separator: "/").last.map(String.init) ?? first
    }

    /// The single-line context after the title: a command shows its (bounded
    /// by the reducer) full target; other kinds show their target verbatim.
    nonisolated static func subtitle(_ tool: ToolBlock) -> String? {
        guard let target = tool.target, !target.isEmpty else { return nil }
        // Don't repeat a target that IS the title (e.g. bare "ls").
        return target == title(tool) ? nil : target
    }

    /// SF Symbol per typed ToolKind (schema vocabulary: web/file/command/
    /// mcp/search/other) — every name is exercised by a unit test, so a
    /// bad symbol never renders as an invisible blank.
    nonisolated static func kindGlyph(_ kind: String?) -> String {
        switch kind {
        case "command": return "terminal"
        case "web": return "globe"
        case "file": return "doc.text"
        case "mcp": return "puzzlepiece.extension"
        case "search": return "magnifyingglass"
        default: return "wrench.and.screwdriver"
        }
    }

    private var statusGlyph: String { Self.statusGlyph(tool.status) }
    private var statusColor: Color { Self.statusColor(tool.status) }

    /// Unconfirmed reuses the app's warning mark and caution tone: neither the
    /// success check, the failure cross, nor a spinner that never stops.
    nonisolated static func statusGlyph(_ status: ToolBlock.Status) -> String {
        switch status {
        case .running: return "circle.dotted"
        case .ok: return "checkmark.circle.fill"
        case .error: return "xmark.circle.fill"
        case .unconfirmed: return "exclamationmark.triangle.fill"
        }
    }
    nonisolated static func statusColor(_ status: ToolBlock.Status) -> Color {
        switch status {
        case .running: return .secondary
        case .ok: return Theme.status(.positive)
        case .error: return Theme.status(.negative)
        case .unconfirmed: return Theme.status(.caution)
        }
    }
}
