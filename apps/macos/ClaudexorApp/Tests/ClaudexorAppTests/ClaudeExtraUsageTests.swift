import ClaudexorKit
import Foundation
import Testing
@testable import ClaudexorApp

/// Synthetic Claude config-dir rows in the unchanged account-credit wire shape.
enum ClaudeExtraUsageFixture {
    static let longAccount = "Example Claude Team Subscription for the Research, Production and Evaluation Workspace"
    static let longPayer = "Example Organization for Research, Production and Evaluation Workloads (…c1a0de)"

    static func row(payer: String = "payer-c1a0de", revision: String = "off-claude", enabled: Bool = false,
                    reason: String? = "consent_disabled", eligible: Bool = false, label: String? = nil) -> String {
        let wireLabel = label ?? (enabled && (reason == "payer_changed" || reason == "payer_unconfirmed")
            ? "Previous payer (…\(payer.suffix(6)))" : "Claude payer (…\(payer.suffix(6)))")
        let wireReason = reason.map { "\"\($0)\"" } ?? "null"
        return #"{"harnessId":"claude","profileId":"claude-default","mode":"native_credits","payerId":"\#(payer)","payerLabel":"\#(wireLabel)","enabled":\#(enabled),"revision":"\#(revision)","eligible":\#(eligible),"reason":\#(wireReason)}"#
    }

    static func unknownPayer(profile: String = "claude-default") -> String {
        #"{"harnessId":"claude","profileId":"\#(profile)","mode":"native_credits","payerId":null,"payerLabel":null,"enabled":false,"revision":null,"eligible":false,"reason":"payer_unconfirmed"}"#
    }

    static let unconfirmedSubscription = #"{"harnessId":"claude","profileId":"claude-default","mode":"native_credits","payerId":null,"payerLabel":null,"enabled":false,"revision":null,"eligible":false,"reason":"subscription_unconfirmed"}"#

    /// (scenario, wire row, expected explanation prefix, expected action)
    static let renderModes: [(String, String, String, String?)] = [
        ("claude-current-off", row(), "Not allowed in Claudexor", "Allow Extra usage"),
        ("claude-allowed", row(revision: "on-claude", enabled: true, reason: nil, eligible: true),
         "Available after included usage runs out for the requested model", "Revoke Extra usage"),
        ("claude-pool-not-exhausted", row(revision: "on-claude", enabled: true, reason: "pool_not_exhausted"),
         "Another Claude account may still have included usage. Refresh Accounts to check.", "Revoke Extra usage"),
        ("claude-subscription-unconfirmed", unconfirmedSubscription,
         "This subscription is unsupported or unconfirmed for Extra usage. Refresh to check.", nil),
        ("claude-automatic-use-excluded", row(revision: "on-claude", enabled: true, reason: "automatic_use_excluded"),
         "Skipped for automatic selection. Pin this account or check its role and Claude settings under Harnesses.", "Revoke Extra usage"),
        ("claude-prepaid-unconfirmed", row(revision: "on-claude", enabled: true, reason: "prepaid_balance_unconfirmed"),
         "Prepaid balance isn't confirmed. Refresh or check Claude usage settings.", "Revoke Extra usage"),
        ("claude-unavailable", row(revision: "on-claude", enabled: true, reason: "paired_poll_unavailable"),
         "The remaining Extra usage allowance for this account could not be verified", "Revoke Extra usage"),
        ("claude-spending-blocked", row(revision: "on-claude", enabled: true, reason: "provider_spending_blocked"),
         "Extra usage is unavailable. Check Claude usage settings.", "Revoke Extra usage"),
        ("claude-unknown-payer", unknownPayer(), "The current payer has not been confirmed", nil),
        ("claude-allow-success", row(revision: "on-claude", enabled: true, reason: nil, eligible: true),
         "Saved. Extra usage is allowed in Claudexor for this account", "Revoke Extra usage"),
        ("claude-revoke-success", row(revision: "off-claude-2"),
         "Saved. Extra usage is no longer allowed in Claudexor for this account", "Allow Extra usage"),
        ("claude-long-labels", row(label: longPayer), "Not allowed in Claudexor", "Allow Extra usage"),
    ]

    static func readback(_ scenario: String, _ credit: ControlAccountCredit) -> String? {
        scenario.hasSuffix("-success") ? AccountCreditPresentation.readback(credit) : nil
    }

    /// Provider resource facet each render scenario pairs with: `spending-blocked`
    /// renders an unenabled Extra usage facet; `unavailable` has a failed
    /// spending read; `subscription-unconfirmed` reports an unsupported plan;
    /// `prepaid-unconfirmed` is a personal plan without a confirmed prepaid balance.
    enum Provider { case on, off, unread, unsupportedPlan, personalPrepaidUnconfirmed }
    static func provider(_ scenario: String) -> Provider {
        if scenario.hasSuffix("spending-blocked") { return .off }
        if scenario.hasSuffix("unavailable") { return .unread }
        if scenario.hasSuffix("subscription-unconfirmed") { return .unsupportedPlan }
        if scenario.hasSuffix("prepaid-unconfirmed") { return .personalPrepaidUnconfirmed }
        return .on
    }

    /// Synthetic Claude snapshot matching `parseClaudeOauthUsage` and
    /// `parseClaudeAccountResources`: 5-hour window spent, 7-day window open,
    /// and 12.00 USD of a 100.00 USD monthly extra-usage cap used (`minor` units,
    /// `decimal_places: 2`, `resets_at: null`).
    static func quota(_ provider: Provider, now: Date = Date()) throws -> ControlQuotaResponse {
        func at(_ hours: Double) -> String { ISO8601DateFormatter().string(from: now.addingTimeInterval(hours * 3600)) }
        let planLabel = switch provider {
        case .unsupportedPlan: "enterprise"
        case .personalPrepaidUnconfirmed: "max"
        default: "team"
        }
        let spendingFresh = provider != .unread
        let enabled = provider == .off ? "false" : "true"
        let reason = provider == .off ? #""Extra usage is disabled for this account""# : "null"
        let balances = provider == .personalPrepaidUnconfirmed
            ? #"{"value":null,"source":"claude_prepaid","observed_at":null,"freshness":"unknown","last_attempt_at":"\#(at(-0.05))","last_error":"balance_read_unavailable"}"#
            : #"{"value":null,"source":null,"observed_at":null,"freshness":"unknown","last_attempt_at":null,"last_error":null}"#
        let spendingValue = provider == .unsupportedPlan
            ? "[]"
            : #"[{"id":"extra_usage","label":"Monthly extra usage","enabled":\#(enabled),"used":"1200","limit":"10000","unit":"minor","currency":"USD","decimal_places":2,"resets_at":null,"reason":\#(reason)}]"#
        let json = #"""
        {"snapshots":[{"subject":{"harness":"claude","credential_route":"vendor_native","plan_label":"\#(planLabel)","subject_id":"claude-default"},"constraints":[{"id":"five_hour","label":"5 hour","used_ratio":1,"window_seconds":18000,"resets_at":"\#(at(2.5))","cooldown_until":null},{"id":"seven_day","label":"7 day","used_ratio":0.42,"window_seconds":604800,"resets_at":"\#(at(80))","cooldown_until":null}],"source":"claude_oauth_usage","observed_at":"\#(at(-0.05))","freshness":"fresh"}],"absences":[],"refreshed_at":null,"resources":[
          {"target":{"harness":"claude","profile_id":"claude-default"},
           "balances":\#(balances),
           "spending":{"value":\#(spendingValue),"source":"claude_oauth_usage","observed_at":"\#(at(spendingFresh ? -0.05 : -3))","freshness":"\#(spendingFresh ? "fresh" : "stale")","last_attempt_at":"\#(at(-0.05))","last_error":\#(spendingFresh ? "null" : #""refresh_failed""#)},
           "resets":{"value":[],"source":"claude_oauth_usage","observed_at":"\#(at(-0.05))","freshness":"fresh","last_attempt_at":"\#(at(-0.05))","last_error":null},
           "diagnostics":{"value":null,"source":null,"observed_at":null,"freshness":"unknown","last_attempt_at":null,"last_error":null}}
        ]}
        """#
        return try JSONDecoder().decode(ControlQuotaResponse.self, from: Data(json.utf8))
    }

    @MainActor
    static func row(long: Bool, quota: ControlQuotaResponse) throws -> AccountRowModel {
        let identityPlan = switch quota.snapshots.first?.subject.planLabel {
        case "enterprise": "claude_enterprise"
        case "max": "claude_max"
        default: "claude_team"
        }
        return AccountRowModel(id: "fixture-claude", displayName: long ? longAccount : "Claude Work", harnessId: "claude",
            family: .claude, readiness: .ready, verified: true, profileId: "claude-default", detail: "Verified",
            quotaGroups: QuotaPresentation.groups(from: quota.snapshots), enabled: true, nextUp: false,
            identity: try JSONDecoder().decode(AccountIdentity.self,
                from: Data(#"{"email":"member@example.test","plan":"\#(identityPlan)"}"#.utf8)))
    }
}

@MainActor @Suite(.serialized)
struct ClaudeExtraUsageTests {
    @Test func claudeWordingNamesExtraUsageOrderPinningRunningSessionsAndExternalControls() throws {
        let off = try AccountCreditFixture.row(ClaudeExtraUsageFixture.row())
        #expect(off.hasCreditAction && AccountCreditPresentation.status(off) == "Not allowed in Claudexor")
        #expect(AccountCreditPresentation.allowAction(off) == "Allow Extra usage")
        #expect(AccountCreditPresentation.confirmationTitle(off) == "Allow Extra usage after included usage?")
        let text = AccountCreditPresentation.confirmation(off, account: ClaudeExtraUsageFixture.longAccount,
                                                          payer: try #require(off.payerLabel))
        for part in [
            "Account: \(ClaudeExtraUsageFixture.longAccount)", "Payer: Claude payer (…c1a0de)",
            "app and CLI requests, background work included",
            "for the requested model runs out on every enabled automatic Claude account, reserves included",
            "pinned here never switches accounts and follows the same rule",
            "manual-only and disabled accounts don't count",
            "Team organization's balance may be hidden",
            "Claudexor can try while this member's allowance remains",
            "Anthropic may refuse or charge",
            "charge running work regardless of this permission",
            "Several requests can use Extra usage",
            "doesn't cap Anthropic's charges",
            "fails that run's budget verification",
            "it shows as unknown",
            "Stays on until revoked",
            "Claude spend limits, auto-reload, Extra usage and Fast settings",
        ] {
            #expect(text.contains(part), "\(part)")
        }
        let allowed = try AccountCreditFixture.row(ClaudeExtraUsageFixture.row(enabled: true, reason: nil, eligible: true))
        #expect(AccountCreditPresentation.status(allowed) == "Allowed in Claudexor")
        let saved = try AccountCreditFixture.row(ClaudeExtraUsageFixture.row(enabled: true, reason: "payer_unconfirmed"))
        #expect(AccountCreditPresentation.status(saved) == "Saved in Claudexor")
        #expect(AccountCreditPresentation.availability(allowed)?.contains("reserves included") == true)
        #expect(AccountCreditPresentation.revokeHelp(allowed)
            == "Turn off Claudexor's permission on this account. Started work and Claude's Extra usage settings are unchanged.")
        for (reason, expected) in [
            ("pool_not_exhausted", "Another Claude account may still have included usage. Refresh Accounts to check."),
            ("included_usage_unconfirmed", "This account may still have included usage. Refresh to check."),
            ("automatic_use_excluded", "Skipped for automatic selection. Pin this account or check its role and Claude settings under Harnesses."),
            ("prepaid_balance_unconfirmed", "Prepaid balance isn't confirmed. Refresh or check Claude usage settings."),
            ("model_allowance_unconfirmed", "Included allowance for this model isn't confirmed. Choose an included model or refresh."),
            ("auth_revoked", "Sign-in needs attention on this account. Log in again or refresh Accounts."),
            ("capability_refused", "A model or capability isn't available on this account. Choose another model or check this account."),
            ("verification_failed", "Account verification failed. Refresh Accounts or log in again."),
            ("paired_poll_unavailable", "The remaining Extra usage allowance for this account could not be verified. Refresh to check again."),
            ("credits_unavailable", "The conditions for using Extra usage are not met right now."),
            ("owner_reserve", "The configured reserve prevents Extra usage now."),
            ("quota_blocked", "A Claude limit prevents Extra usage now."),
            ("provider_spending_blocked", "Extra usage is unavailable. Check Claude usage settings."),
            ("included_usage_remaining", "Included usage remains. Extra usage is not needed now."),
            ("something_new", "Extra usage is not available for continuation now."),
        ] {
            let row = try AccountCreditFixture.row(ClaudeExtraUsageFixture.row(enabled: true, reason: reason))
            #expect(AccountCreditPresentation.availability(row) == expected, "\(reason)")
            #expect(row.creditChange(client: "claudexor")?.enabled == false)
        }
        let unconfirmedOff = try AccountCreditFixture.row(ClaudeExtraUsageFixture.unconfirmedSubscription)
        #expect(!unconfirmedOff.hasCreditAction && unconfirmedOff.creditChange(client: "claudexor") == nil)
        #expect(AccountCreditPresentation.status(unconfirmedOff) == "Not allowed in Claudexor")
        #expect(AccountCreditPresentation.availability(unconfirmedOff)
            == "This subscription is unsupported or unconfirmed for Extra usage. Refresh to check.")
        let savedUnconfirmed = try AccountCreditFixture.row(
            ClaudeExtraUsageFixture.row(enabled: true, reason: "subscription_unconfirmed"))
        #expect(savedUnconfirmed.creditChange(client: "claudexor")?.enabled == false)
        #expect(AccountCreditPresentation.readback(allowed)
            == "Saved. Extra usage is allowed in Claudexor for this account. What Anthropic charges still follows the Extra usage settings at Claude.")
        #expect(AccountCreditPresentation.readback(off)
            == "Saved. Extra usage is no longer allowed in Claudexor for this account. Started work and Claude's Extra usage settings are unchanged.")
    }

    @Test func syntheticClaudeQuotaFixtureMatchesProducerResourceShape() throws {
        let quota = try ClaudeExtraUsageFixture.quota(.on)
        let snapshot = try #require(quota.snapshots.first)
        #expect(snapshot.subject.credentialRoute == "vendor_native")
        #expect(snapshot.subject.planLabel == "team")
        #expect(snapshot.source == "claude_oauth_usage")
        #expect(snapshot.constraints.map(\.label) == ["5 hour", "7 day"])
        let spending = try #require(quota.resources?.first?.spending)
        #expect(spending.source == "claude_oauth_usage")
        let extra = try #require(spending.value?.first)
        #expect(extra.id == "extra_usage" && extra.label == "Monthly extra usage")
        #expect(extra.unit == "minor" && extra.currency == "USD" && extra.decimalPlaces == 2 && extra.resetsAt == nil)
        #expect(AccountResourcePresentation.amount(extra.used, unit: extra.unit, currency: extra.currency,
                                                   decimalPlaces: extra.decimalPlaces) == "12.00 USD")
        #expect(AccountResourcePresentation.amount(extra.limit, unit: extra.unit, currency: extra.currency,
                                                   decimalPlaces: extra.decimalPlaces) == "100.00 USD")
    }

    @Test func codexWordingIsUnchanged() throws {
        let off = try AccountCreditFixture.row(AccountCreditFixture.native())
        let allowed = try AccountCreditFixture.row(AccountCreditFixture.native(enabled: true, reason: nil, eligible: true))
        #expect(AccountCreditPresentation.status(off) == "Credits off" && AccountCreditPresentation.status(allowed) == "Credits allowed")
        #expect(AccountCreditPresentation.allowAction(off) == "Allow credits")
        #expect(AccountCreditPresentation.confirmationTitle(off) == "Allow credits after included usage?")
        #expect(AccountCreditPresentation.confirmation(off, account: "A", payer: "P")
            == AccountCreditPresentation.confirmation(account: "A", payer: "P"))
        #expect(AccountCreditPresentation.availability(allowed) == "Available after included usage, subject to the run's limits.")
        #expect(AccountCreditPresentation.revokeHelp(allowed)
            == "Revoke for future requests without changing provider auto-reload or stopping work already started.")
        #expect(AccountCreditPresentation.readback(allowed)
            == "Saved. Credits are allowed in Claudexor for this account. Manage credit auto-reload with the provider.")
        #expect(AccountCreditPresentation.readback(off)
            == "Saved. Credits are no longer allowed in Claudexor for this account. Started work and provider auto-reload are unchanged.")
        for (reason, expected) in [
            ("paired_poll_unavailable", "The current balance could not be verified. Refresh to check again."),
            ("owner_reserve", "The configured reserve prevents credit use now."),
            ("quota_blocked", "A provider limit prevents credit use now."),
            ("provider_spending_blocked", "The provider is blocking credit spending."),
            ("pool_not_exhausted", "Credits are not available for continuation now."),
            ("something_new", "Credits are not available for continuation now."),
        ] {
            let row = try AccountCreditFixture.row(AccountCreditFixture.native(enabled: true, reason: reason))
            #expect(AccountCreditPresentation.availability(row) == expected)
        }
    }

    @Test func providerManagedClaudeStaysInformationOnly() throws {
        let old = try AccountCreditFixture.row(AccountCreditFixture.providerManaged)
        #expect(!old.hasCreditAction && old.creditChange(client: "claudexor") == nil)
        #expect(AccountCreditPresentation.isClaude(old))
    }

    @Test func claudeAllowAndRevokeSendExactBindingAndReadBackConfirmedChange() async throws {
        let fixture = ResourceAppFixture()
        let recorder = ResourceAppRecorder()
        fixture.handler = { request in
            await recorder.record(request)
            switch (request.method, request.url.path) {
            case ("GET", "/v2/operations"): return (200, AccountCreditFixture.catalog)
            case ("GET", "/v2/account-credits"):
                return (200, AccountCreditFixture.response(ClaudeExtraUsageFixture.row(), AccountCreditFixture.native()))
            case ("PATCH", "/v2/account-credits"):
                let body = String(decoding: request.body, as: UTF8.self)
                let claude = body.contains(#""enabled":true"#)
                    ? ClaudeExtraUsageFixture.row(revision: "on-claude", enabled: true, reason: nil, eligible: true)
                    : ClaudeExtraUsageFixture.row(revision: "off-claude-2")
                return (200, AccountCreditFixture.response(claude, AccountCreditFixture.native()))
            default: throw URLError(.unsupportedURL)
            }
        }
        let model = AppModel(client: fixture.gateway(), requestNotificationAuthorization: false, loadPersistedState: false)
        let connection = try #require(model.activeAccountCreditConnection)
        func state() -> AccountCreditControls.Snapshot { model.accountCreditControls.snapshot(at: connection) }
        func claude() throws -> ControlAccountCredit { try #require(state().accounts.first { $0.harnessId == "claude" }) }
        await model.refreshAccountCredits(connection)
        let off = try claude()
        #expect(off.hasCreditAction && !state().changeConfirmed)
        await model.changeAccountCredits(off, at: connection)
        let on = try claude()
        #expect(on.enabled && on.revision == "on-claude")
        #expect(state().changeConfirmed && state().changeNotice == nil)
        #expect(state().changeTarget == AccountTarget(harness: "claude", profileId: "claude-default"))
        await model.changeAccountCredits(on, at: connection)
        #expect(try !claude().enabled && state().changeConfirmed)
        await model.refreshAccountCredits(connection)
        #expect(!state().changeConfirmed && state().changeTarget == nil)
        let patches = await recorder.requests.filter { $0.method == "PATCH" }
        try #require(patches.count == 2)
        for (index, (revision, enabled)) in [("off-claude", true), ("on-claude", false)].enumerated() {
            let body = try #require(JSONSerialization.jsonObject(with: patches[index].body) as? [String: Any])
            #expect(body["client"] as? String == "claudexor" && body["harnessId"] as? String == "claude")
            #expect(body["profileId"] as? String == "claude-default" && body["payerId"] as? String == "payer-c1a0de")
            #expect(body["revision"] as? String == revision && body["enabled"] as? Bool == enabled)
        }
    }

    @Test func rejectedClaudeChangeShowsNoSuccessReadback() async throws {
        let fixture = ResourceAppFixture()
        let recorder = ResourceAppRecorder()
        fixture.handler = { request in
            await recorder.record(request)
            switch (request.method, request.url.path) {
            case ("GET", "/v2/operations"): return (200, AccountCreditFixture.catalog)
            case ("GET", "/v2/account-credits"):
                let firstRead = await recorder.requests.filter { $0.url.path == "/v2/account-credits" && $0.method == "GET" }.count == 1
                return (200, AccountCreditFixture.response(
                    firstRead ? ClaudeExtraUsageFixture.row() : ClaudeExtraUsageFixture.unconfirmedSubscription,
                    AccountCreditFixture.native()))
            case ("PATCH", "/v2/account-credits"): return (403, Data())
            default: throw URLError(.unsupportedURL)
            }
        }
        let controls = AccountCreditControls()
        let connection = AccountCreditConnection(location: .local, client: fixture.gateway(), generation: 0)
        await controls.refresh(connection) { true }
        let claudeOff = try #require(controls.snapshot(at: connection).accounts.first { $0.harnessId == "claude" })
        await controls.change(claudeOff, at: connection) { true }
        let afterClaude = controls.snapshot(at: connection)
        #expect(!afterClaude.changeConfirmed)
        #expect(afterClaude.changeNotice
            == "Claudexor couldn't change this permission. Check your subscription, account status and Routing settings.")
        #expect(afterClaude.accounts.first { $0.harnessId == "claude" }?.reason == "subscription_unconfirmed")
        let codexOff = try #require(afterClaude.accounts.first { $0.harnessId == "codex" })
        await controls.change(codexOff, at: connection) { true }
        let afterCodex = controls.snapshot(at: connection)
        #expect(!afterCodex.changeConfirmed)
        #expect(afterCodex.changeNotice == "The engine's paid fallback policy does not allow this change.")
    }

    @Test func newRequestsCarryEnabledClaudeRevisionWithTheCodexOne() async throws {
        let fixture = ResourceAppFixture()
        let recorder = ResourceAppRecorder()
        fixture.handler = { request in
            await recorder.record(request)
            switch request.url.path {
            case "/v2/operations": return (200, AccountCreditFixture.catalog)
            case "/v2/account-credits":
                return (200, AccountCreditFixture.response(
                    ClaudeExtraUsageFixture.row(revision: "claude-on", enabled: true, reason: "pool_not_exhausted"),
                    AccountCreditFixture.native(revision: "codex-on", enabled: true, reason: nil, eligible: true),
                    ClaudeExtraUsageFixture.unknownPayer(profile: "claude-secondary")))
            case "/v2/runs": return (202, AccountCreditFixture.queued)
            default: throw URLError(.unsupportedURL)
            }
        }
        let client = fixture.gateway()
        let model = AppModel(client: client, requestNotificationAuthorization: false, loadPersistedState: false)
        model.settingsSnapshot = try JSONDecoder().decode(SettingsSnapshot.self, from: AccountCreditFixture.settings)
        _ = try await model.startNewRun(StartRunRequest(prompt: "Work"), using: client)
        let post = try #require(await recorder.requests.last { $0.method == "POST" })
        let body = try #require(JSONSerialization.jsonObject(with: post.body) as? [String: Any])
        let approval = try #require(body["creditApproval"] as? [String: Any])
        #expect(approval["client"] as? String == "claudexor")
        #expect(approval["revisions"] as? [String] == ["claude-on", "codex-on"])
    }

    @Test func runDiagnosticsNameExtraUsageWithoutClaimingACharge() throws {
        let body = Data(#"{"summary":{"runId":"r","state":"failed"},"attemptExecution":[{"attemptId":"try-claude","harnessId":"claude","creditAdmissions":[{"client":"claudexor","harnessId":"claude","profileId":"work","payerId":"opaque-payer-c1a0de"}]}]}"#.utf8)
        let detail = try JSONDecoder().decode(RunDetail.self, from: body)
        let text = RunDiagnosticsPresentation.summary(detail: detail, error: nil)
        #expect(text.contains("# Paid continuation") && text.contains("Claude / work · Extra usage · payer …c1a0de · Claudexor"))
        #expect(text.contains("does not confirm that a request was sent or that the provider charged anything"))
        #expect(!text.contains("opaque-payer"))
    }
}
