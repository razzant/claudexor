import Foundation
import Testing
import ClaudexorKit
@testable import ClaudexorApp

/// #794: the engine's `workspace.release_started` marker is daemon
/// bookkeeping about a finished candidate's cleanup, not adapter progress.
/// In a parallel run it can land while a sibling attempt is still inside its
/// api_retry — the marker must not erase that sibling's retry note, while
/// real adapter progress still clears it.
@MainActor
@Suite(.serialized)
struct WorkspaceReleaseMarkerRetryStatusTests {
    private func makeModel() -> AppModel {
        AppModel(
            client: GatewayClient(baseURL: URL(string: "http://127.0.0.1:1234")!, token: "test"),
            requestNotificationAuthorization: false)
    }

    private func runningRun() -> TaskRun {
        TaskRun(
            id: "run-retry", title: "Run", prompt: "", mode: .agent, phase: .running,
            project: "Project", harnesses: [], n: 1,
            createdAt: .now, updatedAt: .now,
            spendUsd: 0, capUsd: 0, spendKnown: false, capKnown: false,
            routeProof: .unverified, attentionNote: nil, plan: [], activity: [],
            candidates: [], findings: [], diff: []
        )
    }

    /// A typed api_retry status from a live attempt — the shape the retry note
    /// projects from (W-C2/sol #6).
    private func apiRetryEnvelope(seq: Int) -> BusEnvelope {
        BusEnvelope(seq: seq, kind: "harness.event", event: .object([
            "type": .string("harness.event"),
            "payload": .object([
                "type": .string("status"),
                "harness_id": .string("claude"),
                "status": .object([
                    "kind": .string("api_retry"),
                    "attempt": .number(2),
                    "max_retries": .number(10),
                    "retry_delay_ms": .number(2500),
                    "error_category": .string("overloaded")
                ])
            ])
        ]))
    }

    /// The engine's own release marker: structural top-level fields, a
    /// `status` payload type but NO adapter `status` detail — exactly the
    /// frame that used to fall into the "clear the retry note" branch.
    private func releaseMarkerEnvelope(seq: Int) -> BusEnvelope {
        BusEnvelope(seq: seq, kind: "harness.event", event: .object([
            "type": .string("harness.event"),
            "payload": .object([
                "type": .string("status"),
                "source": .string("claudexor"),
                "phase": .string("workspace.release_started"),
                "released_attempt_id": .string("a02"),
                "envelope_id": .string("env-1"),
                "title": .string("workspace release started"),
                "text": .string("cleanup of this slot's temporary environment started")
            ])
        ]))
    }

    @Test func directoryPreparationKeepsSiblingRetryNote() throws {
        let model = makeModel()
        var run = runningRun()
        run.n = 2
        model.liveTasks = [run]
        let retry = apiRetryEnvelope(seq: 1)
        guard case .object(var payload)? = retry.event["payload"] else {
            Issue.record("Expected an API retry payload")
            return
        }
        payload["attempt_id"] = .string("a01")
        model.apply(BusEnvelope(seq: retry.seq, kind: retry.kind, event: .object([
            "type": .string(retry.kind), "payload": .object(payload)
        ])), to: run.id)
        model.apply(BusEnvelope(seq: 2, kind: "harness.event", event: .object([
            "type": .string("harness.event"),
            "payload": .object([
                "type": .string("status"),
                "source": .string("claudexor"),
                "phase": .string("workspace.directory_preparation"),
                "title": .string("Directory copy [a02]"),
                "text": .string("Copying selected entries (2 copied).")
            ])
        ])), to: run.id)
        let afterCopy = try #require(model.liveTasks.first)
        #expect(afterCopy.retryStatus?.attempt == 2)
        #expect(afterCopy.retryStatus?.errorCategory == "overloaded")
    }

    @Test func engineReleaseMarkerKeepsSiblingRetryNoteWhileAdapterProgressClearsIt() throws {
        let model = makeModel()
        model.liveTasks = [runningRun()]

        // A sibling attempt enters api_retry — the live status line renders it.
        model.apply(apiRetryEnvelope(seq: 1), to: "run-retry")
        let retrying = try #require(model.liveTasks.first)
        #expect(retrying.retryStatus?.attempt == 2)
        #expect(retrying.retryStatus?.errorCategory == "overloaded")

        // The engine releases a FINISHED candidate's envelope while that retry
        // is still in flight: daemon bookkeeping, not progress — the note stays.
        model.apply(releaseMarkerEnvelope(seq: 2), to: "run-retry")
        let afterMarker = try #require(model.liveTasks.first)
        #expect(afterMarker.retryStatus?.attempt == 2)

        // Real adapter progress still clears the note.
        model.apply(BusEnvelope(seq: 3, kind: "harness.event", event: .object([
            "type": .string("harness.event"),
            "payload": .object([
                "type": .string("message"),
                "harness_id": .string("claude"),
                "title": .string("progress")
            ])
        ])), to: "run-retry")
        let afterProgress = try #require(model.liveTasks.first)
        #expect(afterProgress.retryStatus == nil)
    }
}
