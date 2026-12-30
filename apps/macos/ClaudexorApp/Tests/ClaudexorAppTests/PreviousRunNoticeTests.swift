import Foundation
import Testing
import ClaudexorKit
@testable import ClaudexorApp

/// #888: the engine's warning that an earlier run may still have a process in
/// this run's folder is the same kind of engine notice as a preparation receipt
/// (#563): live, restored from a run-detail snapshot and over SSH, shown once.
/// The event and its row come from the engine (`pnpm fixtures:swift`).
@MainActor @Suite(.serialized)
struct PreviousRunNoticeTests {
    private struct Fixture: Decodable {
        struct Case: Decodable {
            let event: JSONValue
            let row: TimelineEvent
        }
        let previousRun: Case
        let revert: Case
    }

    private static func fixture(revert: Bool = false) throws -> Fixture.Case {
        let url = try #require(
            Bundle.module.url(forResource: "workspace-prepared-parity", withExtension: "json"))
        let rows = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
        return revert ? rows.revert : rows.previousRun
    }

    private static let runId = "run-next"

    private static func task() -> TaskRun {
        TaskRun(
            id: runId, title: "Run", prompt: "Continue", mode: .agent, phase: .running,
            project: "Project", harnesses: [], n: 1, createdAt: .now, updatedAt: .now,
            spendUsd: 0, capUsd: 0, spendKnown: false, capKnown: false,
            routeProof: .unverified, attentionNote: nil, plan: [], activity: [],
            candidates: [], findings: [], diff: [])
    }

    /// A local run and a remote run with the same daemon run id.
    private static func model() -> (AppModel, ExecutionLocationID) {
        let model = AppModel(client: nil, requestNotificationAuthorization: false, loadPersistedState: false)
        let remote = ExecutionLocationID.remote(UUID())
        model.liveTasks = [task()]
        model.remoteTasks[remote] = [task()]
        return (model, remote)
    }

    private static func envelope(_ event: JSONValue, seq: Int) -> BusEnvelope {
        BusEnvelope(seq: seq, kind: "harness.event", event: event)
    }

    private static func harness(_ payload: [String: JSONValue], seq: Int) -> BusEnvelope {
        envelope(.object(["type": .string("harness.event"), "payload": .object(payload)]), seq: seq)
    }

    private static func message(_ text: String, seq: Int) -> BusEnvelope {
        harness(["type": .string("message"), "text": .string(text)], seq: seq)
    }

    /// As the stream of a run here, or over SSH, hands an event on.
    private static func apply(_ event: BusEnvelope, to model: AppModel, at location: ExecutionLocationID) {
        if location == .local {
            model.apply(event, to: runId)
        } else {
            model.applyRemoteHistoryCardEvent(event, runID: runId, at: location)
        }
    }

    /// The live event and the snapshot's row each show the notice alone, here and
    /// over SSH; the other one, and a replayed frame, then add nothing.
    @Test func eitherSourceShowsTheNoticeAndBothShowItOnce() throws {
        let warning = try Self.fixture()
        #expect(warning.row.severity == "warning")
        for remotely in [false, true] {
            for sources in [["live", "row", "live"], ["row", "live"]] {
                let (model, remote) = Self.model()
                let location: ExecutionLocationID = remotely ? remote : .local
                for source in sources {
                    if source == "row" {
                        model.foldTimelineNotices(Self.runId, [warning.row], at: location)
                    } else {
                        Self.apply(Self.envelope(warning.event, seq: 2), to: model, at: location)
                    }
                    let blocks = model.transcript(Self.runId, at: location)?.blocks ?? []
                    #expect(blocks.map(\.id) == [TranscriptNotice.previousRunId])
                    guard case .notice(_, let notice)? = blocks.first else {
                        Issue.record("the first block is not the engine notice")
                        continue
                    }
                    #expect(notice.title == warning.row.title)
                    #expect(notice.text == warning.row.detail)
                    #expect(notice.warning)
                    // A collapsed turn names this warning, never an input problem.
                    #expect(TurnPresentation.noticeSummary(blocks: blocks) == "Previous run warning")
                }
            }
        }
    }

    @Test func theRunGoesOnAfterItAndARemoteOneShowsNoOtherHarnessEvent() throws {
        let warning = try Self.fixture()
        let (model, remote) = Self.model()
        for location in [remote, ExecutionLocationID.local] {
            // The local run with the remote one's id has shown nothing of it.
            #expect(model.transcript(Self.runId, at: .local) == nil)
            Self.apply(Self.envelope(warning.event, seq: 2), to: model, at: location)
            Self.apply(Self.message("Next step", seq: 3), to: model, at: location)
            Self.apply(Self.envelope(warning.event, seq: 2), to: model, at: location) // replayed frame
            model.foldTimelineNotices(Self.runId, [warning.row], at: location)
        }
        #expect(model.transcriptBlocks(Self.runId).map(\.id) == [TranscriptNotice.previousRunId, "msg-3"])
        let remoteBlocks = model.transcript(Self.runId, at: remote)?.blocks ?? []
        #expect(remoteBlocks.map(\.id) == [TranscriptNotice.previousRunId])
    }

    @Test func revertClosesLiveAndRestoredTurnsEvenWhenTheSnapshotLeadsTheReplay() throws {
        let start = try Self.fixture()
        let end = try Self.fixture(revert: true)
        #expect(end.row.severity == "warning")
        for remotely in [false, true] {
            for snapshotFirst in [false, true] {
                let (model, remote) = Self.model()
                let location: ExecutionLocationID = remotely ? remote : .local
                let rows = [start.row, end.row]
                if snapshotFirst {
                    model.foldTimelineNotices(Self.runId, rows, at: location)
                    let ids = model.transcript(Self.runId, at: location)?.blocks.map(\.id)
                    #expect(ids == [TranscriptNotice.previousRunId, TranscriptNotice.revertId])
                }
                Self.apply(Self.envelope(start.event, seq: 1), to: model, at: location)
                Self.apply(Self.message("Work", seq: 2), to: model, at: location)
                let closing = Self.envelope(end.event, seq: 3)
                Self.apply(closing, to: model, at: location)
                let live = model.transcript(Self.runId, at: location)?.blocks ?? []
                let activity = remotely ? [] : ["msg-2"]
                #expect(live.map(\.id) == [TranscriptNotice.previousRunId] + activity + [TranscriptNotice.revertId])
                #expect(TurnPresentation.noticeSummary(blocks: live) == "Previous run warning · Revert unavailable")
                guard case .notice(_, let notice)? = live.last else {
                    Issue.record("missing closing notice")
                    continue
                }
                #expect(notice.warning && notice.text == end.row.detail && notice.title == end.row.title)
                Self.apply(closing, to: model, at: location)
                model.foldTimelineNotices(Self.runId, rows, at: location)
                #expect(model.transcript(Self.runId, at: location)?.blocks == live)
            }
        }
    }

    @Test func itStandsBesideAnInputWarning() throws {
        let warning = try Self.fixture()
        let (model, _) = Self.model()
        let input = TranscriptNotice(title: TranscriptNotice.preparedTitle, text: "nothing copied", warning: true)
        model.apply(Self.envelope(warning.event, seq: 2), to: Self.runId)
        var blocks = model.transcriptBlocks(Self.runId)
        blocks.append(.notice(id: TranscriptNotice.preparedId(attemptId: "a01"), input))
        #expect(TurnPresentation.noticeSummary(blocks: blocks) == "Previous run warning · Input warning")
    }

    @Test func aHarnessRowWithTheSameWordsOrAnotherEngineStatusAddsNothing() throws {
        let row = try Self.fixture().row
        let (model, _) = Self.model()
        model.foldTimelineNotices(Self.runId, [TimelineEvent(
            type: row.type, ts: row.ts, harnessId: "codex", attemptId: "a01", title: row.title,
            detail: row.detail, severity: row.severity, toolName: nil, target: nil,
            errorSummary: nil, rawRef: nil)])
        model.apply(Self.harness([
            "type": .string("status"), "source": .string("claudexor"),
            "phase": .string("workspace.release_started"), "title": .string(row.title),
            "text": .string("cleanup"),
        ], seq: 2), to: Self.runId)
        model.apply(Self.harness([
            "type": .string("status"), "harness_id": .string("codex"),
            "title": .string(row.title), "text": .string("cleanup"),
        ], seq: 3), to: Self.runId)
        #expect(model.transcriptBlocks(Self.runId).isEmpty)
    }
}
