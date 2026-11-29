import ClaudexorKit
import Foundation
import Testing
@testable import ClaudexorApp

@MainActor @Suite struct DemandRunDetailTests {
    typealias Wire = TurnChangesStubURLProtocol
    private let id = "mock-run-0"
    private var detailPath: String { "/v2/runs/\(id)" }
    private var patchPath: String { detailPath + "/artifacts/final/patch.diff" }
    private var answerPath: String { detailPath + "/artifacts/final/answer.md" }

    private func setup(remote: Bool) throws -> (String, ExecutionLocationID, AppModel, GatewayClient) {
        let host = "demand-\(UUID().uuidString.lowercased()).invalid"
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Wire.self]
        let gateway = GatewayClient(baseURL: URL(string: "http://\(host)")!, token: "fixture",
            session: URLSession(configuration: config))
        let model = AppModel(client: remote ? nil : gateway,
            requestNotificationAuthorization: false, loadPersistedState: false)
        let location = remote ? ExecutionLocationID.remote(UUID()) : .local
        let bytes = Data(Self.detailJSON(id: id).utf8)
        var row = AppModel.liveTask(from: try JSONDecoder().decode(RunDetail.self, from: bytes).summary)
        row.artifactPaths = ["final/patch.diff"]
        if remote {
            model.remoteClients[location] = gateway
            model.selectedExecutionLocation = location
            model.remoteTasks[location] = [row]
        } else {
            model.liveTasks = [row]
        }
        return (host, location, model, gateway)
    }

    private static func detailJSON(id: String, primary: String = "null", ready: String = "ready") -> String {
        #"{"summary":{"runId":"\#(id)","state":"succeeded","mode":"agent","outputReadyState":"\#(ready)"},"artifacts":[{"path":"final/patch.diff","kind":"file","bytes":180}],"primaryOutput":\#(primary),"lastSeq":2}"#
    }

    @Test(arguments: [false, true])
    func detailKeepsPatchLoadedWhileAnswerReadWasSuspended(remote: Bool) async throws {
        let (host, location, model, gateway) = try setup(remote: remote)
        Wire.route(host, detailPath, body: Self.detailJSON(id: id))
        Wire.route(host, answerPath, body: "Answer from this run only")
        Wire.route(host, patchPath, body: TurnChangesPreviewTests.iconsA)
        Wire.hold(host, path: answerPath)
        defer { Wire.release(host); Wire.reset(host) }

        let hydration = Task { await model.loadRunDetail(id, locationID: location) }
        for _ in 0..<200 {
            if Wire.paths(host).contains(answerPath) { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        // Holding the fallback, not the first GET, ensures hydration already
        // built its row. Let the separate full Changes reader write that row.
        guard Wire.paths(host) == [detailPath, answerPath] else {
            hydration.cancel()
            Issue.record("expected detail to suspend at its answer fallback")
            return
        }
        guard case .loaded = await model.loadRunDiff(id, locationID: location) else {
            Issue.record("the full Changes read must store a patch during the suspension")
            return
        }
        let current = try #require(model.task(id, at: location))
        #expect(current.diff.map(\.path) == ["icons/README.md"])
        #expect(current.diffConnectionIdentity == gateway.connectionIdentity)

        Wire.release(host)
        #expect(await hydration.value)
        let after = try #require(model.task(id, at: location))
        #expect(after.answerText == "Answer from this run only")
        #expect(after.diff == current.diff)
        #expect(after.diffConnectionIdentity == current.diffConnectionIdentity)
        #expect(Wire.paths(host) == [detailPath, answerPath, patchPath])
        #expect(Wire.requestQueries(host) == ["includeEarlierAssistantOutput=true&patchReferenceOnly=true", nil, nil])
    }

    @Test(arguments: [false, true])
    func patchDetailPreservesConfirmedAnswerInFeedButNeverPromotesPatchText(remote: Bool) async throws {
        let (host, location, model, gateway) = try setup(remote: remote)
        defer { Wire.reset(host) }
        let source = try HistoryTestSource(count: 1)
        let history = try source.store(location: location, loaded: true)
        model.selectedThreadId = source.detail.thread.id
        model.selectedHistory = history
        let feedRow = try #require(history.rows.first)
        #expect(feedRow.runId == id)
        Wire.route(host, detailPath, body: Self.detailJSON(id: id, primary:
            #"{"kind":"answer","path":"final/answer.md","text":"A confirmed answer","truncated":false}"#))
        #expect(await model.loadRunDetail(id, locationID: location))
        #expect(history.renderedRun(for: feedRow, live: nil)?.answerText == "A confirmed answer")

        // First check modern metadata only, then an older response that ignored
        // the flag and has inline patch bytes even in the diagnostic channel.
        for (text, readiness) in [("null", "ready"), (#""INLINE PATCH MUST NOT BE SHOWN""#, "diagnostic")] {
            let primary = #"{"kind":"patch","path":"final/patch.diff","text":\#(text),"truncated":true}"#
            Wire.route(host, detailPath, body: Self.detailJSON(id: id, primary: primary, ready: readiness))
            #expect(await model.loadRunDetail(id, locationID: location))
            let row = try #require(history.renderedRun(for: feedRow, live: nil))
            #expect(row.answerText == "A confirmed answer")
            #expect(row.primaryOutputPath == "final/answer.md")
            #expect(!row.primaryOutputTruncated)
            #expect(row.diagnosticText?.contains("INLINE PATCH MUST NOT BE SHOWN") != true)
        }
        #expect(Wire.paths(host) == Array(repeating: detailPath, count: 3))
        #expect(Wire.requestQueries(host) == Array(repeating: "includeEarlierAssistantOutput=true&patchReferenceOnly=true", count: 3))
        // An existing general SDK caller still uses the original plain wire;
        // the Changes metadata reader asks for the reference independently.
        _ = try await gateway.runDetail(runId: id)
        _ = try await gateway.runChangesDetail(runId: id)
        #expect(Wire.requestQueries(host).suffix(2).elementsEqual([nil, "patchReferenceOnly=true"]))
    }
}
