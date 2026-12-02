import ClaudexorKit
import Foundation
import Observation
import Testing
@testable import ClaudexorApp

/// A replaced SSH client is invisible through `remoteClients` (not observed), so the
/// Artifacts tab mounts `SavedRunImagesSource` from a value its mounting body reads.
/// The selection must therefore register the same observable signal the addressed
/// readers use (`detailReadConnection`); re-calling `selected` directly, as
/// `SavedRunImagesTests` does, passes with and without that read and cannot show this.
@MainActor @Suite(.serialized) struct SavedRunImagesReconnectSignalTests {
    private let runID = "same-run"

    @Test func selectingTheSourceRegistersTheClientReplacementSignal() throws {
        let model = fixture()
        let location = model.selectedExecutionLocation
        let invalidations = Counter()
        withObservationTracking {
            _ = SavedRunImagesSource.selected(runID, runIDs: [runID], at: location, in: model)
        } onChange: { invalidations.bump() }
        #expect(invalidations.value == 0)

        // The retirement a reconnect performs, alone: nothing else the mounting body
        // reads changes here.
        model.runApplicabilityGenerations[location] =
            (model.runApplicabilityGenerations[location] ?? 0) &+ 1

        #expect(invalidations.value == 1)
    }

    @Test func aReconnectYieldsASelectionCarryingTheReplacementClient() throws {
        let model = fixture()
        let location = model.selectedExecutionLocation
        let before = try #require(SavedRunImagesSource.selected(
            runID, runIDs: [runID], at: location, in: model))
        let readBefore = model.detailReadConnection(at: location)

        let adopted = gateway("saved-signal-after.invalid")
        model.adoptRemoteClientForReconnect(adopted, at: location)

        let after = try #require(SavedRunImagesSource.selected(
            runID, runIDs: [runID], at: location, in: model))
        #expect(model.detailReadConnection(at: location) != readBefore)
        #expect(after.identity.connectionID == adopted.connectionIdentity)
        #expect(after.identity != before.identity)
        try after.checkCurrent(in: model)

        var refused = false
        do { try before.checkCurrent(in: model) } catch is CancellationError { refused = true }
        #expect(refused, "the retired selection must not keep reading the replacement client")
    }

    /// `runChangedImages` now filters each run's diff by `diffBelongs(to:)` against
    /// the CURRENT gateway, so a reconnect drops the retired connection's changed
    /// images instead of rendering them under the new client.
    @Test func changedImagesGateDropsADiffBoundToARetiredConnection() throws {
        let model = fixture()
        let location = model.selectedExecutionLocation
        let old = try #require(model.gateway(for: location))
        var row = run()
        row.diff = [DiffFile(path: "artifacts/chart.png", added: 1, removed: 0, hunks: [])]
        row.diffConnectionIdentity = old.connectionIdentity
        #expect(row.diffBelongs(to: old))

        let adopted = gateway("changed-signal-after.invalid")
        model.adoptRemoteClientForReconnect(adopted, at: location)
        let current = model.gateway(for: location)
        #expect(!row.diffBelongs(to: current), "a retired connection's diff must not contribute changed images")

        var unbound = run()
        unbound.diff = row.diff
        unbound.diffConnectionIdentity = nil
        #expect(unbound.diffBelongs(to: current), "an in-memory row with no recorded binding still belongs")
    }

    private func fixture() -> AppModel {
        let model = AppModel(client: nil, requestNotificationAuthorization: false,
            loadPersistedState: false)
        let location = ExecutionLocationID.remote(UUID())
        model.selectedExecutionLocation = location
        model.remoteClients[location] = gateway("saved-signal-before.invalid")
        model.remoteTasks[location] = [run()]
        model.inspectorPresented = true
        model.route = .task(runID)
        return model
    }

    private func run() -> TaskRun {
        TaskRun(id: runID, title: "Fixture", prompt: "", mode: .agent, phase: .succeeded,
            project: "p", harnesses: [], n: 1, createdAt: Date(timeIntervalSince1970: 0),
            updatedAt: Date(timeIntervalSince1970: 0), spendUsd: 0, capUsd: 0, spendKnown: false,
            capKnown: false, routeProof: .unverified, attentionNote: nil, plan: [], activity: [],
            candidates: [], findings: [], diff: [])
    }

    private func gateway(_ host: String) -> GatewayClient {
        GatewayClient(baseURL: URL(string: "http://\(host)")!, token: "fixture")
    }
}

/// `onChange` is `@Sendable`; a bare captured counter is not allowed in Swift 6 mode.
private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0

    func bump() {
        lock.lock()
        count += 1
        lock.unlock()
    }

    var value: Int {
        lock.lock()
        defer { lock.unlock() }
        return count
    }
}
