import SwiftUI
import ClaudexorKit

extension View {
    /// F10: constrain to the conversation's readable measure (~Apple readable
    /// content) and CENTER it, so message/progress cards and the composer read as
    /// one column instead of stretching the full window ("слишком широкие").
    /// Responsive below the cap.
    func conversationMeasure() -> some View {
        frame(maxWidth: Theme.Layout.conversationMaxWidth, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)
    }
}

// Conversation-pane view helpers for ThreadsScreen, extracted so the main
// screen stays under the readability ratchet. Same views, same behavior — the
// empty-conversation placeholder and the native-session footer.
extension ThreadsScreen {
    /// Project-aware intents need a project scope. A selected thread uses its own
    /// repo; a draft binds its first turn to the current project.
    var threadHasProject: Bool {
        if model.selectedThreadId != nil {
            return model.currentThread?.repoRoot?.isEmpty == false
        }
        return !model.normalizedProjectRoot.isEmpty
    }

    var reviewerPanelTokens: [String] {
        ComposerOptionParser.splitOptionTokens(reviewDraft.reviewerText)
    }

    var reviewerPanelEntries: [ReviewerPanelEntry] {
        if let structured = ComposerOptionParser.parseReviewerPanelJSON(reviewDraft.reviewerText) {
            return structured
        }
        let efforts = Set(model.harnesses.flatMap(\.effortLevels))
        return reviewerPanelTokens.compactMap {
            ComposerOptionParser.parseReviewerPanelEntry($0, effortLevels: efforts)
        }
    }

    var reviewerPanelStructuredInvalid: Bool {
        let raw = reviewDraft.reviewerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard raw.first == "[" else { return false }
        return ComposerOptionParser.parseReviewerPanelJSON(raw) == nil
    }

    var protectedApprovalTokens: [String] {
        ComposerOptionParser.splitOptionTokens(reviewDraft.approvalWireText)
    }

    var protectedPathApprovals: [ProtectedPathApproval] {
        protectedApprovalTokens.compactMap(
            ComposerOptionParser.parseProtectedPathApproval)
    }

    /// Absence of selected metadata is different from a known thread with no project.
    var projectChipMetadataKnown: Bool {
        guard let id = model.selectedThreadId else { return true }
        return model.selectedHistory?.header?.thread.id == id
            || model.threadSummary(id, at: model.selectedExecutionLocation) != nil
    }

    var emptyConversation: some View {
        VStack(spacing: Theme.Spacing.md) {
            Image(systemName: "bubble.left.and.text.bubble.right")
                .font(.system(size: 34, weight: .regular))
                .foregroundStyle(.secondary)
            Text("Start a thread")
                .font(.title2.weight(.bold))
                .foregroundStyle(.primary)
            Text("Type below to begin. Turns run in-place so the next turn sees the work — plan, then implement, in one conversation.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 440)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    func sessionsFooter(_ sessions: [ThreadSessionInfo]) -> some View {
        HStack(spacing: Theme.Spacing.sm) {
            Image(systemName: "link").foregroundStyle(.secondary)
            ForEach(sessions) { session in
                // QA-065: the ACCOUNT owns the pill (harness · account) so two
                // same-harness sessions on different profiles are distinguishable;
                // the native session id moves to help. Show the current holder,
                // which may differ from the creator after a verified transfer.
                Text("\(session.harnessId) · \(model.sessionAccountLabel(harnessId: session.harnessId, profileId: session.profileId))\(session.nativeSessionId != nil ? " · recorded" : "")")
                    .font(.caption)
                    .padding(.horizontal, Theme.Spacing.sm)
                    .padding(.vertical, Theme.Spacing.xxs)
                    .background(Capsule().fill(.quaternary))
                    .help(session.nativeSessionId.map { "Native session \($0) can resume if its account and transcript are available" } ?? "No native session yet")
            }
            Spacer()
        }
    }
}

/// Pure, testable composer input copy (QA-012). The create-vs-continue truth
/// keys ONLY on selected-thread identity — never on turn count, project scope,
/// or detail-load success: a non-nil selected thread ALWAYS continues (posts a
/// follow-up turn), a nil selection starts a new thread. The visible verb is
/// short so it never truncates behind the shortcut suffix, and the accessible
/// name is stable while the HINT carries the honest action.
struct ComposerInputCopy: Equatable {
    let placeholder: String
    let accessibilityName: String
    let accessibilityHint: String

    init(hasSelectedThread: Bool) {
        if hasSelectedThread {
            // Existing thread: Send posts another turn to this conversation —
            // same lane resumes natively, a switched lane hydrates a packet. The
            // stable product word is "conversation", never "same native session".
            placeholder = "Continue this conversation…  (⌘↩ to send)"
            accessibilityName = "Conversation message"
            accessibilityHint = "Sending adds a turn to this conversation."
        } else {
            // Draft: the first message materializes a new thread.
            placeholder = "Message…  (⌘↩ to send · the first message starts a thread)"
            accessibilityName = "New thread message"
            accessibilityHint = "Sending starts a new thread."
        }
    }
}
