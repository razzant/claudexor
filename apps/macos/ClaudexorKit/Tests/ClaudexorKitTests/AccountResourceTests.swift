import Foundation
import Testing
@testable import ClaudexorKit

@Suite(.serialized)
struct AccountResourceTests {
    static let facet = #"{"value":null,"source":null,"observed_at":null,"freshness":"unknown","last_attempt_at":null,"last_error":null}"#
    static let snapshot = """
    {"target":{"harness":"future-provider","profile_id":"future-default"},
     "balances":{"value":[
       {"id":"zero","label":"Credits","amount":"0","unit":"credits","currency":null,"decimal_places":null,"has_balance":false,"unlimited":false},
       {"id":"missing","label":"Balance","amount":null,"unit":"USD","currency":"USD","decimal_places":null,"has_balance":null,"unlimited":null}],
       "source":"provider","observed_at":"2026-10-09T11:00:00Z","freshness":"stale","last_attempt_at":"2026-10-09T12:00:00Z","last_error":"unavailable"},
     "spending":{"value":[{"id":"spend","label":"Monthly spend","enabled":false,"used":"12.3400","limit":"100.00","unit":"USD","currency":"USD","decimal_places":null,"resets_at":null,"reason":null}],
       "source":"provider","observed_at":"2026-10-09T12:00:00Z","freshness":"fresh","last_attempt_at":"2026-10-09T12:00:00Z","last_error":null},
     "resets":{"value":[{"id":"offer-verbatim","kind":"granted_reset","label":"Reset","description":null,"available_count":7,"eligible":null,"usable_now":null,"reason":null,"resets_at":null,"weekly_limit_applies":false,"grants":null}],
       "source":"provider","observed_at":"2026-10-09T12:00:00Z","freshness":"fresh","last_attempt_at":"2026-10-09T12:00:00Z","last_error":null},
     "diagnostics":\(facet)}
    """
    static let rich = #"{"snapshots":[],"absences":[],"refreshed_at":null,"resources":["# + snapshot + "]}"
    static let catalog = #"{"operations":[{"id":"get:quota","parameters":[{"name":"view","location":"query","enum":["resources"]}]},{"id":"post:quota","parameters":[{"name":"view","location":"query","enum":["resources"]}]},{"id":"get:credential-profiles","parameters":[{"name":"view","location":"query","enum":["resources"]}]},{"id":"post:account-resets","parameters":[]},{"id":"get:account-resets.id","parameters":[]}]}"#
    static let request = ControlAccountResetRequest(target: AccountTarget(harness: "future-provider", profileId: "future-default"), offerId: "offer-verbatim", grantId: "grant-specific")
    static func receipt(_ outcome: String) throws -> Data {
        let body = String(decoding: try JSONEncoder().encode(request), as: UTF8.self)
        return Data("""
        {"id":"reset-123","request":\(body),"state":"completed","created_at":"2026-10-09T12:00:00Z","completed_at":"2026-10-09T12:00:01Z","outcome":"\(outcome)","detail":null,"readback":{"state":"failed","attempted_at":"2026-10-09T12:00:01Z","detail":"provider unavailable"},"resources":\(rich)}
        """.utf8)
    }

    @Test func codecKeepsZeroUnknownDecimalsCountOnlyAndIndependentFreshness() throws {
        let response = try JSONDecoder().decode(ControlAccountResourcesResponse.self, from: Data(Self.rich.utf8))
        let snapshot = try #require(response.resources.first)
        #expect(snapshot.balances.value?[0].amount == "0")
        #expect(snapshot.balances.value?[1].amount == nil)
        #expect(snapshot.balances.freshness == .stale)
        #expect(snapshot.spending.freshness == .fresh)
        #expect(snapshot.spending.value?.first?.used == "12.3400")
        #expect(snapshot.spending.value?.first?.unit == "USD")
        #expect(snapshot.resets.value?.first?.availableCount == 7)
        #expect(snapshot.resets.value?.first?.grants == nil)
        #expect(try JSONDecoder().decode(ControlAccountResourcesResponse.self, from: JSONEncoder().encode(response)) == response)
    }

    @Test func richRequiresResourcesAndLegacyKeepsAbsentFieldAbsent() throws {
        let data = Data(#"{"snapshots":[],"refreshed_at":null}"#.utf8)
        let legacy = try JSONDecoder().decode(ControlQuotaResponse.self, from: data)
        #expect(legacy.resources == nil)
        #expect(throws: DecodingError.self) { try JSONDecoder().decode(ControlAccountResourcesResponse.self, from: data) }
        let encoded = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(legacy)) as? [String: Any])
        #expect(encoded["resources"] == nil)
    }

    @Test func receiptKeepsResetOutcomeSeparateFromReadback() throws {
        for outcome in ["pending", "reset", "already_redeemed", "already_used", "nothing_to_reset", "no_credit", "not_eligible", "cooldown", "unavailable", "unknown"] {
            let value = try JSONDecoder().decode(ControlAccountResetResponse.self, from: Self.receipt(outcome))
            #expect(value.outcome.confirmsReset == (outcome == "reset" || outcome == "already_redeemed"))
            #expect(value.readback.state == .failed)
            #expect(value.resources?.resources.first?.resets.value?.first?.availableCount == 7)
        }
    }

    @Test func targetedProjectionPreservesOtherAccountFacts() throws {
        let response = try JSONDecoder().decode(ControlQuotaResponse.self, from: Data(Self.rich.utf8))
        let otherData = Self.rich.replacingOccurrences(of: "future-default", with: "other-disabled")
            .replacingOccurrences(of: #""available_count":7"#, with: #""available_count":3"#)
        let other = try JSONDecoder().decode(ControlQuotaResponse.self, from: Data(otherData.utf8))
        let merged = response.replacingAccount(Self.request.target, in: other,
            reboundSinceRequest: false)
        #expect(merged.resources?.count == 2)
        #expect(merged.resources?.first == other.resources?.first)
        #expect(merged.resources?.last == response.resources?.first)
    }

    @Test func targetMergeOrdersEachFacetIncludingFailedAttemptsIndependently() throws {
        let priorJSON = Self.rich.replacingOccurrences(of: "12:00:00Z", with: "12:10:00Z")
        let prior = try JSONDecoder().decode(ControlQuotaResponse.self, from: Data(priorJSON.utf8))
        var document = try #require(JSONSerialization.jsonObject(with: Data(Self.rich.utf8)) as? [String: Any])
        var resources = try #require(document["resources"] as? [[String: Any]])
        var resets = try #require(resources[0]["resets"] as? [String: Any])
        resets["observed_at"] = "2026-10-09T15:20:00+03:00"
        resets["last_attempt_at"] = "2026-10-09T15:20:00+03:00"
        resources[0]["resets"] = resets
        document["resources"] = resources
        let incoming = try JSONDecoder().decode(ControlQuotaResponse.self, from: JSONSerialization.data(withJSONObject: document))
        // The balance observations tie. The later failed attempt wins regardless of the tie policy.
        for preferPrevious in [true, false] {
            let merged = incoming.replacingAccount(Self.request.target, in: prior,
                reboundSinceRequest: false, preferPreviousOnTie: preferPrevious)
            let resource = try #require(merged.resources?.first)
            #expect(resource.balances == prior.resources?.first?.balances)
            #expect(resource.balances.lastAttemptAt == "2026-10-09T12:10:00Z")
            #expect(resource.spending == prior.resources?.first?.spending)
            #expect(resource.resets == incoming.resources?.first?.resets)
        }
    }

    @Test func generationProtectsUndatedFactsWhileNewerAbsenceReplacesOldQuota() throws {
        let subject = #"{"harness":"future-provider","credential_route":"local_session","subject_id":"future-default"}"#
        let older = #"{"snapshots":[{"subject":\#(subject),"constraints":[],"source":"provider","observed_at":"2026-10-09T12:00:00Z","freshness":"fresh"}],"resources":[\#(Self.snapshot)]}"#
        let newer = #"{"snapshots":[],"absences":[{"subject":\#(subject),"reason":"refresh_failed","detail":"Unavailable","observed_at":"2026-10-09T12:01:00Z"}],"resources":[\#(Self.snapshot)]}"#
            .replacingOccurrences(of: "\"value\":null,\"source\":null", with: "\"value\":[{\"code\":\"newer\",\"detail\":\"Recent diagnostic\"}],\"source\":null")
        let incoming = try JSONDecoder().decode(ControlQuotaResponse.self, from: Data(older.utf8))
        let prior = try JSONDecoder().decode(ControlQuotaResponse.self, from: Data(newer.utf8))
        let merged = incoming.replacingAccount(Self.request.target, in: prior,
            reboundSinceRequest: false, preferPreviousOnTie: true)
        #expect(merged.snapshots.isEmpty && merged.absences == prior.absences)
        #expect(merged.resources?.first?.diagnostics.value?.first?.code == "newer")
    }

    @Test(arguments: ["payer_unconfirmed", "not_reported_for_confirmed_payer"])
    func financialAbsenceOutranksLaterFailuresCarryingAnOlderPayerValue(reason: String) throws {
        let target = AccountTarget(harness: "codex", profileId: "work")
        let oldJSON = Self.rich.replacingOccurrences(of: "future-provider", with: "codex")
            .replacingOccurrences(of: "future-default", with: "work")
            .replacingOccurrences(of: "\"provider\"", with: "\"codex_app_server\"")
        func quota(_ json: String) throws -> ControlQuotaResponse {
            try JSONDecoder().decode(ControlQuotaResponse.self, from: Data(json.utf8))
        }
        func cleared(error: String, checked: String) throws -> ControlQuotaResponse {
            let empty = #"{"value":null,"source":"codex_app_server","observed_at":"2026-10-09T12:10:00Z","freshness":"unknown","last_attempt_at":"\#(checked)","last_error":"\#(error)"}"#
            return try quota(#"{"snapshots":[],"resources":[{"target":{"harness":"codex","profile_id":"work"},"balances":\#(empty),"spending":\#(empty),"resets":\#(empty),"diagnostics":\#(Self.facet)}]}"#)
        }
        let clear = try cleared(error: reason, checked: "2026-10-09T12:10:00Z")
        let failureAfterClear = try cleared(error: "timeout", checked: "2026-10-09T12:30:00Z")
        // A failed refresh of old figures may land on either side of the clear's latest error.
        for check in ["12:20:00Z", "12:40:00Z"] {
            let oldNumbersCheckedLater = try quota(oldJSON
                .replacingOccurrences(of: #""last_attempt_at":"2026-10-09T12:00:00Z""#,
                                      with: #""last_attempt_at":"2026-10-09T\#(check)""#))
            let after = oldNumbersCheckedLater.replacingAccount(target, in: failureAfterClear,
                reboundSinceRequest: false, preferPreviousOnTie: true)
            #expect(after.resources?.first == failureAfterClear.resources?.first)
            let winningClear = clear.replacingAccount(target, in: oldNumbersCheckedLater, reboundSinceRequest: false)
            #expect(winningClear.resources?.first == clear.resources?.first)
        }
        let newNumbers = try quota(oldJSON
            .replacingOccurrences(of: "2026-10-09T11:00:00Z", with: "2026-10-09T12:15:00Z")
            .replacingOccurrences(of: "2026-10-09T12:00:00Z", with: "2026-10-09T12:15:00Z"))
        let newPayer = newNumbers.replacingAccount(target, in: failureAfterClear,
            reboundSinceRequest: false, preferPreviousOnTie: true)
        #expect(newPayer.resources?.first == newNumbers.resources?.first)
    }

    @Test func catalogAndGatewayUseDeclaredOperationsExactTargetMethodAndKey() async throws {
        defer { ResourceKitProtocol.handler = nil }
        let recorder = ResourceKitRecorder()
        ResourceKitProtocol.handler = { request in
            recorder.record(request)
            let path = request.url!.path
            if path == "/v2/operations" { return (200, Data(Self.catalog.utf8)) }
            if path == "/v2/credential-profiles" {
                return (200, Data(#"{"profiles":[],"quota":\#(Self.rich)}"#.utf8))
            }
            if path == "/v2/quota" { return (200, Data(Self.rich.utf8)) }
            return (200, try Self.receipt("already_redeemed"))
        }
        let client = Self.client()
        let capabilities = try await client.accountResourceCapabilities()
        #expect(capabilities.read && capabilities.refresh && capabilities.accountsSnapshot && capabilities.reset && capabilities.resetStatus)
        _ = try await client.accountResourceCapabilities()
        _ = try await client.quota(refresh: true, resources: true, target: Self.request.target)
        _ = try await client.credentialProfilesSnapshot(resources: true)
        _ = try await client.resetAccount(Self.request, idempotencyKey: "original-key")
        _ = try await client.resetAccount(Self.request, idempotencyKey: "original-key")
        _ = try await client.accountReset(id: "id/with?delimiters")
        let requests = recorder.requests
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "X-Claudexor-Quota-Sources") == "1" })
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "X-Claudexor-Profile-Reasons") == "1" })
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "X-Claudexor-Account-Order") == "1" })
        #expect(requests.filter { $0.url?.path == "/v2/operations" }.count == 1)
        let refresh = try #require(requests.first { $0.url?.path == "/v2/quota" })
        #expect(refresh.httpMethod == "POST")
        #expect(refresh.url?.query == "view=resources")
        let body = try #require(JSONSerialization.jsonObject(with: ResourceKitProtocol.body(refresh)) as? [String: Any])
        #expect((body["target"] as? [String: String]) == ["harness": "future-provider", "profile_id": "future-default"])
        let atomic = try #require(requests.first { $0.url?.path == "/v2/credential-profiles" })
        #expect(atomic.httpMethod == "GET")
        #expect(atomic.url?.query == "snapshot=true&view=resources")
        #expect(atomic.value(forHTTPHeaderField: "X-Claudexor-Attachment-Input-Limits") == "1")
        let posts = requests.filter { $0.url?.path == "/v2/account-resets" }
        #expect(posts.count == 2)
        for request in posts {
            #expect(request.httpMethod == "POST")
            #expect(request.value(forHTTPHeaderField: "Idempotency-Key") == "original-key")
            let bytes = ResourceKitProtocol.body(request)
            #expect(try JSONDecoder().decode(ControlAccountResetRequest.self, from: bytes) == Self.request)
            let sent = try #require(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
            #expect(sent["offer_id"] as? String == "offer-verbatim")
            #expect(sent["grant_id"] as? String == "grant-specific")
            #expect(sent["target"] as? [String: String] == ["harness": "future-provider", "profile_id": "future-default"])
        }
        #expect(requests.last?.httpMethod == "GET")
        #expect(requests.last?.url?.absoluteString == "https://engine.invalid/v2/account-resets/id%2Fwith%3Fdelimiters")
    }

    @Test func oldCatalogDoesNotOptInFromOperationNameAlone() async throws {
        defer { ResourceKitProtocol.handler = nil }
        ResourceKitProtocol.handler = { _ in (200, Data(#"{"operations":[{"id":"get:quota","parameters":[]}]}"#.utf8)) }
        let caps = try await Self.client().accountResourceCapabilities()
        #expect(!caps.read && !caps.refresh && !caps.reset && !caps.accountsSnapshot)
        #expect(!caps.accountCredits)
    }

    @Test func creditOperationsRequireBothMethodsAndUseCallerScope() async throws {
        defer { ResourceKitProtocol.handler = nil }
        let recorder = ResourceKitRecorder()
        let read = #"{"id":"get:account-credits","method":"GET","path":"/v2/account-credits"}"#
        let write = #"{"id":"patch:account-credits","method":"PATCH","path":"/v2/account-credits"}"#
        let catalog = #"{"operations":[\#(read),\#(write)]}"#
        let response = #"{"client":"external-host","accounts":[{"harnessId":"codex","profileId":"work","mode":"native_credits","payerId":"payer-old","payerLabel":"Previous login","enabled":true,"revision":"original","eligible":false,"reason":"payer_unconfirmed"}]}"#
        let revoked = #"{"client":"external-host","accounts":[{"harnessId":"codex","profileId":"work","mode":"native_credits","payerId":"payer-old","payerLabel":"Codex payer (…er-old)","enabled":false,"revision":"revoked","eligible":false,"reason":"consent_disabled"}]}"#
        ResourceKitProtocol.handler = { request in
            recorder.record(request)
            let reply = request.url?.path == "/v2/operations" ? catalog : request.httpMethod == "PATCH" ? revoked : response
            return (200, Data(reply.utf8))
        }
        let client = Self.client()
        #expect(try await client.accountResourceCapabilities().accountCredits)
        let observed = try await client.accountCredits(client: "external-host")
        #expect(observed.accounts.first?.payerLabel == "Previous login")
        #expect(observed.accounts.first?.eligible == false)
        let update = ControlAccountCreditsUpdateRequest(
            client: "external-host", harnessId: "codex", profileId: "work", payerId: "payer-old",
            revision: "original", enabled: false)
        let after = try await client.updateAccountCredits(update)
        #expect(after.accounts.first?.enabled == false && after.accounts.first?.revision == "revoked")
        let requests = recorder.requests
        #expect(requests.map(\.httpMethod) == ["GET", "GET", "PATCH"])
        #expect(requests.map { $0.url?.path } == ["/v2/operations", "/v2/account-credits", "/v2/account-credits"])
        #expect(requests[1].url?.query == "client=external-host")
        #expect(requests[2].value(forHTTPHeaderField: "Idempotency-Key") == nil)
        let body = try #require(JSONSerialization.jsonObject(with: ResourceKitProtocol.body(requests[2])) as? [String: Any])
        #expect(Set(body.keys) == ["client", "harnessId", "profileId", "payerId", "revision", "enabled"])
        #expect(body["client"] as? String == "external-host" && body["payerId"] as? String == "payer-old")
        #expect(body["harnessId"] as? String == "codex" && body["profileId"] as? String == "work")
        #expect(body["revision"] as? String == "original" && body["enabled"] as? Bool == false)

        ResourceKitProtocol.handler = { request in
            let other = request.httpMethod == "PATCH" ? revoked : response
            return (200, Data(other.replacingOccurrences(of: "external-host", with: "another-client").utf8))
        }
        do {
            _ = try await client.accountCredits(client: "external-host")
            Issue.record("Accepted another client's credit settings")
        } catch GatewayError.decoding {}
        do {
            _ = try await client.updateAccountCredits(update)
            Issue.record("Accepted another client's confirmation")
        } catch GatewayError.decoding {}

        let wrongPath = write.replacingOccurrences(of: "/v2/account-credits", with: "/v2/quota")
        for operations in [read, write, read + "," + wrongPath] {
            ResourceKitProtocol.handler = { _ in (200, Data(#"{"operations":[\#(operations)]}"#.utf8)) }
            let partial = try await Self.client().accountResourceCapabilities()
            #expect(!partial.accountCredits, "\(operations)")
        }
    }

    @Test func revokingClaudeGrantAfterSubscriptionBecomesUnconfirmedAcceptsOnlyExactNilReceipt() async throws {
        defer { ResourceKitProtocol.handler = nil }
        func row(harness: String = "claude", profile: String = "claude-team", enabled: Bool = false,
                 revision: String? = nil, eligible: Bool = false, reason: String? = "subscription_unconfirmed") -> String {
            let wire: (String?) -> String = { $0.map { "\"\($0)\"" } ?? "null" }
            return #"{"harnessId":"\#(harness)","profileId":"\#(profile)","mode":"native_credits","payerId":null,"payerLabel":null,"enabled":\#(enabled),"revision":\#(wire(revision)),"eligible":\#(eligible),"reason":\#(wire(reason))}"#
        }
        let client = Self.client()
        let claudeRevoke = ControlAccountCreditsUpdateRequest(
            client: "claudexor", harnessId: "claude", profileId: "claude-team",
            payerId: "org-synthetic-01", revision: "grant-on-1", enabled: false)
        let codexRevoke = ControlAccountCreditsUpdateRequest(
            client: "claudexor", harnessId: "codex", profileId: "work",
            payerId: "payer-codex-01", revision: "grant-codex-1", enabled: false)
        let claudeEnable = ControlAccountCreditsUpdateRequest(
            client: "claudexor", harnessId: "claude", profileId: "claude-team",
            payerId: "org-synthetic-01", revision: "off-1", enabled: true)
        let cases: [(String, ControlAccountCreditsUpdateRequest, String, Bool)] = [
            ("claude subscription_unconfirmed revoke", claudeRevoke, row(), true),
            ("existing payer_unconfirmed revoke", codexRevoke,
             row(harness: "codex", profile: "work", reason: "payer_unconfirmed"), true),
            ("same on codex", codexRevoke, row(harness: "codex", profile: "work"), false),
            ("wrong enabled", claudeRevoke, row(enabled: true), false),
            ("wrong eligible", claudeRevoke, row(eligible: true), false),
            ("wrong reason", claudeRevoke, row(reason: "pool_not_exhausted"), false),
            ("nil reason", claudeRevoke, row(reason: nil), false),
            ("non-nil revision", claudeRevoke, row(revision: "revoked-1"), false),
            ("invalid enable", claudeEnable, row(enabled: true), false),
            ("invalid enable disabled receipt", claudeEnable, row(), false),
        ]
        for (label, request, entry, accepted) in cases {
            let payload = Data(#"{"client":"claudexor","accounts":[\#(entry)]}"#.utf8)
            ResourceKitProtocol.handler = { _ in (200, payload) }
            if accepted {
                let confirmed = try #require(try await client.updateAccountCredits(request).accounts.first)
                #expect(!confirmed.enabled && !confirmed.eligible && confirmed.payerId == nil && confirmed.revision == nil, "\(label)")
                #expect(confirmed.reason == (request.harnessId == "claude" ? "subscription_unconfirmed" : "payer_unconfirmed"), "\(label)")
            } else {
                do {
                    _ = try await client.updateAccountCredits(request)
                    Issue.record("Unexpectedly accepted \(label)")
                } catch GatewayError.decoding {}
            }
        }
    }

    @Test func creditHeaderIsAnExplicitReadOnlyOptInAndLegacyAmountsStayUnknown() async throws {
        defer { ResourceKitProtocol.handler = nil }
        let recorder = ResourceKitRecorder()
        let credits = "X-Claudexor-Account-Credits"
        ResourceKitProtocol.handler = { request in
            recorder.record(request)
            let reply: String
            if request.value(forHTTPHeaderField: credits) == "1" {
                reply = #"{"summary":{"runId":"r","state":"failed"},"attemptExecution":[{"attemptId":"try-1","harnessId":"codex","creditAdmissions":[{"client":"external-host","harnessId":"codex","profileId":"work","payerId":"opaque"}]}]}"#
            } else if request.url?.query != nil {
                reply = #"{"summary":{"runId":"r","state":"failed"},"attemptExecution":[{"attemptId":"try-1","harnessId":"codex"}]}"#
            } else {
                reply = #"{"summary":{"runId":"r","state":"failed"}}"#
            }
            return (200, Data(reply.utf8))
        }
        let client = Self.client()
        for (earlier, admissions) in [(false, false), (true, false), (false, true), (true, true)] {
            let detail: RunDetail
            if !earlier && !admissions {
                detail = try await client.runDetail(runId: "r")
            } else {
                detail = try await client.runDetail(runId: "r", includeEarlierAssistantOutput: earlier,
                                                   includeCreditAdmissions: admissions)
            }
            let request = try #require(recorder.requests.last)
            #expect(request.httpMethod == "GET" && request.url?.path == "/v2/runs/r")
            #expect(request.value(forHTTPHeaderField: credits) == (admissions ? "1" : nil))
            #expect(request.url?.query == (earlier ? "includeEarlierAssistantOutput=true" : nil))
            #expect(request.value(forHTTPHeaderField: "X-Claudexor-Quota-Sources") == "1")
            #expect(detail.budget == nil && detail.summary.spendUsd == nil)
            if earlier || admissions {
                let attempt = try #require(detail.attemptExecution?.first)
                #expect(attempt.attemptId == "try-1")
                if admissions {
                    #expect(attempt.creditAdmissions == [CreditAdmission(
                        client: "external-host", harnessId: "codex", profileId: "work", payerId: "opaque")])
                } else {
                    #expect(attempt.creditAdmissions == nil)
                }
            } else {
                #expect(detail.attemptExecution == nil)
            }
        }
        #expect(recorder.requests.count == 4)
    }

    static func client() -> GatewayClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ResourceKitProtocol.self]
        return GatewayClient(baseURL: URL(string: "https://engine.invalid")!, token: "fixture", session: URLSession(configuration: configuration))
    }
}

private final class ResourceKitRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var recorded: [URLRequest] = []

    func record(_ request: URLRequest) { lock.withLock { recorded.append(request) } }
    var requests: [URLRequest] { lock.withLock { recorded } }
}

private final class ResourceKitProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: (@Sendable (URLRequest) throws -> (Int, Data))?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        // Match the other Kit URLProtocol fixtures: URLSession remains async,
        // while its protocol instance never crosses a Swift task boundary.
        do {
            let (status, data) = try Self.handler!(request)
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
    static func body(_ request: URLRequest) -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var result = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { break }
            result.append(buffer, count: count)
        }
        return result
    }
}
