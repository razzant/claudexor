import ClaudexorKit
import Foundation
import Testing
@testable import ClaudexorApp

@MainActor
struct AttachmentReadWarningTests {
    @Test func usesOnlyTypedAGYStatusAndPositiveIntegralNumber() throws {
        let path = "/engine/private/offer.mp4"
        let count = AttachmentReadWarning.count(in: Self.event(count: .number(2)))
        let warning = try #require(AttachmentReadWarning.message(count: count))
        #expect(warning == "No read output was observed for 2 files offered to Antigravity in an attempt. Its answer may omit those files.")
        #expect(!warning.contains(path))
        let invalidCounts: [JSONValue?] = [nil, .null, .bool(true), .string("2"), .number(0), .number(-1), .number(1.5), .number(1e100)]
        for value in invalidCounts {
            #expect(AttachmentReadWarning.count(in: Self.event(count: value)) == nil)
        }
        #expect(AttachmentReadWarning.message(count: nil) == nil)
        #expect(AttachmentReadWarning.count(in: Self.event(count: .number(2), code: "other")) == nil)
        #expect(AttachmentReadWarning.count(in: Self.event(count: .number(2), harness: "codex")) == nil)
        #expect(AttachmentReadWarning.count(in: Self.event(count: .number(2), subtype: "message")) == nil)
    }

    @Test func liveWarningSurvivesSnapshotFenceAndTerminalFoldWithoutSummingReplays() {
        let model = AppModel(client: nil, requestNotificationAuthorization: false, loadPersistedState: false)
        let runID = "run-a"
        model.liveTasks = [Self.task(runID)]
        model.snapshotReplayFences[runID] = 10
        model.apply(Self.event(count: .number(2)), to: runID)
        model.apply(Self.event(count: .number(2)), to: runID)
        model.apply(Self.event(count: .number(0)), to: runID)
        #expect(model.attachmentReadWarningCount(runID, at: .local) == 2)

        model.foldLiveBox(runID)
        #expect(model.liveBox(runID) == nil)
        #expect(model.attachmentReadWarningCount(runID, at: .local) == 2)
        #expect(model.attachmentReadWarningCount("other-run", at: .local) == nil)
    }

    @Test func remoteWarningDoesNotAnswerForTheSameIDOnAnotherHost() {
        let model = AppModel(client: nil, requestNotificationAuthorization: false, loadPersistedState: false)
        let runID = "run-a"
        let remote = ExecutionLocationID.remote(UUID())
        let other = ExecutionLocationID.remote(UUID())
        model.liveTasks = [Self.task(runID)]
        model.remoteTasks[remote] = [Self.task(runID)]
        model.remoteTasks[other] = [Self.task(runID)]
        model.applyRemoteHistoryCardEvent(Self.event(count: .number(1)), runID: runID, at: remote)
        #expect(model.attachmentReadWarningCount(runID, at: remote) == 1)
        #expect(model.attachmentReadWarningCount(runID, at: other) == nil)
        #expect(model.attachmentReadWarningCount(runID, at: .local) == nil)
    }

    @Test func onlyAntigravityPathTransportIsDescribedAsAnOffer() {
        let mime = "video/mp4"
        let path = HarnessAttachmentInput(kind: "file", mimeTypes: [mime], maxBytes: 90, maxCount: 1, transport: "file_path")
        var native = path
        native.transport = "base64_inline"
        let file = ComposerAttachmentDescriptor(id: "id", kind: "file", mime: mime, name: "sample.mp4", sizeBytes: 30)
        let lanes = [ComposerAttachmentLane(id: "agy", inputs: [path]),
                     .init(id: "openrouter", inputs: [native]), .init(id: "other", inputs: [path])]
        #expect(ComposerAttachmentDisclosure.preview([file], lanes: lanes, admittedIDs: ["agy", "openrouter", "other"])
                == "Attachment routes: agy: offered through the read_file tool; openrouter: inline attachment; other: file reference. The engine resolves the actual recipient when you send.")
        #expect(ComposerAttachmentDisclosure.preview([file], lanes: lanes, admittedIDs: ["openrouter"])
                == "Attachment routes: openrouter: inline attachment. The engine resolves the actual recipient when you send.")
    }

    private static func event(count: JSONValue?, code: String = "agy_attachment_read_observation",
                              harness: String = "agy", subtype: String = "status") -> BusEnvelope {
        var detail: [String: JSONValue] = ["code": .string(code),
            "attachments": .array([.object(["path": .string("/engine/private/offer.mp4")])])]
        detail["unconfirmed_read_count"] = count
        return BusEnvelope(seq: 8, kind: "harness.event", event: .object([
            "type": .string("harness.event"),
            "payload": .object([
                "type": .string(subtype), "harness_id": .string(harness),
                "text": .string("Warning: /engine/private/offer.mp4"), "payload": .object(detail)
            ])
        ]))
    }

    private static func task(_ id: String) -> TaskRun {
        TaskRun(id: id, title: "Run", prompt: "Look at this", mode: .ask, phase: .running,
                project: "No project", harnesses: [.agy], n: 1, createdAt: .now, updatedAt: .now,
                spendUsd: 0, capUsd: 0, routeProof: .unverified, attentionNote: nil,
                plan: [], activity: [], candidates: [], findings: [], diff: [])
    }
}
