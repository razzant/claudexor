import Testing
@testable import ClaudexorApp

@Suite struct ComposerReviewDraftTests {
    @Test func incompleteReviewerRemainsParentOwnedAndInvalid() {
        let draft = ComposerReviewDraft(pickerModel: "bogus-model")
        #expect(draft.reviewerPickerIncomplete)
        #expect(draft.reviewerWireToken == nil)
        #expect(draft.hasIncompleteRows)
    }

    @Test func incompleteApprovalsStayInvalidWithOrWithoutAReason() {
        for row in [ComposerApprovalDraft(), ComposerApprovalDraft(path: "", reason: "needed")] {
            let draft = ComposerReviewDraft(approvals: [row])
            #expect(draft.approvalRowsInvalid)
            #expect(draft.approvalWireText.isEmpty)
            #expect(draft.hasIncompleteRows)
        }
    }

    @Test func completeRowsSerializeWithoutLosingTheDraft() {
        let draft = ComposerReviewDraft(
            pickerHarness: "codex",
            pickerModel: "gpt",
            pickerEffort: "high",
            approvals: [ComposerApprovalDraft(path: "test/**", reason: "requested")]
        )
        #expect(draft.reviewerWireToken == "codex=gpt:high")
        #expect(draft.approvalWireText == "test/**:requested")
        #expect(!draft.hasIncompleteRows)
    }

    @Test func structuredPinsOverrideCompleteAndStalePickerState() {
        let drafts = [
            ComposerReviewDraft(
                reviewerText: #"[{"credentialProfileId":"review-cursor","harness":"cursor"}]"#,
                pickerHarness: "claude", pickerModel: "opus"),
            ComposerReviewDraft(
                reviewerText: #"[{"harness":"claude","model":"claude-opus-5","credentialProfileId":"review-a"}]"#,
                pickerModel: "stale-picker-value"),
        ]
        for draft in drafts {
            #expect(draft.hasValidReviewerJSON)
            #expect(draft.hasStructuredOnlyReviewerJSON)
        }
    }

    /// #571: a processing preference, like a pin, has no compact spelling, so a
    /// structured panel carrying one stays valid and owns the raw text.
    @Test func structuredProcessingPreferenceIsValidAndOwnsTheRawText() {
        let preference = ComposerReviewDraft(
            reviewerText: #"[{"harness":"codex","processingPreference":"fast"}]"#,
            pickerHarness: "claude"
        )
        #expect(preference.hasValidReviewerJSON)
        #expect(preference.hasStructuredOnlyReviewerJSON)
        let compactExpressible = ComposerReviewDraft(reviewerText: #"[{"harness":"codex","model":"gpt-5.5"}]"#)
        #expect(compactExpressible.hasValidReviewerJSON)
        #expect(!compactExpressible.hasStructuredOnlyReviewerJSON)
        let outOfContract = ComposerReviewDraft(reviewerText: #"[{"harness":"codex","processingPreference":"turbo"}]"#)
        #expect(!outOfContract.hasValidReviewerJSON)
        #expect(!outOfContract.hasStructuredOnlyReviewerJSON)
    }
}
