import ClaudexorKit
import Foundation
import Testing
@testable import ClaudexorApp

/// Thread-workspace tabs (Changes / Artifacts / Evidence / remote Terminal) +
/// the default + no-auto-jump-after-manual-selection guard.
@Suite struct WorkspaceTabsTests {
    @Test func retentionGoneIsPermanentAndNamesThePathAndReason() {
        let normalized = #"{"code":"run_expired_by_retention","message":"run artifacts were reclaimed by retention on 2026-11-20T00:00:00Z","context":{"deleted_at":"2026-11-20T00:00:00Z"}}"#
        let producer = #"{"error":"reclaimed","code":"run_expired_by_retention","deleted_at":"2026-11-21T00:00:00Z"}"#
        for (body, day) in [(normalized, "2026-11-20"), (producer, "2026-11-21")] {
            let message = ArtifactFetchError.retentionExpiredMessage(body: body, path: RunChangesFacts.patch) ?? ""
            #expect(message.contains(RunChangesFacts.patch) && message.contains("retention") && message.contains(day))
            let error = ArtifactFetchError.payloadError(from: GatewayError.http(status: 410, body: body), path: RunChangesFacts.patch)
            #expect(error == .notRenderable(message))
            #expect(!RunDiffSection.offersRetry(error))
        }
        // Another 410 body is not the retention answer.
        #expect(ArtifactFetchError.retentionExpiredMessage(body: #"{"code":"thread_trash_expired"}"#, path: "x") == nil)
    }

    private func inputs(runSelected: Bool = false, failedNoOutput: Bool = false) -> WorkspaceTabInputs {
        WorkspaceTabInputs(runSelected: runSelected, selectedRunFailedNoOutput: failedNoOutput)
    }

    @Test func exactlyFourTabsIncludingRemoteTerminal() {
        #expect(WorkspaceTab.allCases == [.changes, .artifacts, .evidence, .terminal])
    }

    @Test func wholeThreadDefaultsToChanges() {
        #expect(WorkspaceTabPolicy.defaultTab(inputs()) == .changes)
    }

    @Test func selectedRunWithOutputDefaultsToChanges() {
        #expect(WorkspaceTabPolicy.defaultTab(inputs(runSelected: true, failedNoOutput: false)) == .changes)
    }

    @Test func selectedRunFailedNoOutputDefaultsToEvidence() {
        // A failure-shaped run with no primary output: its diagnostics ARE the
        // deliverable, so open Evidence.
        #expect(WorkspaceTabPolicy.defaultTab(inputs(runSelected: true, failedNoOutput: true)) == .evidence)
    }

    @Test func failedNoOutputWithoutSelectionStaysChanges() {
        // Only meaningful when a receipt is selected; the whole-thread view never
        // opens on Evidence just because some run failed.
        #expect(WorkspaceTabPolicy.defaultTab(inputs(runSelected: false, failedNoOutput: true)) == .changes)
    }

    @Test func noJumpAfterManualSelection() {
        // The user parked on Artifacts; the filter then changes. Resolve must keep
        // them on Artifacts rather than yanking to the new default.
        let resolved = WorkspaceTabPolicy.resolve(
            current: .artifacts, userSelected: true,
            inputs: inputs(runSelected: true, failedNoOutput: true))
        #expect(resolved == .artifacts)
    }

    @Test func tracksDefaultUntilManualSelection() {
        let whole = WorkspaceTabPolicy.resolve(current: .evidence, userSelected: false, inputs: inputs())
        #expect(whole == .changes)
        let failed = WorkspaceTabPolicy.resolve(
            current: .changes, userSelected: false,
            inputs: inputs(runSelected: true, failedNoOutput: true))
        #expect(failed == .evidence)
    }

    @Test func manualTabHoldsOnItsScopeAndPatchDemandNeverFollowsNavigation() {
        let tabs: [WorkspaceTab] = [.changes, .artifacts, .evidence]
        let a = WorkspaceChangesScope(locationID: .local, threadID: "A", runID: "1")
        let b = WorkspaceChangesScope(locationID: .local, threadID: "B", runID: "1")
        let otherReceipt = WorkspaceChangesScope(locationID: .local, threadID: "A", runID: "2")
        let roster = WorkspaceChangesScope(locationID: .local, threadID: "A", runID: nil)
        let failed = inputs(runSelected: true, failedNoOutput: true)
        var selection = WorkspaceTabSelection()
        #expect(selection.tab(available: tabs, inputs: inputs()) == .changes)
        #expect(!selection.requestsChanges(at: a))
        // Closing and reopening the panel on the same run keeps the manual tab.
        selection.select(.artifacts, at: a)
        selection.move(to: nil, available: tabs)
        selection.move(to: a, available: tabs)
        #expect(selection.tab(available: tabs, inputs: failed) == .artifacts)
        // Another thread returns to the computed default (failed → Evidence).
        selection.move(to: b, available: tabs)
        #expect(selection.tab(available: tabs, inputs: failed) == .evidence)
        #expect(!selection.requestsChanges(at: b))
        // An explicit Changes click is a demand for this run only.
        selection.select(.changes, at: a)
        #expect(selection.requestsChanges(at: a))
        #expect(!selection.requestsChanges(at: b) && !selection.requestsChanges(at: otherReceipt))
        // Another receipt of the same thread drops both the demand and the tab.
        selection.move(to: otherReceipt, available: tabs)
        #expect(selection.tab(available: tabs, inputs: failed) == .evidence)
        selection.move(to: a, available: tabs)
        #expect(selection.tab(available: tabs, inputs: inputs(runSelected: true)) == .changes)
        #expect(!selection.requestsChanges(at: a))
        selection.select(.changes, at: roster)
        #expect(!selection.requestsChanges(at: roster))
    }

    @MainActor @Test func fullChangesRetryOnlyForTransientFailures() {
        let permanent: [PayloadError] = [
            .notRenderable(ArtifactFetchError.oversizeArtifactMessage(path: RunChangesFacts.patch)),
            .notRenderable("\(RunChangesFacts.patch) is not valid UTF-8 text. Open the run folder for the exact bytes."),
            .notRenderable("The patch view is unavailable: 4,812 changed files."),
        ]
        for error in permanent { #expect(!RunDiffSection.offersRetry(error)) }
        let transient: [PayloadError] = [
            .offline,
            .transport(AppModel.turnChangesOffline),
            .transport(AppModel.missingChangesDetail),
            .transport("\(RunChangesFacts.patch): HTTP 500"),
        ]
        for error in transient { #expect(RunDiffSection.offersRetry(error)) }
        // A permanent reason always names the artifact that stays on disk.
        #expect(RunDiffSection.disclosedPath(for: permanent[0]) == nil)
        #expect(RunDiffSection.disclosedPath(for: permanent[2]) == RunChangesFacts.patch)
        #expect(RunDiffSection.disclosedPath(for: transient[3]) == nil)
    }

    @Test func runPatchCopiesAreReadOnlyOnPress() {
        #expect(ArtifactPatchCopy.isRunPatch("final/patch.diff"))
        #expect(ArtifactPatchCopy.isRunPatch("reviews/a1-reviewers/evidence/DIFF.patch"))
        #expect(!ArtifactPatchCopy.isRunPatch("reviews/a1-reviewers/evidence/FILES.json"))
        #expect(!ArtifactPatchCopy.isRunPatch("final/DIFF.patch"))
        #expect(!ArtifactPatchCopy.isRunPatch("reviews/DIFF.patch.md"))
        #expect(!ArtifactPatchCopy.isRunPatch("final/answer.md"))
    }

    @Test func remoteOnlyTerminalResetsWhenLocalThreadIsSelected() {
        #expect(WorkspaceTabPolicy.validated(
            current: .terminal,
            available: [.changes, .artifacts, .evidence]) == .changes)
        #expect(WorkspaceTabPolicy.validated(
            current: .terminal,
            available: [.changes, .artifacts, .evidence, .terminal]) == .terminal)
    }
}
