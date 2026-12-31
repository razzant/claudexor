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
        try #require(requests.map(\.method) == ["GET", "GET", "PATCH", "PATCH"])
        for (index, expected) in [(2, "off-alpha"), (3, "on-alpha")] {
            let body = try object(requests[index].body)
            #expect(body["harnessId"] as? String == "codex" && body["profileId"] as? String == "work")
            #expect(body["revision"] as? String == expected)
            #expect(body["payerId"] as? String == "payer-abcdef")
            #expect(body["client"] as? String == "claudexor")
            #expect(body["enabled"] as? Bool == (index == 2))
        }
    }

    @Test(arguments: [
        "conflict", "timeout", "other-payer", "unchanged-revision",
        "wrong-state", "wrong-account", "duplicate", "absent",
    ])
    func unconfirmedChangeReadsOnceWithoutRepeatingPatch(ambiguity: String) async throws {
        let refused = ambiguity == "conflict" || ambiguity == "timeout"
        let readback = refused
            ? AccountCreditFixture.native(revision: "after-readback")
            : AccountCreditFixture.native(revision: "on-alpha", enabled: true, reason: nil, eligible: true)
        let duplicate = AccountCreditFixture.native(revision: "duplicate", enabled: true, reason: nil, eligible: true)
        let unconfirmed: Data = switch ambiguity {
        case "other-payer": AccountCreditFixture.response(AccountCreditFixture.native(
            payer: "payer-123456", revision: "on-beta", enabled: true, reason: nil, eligible: true))
        case "unchanged-revision": AccountCreditFixture.response(AccountCreditFixture.native(
            revision: "off-alpha", enabled: true, reason: nil, eligible: true))
        case "wrong-state": AccountCreditFixture.response(AccountCreditFixture.native(revision: "already-off"))
        case "wrong-account": AccountCreditFixture.response(AccountCreditFixture.native(
            revision: "on-other", enabled: true, reason: nil, profile: "other", eligible: true))
        case "duplicate": AccountCreditFixture.response(duplicate, duplicate)
        default: AccountCreditFixture.response()
        }
        let fixture = ResourceAppFixture()
        let recorder = ResourceAppRecorder()
        fixture.handler = { request in
            await recorder.record(request)
            switch (request.method, request.url.path) {
            case ("GET", "/v2/operations"): return (200, AccountCreditFixture.catalog)
            case ("PATCH", "/v2/account-credits"):
                if ambiguity == "timeout" { throw URLError(.timedOut) }
                if ambiguity == "conflict" { return (409, Data()) }
                return (200, unconfirmed)
            case ("GET", "/v2/account-credits"):
                return (200, await recorder.requests.count == 2
                    ? AccountCreditFixture.response(AccountCreditFixture.native())
                    : AccountCreditFixture.response(readback))
            default: throw URLError(.unsupportedURL)
            }
        }
        let controls = AccountCreditControls()
        let connection = AccountCreditConnection(location: .local, client: fixture.gateway(), generation: 0)
        await controls.refresh(connection) { true }
        let off = try #require(controls.snapshot(at: connection).accounts.first)
        await controls.change(off, at: connection) { true }
        let state = controls.snapshot(at: connection)
        let message = ambiguity == "conflict" ? "payer or permission changed" : "not confirmed"
        #expect(state.changeNotice?.contains(message) == true)
        let expected = try AccountCreditFixture.row(readback)
        #expect(state.accounts == [expected])
        #expect(!state.busy && !state.submitting)
        #expect(await recorder.requests.map { "\($0.method) \($0.url.path)" } == [
            "GET /v2/operations", "GET /v2/account-credits", "PATCH /v2/account-credits", "GET /v2/account-credits",
        ])
    }

    @Test func replacedConnectionCannotPublishOrMutateAnOldCreditRow() async throws {
        let before = ResourceAppFixture()
        let after = ResourceAppFixture()
        let gate = ResourceResponseGate()
        let sameRow = AccountCreditFixture.response(AccountCreditFixture.native(
            payer: "payer-beta", revision: "off-beta"))
        let oldRequests = ResourceAppRecorder()
        before.handler = { request in
            await oldRequests.record(request)
            if request.url.path == "/v2/operations" { return (200, AccountCreditFixture.catalog) }
            guard request.method == "GET" else { throw URLError(.unsupportedURL) }
            if await oldRequests.requests.count == 2 { return (200, sameRow) }
            await gate.pause()
            return (200, AccountCreditFixture.response(AccountCreditFixture.native()))
        }
        let recorder = ResourceAppRecorder()
        after.handler = { request in
            await recorder.record(request)
            if request.url.path == "/v2/operations" { return (200, AccountCreditFixture.catalog) }
            return (200, sameRow)
        }
        let model = AppModel(client: before.gateway(), requestNotificationAuthorization: false, loadPersistedState: false)
        let oldConnection = try #require(model.activeAccountCreditConnection)
        await model.refreshAccountCredits(oldConnection)
        let shown = try #require(model.accountCreditControls.snapshot(at: oldConnection).accounts.first)
        try #require(shown.hasCreditAction && shown.payerId == "payer-beta")
        let pending = Task { await model.refreshAccountCredits(oldConnection) }
        await gate.waitForStart()
        model.adoptClientForReconnect(after.gateway())
        let newConnection = try #require(model.activeAccountCreditConnection)
        await model.refreshAccountCredits(newConnection)
        await gate.finish()
        await pending.value
        #expect(model.accountCreditControls.snapshot(at: oldConnection).accounts.isEmpty)
        // A confirmation for the previous connection must not follow even an identical payer and revision.
        #expect(model.accountCreditControls.snapshot(at: newConnection).accounts == [shown])
        await model.changeAccountCredits(shown, at: oldConnection)
        #expect(await oldRequests.requests.map(\.method) == ["GET", "GET", "GET"])
        #expect(await recorder.requests.map(\.method) == ["GET", "GET"])
        #expect(model.accountCreditControls.snapshot(at: newConnection).accounts == [shown])
        #expect(model.accountCreditControls.snapshot(at: oldConnection).accounts.isEmpty)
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
        let stale = try #require(shown().accounts.first)
        try #require(stale.hasCreditAction && !shown().busy)
        let before = await recorder.requests.count
        await model.changeAccountCredits(stale, at: connection)
        #expect(await recorder.requests.count == before)
        _ = try await model.sendNewTurn(answer, threadId: "t", using: client, at: .local)
        #expect(shown().accounts.first?.revision == "cli-off" && shown().readProblem == nil)
        let posts = await recorder.requests.filter { $0.method == "POST" }
        try #require(posts.count == 3)
        let bodies = try posts.map { try object($0.body) }
        let approval = try #require(bodies[0]["creditApproval"] as? [String: Any])
        #expect(approval["client"] as? String == "claudexor")
        #expect(approval["revisions"] as? [String] == ["cli-on"])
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
                if await recorder.requests.filter({ $0.method == "GET" && $0.url.path == request.url.path }).count == 3 {
                    await gate.pause()
                }
                return (200, AccountCreditFixture.response(AccountCreditFixture.native(
                    revision: "old-on", enabled: true, reason: nil, eligible: true)))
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
        _ = try await model.startNewRun(StartRunRequest(prompt: "Before revocation"), using: client)
        let send = Task { try await model.startNewRun(StartRunRequest(prompt: "Use the ordinary quota"), using: client) }
        await gate.waitForStart()
        await model.changeAccountCredits(on, at: connection)
        await gate.finish()
        _ = try await send.value
        #expect(model.accountCreditControls.snapshot(at: connection).accounts.first?.revision == "patched-off")
        let requests = await recorder.requests
        try #require(requests.map(\.method) == ["GET", "GET", "GET", "POST", "GET", "PATCH", "POST"])
        let before = try object(requests[3].body)
        #expect((before["creditApproval"] as? [String: Any])?["revisions"] as? [String] == ["old-on"])
        let revoke = try object(requests[5].body)
        #expect(revoke["enabled"] as? Bool == false && revoke["revision"] as? String == "old-on")
        #expect(try object(requests[6].body)["creditApproval"] == nil)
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
        let zero = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"prompt":"Old","paidBudget":{"kind":"finite","maxUsd":0},"creditApproval":{"client":"old-scope","revisions":["old-revision"]}}"#.utf8))
        _ = try await model.sendNewRunAgain(zero, prompt: "No paid retry", access: nil, using: client, at: .local)
        let requests = await recorder.requests
        #expect(requests.filter { $0.url.path == "/v2/account-credits" }.map(\.url.query) == ["client=claudexor", "client=claudexor"])
        let posts = requests.filter { $0.method == "POST" }
        try #require(posts.count == 4)
        let bodies = try posts.map { try object($0.body) }
        #expect(bodies[0]["planRunId"] as? String == "plan-original")
        #expect((bodies[0]["creditApproval"] as? [String: Any])?["revisions"] as? [String] == ["current-1"])
        #expect(bodies[1]["creditApproval"] == nil)
        let new = try #require(bodies[2]["creditApproval"] as? [String: Any])
        #expect(new["client"] as? String == "claudexor" && new["revisions"] as? [String] == ["current-2"])
        #expect(bodies[3]["creditApproval"] == nil)
        #expect((bodies[3]["paidBudget"] as? [String: Any])?["maxUsd"] as? Double == 0)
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

    @Test(arguments: [false, true])
    func runEvidenceNamesOnlyAdmittedAttemptsAndDoesNotInventPayment(remote: Bool) async throws {
        let fixture = ResourceAppFixture()
        let body = Data(#"{"summary":{"runId":"r","state":"failed"},"attemptExecution":[{"attemptId":"try-credit","harnessId":"codex","creditAdmissions":[{"client":"claudexor","harnessId":"codex","profileId":"work","payerId":"opaque-payer-alpha"}]},{"attemptId":"try-no-credit","harnessId":"codex"}]}"#.utf8)
        fixture.handler = { request in
            guard request.method == "GET", request.url.path == "/v2/runs/r" else {
                throw URLError(.unsupportedURL)
            }
            return request.creditAdmissions == "1"
                ? (200, body)
                : (200, Data(#"{"summary":{"runId":"r","state":"failed"}}"#.utf8))
        }
        let task = AppModel.liveTask(from: try JSONDecoder().decode(RunDetail.self, from: body).summary)
        let client = fixture.gateway()
        let location: ExecutionLocationID = remote ? .remote(UUID()) : .local
        let model = AppModel(client: remote ? nil : client, requestNotificationAuthorization: false,
                             loadPersistedState: false)
        model.selectedExecutionLocation = location
        if remote {
            model.remoteClients[location] = client
            model.remoteTasks[location] = [task]
        } else {
            model.liveTasks = [task]
        }
        try #require(await model.loadRunDetail("r", locationID: location))
        let summary = try #require(model.task("r", at: location)?.diagnosticText)
        #expect(summary.contains("try-credit") && summary.contains("Codex / work"))
        #expect(!summary.contains("try-no-credit") && !summary.contains("opaque-payer-alpha"))
        #expect(summary.contains("Codex / work · credits · payer …-alpha"))
        #expect(summary.contains("does not confirm that a request was sent or that the provider charged anything"))
    }

    private func object(_ body: Data) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
    }
}
