import ClaudexorKit
import Foundation
import Testing
@testable import ClaudexorApp

@MainActor @Suite(.serialized)
struct HistoryHonestyTests {
    @Test func anOlderEngineWithoutTheHistoryReadAsksForTheUpdate() async throws {
        let store = ThreadHistoryStore(locationID: .local, threadID: "th-older") { _, _, _ in
            throw GatewayError.http(status: 404, body: #"{"error":"not found"}"#)
        }
        await store.open()
        let explanation = try #require(store.errorMessage)
        #expect(store.state == .failed(explanation) && store.rows.isEmpty)
        #expect(explanation.contains("older") && explanation.contains("conversation history"))
        #expect(explanation.contains("update") && explanation.contains("Retry"))
        let typed = ThreadHistoryStore(locationID: .local, threadID: "th-gone") { _, _, _ in
            throw GatewayError.http(status: 404, body: #"{"code":"thread_not_found","message":"gone"}"#)
        }
        await typed.open()
        let reason = try #require(typed.errorMessage)
        #expect(!reason.isEmpty && reason != explanation)
        #expect(typed.state == .failed(reason))
    }

    @Test func prunedRunsNeverReuseAnUnrelatedCachedReceipt() async throws {
        let page = try fixture("thread-history-not-retained")
        let store = ThreadHistoryStore(locationID: .local, threadID: page.threadId) { _, _, _ in page }
        await store.open()
        let row = try #require(store.rows.first { $0.runStatus == "not_retained" })
        #expect(!row.prompt.isEmpty && row.runId != nil && row.run == nil)
        let retained = try fixture("thread-history-receipts")
        let cached = try #require(HistoryRunPresentation.task(retained.turns[1], thread: retained.header.thread))
        #expect(cached.id == row.runId)
        store.liveFacts[cached.id] = ThreadHistoryStore.LiveFact(task: cached, throughRead: store.readSerial)
        #expect(store.renderedRun(for: row, live: cached) == nil)
        #expect(row.primaryOutputStatus == "not_retained")
        #expect(store.header?.headRunStatus == "not_retained")
    }

    @Test func unverifiableDecisionsDoNotEnableApplyAndFailureKeepsItsFullReference() throws {
        let page = try fixture("thread-history-unavailable-evidence")
        let row = try #require(page.turns.first { $0.run?.applyEligibilityCoverage == "unavailable" })
        let task = try #require(HistoryRunPresentation.task(row, thread: page.header.thread))
        #expect(task.operatorDecisionAction == nil && task.applyEligibility == nil)
        #expect(!DecisionApplyPresentation.showsApply(task))
        #expect(row.run?.unverifiedOperatorDecision?.action == "accept_risk")
        #expect(row.run?.failureMessageInfo?.truncated == true)
        #expect(row.run?.failure?.rawDetailRef != nil)
        #expect(HistoryRunPresentation.counts(row.run!)?.contains("2+") == true)
    }

    @Test func unavailableCoverageOverridesAnOtherwiseApplyableReceipt() throws {
        let page = try fixture("thread-history-unavailable-evidence")
        let source = try HistoryTestSource(count: 1)
        var json = try source.object(page.turns[1])
        var run = json["run"] as! [String: Any]
        // Deliberately conflicting cached DTO evidence tests the consumer guard,
        // beyond the producer schema which already rejects this combination.
        run["applyEligibility"] = ["eligible": true, "state": "ok"]
        run["operatorDecision"] = ["action": "accept_risk"]
        run["operatorDecisionCoverage"] = "complete"
        run["unverifiedOperatorDecision"] = NSNull()
        json["run"] = run
        let row = try JSONDecoder().decode(ThreadHistoryTurn.self, from: JSONSerialization.data(withJSONObject: json))
        let task = try #require(HistoryRunPresentation.task(row, thread: page.header.thread))
        #expect(task.applyEligibility == nil)
        #expect(!DecisionApplyPresentation.showsApply(task))
        var competing = task
        competing.applyEligibility = row.run?.applyEligibility
        #expect(DecisionApplyPresentation.showsApply(competing))
    }

    @Test func reopenedHistoryRetainsRunDirectoryAndAuthRoute() throws {
        let page = try fixture("thread-history-receipts")
        let task = try #require(HistoryRunPresentation.task(page.turns[1], thread: page.header.thread))
        #expect(task.runDir == "/fixtures/runs/run-history")
        #expect(TurnCard.fileScopeRoots(executionRoot: nil, runDir: task.runDir) == ["/fixtures/runs/run-history"])
        #expect(task.authRoute?.profileId == "profile-history")
    }

    @Test func reopenedHistoryKeepsTheFallbackReceiptOnTheVisibleRunFacts() throws {
        let page = try fixture("thread-history-receipts")
        let source = try HistoryTestSource(count: 1)
        var json = try source.object(page.turns[1])
        var run = json["run"] as! [String: Any]
        // The engine submitted a different model; the stream did not name the model that answered.
        run["route"] = [
            "requestedHarness": "codex", "requestedModel": "chosen", "harnessId": "codex",
            "submittedModel": "alternate", "adapterHandoff": true, "verified": false,
            "modelFallback": true,
        ]
        json["run"] = run
        let row = try JSONDecoder().decode(ThreadHistoryTurn.self, from: JSONSerialization.data(withJSONObject: json))
        let task = try #require(HistoryRunPresentation.task(row, thread: page.header.thread))
        let fact = try #require(RunFacts.headerDetails(task).first { $0.id == "engine_route_fallback" })
        #expect(fact.text == "Fallback model · codex/alternate")
        #expect(fact.help?.contains("Reported model: unknown") == true)
        let receiptless = try #require(HistoryRunPresentation.task(page.turns[1], thread: page.header.thread))
        #expect(!RunFacts.headerDetails(receiptless).contains { $0.id == "engine_route_fallback" })
    }

    @Test func reopenedOrdinaryHandoffIsVisibleEvenWithoutAReportedModel() throws {
        let page = try fixture("thread-history-receipts")
        let source = try HistoryTestSource(count: 1)
        var json = try source.object(page.turns[1])
        var run = json["run"] as! [String: Any]
        run["route"] = ["requestedHarness": "worker", "requestedModel": "chosen",
                        "harnessId": "worker", "submittedModel": "chosen", "adapterHandoff": true,
                        "modelFallback": false, "harnessFallback": false, "verified": false]
        json["run"] = run
        let row = try JSONDecoder().decode(ThreadHistoryTurn.self, from: JSONSerialization.data(withJSONObject: json))
        let task = try #require(HistoryRunPresentation.task(row, thread: page.header.thread))
        let facts = RunFacts.headerDetails(task)
        let fact = try #require(facts.first { $0.id == "engine_route" })
        #expect(fact.text == "Adapter · worker/chosen" && fact.tone == .neutral)
        #expect(fact.help?.contains("Requested: worker/chosen.") == true)
        #expect(fact.help?.contains("Reported model: unknown.") == true)
        #expect(!facts.contains { $0.id == "engine_route_fallback" })
    }

    @Test func reopenedTurnFromAnOlderDaemonKeepsOnlyWhatItsProducerProved() throws {
        let page = try fixture("thread-history-receipts")
        let source = try HistoryTestSource(count: 1)
        for mode in ["plan", "agent"] {
            var json = try source.object(page.turns[1])
            var run = json["run"] as! [String: Any]
            run["mode"] = mode
            run["route"] = ["harnessId": "codex", "observedModel": "first", "verified": true]
            json["run"] = run
            let row = try JSONDecoder().decode(ThreadHistoryTurn.self, from: JSONSerialization.data(withJSONObject: json))
            let task = try #require(HistoryRunPresentation.task(row, thread: page.header.thread))
            let plan = mode == "plan"
            #expect(task.modelRoute?.harnessId == "codex")
            #expect(task.observedModel == (plan ? "first" : nil))
            #expect(task.routeProof == (plan ? .verified : .unverified))
            let fact = try #require(RunFacts.headerDetails(task).first { $0.id == "engine_route" })
            #expect(fact.text == (plan ? "Reported · first" : "Harness · codex"))
            #expect(fact.help?.contains("Adapter: handoff unknown (codex).") == true)
        }
    }

    @Test func reopenedAuthorizationLabelsDoNotClaimThatTheVendorSubstitutedTheModel() throws {
        let page = try fixture("thread-history-receipts")
        let source = try HistoryTestSource(count: 1)
        var json = try source.object(page.turns[1])
        var run = json["run"] as! [String: Any]
        var auth = run["authRoute"] as! [String: Any]
        auth["modelMismatch"] = ["requested": "gpt-5.5-high", "observed": "GPT-5.5 High"]
        run["authRoute"] = auth
        json["run"] = run
        let row = try JSONDecoder().decode(ThreadHistoryTurn.self, from: JSONSerialization.data(withJSONObject: json))
        let task = try #require(HistoryRunPresentation.task(row, thread: page.header.thread))
        #expect(task.authRoute?.modelMismatch?.requested == "gpt-5.5-high")
        let facts = RunFacts.headerDetails(task)
        let fact = try #require(facts.first { $0.id == "model_mismatch" })
        #expect(fact.text == "Model labels differ" && fact.tone == .neutral)
        #expect(fact.help == "On this authorization attempt, submitted label: gpt-5.5-high. Reported label: GPT-5.5 High. A spelling difference alone does not establish whether the model changed.")
        #expect(!facts.contains { $0.id == "engine_route_fallback" })
    }

    @Test func aLaterGestureCancelsPendingNavigationAndKeepsThePaintedIsland() async throws {
        let source = try HistoryTestSource(count: 45)
        var release: CheckedContinuation<Void, Never>?
        let store = ThreadHistoryStore(locationID: .local, threadID: source.detail.thread.id) { selector, limit, _ in
            if selector != nil { await withCheckedContinuation { release = $0 } }
            return try source.page(selector, limit: limit)
        }
        await store.open()
        let ids = store.mountedIDs
        let pending = Task { await store.earlier(retaining: 2) }
        while release == nil { await Task.yield() }
        store.cancelNavigation()
        release?.resume()
        await pending.value
        #expect(store.mountedIDs == ids && store.earlierState == .ready)
    }

    private func fixture(_ name: String) throws -> ThreadHistoryPage {
        let directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("ClaudexorKit/Tests/ClaudexorKitTests/Fixtures/wire")
        let json = try JSONSerialization.jsonObject(with: Data(contentsOf: directory.appendingPathComponent(name + ".json"))) as! [String: Any]
        return try JSONDecoder().decode(ThreadHistoryPage.self, from: JSONSerialization.data(withJSONObject: json["value"]!))
    }
}
