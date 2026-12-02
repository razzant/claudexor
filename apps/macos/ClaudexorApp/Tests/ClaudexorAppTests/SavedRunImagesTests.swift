import AppKit
import ClaudexorKit
import Foundation
import SwiftUI
import Testing
@testable import ClaudexorApp

@MainActor @Suite(.serialized) struct SavedRunImagesTests {
    private let runID = "same-run"
    private let shot = "shots/retained.png"
    private var artifacts: String { "/v2/runs/\(runID)/artifacts" }
    private var produced: String { "/v2/runs/\(runID)/produced" }
    private var screenshot: String { artifacts + "/" + shot }
    private var projectShot: String { artifacts + "/artifacts/project.png" }

    @Test func selectedColdLocalAndSSHArtifactsReadTheSamePathFromTheirOwnRunTrees() async throws {
        let local = "saved-local.invalid", ssh = "saved-ssh.invalid"
        let remote = ExecutionLocationID.remote(UUID())
        let model = AppModel(client: gateway(local), requestNotificationAuthorization: false,
            loadPersistedState: false)
        model.remoteClients[remote] = gateway(ssh)
        // Cold summaries have phase but no artifact paths or read diff.
        model.liveTasks = [run()]
        model.remoteTasks[remote] = [run()]
        model.inspectorPresented = true
        defer { GalleryImageWire.clear(local); GalleryImageWire.clear(ssh) }

        let red = try #require(Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg=="))
        let blue = try #require(Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAD0lEQVR4nGNgYPgPRmAKABf2A/1+6zfzAAAAAElFTkSuQmCC"))
        #expect(red != blue)

        // A singleton thread is not an explicit run selection.
        GalleryImageWire.install(local, replies: [produced: .json(#"{"artifacts":[]}"#)])
        try await mounted(model, at: .local, selectedRun: nil) { host in
            try await settle(host, local, until: { GalleryImageWire.paths(local) == [produced] })
            #expect(SavedRunImagesSource.selected(nil, runIDs: [runID], at: .local, in: model) == nil)
        }

        model.route = .task(runID)
        for (location, hostName, bytes) in [(.local, local, red), (remote, ssh, blue)] {
            model.selectedExecutionLocation = location
            #expect(model.task(runID, at: location)?.artifactPaths.isEmpty == true)
            #expect(model.task(runID, at: location)?.diff.isEmpty == true)
            let replies: [String: GalleryImageWire.Reply] = [
                produced: .json(#"{"artifacts":[]}"#),
                artifacts: .json(listing()),
                screenshot: .init(status: 200, data: bytes, contentType: "image/png"),
                projectShot: .init(status: 200, data: bytes, contentType: "image/png"),
            ]
            GalleryImageWire.install(hostName, replies: replies)
            try await mounted(model, at: location, selectedRun: runID) { host in
                try await settle(host, hostName, until: { GalleryImageWire.paths(hostName).count >= 4 })
                #expect(GalleryImageWire.paths(hostName).sorted() == [produced, artifacts, screenshot, projectShot].sorted())
            }

            GalleryImageWire.install(hostName, replies: replies)
            let source = try #require(SavedRunImagesSource.selected(
                runID, runIDs: [runID], at: location, in: model))
            let images = try #require(await source.list(in: model)?.value)
            // `artifacts/` winner copies are saved files of this run (not excluded).
            #expect(images.map(\.path) == [shot, "artifacts/project.png"])
            let image = try #require(images.first)
            let received = try await source.bytes(for: image, in: model)
            #expect(received == bytes)
            #expect(ScopedInlineImage.boundedPreview(data: received, cacheKey: hostName) != nil)
            #expect(GalleryImageWire.paths(hostName) == [artifacts, screenshot])
        }
    }

    @Test func aListFailureDiffersFromEmptyAndAReplacedGatewayRetiresTheOldSource() async throws {
        let previous = "saved-before.invalid", next = "saved-after.invalid"
        let model = AppModel(client: nil, requestNotificationAuthorization: false, loadPersistedState: false)
        let remote = ExecutionLocationID.remote(UUID())
        model.selectedExecutionLocation = remote
        model.remoteClients[remote] = gateway(previous)
        model.remoteTasks[remote] = [run(phase: .running)]
        model.inspectorPresented = true
        model.route = .task(runID)
        #expect(SavedRunImagesSource.selected(runID, runIDs: [runID], at: remote, in: model) == nil)
        model.remoteTasks[remote] = [run()]
        let old = try #require(SavedRunImagesSource.selected(runID, runIDs: [runID], at: remote, in: model))
        defer { GalleryImageWire.clear(previous); GalleryImageWire.clear(next) }
        GalleryImageWire.install(previous, replies: [artifacts: .json("{}", status: 500)])
        guard case .failed? = await old.list(in: model) else {
            Issue.record("An HTTP 500 must remain a listing failure"); return
        }
        GalleryImageWire.install(previous, replies: [artifacts: .json(listing())])
        let listed = try #require(await old.list(in: model)?.value?.first)
        #expect(listed.path == shot)

        model.remoteClients[remote] = gateway(next)
        GalleryImageWire.install(next, replies: [artifacts: .json(#"{"artifacts":[]}"#)])
        #expect(await old.list(in: model) == nil)
        do {
            _ = try await old.bytes(for: listed, in: model)
            Issue.record("The retired image source must not read the replacement gateway")
        } catch is CancellationError {}
        let new = try #require(SavedRunImagesSource.selected(runID, runIDs: [runID], at: remote, in: model))
        #expect(new.identity != old.identity)
        #expect(await new.list(in: model) == .empty)
        #expect(GalleryImageWire.paths(previous) == [artifacts])
        #expect(GalleryImageWire.paths(next) == [artifacts])
    }

    /// The runDir snapshot plane and the live produced plane are DIFFERENT bytes
    /// for the same relative path; both stay readable and are never collapsed into
    /// one. `artifacts/chart.png` is a winner copy in runDir AND a live project file.
    @Test func savedRunDirAndLiveProducedKeepDistinctBytesForTheSamePath() async throws {
        let host = "saved-live.invalid"
        let model = AppModel(client: gateway(host), requestNotificationAuthorization: false,
            loadPersistedState: false)
        model.liveTasks = [run()]
        model.inspectorPresented = true
        model.route = .task(runID)
        model.selectedExecutionLocation = .local
        defer { GalleryImageWire.clear(host) }
        let path = "artifacts/chart.png"
        let savedBytes = Data("SAVED-RUNDIR".utf8)
        let liveBytes = Data("LIVE-PRODUCED".utf8)
        GalleryImageWire.install(host, replies: [
            artifacts: .json(#"{"artifacts":[{"path":"artifacts/chart.png","kind":"file","mime":"image/png","bytes":12}]}"#),
            artifacts + "/" + path: .init(status: 200, data: savedBytes, contentType: "image/png"),
            produced + "/" + path: .init(status: 200, data: liveBytes, contentType: "image/png"),
        ])
        let source = try #require(SavedRunImagesSource.selected(runID, runIDs: [runID], at: .local, in: model))
        let images = try #require(await source.list(in: model)?.value)
        #expect(images.map(\.path) == [path])
        let saved = try await source.bytes(for: images[0], in: model)
        let live = try #require(await model.producedBytes(runId: runID, path: path, locationID: .local))
        #expect(saved == savedBytes)
        #expect(live == liveBytes)
        #expect(saved != live, "the two planes must not be de-duplicated into one byte source")
    }

    /// A typed retention 410 is a permanent absence (no Retry); a transient 500 and
    /// a non-retention 410 stay retryable transport failures.
    @Test func aRetention410IsPermanentButATransient500StaysRetryable() async throws {
        let host = "saved-retention.invalid"
        let model = AppModel(client: gateway(host), requestNotificationAuthorization: false,
            loadPersistedState: false)
        model.liveTasks = [run()]
        model.inspectorPresented = true
        model.route = .task(runID)
        model.selectedExecutionLocation = .local
        defer { GalleryImageWire.clear(host) }
        let source = try #require(SavedRunImagesSource.selected(runID, runIDs: [runID], at: .local, in: model))

        GalleryImageWire.install(host, replies: [artifacts: .json("{}", status: 500)])
        guard case .failed(let transient)? = await source.list(in: model) else {
            Issue.record("An HTTP 500 must remain a listing failure"); return
        }
        guard case .transport = transient else {
            Issue.record("A transient 500 must stay a retryable transport failure"); return
        }

        let retention = #"{"code":"run_expired_by_retention","context":{"deleted_at":"2026-07-29T00:00:00.000Z"}}"#
        GalleryImageWire.install(host, replies: [artifacts: .json(retention, status: 410)])
        guard case .failed(let permanent)? = await source.list(in: model) else {
            Issue.record("A retention 410 must fail the listing"); return
        }
        guard case .notRenderable(let message) = permanent else {
            Issue.record("A retention 410 must be a permanent not-renderable absence"); return
        }
        #expect(message.contains("retention"))

        GalleryImageWire.install(host, replies: [artifacts: .json("{}", status: 410)])
        guard case .failed(let generic)? = await source.list(in: model) else {
            Issue.record("A generic 410 must fail the listing"); return
        }
        guard case .transport = generic else {
            Issue.record("A non-retention 410 must stay a retryable transport failure"); return
        }
    }

    private func listing() -> String {
        #"""
        {"artifacts":[
          {"path":"shots/retained.png","kind":"file","mime":"image/png","bytes":73},
          {"path":"final/patch.diff","kind":"file","mime":"text/plain"},
          {"path":"shots/directory.PNG","kind":"directory"},
          {"path":"artifacts/project.png","kind":"file","mime":"image/png"},
          {"path":"context/input.png","kind":"file","mime":"image/png"},
          {"path":"attempts/a1/produced/work.png","kind":"file","mime":"image/png"},
          {"path":"reviews/a1/evidence/shot.png","kind":"file","mime":"image/png"},
          {"path":"shots/../outside.png","kind":"file","mime":"image/png"},
          {"path":"/absolute.png","kind":"file","mime":"image/png"},
          {"path":"shots/markup.svg","kind":"file","mime":"image/svg+xml"}
        ]}
        """#
    }

    private func run(phase: RunPhase = .succeeded) -> TaskRun {
        TaskRun(id: runID, title: "Fixture", prompt: "", mode: .agent, phase: phase, project: "p",
            harnesses: [], n: 1, createdAt: Date(timeIntervalSince1970: 0),
            updatedAt: Date(timeIntervalSince1970: 0), spendUsd: 0, capUsd: 0, spendKnown: false,
            capKnown: false, routeProof: .unverified, attentionNote: nil, plan: [], activity: [],
            candidates: [], findings: [], diff: [])
    }

    private func gateway(_ host: String) -> GatewayClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [GalleryImageWire.self]
        return GatewayClient(baseURL: URL(string: "http://\(host)")!, token: "fixture",
            session: URLSession(configuration: config))
    }

    private func mounted(_ model: AppModel, at location: ExecutionLocationID, selectedRun: String?,
        check: (NSView) async throws -> Void) async throws {
        _ = NSApplication.shared
        let view = ArtifactGalleryView(locationID: location, runIds: [runID], produced: true,
            savedImagesRunID: selectedRun).environment(model)
        let host = NSHostingView(rootView: view)
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 590, height: 410),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        host.frame = window.frame
        defer { window.close() }
        try await check(host)
    }

    private func settle(_ host: NSView, _ hostName: String, until predicate: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        repeat {
            host.layoutSubtreeIfNeeded()
            host.displayIfNeeded()
            if predicate() { return }
            try await Task.sleep(for: .milliseconds(30))
        } while ContinuousClock.now < deadline
        Issue.record("Gallery requests: \(GalleryImageWire.paths(hostName))")
        try #require(predicate())
    }
}

/// Host-separated binary fixture; all requests end here, including unexpected paths.
private final class GalleryImageWire: URLProtocol {
    struct Reply {
        let status: Int
        let data: Data
        let contentType: String

        static func json(_ text: String, status: Int = 200) -> Self {
            Self(status: status, data: Data(text.utf8), contentType: "application/json")
        }
    }

    private static let lock = NSLock()
    nonisolated(unsafe) private static var routes: [String: [String: Reply]] = [:]
    nonisolated(unsafe) private static var seen: [String: [String]] = [:]

    static func install(_ host: String, replies: [String: Reply]) {
        lock.withLock { routes[host] = replies; seen[host] = [] }
    }
    static func clear(_ host: String) {
        lock.withLock { routes[host] = nil; seen[host] = nil }
    }
    static func paths(_ host: String) -> [String] { lock.withLock { seen[host] ?? [] } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let host = url.host else { return }
        let reply = Self.lock.withLock {
            Self.seen[host, default: []].append(url.path)
            return Self.routes[host]?[url.path] ?? .json("{}", status: 500)
        }
        let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": reply.contentType])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: reply.data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
