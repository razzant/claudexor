import SwiftUI
import Testing
import ClaudexorKit
@testable import ClaudexorApp

/// D17: answer completeness and the exact follow-up plan prompt.
@Suite struct PlanQuestionCardTests {
    private func single(_ id: String, _ prompt: String, _ opts: [(String, String)]) -> PlanQuestion {
        PlanQuestion(id: id, kind: "single", prompt: prompt,
                     options: opts.map { PlanQuestionOption(id: $0.0, label: $0.1) }, allowText: true)
    }
    private func multi(_ id: String, _ prompt: String, _ opts: [(String, String)]) -> PlanQuestion {
        PlanQuestion(id: id, kind: "multi", prompt: prompt,
                     options: opts.map { PlanQuestionOption(id: $0.0, label: $0.1) }, allowText: false)
    }
    private func text(_ id: String, _ prompt: String) -> PlanQuestion {
        PlanQuestion(id: id, kind: "text", prompt: prompt, options: [], allowText: true)
    }

    @Test func completenessRequiresEveryQuestionAnswered() {
        let qs = [single("q1", "Store?", [("a", "SQLite"), ("b", "Postgres")]), text("q2", "Constraints?")]
        // Nothing answered yet.
        #expect(!PlanAnswerComposer.isComplete(qs, selections: [:], freeText: [:]))
        // Only the single answered — the text question still blocks.
        #expect(!PlanAnswerComposer.isComplete(qs, selections: ["q1": ["a"]], freeText: [:]))
        // Both answered.
        #expect(PlanAnswerComposer.isComplete(
            qs, selections: ["q1": ["a"]], freeText: ["q2": "must stay offline"]))
        // A blank/whitespace text answer does not count.
        #expect(!PlanAnswerComposer.isComplete(
            qs, selections: ["q1": ["a"]], freeText: ["q2": "   "]))
    }

    @Test func emptyQuestionSetIsNeverComplete() {
        #expect(!PlanAnswerComposer.isComplete([], selections: [:], freeText: [:]))
    }

    @Test func typedAnswerCompletesAnOptionQuestionWithoutAChip() {
        let qs = [single("q1", "Store?", [("a", "SQLite"), ("b", "Postgres")])]
        #expect(PlanAnswerComposer.isComplete(
            qs, selections: [:], freeText: ["q1": "Neither, use a flat file"]))
        #expect(PlanAnswerComposer.unansweredQuestionIDs(
            qs, selections: [:], freeText: ["q1": "   "]) == ["q1"])
    }

    @Test func persistedLegacyOptionQuestionAlsoAcceptsProse() {
        let legacy = PlanQuestion(
            id: "q1",
            kind: "single",
            prompt: "Store?",
            options: [PlanQuestionOption(id: "a", label: "SQLite")],
            allowText: false)
        #expect(PlanAnswerComposer.isComplete(
            [legacy], selections: [:], freeText: ["q1": "Use a flat file"]))
    }

    @Test func encodeUsesOptionLabelsAndAppendsFreeText() {
        let qs = [
            single("q1", "Which store?", [("a", "SQLite"), ("b", "Postgres")]),
            multi("q2", "Which targets?", [("z", "macOS"), ("y", "iOS"), ("x", "Linux")]),
            text("q3", "Any constraints?"),
        ]
        let prompt = PlanAnswerComposer.encode(
            qs,
            selections: ["q1": ["b"], "q2": ["x", "z"]],
            freeText: ["q3": "no external network"])
        // Match the exact follow-up prompt, including option order (z before x).
        #expect(prompt == """
            Answers to your plan questions:
            - Which store? → Postgres
            - Which targets? → macOS, Linux
            - Any constraints? → no external network
            """)
    }

    @Test func ownWordsOverrideAStaleChipSelection() {
        let qs = [single("q1", "Which store?", [("a", "SQLite"), ("b", "Postgres")])]
        let prompt = PlanAnswerComposer.encode(
            qs,
            selections: ["q1": ["a"]],
            freeText: ["q1": "Use a flat file"])
        #expect(prompt.contains("Which store? → Use a flat file"))
        #expect(!prompt.contains("SQLite"))
    }

    @Test func encodeMarksUnansweredQuestionsHonestly() {
        let qs = [single("q1", "Store?", [("a", "SQLite")])]
        let prompt = PlanAnswerComposer.encode(qs, selections: [:], freeText: [:])
        #expect(prompt.contains("Store? → (no answer)"))
    }
}

extension KeyboardFocusTests {
    @MainActor @Test func needsAnswersGateMatchesPlanReadiness() async throws {
        let source = try HistoryTestSource(count: 1)
        source.runs[0].mode = .plan
        source.runs[0].planQuestions = [
            PlanQuestion(id: "q", kind: "single", prompt: "Store?",
                         options: [PlanQuestionOption(id: "a", label: "SQLite")], allowText: true)
        ]
        let target = TurnStartTarget.existing(locationID: .local, threadID: source.detail.thread.id,
                                              repoRoot: nil, workspaceMode: "in_place", eligibleHarnesses: [])
        let model = AppModel(requestNotificationAuthorization: false, loadPersistedState: false)
        func labels() async throws -> [String] {
            let history = try source.store(loaded: true)
            model.selectedHistory = history
            let row = try #require(history.rows.first)
            let card = TurnCard(turn: row.turnInfo, target: target, routingOptions: TurnOptions(),
                                executionRoot: nil, historyRow: row)
            let text = await hostedLabels(card.environment(model).environment(ConversationPresentation()), width: 900)
            #expect(text.contains(row.prompt))
            return text
        }

        source.runs[0].planReadiness = PlanReadiness(state: "ready", questionCount: 0)
        let ready = try await labels()
        #expect(!ready.contains("The plan needs your answers"))
        #expect(ready.contains("Implement plan"))

        source.runs[0].planReadiness = PlanReadiness(state: "needs_answers", questionCount: 1)
        let open = try await labels()
        #expect(open.contains("The plan needs your answers"))
        #expect(open.contains("Store?"))
        #expect(open.contains("Submit answers"))
        #expect(open.contains("Implement anyway"))
        #expect(!open.contains("Answers submitted"))

        let answer = "Use a flat file"
        source.transform = { page in
            var turns = page["turns"] as! [[String: Any]]
            turns[0]["answeredByTurnId"] = "reply"
            turns[0]["answeredByPrompt"] = [
                "id": "reply", "prompt": answer,
                "promptInfo": ["textBytes": answer.utf8.count, "totalTextBytes": answer.utf8.count, "truncated": false]
            ] as [String: Any]
            page["turns"] = turns
        }
        let submitted = try await labels()
        #expect(submitted.contains("Answers submitted"))
        #expect(submitted.contains(answer))
        #expect(!submitted.contains("Submit answers"))
        #expect(!submitted.contains("Store?"))
    }
}
