import Foundation
import Testing
@testable import ClaudexorKit

/// A reference-only run-detail read stays out of URLCache: an older engine may
/// answer it with inline patch text and no cache hints, which Foundation would
/// otherwise store. Every other combination keeps the ordinary request.
/// Own stub protocol and a serialized suite (the stub handler is a static).
@Suite(.serialized)
struct RunDetailCacheBypassTests {
    @Test func onlyReferenceOnlyReadsSkipAndForbidTheCache() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RunDetailCacheStubURLProtocol.self]
        let client = GatewayClient(
            baseURL: URL(string: "http://127.0.0.1:1234")!, token: "t",
            session: URLSession(configuration: config))
        RunDetailCacheStubURLProtocol.reset()
        for (earlier, reference) in [(false, false), (true, false), (false, true), (true, true)] {
            _ = try await client.runDetailData(
                runId: "run-1", includeEarlierAssistantOutput: earlier, patchReferenceOnly: reference)
        }
        let seen = RunDetailCacheStubURLProtocol.seen
        #expect(seen.map(\.query) == [nil, "includeEarlierAssistantOutput=true", "patchReferenceOnly=true",
                                      "includeEarlierAssistantOutput=true&patchReferenceOnly=true"])
        #expect(seen.map(\.policy) == [.useProtocolCachePolicy, .useProtocolCachePolicy,
                                       .reloadIgnoringLocalCacheData, .reloadIgnoringLocalCacheData])
        #expect(seen.map(\.cacheControl) == [nil, nil, "no-store", "no-store"])
        #expect(seen.allSatisfy { $0.authorization == "Bearer t" })
    }

    @Test func explicitPatchReadOptOutLeavesOrdinaryArtifactRequestsUnchanged() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RunDetailCacheStubURLProtocol.self]
        let client = GatewayClient(
            baseURL: URL(string: "http://127.0.0.1:1234")!, token: "t",
            session: URLSession(configuration: config))
        RunDetailCacheStubURLProtocol.reset()
        let path = "final/patch.diff"
        #expect(try await client.uncachedArtifactText(runId: "run-1", path: path) == "{}")
        #expect(try await client.artifactText(runId: "run-1", path: path) == "{}")
        #expect(try await client.artifactData(runId: "run-1", path: path) == Data("{}".utf8))
        let seen = RunDetailCacheStubURLProtocol.seen
        #expect(seen.map(\.path) == Array(repeating: "/v2/runs/run-1/artifacts/final/patch.diff", count: 3))
        #expect(seen.allSatisfy { $0.query == nil && $0.method == "GET" && $0.authorization == "Bearer t" })
        #expect(seen.map(\.policy) == [.reloadIgnoringLocalCacheData, .useProtocolCachePolicy, .useProtocolCachePolicy])
        #expect(seen.map(\.cacheControl) == ["no-store", nil, nil])
    }
}

private final class RunDetailCacheStubURLProtocol: URLProtocol {
    struct Seen {
        let path, method, query: String?
        let policy: URLRequest.CachePolicy
        let cacheControl, authorization: String?
    }
    private static let lock = NSLock()
    nonisolated(unsafe) private static var recorded: [Seen] = []
    static var seen: [Seen] { lock.withLock { recorded } }
    static func reset() { lock.withLock { recorded = [] } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lock.withLock {
            Self.recorded.append(Seen(
                path: request.url?.path, method: request.httpMethod, query: request.url?.query, policy: request.cachePolicy,
                cacheControl: request.value(forHTTPHeaderField: "Cache-Control"),
                authorization: request.value(forHTTPHeaderField: "Authorization")))
        }
        let response = HTTPURLResponse(
            url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
