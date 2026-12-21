import ClaudexorKit
import Foundation
import SwiftUI
import Testing
@testable import ClaudexorApp

/// Thread-workspace tabs (Changes / Artifacts / Evidence / remote Terminal) +
/// the default + no-auto-jump-after-manual-selection guard.
@Suite struct WorkspaceTabsTests {
    @Test func evidenceHydrationIsIdentityKeyedAndFailedLoadsRemainRetryable() {
        let local = RunDetailLoadKey(locationID: .local, runId: "run-b")
        let remote = RunDetailLoadKey(locationID: .remote(UUID()), runId: "run-b")
        #expect(RunEvidenceSection.needsDetailLoad(
            loadKey: remote, loadedRunKey: local, hydrated: true))
        #expect(RunEvidenceSection.needsDetailLoad(
            loadKey: remote, loadedRunKey: nil, hydrated: false))
        #expect(RunEvidenceSection.needsDetailLoad(
            loadKey: local, loadedRunKey: local, hydrated: false))
        #expect(!RunEvidenceSection.needsDetailLoad(
            loadKey: remote, loadedRunKey: remote, hydrated: true))
    }

    private func inputs(runSelected: Bool = false, failedNoOutput: Bool = false) -> WorkspaceTabInputs {
        WorkspaceTabInputs(runSelected: runSelected, selectedRunFailedNoOutput: failedNoOutput)
    }

    @Test func exactlyFourTabsIncludingRemoteTerminal() {
        #expect(WorkspaceTab.allCases == [.changes, .artifacts, .evidence, .terminal])
    }

    /// The hosted panel itself, offscreen: Terminal is a remote-thread tab only.
    @MainActor @Test func workspaceExposesTerminalOnlyForRemoteThreads() async throws {
        let detail = try HistoryMockupFixtures.make(count: 0).0
        let common = ["Changes", "Artifacts", "Evidence"]
        for location in [ExecutionLocationID.local, .remote(UUID())] {
            let model = AppModel(requestNotificationAuthorization: false, loadPersistedState: false)
            model.selectedExecutionLocation = location
            model.selectedThreadDetail = detail
            let labels = await hostedLabels(ThreadWorkspacePanel().environment(model), width: 900)
            let tabs = labels.filter { common.contains($0) || $0 == "Terminal" }
            #expect(tabs == (location == .local ? common : common + ["Terminal"]))
        }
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
        let cases: [(Bool, Bool, WorkspaceTab)] = [
            (false, false, .changes), (false, true, .changes),
            (true, false, .changes), (true, true, .evidence),
        ]
        for (selected, failed, expected) in cases {
            let current: WorkspaceTab = expected == .changes ? .evidence : .changes
            #expect(WorkspaceTabPolicy.resolve(current: current, userSelected: false,
                inputs: inputs(runSelected: selected, failedNoOutput: failed)) == expected)
        }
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
