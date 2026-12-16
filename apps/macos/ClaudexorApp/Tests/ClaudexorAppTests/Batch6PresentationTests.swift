import Testing
import Foundation
import ClaudexorKit
@testable import ClaudexorApp

/// Batch-6 item b: the auto-switch toggle targets harnesses with a SECOND account
/// and reports on/off/mixed/unavailable honestly.
@Suite struct AccountsAutoBalanceTests {
    @MainActor @Test func vendorOwnedDeleteReceiptProducesSuccessfulInformationalCopy() throws {
        let receipt = try JSONDecoder().decode(
            DeleteCredentialProfileReceipt.self,
            from: Data(#"{"removed":true,"credentialCleanup":"none","vendorCredentialDisposition":{"owner":"vendor","state":"left_unchanged","scope":"os_user"}}"#.utf8))
        let message = AppModel.deletionSuccessMessage(for: receipt)
        #expect(message.contains("Removed from Claudexor"))
        #expect(message.contains("Claudexor-owned state or managed secret"))
        #expect(message.contains("did not change any vendor credential for this OS user"))
        #expect(!message.localizedCaseInsensitiveContains("logged out"))
        #expect(!message.localizedCaseInsensitiveContains("restore"))
    }

    @Test func serverEligibleHarnessesAreSortedWithoutAClientCapableSet() {
        let ids = AccountsAutoBalance.eligibleHarnessIds(profiles: [
            ("cursor", true), ("cursor", true), ("codex", true),
            ("claude", true), ("claude", true), ("codex", true),
        ], serverEligibleHarnessIds: ["cursor", "codex", "claude"])
        #expect(ids == ["claude", "codex", "cursor"])
    }

    @Test func serverPoolTruthExcludesAmbiguousOrUnavailableFamiliesGenerically() {
        let profiles: [(harnessId: String, enabled: Bool?)] = [
            ("agy", true), ("agy", true),
            ("claude", true), ("claude", true),
            ("cursor", true), ("cursor", true),
            ("opencode", true), ("opencode", true),
        ]
        #expect(AccountsAutoBalance.eligibleHarnessIds(
            profiles: profiles,
            serverEligibleHarnessIds: ["claude", "cursor"]
        ) == ["claude", "cursor"])
        #expect(AccountsAutoBalance.eligibleHarnessIds(
            profiles: profiles,
            serverEligibleHarnessIds: []
        ).isEmpty)
    }

    @Test func stateAggregates() {
        #expect(AccountsAutoBalance.state(actions: []) == .unavailable)
        #expect(AccountsAutoBalance.state(actions: ["rotate", "rotate"]) == .on)
        #expect(AccountsAutoBalance.state(actions: ["auto", "auto"]) == .auto)
        #expect(AccountsAutoBalance.state(actions: ["fail", "ask"]) == .off)
        #expect(AccountsAutoBalance.state(actions: ["rotate", "fail"]) == .mixed)
        // The A6 kind-aware default is its own aggregate state, distinct from
        // both On and Off; disagreement with either is mixed.
        #expect(AccountsAutoBalance.state(actions: ["auto", "rotate"]) == .mixed)
        #expect(AccountsAutoBalance.state(actions: ["auto", "fail"]) == .mixed)
    }

    @Test func patchValueTable() {
        // On/Auto set their exact value everywhere (including over a
        // hand-configured ask — an explicit pick of a mode).
        #expect(AccountsAutoBalance.patchValue(current: "auto", choice: .rotate) == "rotate")
        #expect(AccountsAutoBalance.patchValue(current: "fail", choice: .rotate) == "rotate")
        #expect(AccountsAutoBalance.patchValue(current: "ask", choice: .rotate) == "rotate")
        #expect(AccountsAutoBalance.patchValue(current: "rotate", choice: .rotate) == nil)
        #expect(AccountsAutoBalance.patchValue(current: "rotate", choice: .auto) == "auto")
        #expect(AccountsAutoBalance.patchValue(current: "auto", choice: .auto) == nil)
        // Off downgrades rotation (explicit rotate AND the kind-aware auto,
        // which would rotate subscription subjects) but never erases ask.
        #expect(AccountsAutoBalance.patchValue(current: "rotate", choice: .fail) == "fail")
        #expect(AccountsAutoBalance.patchValue(current: "auto", choice: .fail) == "fail")
        #expect(AccountsAutoBalance.patchValue(current: "ask", choice: .fail) == nil)
        #expect(AccountsAutoBalance.patchValue(current: "fail", choice: .fail) == nil)
    }
}

/// D42 item 4: the sidebar row status precedence (running outranks needs-decision).
@Suite struct ThreadRowStatusTests {
    @Test func runningWins() {
        #expect(ThreadRowStatus.of(running: true, needsHuman: true) == .running)
        #expect(ThreadRowStatus.of(running: true, needsHuman: false) == .running)
    }

    @Test func needsDecisionWhenNotRunning() {
        #expect(ThreadRowStatus.of(running: false, needsHuman: true) == .needsDecision)
    }

    @Test func idleOtherwise() {
        #expect(ThreadRowStatus.of(running: false, needsHuman: false) == .idle)
    }

    @Test func remoteSyncTimeUsesTheEnglishProductLocale() {
        let date = Date(timeIntervalSince1970: 1_800_000_000)
        let expected = date.formatted(
            Date.FormatStyle(date: .omitted, time: .shortened)
                .locale(Locale(identifier: "en_US_POSIX")))

        #expect(formattedRemoteSyncTime(date) == expected)
    }
}

/// D42: the thread's runs are aggregated in conversation order, de-duplicated.
@Suite @MainActor struct ThreadWorkspaceRunIdsTests {
    private func turn(_ id: String, run: String?, card: TurnRunCard? = nil) -> ThreadTurnInfo {
        ThreadTurnInfo(id: id, threadId: "t", runId: run, parentRunId: nil, planRunId: nil,
                       kind: nil, prompt: "", run: card, createdAt: "2026-07-20T00:00:00Z")
    }

    @Test func orderedAndDeduped() {
        let detail = ThreadDetailResponse(
            thread: sampleThread(),
            sessions: [],
            turns: [turn("a", run: "r2"), turn("b", run: nil), turn("c", run: "r1"), turn("d", run: "r2")])
        #expect(ThreadWorkspacePanel.threadRunIds(detail) == ["r2", "r1"])
    }

    @Test func emptyWhenNoRuns() {
        let detail = ThreadDetailResponse(thread: sampleThread(), sessions: [], turns: [turn("a", run: nil)])
        #expect(ThreadWorkspacePanel.threadRunIds(detail).isEmpty)
    }

    @Test func projectedDelegateChildrenFollowParentAndDedupe() throws {
        let card = try JSONDecoder().decode(
            TurnRunCard.self,
            from: Data(#"{"state":"succeeded","delegatedChildRunIds":["c1","c2","c1"]}"#.utf8))
        let detail = ThreadDetailResponse(
            thread: sampleThread(), sessions: [],
            turns: [turn("a", run: "p", card: card), turn("b", run: "c2")])
        #expect(ThreadWorkspacePanel.threadRunIds(detail) == ["p", "c1", "c2"])
    }

    private func sampleThread() -> ThreadSummary {
        // ThreadSummary's memberwise init is internal to the Kit; decode the wire
        // shape instead (also exercises the DTO decode).
        let json = #"""
        {"id":"t","title":"T","repoRoot":"/x","workspaceMode":"in_place","runIds":["r1","r2"],
         "headRunId":"r2","needsHuman":false,"createdAt":"2026-07-20T00:00:00Z","updatedAt":"2026-07-20T00:00:00Z"}
        """#
        return try! JSONDecoder().decode(ThreadSummary.self, from: Data(json.utf8))
    }
}
