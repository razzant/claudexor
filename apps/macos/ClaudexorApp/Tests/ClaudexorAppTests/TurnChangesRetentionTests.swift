import ClaudexorKit
import Foundation
import Testing
@testable import ClaudexorApp

/// A pruned run answers its addressed detail with HTTP 200 and a retention
/// tombstone: `outputReadyState: "diagnostic"` with the reserved
/// `tombstone.yaml` primary output (control-api producer). The cold quick look
/// learns that from the typed flag on its own read. The full Changes read, after
/// it awaited that same addressed detail, takes the row's facts without a second
/// GET — and must reach the same reason, not "This run has no patch to show."
@MainActor @Suite(.serialized) struct TurnChangesRetentionTests {
    private let host = "retention-detail.invalid"
    private let runID = "pruned-run"

    private func model() -> AppModel {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [TurnChangesStubURLProtocol.self]
        let client = GatewayClient(baseURL: URL(string: "http://\(host)")!, token: "fixture",
            session: URLSession(configuration: config))
        let model = AppModel(client: nil, requestNotificationAuthorization: false,
            loadPersistedState: false)
        let location = ExecutionLocationID.remote(UUID())
        model.selectedExecutionLocation = location
        model.remoteClients[location] = client
        TurnChangesStubURLProtocol.reset(host)
        return model
    }

    private func row(_ model: AppModel, readiness: String?, primaryOutput: String?) -> TaskRun {
        let location = model.selectedExecutionLocation
        var run = TaskRun(id: runID, title: "Run", prompt: "p", mode: .agent, phase: .succeeded,
            project: "p", harnesses: [], n: 1, createdAt: Date(timeIntervalSince1970: 0),
            updatedAt: Date(timeIntervalSince1970: 0), spendUsd: 0, capUsd: 0, spendKnown: false,
            capKnown: false, routeProof: .unverified, attentionNote: nil, plan: [], activity: [],
            candidates: [], findings: [], diff: [])
        run.outputReadyState = readiness
        run.primaryOutputPath = primaryOutput
        run.artifactPaths = []
        // The stamp an addressed detail of THIS connection and thread open writes.
        run.addressedDetail = AddressedDetailStamp(
            connection: model.remoteClients[location]!.connectionIdentity,
            threadGeneration: model.threadLoadGeneration, phase: .succeeded)
        return run
    }

    private func bodyRequests() -> [String] {
        TurnChangesStubURLProtocol.paths(host).filter { $0.hasSuffix("/artifacts/final/patch.diff") }
    }

    @Test func fullReadAfterAddressedDetailReportsRetentionNotMissingPatch() async {
        let model = model()
        let location = model.selectedExecutionLocation
        model.remoteTasks[location] = [row(model, readiness: "diagnostic", primaryOutput: "tombstone.yaml")]

        let outcome = await model.readFullRunChanges(runID, locationID: location,
            useHydratedMetadata: true)

        guard case .notRenderable(let message) = outcome else {
            Issue.record("expected a permanent retention reason, got \(outcome)")
            return
        }
        #expect(message == RunChangesRead<[DiffFile]>.artifactsRetainedOutMessage)
        #expect(message.contains("final/patch.diff"))
        #expect(message.contains("retention"))
        // The fact was the row's: the patch body was never requested.
        #expect(bodyRequests().isEmpty)
    }

    @Test func anOrdinaryDiagnosticOutputIsStillNoPatch() async {
        let model = model()
        let location = model.selectedExecutionLocation
        // Same readiness, another produced path: a retained answer is not
        // retention. An empty summary is not retention either.
        model.remoteTasks[location] = [row(model, readiness: "diagnostic", primaryOutput: "final/retained-output.md")]

        let outcome = await model.readFullRunChanges(runID, locationID: location,
            useHydratedMetadata: true)

        #expect(outcome == .noPatch)
        #expect(bodyRequests().isEmpty)
    }

    @Test func anEmptyRowWithoutTheTombstoneStaysNoPatch() async {
        let model = model()
        let location = model.selectedExecutionLocation
        model.remoteTasks[location] = [row(model, readiness: nil, primaryOutput: nil)]

        let outcome = await model.readFullRunChanges(runID, locationID: location,
            useHydratedMetadata: true)

        #expect(outcome == .noPatch)
        #expect(bodyRequests().isEmpty)
    }

    /// The row's typed pair is the producer's shape, and nothing weaker.
    @Test func onlyTheDiagnosticWithTheReservedPathIsRetention() {
        let model = model()
        let location = model.selectedExecutionLocation

        let pruned = row(model, readiness: "diagnostic", primaryOutput: "tombstone.yaml")
        #expect(RunChangesFacts(pruned).recordsRetentionTombstone)

        #expect(RunChangesFacts(row(model, readiness: "ready",
            primaryOutput: "tombstone.yaml")).recordsRetentionTombstone == false)
        #expect(RunChangesFacts(row(model, readiness: "diagnostic",
            primaryOutput: nil)).recordsRetentionTombstone == false)
        #expect(RunChangesFacts(row(model, readiness: "diagnostic",
            primaryOutput: "final/patch.diff")).recordsRetentionTombstone == false)
        _ = location
    }
}
