import ClaudexorKit
import Foundation
import Testing
@testable import ClaudexorApp

enum AccountCreditFixture {
    static let operations = #"{"id":"get:account-credits","method":"GET","path":"/v2/account-credits"},{"id":"patch:account-credits","method":"PATCH","path":"/v2/account-credits"}"#
    static let catalog = Data(#"{"operations":[\#(operations)]}"#.utf8)
    static let legacyCatalog = Data(#"{"operations":[]}"#.utf8)
    static let queued = Data(#"{"jobId":"fixture-job","state":"queued","error":null}"#.utf8)
    static let settings = Data(#"{"sources":[],"routing":{"goal":"auto","paidFallback":"when_unavailable","qualityTiers":{},"primaryHarness":"codex","eligibleHarnesses":["codex"],"envInheritance":"mirror_native","authPreference":"subscription"},"budget":{"paidBudgetPerRun":{"kind":"unlimited"}}}"#.utf8)
    static let providerManaged = #"{"harnessId":"claude","profileId":"claude-default","mode":"provider_managed","payerId":null,"payerLabel":null,"enabled":false,"revision":null,"eligible":false,"reason":"provider_managed"}"#
    static let unknownPayer = #"{"harnessId":"codex","profileId":"work","mode":"native_credits","payerId":null,"payerLabel":null,"enabled":false,"revision":null,"eligible":false,"reason":"payer_unconfirmed"}"#

    static func native(payer: String = "payer-abcdef", revision: String = "off-alpha", enabled: Bool = false,
                       reason: String? = "consent_disabled", profile: String = "work", eligible: Bool = false) -> String {
        let label = enabled && (reason == "payer_changed" || reason == "payer_unconfirmed") ? "Previous payer" : "Codex payer"
        let wireReason = reason.map { "\"\($0)\"" } ?? "null"
        return #"{"harnessId":"codex","profileId":"\#(profile)","mode":"native_credits","payerId":"\#(payer)","payerLabel":"\#(label) (…\#(payer.suffix(6)))","enabled":\#(enabled),"revision":"\#(revision)","eligible":\#(eligible),"reason":\#(wireReason)}"#
    }

    static func response(_ rows: String...) -> Data {
        Data(#"{"client":"claudexor","accounts":[\#(rows.joined(separator: ","))]}"#.utf8)
    }

    static func row(_ json: String) throws -> ControlAccountCredit {
        try JSONDecoder().decode(ControlAccountCredit.self, from: Data(json.utf8))
    }
}

@MainActor @Suite(.serialized)
struct AccountCreditControlsTests {
    @Test(arguments: [true, false])
    func enablingAConfirmedPayerAndRevokingAnUnconfirmedPayerAreExactDistinctCommands(replaced: Bool) async throws {
        let fixture = ResourceAppFixture()
        let recorder = ResourceAppRecorder()
        fixture.handler = { request in
            await recorder.record(request)
            switch (request.method, request.url.path) {
            case ("GET", "/v2/operations"): return (200, AccountCreditFixture.catalog)
            case ("GET", "/v2/account-credits"): return (200, AccountCreditFixture.response(AccountCreditFixture.native()))
            case ("PATCH", "/v2/account-credits"):
                let body = String(decoding: request.body, as: UTF8.self)
                if body.contains(#""enabled":true"#) {
                    return (200, AccountCreditFixture.response(AccountCreditFixture.native(
                        revision: "on-alpha", enabled: true, reason: "payer_unconfirmed")))
                }
                return (200, AccountCreditFixture.response(replaced
                    ? AccountCreditFixture.native(payer: "payer-123456", revision: "off-beta") : AccountCreditFixture.unknownPayer))
            default: throw URLError(.unsupportedURL)
            }
        }
        let client = fixture.gateway()
        let model = AppModel(client: client, requestNotificationAuthorization: false, loadPersistedState: false)
        let connection = try #require(model.activeAccountCreditConnection)
        await model.refreshAccountCredits(connection)
        let off = try #require(model.accountCreditControls.snapshot(at: connection).accounts.first)
        #expect(!off.eligible && off.hasCreditAction)
        let name = "Example Work Codex Subscription for the Research and Production Workspace"
        let confirmation = AccountCreditPresentation.confirmation(account: name, payer: try #require(off.payerLabel))
        for text in [name, "Codex payer (…abcdef)", "provider may charge", "Claudexor app and CLI", "including background",
                     "Several requests in a row can use credits.",
                     "A spending limit above $0 for the run does not cap what the provider can charge.",
                     "If the charge cannot be verified, a run with that limit fails budget verification, even if its output is saved.",
                     "Without a spending limit, an unreported charge still shows as unknown.",
                     "until revoked",
                     "does not stop work already started", "Manage credit auto-reload with the provider"] {
            #expect(confirmation.contains(text))
        }
        await model.changeAccountCredits(off, at: connection)
        await model.changeAccountCredits(off, at: connection)  // an old confirmation cannot become another write
        let saved = try #require(model.accountCreditControls.snapshot(at: connection).accounts.first)
        #expect(saved.enabled && !saved.eligible && saved.hasCreditAction)
        #expect(saved.payerLabel == "Previous payer (…abcdef)")
        #expect(!saved.reportsCurrentPayer)
        await model.changeAccountCredits(saved, at: connection)
        let new = try #require(model.accountCreditControls.snapshot(at: connection).accounts.first)
        #expect(new.payerId == (replaced ? "payer-123456" : nil) && !new.enabled)
        #expect(model.accountCreditControls.snapshot(at: connection).changeNotice == nil)
        let requests = await recorder.requests
        #expect(requests.map(\.method) == ["GET", "GET", "PATCH", "PATCH"])
        for (index, expected) in [(2, "off-alpha"), (3, "on-alpha")] {
            let body = try object(requests[index].body)
            #expect(body["revision"] as? String == expected)
            #expect(body["payerId"] as? String == "payer-abcdef")
            #expect(body["client"] as? String == "claudexor")
            #expect(body["enabled"] as? Bool == (index == 2))
        }
    }

    @Test(arguments: [409, -1])
    func refusedOrUnconfirmedChangeReadsOnceWithoutRepeatingPatch(status: Int) async throws {
        let fixture = ResourceAppFixture()
        let recorder = ResourceAppRecorder()
        fixture.handler = { request in
            await recorder.record(request)
            if request.url.path == "/v2/operations" { return (200, AccountCreditFixture.catalog) }
            if request.method == "PATCH" {
                if status == -1 { throw URLError(.timedOut) }
                return (status, Data())
            }
            return (200, AccountCreditFixture.response(await recorder.requests.count <= 2
                ? AccountCreditFixture.native() : AccountCreditFixture.native(revision: "after-readback")))
        }
        let connection = AccountCreditConnection(location: .local, client: fixture.gateway(), generation: 0)
        let controls = AccountCreditControls()
        await controls.refresh(connection) { true }
        let old = try #require(controls.snapshot(at: connection).accounts.first)
        await controls.change(old, at: connection) { true }
        let state = controls.snapshot(at: connection)
        #expect(state.accounts.first?.revision == "after-readback")
        #expect(state.changeNotice != nil && !state.busy)
        #expect(await recorder.requests.map(\.method) == ["GET", "GET", "PATCH", "GET"])
    }

    @Test(arguments: ["other-payer", "unchanged-revision", "wrong-state", "wrong-account", "duplicate", "absent"])
    func ambiguous200NeedsOneReadbackWithoutTreatingPatchAsSuccess(ambiguity: String) async throws {
        let granted = AccountCreditFixture.native(revision: "on-alpha", enabled: true, reason: nil, eligible: true)
        let unconfirmed: Data = switch ambiguity {
        case "other-payer": AccountCreditFixture.response(AccountCreditFixture.native(
            payer: "payer-123456", revision: "on-beta", enabled: true, reason: nil, eligible: true))
        case "unchanged-revision": AccountCreditFixture.response(AccountCreditFixture.native(
            revision: "off-alpha", enabled: true, reason: nil, eligible: true))
        case "wrong-state": AccountCreditFixture.response(AccountCreditFixture.native(revision: "already-off"))
        case "wrong-account": AccountCreditFixture.response(AccountCreditFixture.native(
            revision: "on-other", enabled: true, reason: nil, profile: "other", eligible: true))
        case "duplicate": AccountCreditFixture.response(granted, granted)
        default: AccountCreditFixture.response()
        }
        let fixture = ResourceAppFixture()
        let recorder = ResourceAppRecorder()
        fixture.handler = { request in
            await recorder.record(request)
            switch (request.method, request.url.path) {
            case ("GET", "/v2/operations"): return (200, AccountCreditFixture.catalog)
            case ("PATCH", "/v2/account-credits"): return (200, unconfirmed)
            case ("GET", "/v2/account-credits"):
                return (200, await recorder.requests.count == 2
                    ? AccountCreditFixture.response(AccountCreditFixture.native())
                    : AccountCreditFixture.response(granted))
            default: throw URLError(.unsupportedURL)
            }
        }
        let controls = AccountCreditControls()
        let connection = AccountCreditConnection(location: .local, client: fixture.gateway(), generation: 0)
        await controls.refresh(connection) { true }
        let off = try #require(controls.snapshot(at: connection).accounts.first)
        await controls.change(off, at: connection) { true }
        let state = controls.snapshot(at: connection)
        #expect(state.changeNotice?.contains("not confirmed") == true)
        #expect(state.accounts.first?.revision == "on-alpha") // From GET, not the ambiguous write reply.
        #expect(!state.busy && !state.submitting)
        #expect(await recorder.requests.map { "\($0.method) \($0.url.path)" } == [
            "GET /v2/operations", "GET /v2/account-credits", "PATCH /v2/account-credits", "GET /v2/account-credits",
        ])
    }

    @Test func replacedConnectionCannotPublishOrMutateAnOldCreditRow() async throws {
        let before = ResourceAppFixture()
        let after = ResourceAppFixture()
        let gate = ResourceResponseGate()
        before.handler = { request in
            if request.url.path == "/v2/operations" { return (200, AccountCreditFixture.catalog) }
            await gate.pause()
            return (200, AccountCreditFixture.response(AccountCreditFixture.native()))
        }
        let recorder = ResourceAppRecorder()
        after.handler = { request in
            await recorder.record(request)
            if request.url.path == "/v2/operations" { return (200, AccountCreditFixture.catalog) }
            return (200, AccountCreditFixture.response(AccountCreditFixture.native(payer: "payer-beta", revision: "off-beta")))
        }
        let model = AppModel(client: before.gateway(), requestNotificationAuthorization: false, loadPersistedState: false)
        let oldConnection = try #require(model.activeAccountCreditConnection)
        let pending = Task { await model.refreshAccountCredits(oldConnection) }
        await gate.waitForStart()
        model.adoptClientForReconnect(after.gateway())
        let newConnection = try #require(model.activeAccountCreditConnection)
        await model.refreshAccountCredits(newConnection)
        await gate.finish()
        await pending.value
        #expect(model.accountCreditControls.snapshot(at: oldConnection).accounts.isEmpty)
        #expect(model.accountCreditControls.snapshot(at: newConnection).accounts.first?.payerId == "payer-beta")
        await model.changeAccountCredits(try AccountCreditFixture.row(AccountCreditFixture.native()), at: oldConnection)
        #expect(await recorder.requests.map(\.method) == ["GET", "GET"])
    }

    @Test func oldEngineKeepsSubscriptionStartAndNeverCallsCreditOperations() async throws {
        let fixture = ResourceAppFixture()
        let recorder = ResourceAppRecorder()
        fixture.handler = { request in
            await recorder.record(request)
            if request.url.path == "/v2/operations" { return (200, AccountCreditFixture.legacyCatalog) }
            guard request.method == "POST", request.url.path == "/v2/runs" else { throw URLError(.unsupportedURL) }
            return (202, AccountCreditFixture.queued)
        }
        let client = fixture.gateway()
        let model = AppModel(client: client, requestNotificationAuthorization: false, loadPersistedState: false)
        let result = try await model.startNewRun(StartRunRequest(prompt: "Work", authPreference: "subscription"), using: client)
        guard case .queued = result else { Issue.record("Legacy start did not queue"); return }
        let requests = await recorder.requests
        #expect(requests.map(\.url.path) == ["/v2/operations", "/v2/runs"])
        let post = try #require(requests.last)
        let body = try object(post.body)
        #expect(body["creditApproval"] == nil && body["authPreference"] as? String == "subscription")
    }

    @Test func aNewSendUpdatesTheShownPermissionAfterCliEnablesRevokesOrCannotBeRead() async throws {
        let fixture = ResourceAppFixture()
        let recorder = ResourceAppRecorder()
        fixture.handler = { request in
            await recorder.record(request)
            switch (request.method, request.url.path) {
            case ("GET", "/v2/operations"): return (200, AccountCreditFixture.catalog)
            case ("GET", "/v2/account-credits"):
                switch await recorder.requests.filter({ $0.url.path == request.url.path }).count {
                case 1: return (200, AccountCreditFixture.response(AccountCreditFixture.native()))
                case 2: return (200, AccountCreditFixture.response(AccountCreditFixture.native(
                    revision: "cli-on", enabled: true, reason: nil, eligible: true)))
                case 3: throw URLError(.timedOut)
                default: return (200, AccountCreditFixture.response(AccountCreditFixture.native(revision: "cli-off")))
                }
            case ("POST", "/v2/threads/t/turns"): return (202, AccountCreditFixture.queued)
            default: throw URLError(.unsupportedURL)
            }
        }
        let client = fixture.gateway()
        let model = AppModel(client: client, requestNotificationAuthorization: false, loadPersistedState: false)
        model.settingsSnapshot = try JSONDecoder().decode(SettingsSnapshot.self, from: AccountCreditFixture.settings)
        let connection = try #require(model.activeAccountCreditConnection)
        func shown() -> AccountCreditControls.Snapshot { model.accountCreditControls.snapshot(at: connection) }
        await model.refreshAccountCredits(connection)
        try #require(shown().accounts.first?.revision == "off-alpha")
        let answer = ThreadTurnRequest(prompt: "My answer", mode: "plan", answersPlanRunId: "plan-a",
                                       paidBudget: .finite(maxUsd: 1.25))
        _ = try await model.sendNewTurn(answer, threadId: "t", using: client, at: .local)
        #expect(shown().accounts.first?.revision == "cli-on" && shown().readProblem == nil)
        _ = try await model.sendNewTurn(answer, threadId: "t", using: client, at: .local)
        #expect(shown().accounts.first?.revision == "cli-on" && shown().readProblem != nil)
        _ = try await model.sendNewTurn(answer, threadId: "t", using: client, at: .local)
        #expect(shown().accounts.first?.revision == "cli-off" && shown().readProblem == nil)
        let posts = await recorder.requests.filter { $0.method == "POST" }
        try #require(posts.count == 3)
        let bodies = try posts.map { try object($0.body) }
        #expect((bodies[0]["creditApproval"] as? [String: Any])?["revisions"] as? [String] == ["cli-on"])
        #expect(bodies[1]["creditApproval"] == nil && bodies[2]["creditApproval"] == nil)
        for body in bodies {
            #expect(body["answersPlanRunId"] as? String == "plan-a")
            #expect((body["paidBudget"] as? [String: Any])?["maxUsd"] as? Double == 1.25)
        }
    }

    @Test func sendReadStartedBeforeRevokeCannotUndoPatchOrCarryOldApproval() async throws {
        let fixture = ResourceAppFixture()
        let recorder = ResourceAppRecorder()
        let gate = ResourceResponseGate()
        fixture.handler = { request in
            await recorder.record(request)
            switch (request.method, request.url.path) {
            case ("GET", "/v2/operations"): return (200, AccountCreditFixture.catalog)
            case ("GET", "/v2/account-credits"):
                if await recorder.requests.filter({ $0.method == "GET" && $0.url.path == request.url.path }).count == 2 {
                    await gate.pause()
                }
                return (200, AccountCreditFixture.response(AccountCreditFixture.native(revision: "old-on", enabled: true)))
            case ("PATCH", "/v2/account-credits"):
                return (200, AccountCreditFixture.response(AccountCreditFixture.native(revision: "patched-off")))
            case ("POST", "/v2/runs"): return (202, AccountCreditFixture.queued)
            default: throw URLError(.unsupportedURL)
            }
        }
        let client = fixture.gateway()
        let model = AppModel(client: client, requestNotificationAuthorization: false, loadPersistedState: false)
        model.settingsSnapshot = try JSONDecoder().decode(SettingsSnapshot.self, from: AccountCreditFixture.settings)
        let connection = try #require(model.activeAccountCreditConnection)
        await model.refreshAccountCredits(connection)
        let on = try #require(model.accountCreditControls.snapshot(at: connection).accounts.first)
        let send = Task { try await model.startNewRun(StartRunRequest(prompt: "Use the ordinary quota"), using: client) }
        await gate.waitForStart()
        await model.changeAccountCredits(on, at: connection)
        await gate.finish()
        _ = try await send.value
        #expect(model.accountCreditControls.snapshot(at: connection).accounts.first?.revision == "patched-off")
        let requests = await recorder.requests
        #expect(requests.map(\.method) == ["GET", "GET", "GET", "PATCH", "POST"])
        let post = try #require(requests.last)
        #expect(try object(post.body)["creditApproval"] == nil)
    }

    @Test func newTurnAndSubmittedRunAgainReadExactRevisionsButExplicitZeroOmitsThem() async throws {
        let fixture = ResourceAppFixture()
        let recorder = ResourceAppRecorder()
        fixture.handler = { request in
            await recorder.record(request)
            switch request.url.path {
            case "/v2/operations": return (200, AccountCreditFixture.catalog)
            case "/v2/account-credits":
                let second = await recorder.requests.filter { $0.url.path == request.url.path }.count > 1
                let grant = AccountCreditFixture.native(revision: second ? "current-2" : "current-1", enabled: true,
                                                        reason: "quota_blocked")
                let old = AccountCreditFixture.native(revision: "historical", enabled: true, reason: "payer_changed", profile: "old")
                return (200, AccountCreditFixture.response(grant, old, AccountCreditFixture.providerManaged))
            case "/v2/runs", "/v2/threads/t/turns": return (202, AccountCreditFixture.queued)
            default: throw URLError(.unsupportedURL)
            }
        }
        let client = fixture.gateway()
        let model = AppModel(client: client, requestNotificationAuthorization: false, loadPersistedState: false)
        model.settingsSnapshot = try JSONDecoder().decode(SettingsSnapshot.self, from: AccountCreditFixture.settings)
        _ = try await model.sendNewTurn(ThreadTurnRequest(prompt: "Proceed", mode: "agent", planRunId: "plan-original"),
                                        threadId: "t", using: client, at: .local)
        _ = try await model.startNewRun(StartRunRequest(prompt: "No paid use", paidBudget: .finite(maxUsd: 0)), using: client)
        let draft = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"prompt":"Old","creditApproval":{"client":"old-scope","revisions":["old-revision"]}}"#.utf8))
        _ = try await model.sendNewRunAgain(draft, prompt: "Fresh", access: nil, using: client, at: .local)
        let requests = await recorder.requests
        #expect(requests.filter { $0.url.path == "/v2/account-credits" }.map(\.url.query) == ["client=claudexor", "client=claudexor"])
        let posts = requests.filter { $0.method == "POST" }
        #expect(posts.count == 3)
        let bodies = try posts.map { try object($0.body) }
        #expect(bodies[0]["planRunId"] as? String == "plan-original")
        #expect((bodies[0]["creditApproval"] as? [String: Any])?["revisions"] as? [String] == ["current-1"])
        #expect(bodies[1]["creditApproval"] == nil)
        let new = try #require(bodies[2]["creditApproval"] as? [String: Any])
        #expect(new["client"] as? String == "claudexor" && new["revisions"] as? [String] == ["current-2"])
    }

    @Test func providerManagedAndUnknownRowsOfferNoChangeWhileDisabledExistingPermissionIsRevocable() throws {
        let claude = try AccountCreditFixture.row(AccountCreditFixture.providerManaged)
        let unknown = try AccountCreditFixture.row(AccountCreditFixture.unknownPayer)
        let disabled = try AccountCreditFixture.row(AccountCreditFixture.native(enabled: true, reason: "profile_disabled"))
        #expect(!claude.hasCreditAction && !unknown.hasCreditAction)
        #expect(AccountCreditPresentation.claudeUsage.absoluteString == "https://claude.ai/settings/usage")
        #expect(disabled.creditChange(client: "claudexor")?.enabled == false)
    }

    @Test func creditAvailabilitySeparatesReasonFromPermission() throws {
        let included = try AccountCreditFixture.row(AccountCreditFixture.native(enabled: true, reason: "included_usage_remaining"))
        let blocked = try AccountCreditFixture.row(AccountCreditFixture.native(enabled: true, reason: "provider_spending_blocked"))
        let unavailable = try AccountCreditFixture.row(AccountCreditFixture.native(enabled: true, reason: "credits_unavailable"))
        let previous = try AccountCreditFixture.row(AccountCreditFixture.native(enabled: true, reason: "payer_changed"))
        #expect(AccountCreditPresentation.availability(included) == "Included usage remains. Credits are not needed now.")
        #expect(AccountCreditPresentation.availability(blocked) == "The provider is blocking credit spending.")
        #expect(AccountCreditPresentation.availability(unavailable) == "The conditions for using credits are not met right now.")
        #expect(!unavailable.eligible && unavailable.creditChange(client: "claudexor")?.enabled == false)
        #expect(AccountCreditPresentation.availability(previous)?.contains("cannot be used") == true)
        #expect(previous.hasCreditAction && !previous.reportsCurrentPayer)
    }

    @Test func runEvidenceNamesOnlyAdmittedAttemptsAndDoesNotInventPayment() throws {
        let detail = try JSONDecoder().decode(RunDetail.self, from: Data(#"{"summary":{"runId":"r","state":"failed"},"attemptExecution":[{"attemptId":"try-credit","harnessId":"codex","creditAdmissions":[{"client":"claudexor","harnessId":"codex","profileId":"work","payerId":"opaque-payer-alpha"}]},{"attemptId":"try-no-credit","harnessId":"codex"}]}"#.utf8))
        let summary = RunDiagnosticsPresentation.summary(detail: detail, error: nil)
        #expect(summary.contains("try-credit") && summary.contains("Codex / work"))
        #expect(!summary.contains("try-no-credit") && !summary.contains("opaque-payer-alpha"))
        #expect(summary.contains("does not confirm that a request was sent or credits were charged"))
    }

    private func object(_ body: Data) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
    }
}
