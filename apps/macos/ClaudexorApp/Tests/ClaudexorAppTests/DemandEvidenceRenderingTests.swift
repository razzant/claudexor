import AppKit
import ClaudexorKit
import Foundation
import SwiftUI
import Testing
@testable import ClaudexorApp

/// The fixture lists the patch, then an ordinary text row, then a reviewer
/// packet's sealed `DIFF.patch` copy before its neighbouring summary. Wait for
/// both ordinary preview GETs to prove the gallery reached the whole document
/// list, then check that neither patch body was read. This does not independently identify
/// the patch row in the lazy stack or activate its button. The AX lookup in
/// the unshown host did not find that button; the explicit Evidence action
/// still needs a native check, distinct from the Changes model tests.
@MainActor @Suite(.serialized) struct DemandEvidenceRenderingTests {
    @Test func mountedEvidenceDefersPatchAndCopyReadsWhileOrdinaryTextPreviews() async throws {
        let wire = TurnChangesStubURLProtocol.self
        let id = "run-demand-evidence"
        let hostName = "demand-evidence.invalid"
        let listing = "/v2/runs/\(id)/artifacts"
        let patch = listing + "/final/patch.diff"
        let note = listing + "/final/ordinary.txt"
        let copy = listing + "/reviews/a1-reviewers/evidence/DIFF.patch"
        let neighbour = listing + "/reviews/a1-reviewers/evidence/SUMMARY.md"
        wire.reset(hostName)
        wire.route(hostName, listing, body: #"{"artifacts":[{"kind":"file","path":"final/patch.diff","mime":"text/plain","bytes":180},{"kind":"file","path":"final/ordinary.txt","mime":"text/plain","bytes":12},{"kind":"file","path":"reviews/a1-reviewers/evidence/DIFF.patch","mime":"text/plain","bytes":180},{"kind":"file","path":"reviews/a1-reviewers/evidence/SUMMARY.md","mime":"text/markdown","bytes":14}]}"#)
        // Safe deliberate failure: the ordinary row still issues its preview
        // GET without staging any temp file or writing to the real handoff root.
        wire.route(hostName, note, status: 503, body: #"{"error":"fixture"}"#)
        wire.route(hostName, neighbour, status: 503, body: #"{"error":"fixture"}"#)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [TurnChangesStubURLProtocol.self]
        let client = GatewayClient(baseURL: URL(string: "http://\(hostName)")!, token: "fixture",
            session: URLSession(configuration: config))
        let model = AppModel(client: client, requestNotificationAuthorization: false, loadPersistedState: false)
        _ = NSApplication.shared
        let host = NSHostingView(rootView: ArtifactGalleryView(runId: id).environment(model))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 590, height: 410),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        host.frame = window.frame
        defer { window.close(); wire.reset(hostName) }

        try await settle(host, hostName, "note and neighbour fetched") {
            wire.paths(hostName).contains(note) && wire.paths(hostName).contains(neighbour)
        }
        // One extra observation window covers queued @MainActor loadPreview work.
        try await Task.sleep(for: .milliseconds(120))
        // No AppModel task exists for this run, so `produced` is false and the
        // patch row's gate (ArtifactRow.prefetchesText) must keep the patch
        // passive; green here does not generalize to produced runs, whose own
        // artifacts may prefetch a text preview.
        #expect(wire.paths(hostName).contains(listing))
        #expect(wire.paths(hostName).filter { $0 == note }.count == 1)
        #expect(wire.paths(hostName).filter { $0 == neighbour }.count == 1)
        #expect(!wire.paths(hostName).contains(patch))
        #expect(!wire.paths(hostName).contains(copy))
    }

    /// Each wait names its phase, so a red names the exact missing fact
    /// (which `.task` ran, which fetch happened) instead of one line.
    private func settle(_ host: NSView, _ hostName: String, _ phase: String,
        sourceLocation: SourceLocation = #_sourceLocation, until predicate: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        repeat {
            host.layoutSubtreeIfNeeded()
            host.displayIfNeeded()
            if predicate() { return }
            try await Task.sleep(for: .milliseconds(30))
        } while ContinuousClock.now < deadline
        Issue.record("settle \(phase) timed out; fetched=\(TurnChangesStubURLProtocol.paths(hostName))",
            sourceLocation: sourceLocation)
        try #require(predicate())
    }
}
