import ClaudexorKit
import Foundation
import Testing
@testable import ClaudexorApp

/// Call the same activation closure passed to SwiftUI's Button, not the
/// staging helper. The existing offscreen mount test separately covers the real
/// gallery's no-prefetch journey; this isn't an AppKit/AX click.
@MainActor @Suite(.serialized) struct EvidenceRowActivationTests {
    @Test func patchRowsPresentAndReadTheirOwnBytesOnlyWhenActivated() async throws {
        let host = "evidence-open-action.invalid"
        let wire = TurnChangesStubURLProtocol.self
        let run = "evidence-action"
        let parent = "/v2/runs/\(run)/artifacts/"
        let canonical = "final/patch.diff"
        let reviewer = "reviews/a1-reviewers/evidence/DIFF.patch"
        let neighbour = "reviews/a1-reviewers/evidence/SUMMARY.md"
        let canonicalText = "diff --git a/a b/a\n+main\n"
        let reviewerText = "diff --git a/a b/a\n+reviewer copy\n"
        let neighbourText = "# Ordinary summary\n"

        wire.reset(host)
        wire.route(host, parent + canonical, body: canonicalText)
        wire.route(host, parent + reviewer, body: reviewerText)
        wire.route(host, parent + neighbour, body: neighbourText)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [TurnChangesStubURLProtocol.self]
        let client = GatewayClient(baseURL: URL(string: "http://\(host)")!, token: "fixture",
            session: URLSession(configuration: config))
        let model = AppModel(client: client, requestNotificationAuthorization: false, loadPersistedState: false)
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("claudexor-evidence-action-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root); wire.reset(host) }
        let handoff = ExternalArtifactHandoff(root: root)

        func request(_ path: String, mime: String = "text/plain") -> ArtifactRowPreview.Request {
            .init(locationID: .local, runID: run, path: path, mime: mime, produced: false)
        }
        let mainRow = ArtifactRowPreview(), reviewerRow = ArtifactRowPreview(), summaryRow = ArtifactRowPreview()
        await mainRow.prefetch(request(canonical), in: model, handoff: handoff)
        await reviewerRow.prefetch(request(reviewer), in: model, handoff: handoff)
        #expect(wire.paths(host).isEmpty)
        #expect(mainRow.slot.state == .idle && reviewerRow.slot.state == .idle)
        #expect(!mainRow.isPresented && !reviewerRow.isPresented)

        let summary = request(neighbour, mime: "text/markdown")
        await summaryRow.prefetch(summary, in: model, handoff: handoff)
        try checkStaged(summaryRow, equals: neighbourText)
        #expect(!summaryRow.isPresented)
        #expect(wire.paths(host) == [parent + neighbour])

        let openMain = mainRow.buttonAction(for: request(canonical), in: model, handoff: handoff)
        let openReviewer = reviewerRow.buttonAction(for: request(reviewer), in: model, handoff: handoff)
        #expect(wire.paths(host) == [parent + neighbour]) // manufacturing the callbacks is passive
        openMain()
        #expect(mainRow.isPresented && !reviewerRow.isPresented)
        try await checkOpened(mainRow, equals: canonicalText)
        #expect(wire.paths(host) == [parent + neighbour, parent + canonical])

        mainRow.isPresented = false
        openReviewer()
        #expect(reviewerRow.isPresented && !mainRow.isPresented)
        try await checkOpened(reviewerRow, equals: reviewerText)
        #expect(wire.paths(host) == [parent + neighbour, parent + canonical, parent + reviewer])

        summaryRow.buttonAction(for: summary, in: model, handoff: handoff)()
        #expect(summaryRow.isPresented)
        await Task.yield()
        try checkStaged(summaryRow, equals: neighbourText)
        #expect(wire.paths(host) == [parent + neighbour, parent + canonical, parent + reviewer])
    }

    private func checkOpened(_ row: ArtifactRowPreview, equals text: String) async throws {
        let deadline = ContinuousClock.now + .seconds(3)
        while !row.slot.state.isTerminal && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        try checkStaged(row, equals: text)
    }

    private func checkStaged(_ row: ArtifactRowPreview, equals text: String) throws {
        let request = try #require(row.slot.state.value)
        #expect(request.source?.text == text)
        #expect(request.source?.bytes == Data(text.utf8))
        #expect(try Data(contentsOf: request.url) == Data(text.utf8))
    }
}

@MainActor @Suite struct HistoryEvidenceNoticeTests {
    @Test func patchPrimaryCannotBeOpenedAsASavedAnswer() throws {
        #expect(!HistoryEvidenceNotice.offersSavedAnswer(try output("patch", nil, truncated: false)))
        #expect(!HistoryEvidenceNotice.offersSavedAnswer(try output("patch", "diff", truncated: true)))
    }

    @Test func retainedTextStillHasALinkWhenItsPreviewIsIncomplete() throws {
        #expect(HistoryEvidenceNotice.offersSavedAnswer(try output("answer", nil, truncated: false)))
        #expect(HistoryEvidenceNotice.offersSavedAnswer(try output("answer", "answer", truncated: true)))
        #expect(HistoryEvidenceNotice.offersSavedAnswer(try output("report", nil, truncated: false)))
        #expect(!HistoryEvidenceNotice.offersSavedAnswer(try output("answer", "answer", truncated: false)))
    }

    private func output(_ kind: String, _ text: String?, truncated: Bool) throws -> ThreadHistoryOutput {
        var json: [String: Any] = ["kind": kind, "path": "final/\(kind).out",
            "truncated": truncated, "textBytes": text?.utf8.count ?? 0]
        json["text"] = text
        return try JSONDecoder().decode(ThreadHistoryOutput.self, from: JSONSerialization.data(withJSONObject: json))
    }
}
