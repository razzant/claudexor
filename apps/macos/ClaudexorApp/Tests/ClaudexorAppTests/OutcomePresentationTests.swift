import AppKit
import SwiftUI
import Testing
import ClaudexorKit
@testable import ClaudexorApp

extension KeyboardFocusTests {
@MainActor @Suite(.serialized) struct OutcomePresentationTests {
    private func patch(applyState: String, blockers: Int = 0) -> RunResult {
        RunResult(kind: "patch", diffStat: nil,
                  blockers: blockers, adopted: nil, applyState: applyState)
    }

    @Test func unreviewedAppliedPatchKeepsBothFacts() async throws {
        var task = try HistoryMockupFixtures.make(count: 1, short: true).1[0]
        task.outcomeFacts = RunOutcomeFacts(lifecycle: "succeeded", noChanges: false,
            checks: "passed", review: "not_run", reason: nil, reviewRequested: false)
        task.applyState = "applied"
        task.adopted = true
        task.outcomeBanner = "Applied · not reviewed"
        let text = await hostedLabels(RunOutcomeSection(task: task))
        #expect(text.contains("Applied · not reviewed"))
        #expect(RunOutcomeSection.bannerTone(for: task) == .positive)

        // Preserve the original wording contract independently of the server banner.
        let line = try #require(OutcomePresentation.line(
            phase: .succeeded, reason: nil, result: patch(applyState: "applied"), reviewVerdict: .notRun))
        #expect(line.headline == "Applied · not reviewed")
        #expect(line.tone == .success)
        #expect(ReviewVerdict.notRun.label == "Not reviewed")
    }

    // The historical line is still the only check for the blocker count.
    @Test func blockersOverflowIntoChips() throws {
        let line = try #require(OutcomePresentation.line(
            phase: .succeeded, reason: nil,
            result: patch(applyState: "applied_review_blocked", blockers: 3),
            reviewVerdict: .findings
        ))
        #expect(line.headline == "Applied · review blocked")
        #expect(line.chips == [OutcomePresentation.Chip(text: "3 blockers", tone: .warning)])
    }

    @Test func terminalDeliveryAndReviewUseTheRightSurface() async throws {
        let (detail, runs) = try HistoryMockupFixtures.make(count: 1, short: true)
        let model = AppModel(requestNotificationAuthorization: false, loadPersistedState: false)
        let target = TurnStartTarget.existing(locationID: .local, threadID: detail.thread.id, repoRoot: nil,
                                              workspaceMode: "in_place", eligibleHarnesses: [])
        var task = runs[0]
        for (phase, state, expected) in [(RunPhase.succeeded, "applied", true),
                                          (.running, "applied", false),
                                          (.cancelled, "not_applied", false),
                                          (.failed, "not_applied", false),
                                          (.succeeded, "not_applied", false)] {
            task.phase = phase
            task.applyState = state
            task.answerText = phase == .succeeded ? runs[0].answerText : nil
            model.liveTasks = [task]
            let card = TurnCard(turn: detail.turns[0], target: target, routingOptions: TurnOptions(),
                                executionRoot: nil).environment(model).environment(ConversationPresentation())
            let text = await hostedLabels(card)
            #expect(text.contains(detail.turns[0].prompt))
            #expect(text.contains("Applied") == expected)
            if phase == .cancelled {
                #expect(task.terminalWord == "Cancelled" && task.terminalTone == .neutral)
                #expect(TurnPresentation.attention(for: task) == nil)
            }
            if phase == .failed {
                #expect(TurnPresentation.attention(for: task) == .init(text: "Failed", tone: .failure))
            }
        }
        task.outcomeFacts = RunOutcomeFacts(lifecycle: "succeeded", noChanges: true,
            checks: "passed", review: "blocked", reason: nil)
        task.answerText = nil
        task.outcomeBanner = "Needs review"
        let text = await hostedLabels(RunOutcomeSection(task: task))
        #expect(text.contains("Needs review"))
        #expect(RunOutcomeSection.bannerTone(for: task) == .caution)
        #expect(TurnPresentation.attention(for: task) == .init(text: "Needs you", tone: .warning))
    }
}
}

/// Material status facts rendered in the workspace.
@Suite struct RunFactsSSOTTests {
    @Test func headerPrimaryCarriesExactlyTheMaterialFacts() throws {
        // A populated run: route + adopted apply + a pending question. The
        // pin asserts the EXACT fact set — an empty array can never pass
        // (the old count<=4 check was vacuous, F4 final review #7).
        var task = TaskRun(
            id: "r1", title: "t", prompt: "", mode: .agent, phase: .succeeded,
            project: "p", harnesses: [.claude, .codex], n: 2,
            createdAt: .now, updatedAt: .now,
            spendUsd: 0, capUsd: 0, spendKnown: true, capKnown: true,
            routeProof: .verified, attentionNote: nil, plan: [], activity: [],
            candidates: [], findings: [], diff: []
        )
        task.authRoute = try JSONDecoder().decode(
            RunAuthRoute.self,
            from: Data(#"{"requested":"auto","effective":"api_key","reason":"readiness_preferred"}"#.utf8))
        task.applyState = "applied"
        task.adopted = true
        task.waitingOnUser = true
        // A finished run's questions were released with it (#628): no question fact.
        var facts = RunFacts.headerPrimary(task)
        #expect(facts.map(\.id) == ["auth_route", "apply"])
        #expect(facts.map(\.text) == ["API key", "Winner applied"])
        task.applyState = "applied_review_blocked"
        facts = RunFacts.headerPrimary(task)
        #expect(facts.map(\.id) == ["auth_route", "apply"])
        #expect(facts.last?.text == "Applied · review blocked" && facts.last?.tone == .warning)
        task.applyState = "applied"
        task.adopted = false
        task.phase = .failed
        #expect(TurnPresentation.attention(for: task) == .init(text: "Failed", tone: .failure))
        #expect(RunFacts.headerPrimary(task).map(\.text) == ["API key", "Applied"])

        // While the run is live, its pending question is the third material fact.
        task.adopted = true
        task.phase = .running
        facts = RunFacts.headerPrimary(task)
        #expect(facts.map(\.id) == ["auth_route", "apply", "needs_answer"])
        #expect(facts.map(\.text) == ["API key", "Winner applied", "Needs your answer"])
    }
}
