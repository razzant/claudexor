import ClaudexorKit
import Foundation
import Observation
import Testing
@testable import ClaudexorApp

/// A replaced SSH client is invisible through `remoteClients` (not observed), so
/// the Changes quick look keys its load on the connection identity. The value
/// its body reads must register the same observable signal the addressed
/// readers use (`detailReadConnection`); reading `gateway(for:)` in the key
/// compiled and looked correct while a mount survived a client swap and retried
/// against the retired client.
@MainActor @Suite(.serialized) struct TurnChangesConnectionSignalTests {
    private let runID = "changes-signal-run"

    @Test func loadKeyRegistersTheClientReplacementSignal() {
        let model = fixture()
        let location = model.selectedExecutionLocation
        let invalidations = Counter()
        withObservationTracking {
            _ = model.changesReadConnectionIdentity(at: location)
        } onChange: { invalidations.bump() }
        #expect(invalidations.value == 0)

        // The retirement a reconnect performs, alone: nothing else the mounting
        // body reads changes here.
        model.runApplicabilityGenerations[location] =
            (model.runApplicabilityGenerations[location] ?? 0) &+ 1

        #expect(invalidations.value == 1)
    }

    @Test func identityFollowsTheReplacementClientAndIsNilOffline() throws {
        let model = fixture()
        let location = model.selectedExecutionLocation
        let before = try #require(model.changesReadConnectionIdentity(at: location))
        let adopted = gateway("changes-signal-after.invalid")
        model.adoptRemoteClientForReconnect(adopted, at: location)
        #expect(model.changesReadConnectionIdentity(at: location) == adopted.connectionIdentity)
        #expect(before != adopted.connectionIdentity)

        // Offline has no identity; it must not read as a client of its own.
        model.remoteClients[location] = nil
        #expect(model.changesReadConnectionIdentity(at: location) == nil)
    }

    private func fixture() -> AppModel {
        let model = AppModel(client: nil, requestNotificationAuthorization: false,
            loadPersistedState: false)
        let location = ExecutionLocationID.remote(UUID())
        model.selectedExecutionLocation = location
        model.remoteClients[location] = gateway("changes-signal-before.invalid")
        model.remoteTasks[location] = [run()]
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
