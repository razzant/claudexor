import Foundation
import ClaudexorKit

/// PURE mapper for the chat turn card's messenger layout (W4.1/W4.2, sol #14):
/// run state -> the ONE status line (identity | state word | time | cash) and
/// the ONE attention chip. No views, no model — a unit-tested state matrix.
/// The card composes layout from these values; the pill is gone (W4.2): quiet
/// facts stay quiet, and attention states raise a single loud chip only when
/// they exist.
enum TurnPresentation {
    struct StatusLine: Equatable {
        /// "Codex" for an unambiguous single harness, "Best-of 3" for a race,
        /// nil when identity is unknown (a race's first harness may be a
        /// losing candidate — never guess, sol #19).
        var identity: String?
        /// The single-family identity for glyph/color, when unambiguous.
        var family: HarnessFamily?
        /// The QUIET state word: "Working…" (retry folds in: "Retrying 2/10")
        /// while active; the terminal label otherwise — or nil when the
        /// attention chip already voices the terminal state (no "Failed
        /// [Failed]" stutter).
        var stateWord: String?
    }

    /// The one LOUD element (W4.2): present only for states that need the
    /// user. Everything else renders quiet.
    struct Attention: Equatable {
        var text: String
        var tone: OutcomePresentation.Tone
    }

    /// The ONE loud chip, driven by the honest v3 axes: a pending blocking
    /// question, unfinished work the model attested (`unfinishedWork`, the run's
    /// `unfinishedWorkLabel`; it leads a review gate as in the engine's label
    /// and required actions), a review gate awaiting your decision, or a
    /// failure-shaped terminal (named by its typed reason when present). Quiet
    /// states return nil. `asyncQuestionsOnly` = every pending question is async:
    /// the agent keeps working and its questions wait on their own cards, so
    /// they raise no chip. `refusal` = the chip of a request the engine refused
    /// before sending (typed `RunFailure.code`, see `RunFacts.refusal`): the
    /// generic failed reason would misname it.
    static func attention(
        phase: RunPhase, reason: String?, reviewNeedsDecision: Bool, waitingOnUser: Bool,
        asyncQuestionsOnly: Bool = false, unfinishedWork: String?, refusal: String? = nil
    ) -> Attention? {
        if waitingOnUser && !asyncQuestionsOnly { return Attention(text: "Needs your answer", tone: .warning) }
        if let unfinishedWork { return Attention(text: unfinishedWork, tone: .warning) }
        if reviewNeedsDecision { return Attention(text: "Needs you", tone: .warning) }
        if phase.isFailureShaped {
            if let refusal { return Attention(text: refusal, tone: .failure) }
            return Attention(text: RunReasonLabel.label(reason) ?? phase.label, tone: .failure)
        }
        return nil
    }

    /// The receipt row's chip for `run`, from the run's own facts. A question
    /// counts only while it can be answered (`TaskRun.awaitingAnswer`).
    static func attention(for run: TaskRun) -> Attention? {
        attention(
            phase: run.phase, reason: run.outcomeFacts?.reason,
            reviewNeedsDecision: run.reviewNeedsDecision, waitingOnUser: run.awaitingAnswer,
            asyncQuestionsOnly: run.asyncQuestionsOnly,
            unfinishedWork: run.unfinishedWorkLabel,
            refusal: RunFacts.refusal(run)?.chip)
    }

    /// The receipt row's line for `run`, from the run's own facts.
    static func statusLine(for run: TaskRun) -> StatusLine {
        statusLine(
            phase: run.phase, reason: run.outcomeFacts?.reason,
            harnesses: run.harnesses, n: run.n,
            isRace: run.mode == .bestOfN,
            retryLabel: run.phase.isActive ? run.retryStatus?.label : nil,
            reviewNeedsDecision: run.reviewNeedsDecision,
            waitingOnUser: run.awaitingAnswer,
            asyncQuestionsOnly: run.asyncQuestionsOnly,
            unfinishedWork: run.unfinishedWorkLabel)
    }

    static func statusLine(
        phase: RunPhase,
        reason: String?,
        harnesses: [HarnessFamily],
        n: Int,
        isRace: Bool,
        retryLabel: String?,
        reviewNeedsDecision: Bool,
        waitingOnUser: Bool,
        asyncQuestionsOnly: Bool = false,
        unfinishedWork: String?
    ) -> StatusLine {
        let identity: String?
        let family: HarnessFamily?
        if isRace {
            identity = "Best-of \(max(1, n))"
            family = nil
        } else if harnesses.count == 1, let single = harnesses.first {
            identity = single.label
            family = single
        } else {
            identity = nil
            family = nil
        }
        // The attention chip IS the state fact (W4.1 caps the line at four
        // facts): whenever a chip exists the quiet word yields — including a
        // run held on a blocking question, where "Needs your answer" outranks
        // "Working…". Async questions leave the agent working: the word stays.
        let stateWord: String?
        if attention(phase: phase, reason: reason, reviewNeedsDecision: reviewNeedsDecision,
                     waitingOnUser: waitingOnUser, asyncQuestionsOnly: asyncQuestionsOnly,
                     unfinishedWork: unfinishedWork) != nil {
            stateWord = nil
        } else if phase.isActive {
            stateWord = retryLabel ?? "Working…"
        } else {
            stateWord = RunReasonLabel.label(reason) ?? phase.label
        }
        return StatusLine(identity: identity, family: family, stateWord: stateWord)
    }

    /// The Activity strip's counter label: «Thinking 40s · 9 tools · 3 files».
    /// Honest degradation: a component with no evidence is simply absent; an
    /// empty stream returns nil (no strip at all — never a hollow row).
    static func activitySummary(blocks: [TranscriptBlock]) -> String? {
        guard !blocks.isEmpty else { return nil }
        var thinkingSeconds = 0.0
        var tools = 0
        var files = 0
        for block in blocks {
            switch block {
            case .thinking(_, _, let seconds): thinkingSeconds += seconds
            case .tool(_, let tool):
                tools += 1
                if tool.kind == "file" { files += 1 }
            case .message, .notice: break
            }
        }
        var parts: [String] = []
        if let warning = noticeSummary(blocks: blocks) { parts.append(warning) }
        if thinkingSeconds >= 1 { parts.append("Thinking \(Int(thinkingSeconds))s") }
        if tools > 0 { parts.append("\(tools) tool\(tools == 1 ? "" : "s")") }
        if files > 0 { parts.append("\(files) file\(files == 1 ? "" : "s")") }
        return parts.isEmpty ? "Activity" : parts.joined(separator: " · ")
    }

    /// The CURRENT live activity as ONE line for a COLLAPSED active run's
    /// receipt: the most recent tool or thinking entry (skipping narration
    /// messages), so progress stays visible without expanding the transcript
    /// (e.g. «bash python3 -m http.server 4173»). Derived from the same typed
    /// transcript blocks the expanded view renders — never invented. nil when
    /// nothing has happened yet (no hollow line). Bounded so a runaway target
    /// can't balloon the row; the view still clamps to one line.
    static func lastActivityLine(blocks: [TranscriptBlock]) -> String? {
        for block in blocks.reversed() {
            switch block {
            case .tool(_, let tool):
                let title = ToolRow.title(tool)
                let line = ToolRow.subtitle(tool).map { "\(title) \($0)" } ?? title
                return String(line.prefix(140))
            case .thinking(_, _, let seconds):
                return seconds >= 1 ? "Thinking · \(Int(seconds))s" : "Thinking"
            case .message, .notice:
                continue
            }
        }
        return nil
    }

    /// Whether the transcript holds anything the executor produced: an engine
    /// notice alone does not hide a failed turn's reason card.
    static func hasExecutorActivity(blocks: [TranscriptBlock]) -> Bool {
        blocks.contains { if case .notice = $0 { false } else { true } }
    }

    /// "Input warning" on the receipt row when an engine receipt warns (e.g. an
    /// isolated copy with nothing copied or a selected path not found), and
    /// "Previous run warning" when an earlier run may still have a process in the
    /// folder, so a collapsed or restored turn still says so; the text is one click away.
    static func noticeSummary(blocks: [TranscriptBlock]) -> String? {
        let warnings = blocks.filter { if case .notice(_, let notice) = $0 { notice.warning } else { false } }
        let inputs = warnings.filter { $0.id != TranscriptNotice.previousRunId }.count
        let parts = [
            inputs < warnings.count ? "Previous run warning" : nil,
            inputs == 0 ? nil : inputs == 1 ? "Input warning" : "\(inputs) input warnings",
        ].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}
