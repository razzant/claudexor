import ClaudexorKit
import Foundation
import Testing
@testable import ClaudexorApp

/// Synthetic accounts, settings and pools for the selection rules; nothing
/// here reaches a daemon, an account or a provider.
enum AccountPolicyFixtures {
    static let features = ["role", "weeklyKeepPercent", "prioritizeExpiringBonus", "skipExtraUsage"]
    static let work = AccountPolicyKey(locationID: .local, harnessId: "claude", profileId: "work", connection: 0,
        registration: .init(credentialKind: "config_dir_login", createdAt: "2026-12-01T00:00:00Z",
                            isolationLocator: "/fixture/work"))

    static func profiles(_ names: [(String, String)] = [("work", "Claude Work"), ("spare", "Claude Spare")]) throws -> [CredentialProfileEntry] {
        let entries = names.map { id, name in
            #"""
            {"profile":{"profile_id":"\#(id)","harness_id":"claude","display_name":"\#(name)","credential_kind":"config_dir_login",
              "created_at":"2026-12-01T00:00:00Z","isolation_locator":"/fixture/\#(id)","enabled":true},
             "status":{"availability":"available","verification":"passed","detail":null,"last_verified_at":null}}
            """#
        }
        return try JSONDecoder().decode(
            [CredentialProfileEntry].self, from: Data("[\(entries.joined(separator: ","))]".utf8))
    }

    /// `supported: false` is an engine that predates the rules.
    static func settingsJSON(
        supported: Bool = true, policies: String = "{}", bonus: Bool = false, skip: Bool = false,
        features: [String] = features, harnessStored: Bool = true
    ) -> String {
        let extra = supported
            ? #","accountPolicies":\#(policies),"prioritizeExpiringBonus":\#(bonus),"skipExtraUsage":\#(skip)"#
            : ""
        let listed = features.map { "\"\($0)\"" }.joined(separator: ",")
        let support = supported ? #","profilePolicySupport":{"claude":[\#(listed)]}"# : ""
        let claude = #"""
        "claude":{"enabled":true,"nativeCredentialsEnabled":true,"defaultModel":null,"effort":null,"maxTurns":null,"maxRounds":null,"toolsAllow":[],"toolsDeny":[],"fallbackModel":null,"web":"auto","authPreference":"auto","profileLimitAction":"auto","profileOrder":"default"\#(extra)}
        """#
        return #"""
        {"sources":[],"routing":{"goal":"auto","paidFallback":"when_unavailable","qualityTiers":{},"primaryHarness":null,"eligibleHarnesses":[],"envInheritance":"mirror_native","authPreference":"auto"},
         "budget":{"paidBudgetPerRun":{"kind":"unlimited"}},"runtime":null,"interactionTimeoutMs":900000,
         "harnesses":{\#(harnessStored ? claude : "")}\#(support)}
        """#
    }

    static func settings(_ json: String) throws -> SettingsSnapshot {
        try JSONDecoder().decode(SettingsSnapshot.self, from: Data(json.utf8))
    }

    static func account(
        _ id: String, role: String = "auto", keep: Int = 0, shared: [String] = [],
        week: String? = nil, bonus: String? = nil, extra: Bool? = false, excluded: String? = nil
    ) -> String {
        let sharedIds = shared.map { "\"\($0)\"" }.joined(separator: ",")
        func quoted(_ value: String?) -> String { value.map { "\"\($0)\"" } ?? "null" }
        return #"""
        {"profile_id":"\#(id)","role":"\#(role)","weekly_keep_percent":\#(keep),"shared_with":[\#(sharedIds)],
         "weekly_resets_at":\#(quoted(week)),"bonus_expires_at":\#(quoted(bonus)),
         "extra_usage_enabled":\#(extra.map(String.init(describing:)) ?? "null"),"excluded_reason":\#(quoted(excluded))}
        """#
    }

    static func pools(
        _ accounts: [String], nextUp: String = "work", bonus: Bool = false, skip: Bool = false,
        order: String = "default"
    ) throws -> [HarnessAccountPool] {
        try JSONDecoder().decode([HarnessAccountPool].self, from: Data(
            #"[{"harness_id":"claude","next_up":{"kind":"profile","profileId":"\#(nextUp)"},"order":"\#(order)","policy":{"accounts":[\#(accounts.joined(separator: ","))],"prioritize_expiring_bonus":\#(bonus),"skip_extra_usage":\#(skip)}}]"#.utf8))
    }
}

@MainActor
struct AccountPolicyRowTests {
    private func model(settings: String, pools: [HarnessAccountPool], fresh: Bool = true) throws -> AppModel {
        let model = AppModel(client: nil, requestNotificationAuthorization: false)
        model.credentialProfiles = try AccountPolicyFixtures.profiles()
        model.accountPools = pools
        model.accountsNextUpAuthorityFresh[.local] = fresh
        model.storeSettings(try AccountPolicyFixtures.settings(settings), at: .local)
        return model
    }

    @Test func anOlderEngineAddsNothingToARow() throws {
        let pools = try JSONDecoder().decode([HarnessAccountPool].self, from: Data(
            #"[{"harness_id":"claude","next_up":{"kind":"profile","profileId":"work"},"order":"weekly_reset_first"}]"#.utf8))
        let rows = AccountsPresentation.rows(
            model: try model(settings: AccountPolicyFixtures.settingsJSON(supported: false), pools: pools))
        #expect(rows.map(\.policy) == [nil, nil])
        #expect(rows.map(\.bonusFirst) == [false, false])
        #expect(rows[0].accountOrderLine?.contains("weekly") == true)
    }

    @Test func onlySubscriptionLoginsOfferRulesEvenBeforeAnyIsStored() throws {
        let model = try model(
            settings: AccountPolicyFixtures.settingsJSON(),
            pools: try AccountPolicyFixtures.pools([AccountPolicyFixtures.account("work")]))
        model.credentialProfiles = try JSONDecoder().decode([CredentialProfileEntry].self, from: Data(#"""
        [{"profile":{"profile_id":"work","harness_id":"claude","display_name":"Work","credential_kind":"config_dir_login","enabled":true},
          "status":{"availability":"available","verification":"passed","detail":null,"last_verified_at":null}},
         {"profile":{"profile_id":"token","harness_id":"claude","display_name":"Token","credential_kind":"oauth_token","enabled":true},
          "status":{"availability":"available","verification":"passed","detail":null,"last_verified_at":null}},
         {"profile":{"profile_id":"key","harness_id":"claude","display_name":"Key","credential_kind":"api_key","enabled":true},
          "status":{"availability":"available","verification":"passed","detail":null,"last_verified_at":null}}]
        """#.utf8))
        let rows = AccountsPresentation.rows(model: model)
        #expect(rows.map { $0.policy?.support.editsAccounts ?? false } == [true, true, false])
        #expect(rows[0].policy?.support.weeklyKeep == true)
        #expect(rows[1].policy?.support.role == true)
        #expect(rows[1].policy?.support.weeklyKeep == false)
        #expect(rows[1].policy?.weekUnavailable == true)
        // A harness with no stored settings row still takes its first rule.
        model.settingsSnapshot = try AccountPolicyFixtures.settings(
            AccountPolicyFixtures.settingsJSON(harnessStored: false))
        #expect(AccountsPresentation.rows(model: model)[0].policy?.support.editsAccounts == true)
    }

    @Test func storedRulesShowAloneAndTheStricterOnesOfASharedAllowance() throws {
        let stored = #"{"work":{"role":"auto","weeklyKeepPercent":10},"spare":{"role":"reserve","weeklyKeepPercent":20}}"#
        let alone = AccountsPresentation.rows(model: try model(
            settings: AccountPolicyFixtures.settingsJSON(policies: stored),
            // A pool read before the save: a lone row follows its stored value.
            pools: try AccountPolicyFixtures.pools([
                AccountPolicyFixtures.account("work"), AccountPolicyFixtures.account("spare"),
            ])))
        #expect(alone.map { $0.policy?.role } == ["auto", "reserve"])
        #expect(alone.map { $0.policy?.keep } == [10, 20])
        #expect(alone.map { $0.policy?.sharedNames } == [[], []])

        let shared = AccountsPresentation.rows(model: try model(
            settings: AccountPolicyFixtures.settingsJSON(policies: stored),
            pools: try AccountPolicyFixtures.pools([
                AccountPolicyFixtures.account("work", role: "reserve", keep: 20, shared: ["spare"]),
                AccountPolicyFixtures.account("spare", role: "reserve", keep: 20, shared: ["work"]),
            ])))
        #expect(shared.map { $0.policy?.role } == ["reserve", "reserve"])
        #expect(shared.map { $0.policy?.keep } == [20, 20])
        // The editor still edits the row's own stored value.
        #expect(shared[0].policy?.savedRole == "auto" && shared[0].policy?.savedKeep == 10)
        let line = try #require(AccountPolicyPresentation.sharedLine(shared[0].policy?.sharedNames ?? []))
        #expect(line.contains("Claude Spare") && line.contains("shared limit"))
        #expect(AccountPolicyPresentation.sharedLine(["A", "B"])?.contains("“A” and “B”") == true)
    }

    @Test func theReasonAnAccountIsSkippedExpiresWithNextUp() throws {
        let pools = try AccountPolicyFixtures.pools([
            AccountPolicyFixtures.account("work"),
            AccountPolicyFixtures.account("spare", role: "manual", excluded: "manual only"),
        ])
        let settings = AccountPolicyFixtures.settingsJSON(policies: #"{"spare":{"role":"manual"}}"#)
        let fresh = try model(settings: settings, pools: pools)
        #expect(AccountsPresentation.rows(model: fresh)[1].policy?.excludedReason == "manual only")
        let held = try model(settings: settings, pools: pools, fresh: false)
        let row = AccountsPresentation.rows(model: held)[1]
        #expect(row.policy?.excludedReason == nil)
        // What the row is set to is not a verdict and stays.
        #expect(row.policy?.role == "manual")
    }

    @Test func nextUpNamesAnExpiringBonusBesideTheOrder() throws {
        func line(order: String, bonus: Bool) throws -> String? {
            AccountsPresentation.rows(model: try model(
                settings: AccountPolicyFixtures.settingsJSON(bonus: bonus),
                pools: try AccountPolicyFixtures.pools(
                    [AccountPolicyFixtures.account("work")], bonus: bonus, order: order)))[0].accountOrderLine
        }
        #expect(try line(order: "default", bonus: false) == nil)
        let bonus = try #require(try line(order: "default", bonus: true))
        #expect(bonus.contains("bonus") && !bonus.contains("weekly"))
        let both = try #require(try line(order: "weekly_reset_first", bonus: true))
        #expect(both.contains("weekly") && both.contains("bonus"))
    }

    @Test func theDateLineShowsTheWeekAndTheBonusSideBySide() throws {
        let utc = try #require(TimeZone(identifier: "UTC"))
        let now = try #require(ISO8601DateFormatter().date(from: "2026-12-27T00:00:00Z"))
        var policy = AccountRowPolicy(key: AccountPolicyFixtures.work)
        policy.weeklyResetsAt = "2026-12-30T09:00:00Z"
        // Nothing that would decide the pick: no line.
        #expect(AccountPolicyPresentation.dateLine(policy, now: now, timeZone: utc) == nil)
        policy.bonusExpiresAt = "2026-12-28T10:59:00.000Z"
        func dates() throws -> String {
            try #require(AccountPolicyPresentation.dateLine(policy, now: now, timeZone: utc))
        }
        let pair = try dates()
        #expect(pair.contains("Dec 30, 09:00") && pair.contains("Dec 28, 10:59"))
        policy.weeklyResetsAt = nil
        let unknown = try dates()
        #expect(unknown.contains("unknown") && unknown.contains("Dec 28, 10:59"))
        // A date already past is not an upcoming one.
        policy.bonusExpiresAt = "2026-12-26T10:59:00Z"
        policy.showsWeeklyRenewal = true
        policy.weeklyResetsAt = "2026-12-30T09:00:00Z"
        let onlyWeek = try dates()
        #expect(onlyWeek.contains("Dec 30, 09:00") && !onlyWeek.contains("Bonus"))
    }

    @Test func onlyACurrentPoolEntryCanReportAnUnknownWeek() throws {
        let f = AccountPolicyFixtures.self
        for order in ["default", "weekly_reset_first"] {
            let keep = order == "default" ? 20 : 0
            let stored = keep > 0 ? #"{"work":{"weeklyKeepPercent":20},"spare":{"weeklyKeepPercent":20}}"# : "{}"
            let model = try model(settings: f.settingsJSON(policies: stored),
                                  pools: f.pools([f.account("work", keep: keep)], order: order), fresh: false)
            let rows = AccountsPresentation.rows(model: model)
            let active = try #require(rows[0].policy)
            let absent = try #require(rows[1].policy)
            #expect(AccountPolicyPresentation.dateLine(active) == "Week renewal unknown")
            #expect(absent.keep == keep && AccountPolicyPresentation.dateLine(absent) == nil)
            model.expireAccountPolicy(at: .local)
            let stale = try #require(AccountsPresentation.rows(model: model)[0].policy)
            #expect(stale.keep == keep && AccountPolicyPresentation.dateLine(stale) == nil)
        }
    }

    @Test func losingAnOffReadingOffersReloadOnlyWhenSkippingPaidUsage() throws {
        let f = AccountPolicyFixtures.self
        for skip in [false, true] {
            let model = try model(settings: f.settingsJSON(skip: skip),
                                  pools: f.pools([f.account("work", extra: false)], skip: skip))
            let current = try #require(AccountsPresentation.rows(model: model)[0].policy)
            #expect(!current.effectiveUnknown && AccountPolicyPresentation.extraUsageLine(current) == nil)
            model.expireAccountPolicy(at: .local)
            let stale = try #require(AccountsPresentation.rows(model: model)[0].policy)
            #expect(stale.effectiveUnknown == skip)
            #expect(AccountPolicyPresentation.extraUsageLine(stale) == (skip ? "Paid extra usage unknown" : nil))
        }
    }

    @Test func extraUsageSaysUnknownOnlyWhenItWouldMatter() {
        var policy = AccountRowPolicy(key: AccountPolicyFixtures.work)
        #expect(AccountPolicyPresentation.extraUsageLine(policy) == nil)
        policy.skipsExtraUsage = true
        #expect(AccountPolicyPresentation.extraUsageLine(policy) == "Paid extra usage unknown")
        policy.extraUsageEnabled = true
        #expect(AccountPolicyPresentation.extraUsageLine(policy) == "Paid extra usage is on")
        policy.excludedReason = "manual only; pin it to use it"
        #expect(AccountPolicyPresentation.extraUsageLine(policy) == "Paid extra usage is on")
        policy.excludedReason = "paid extra usage is on; pin it to use it"
        #expect(AccountPolicyPresentation.extraUsageLine(policy) == nil)
    }

    @Test func aSkipReasonShowsItsInstantAsTheOtherDatesDo() throws {
        let utc = try #require(TimeZone(identifier: "UTC"))
        let line = try #require(AccountPolicyPresentation.excludedLine(
            "weekly reserve of 20% reached; resets 2026-12-30T09:00:00.000Z", timeZone: utc))
        #expect(line.contains("20%") && line.contains("Dec 30, 09:00") && !line.contains("T09:00"))
        let reason = "manual only; pin it to use it"
        #expect(AccountPolicyPresentation.excludedLine(reason, timeZone: utc)?.hasSuffix(reason) == true)
    }

    @Test func anEmptyOwnReserveIsNotCalledOffOnASharedLimit() {
        #expect(AccountPolicyPresentation.keepCaption(0).hasPrefix("Off."))
        #expect(AccountPolicyPresentation.keepCaption(0, shared: true).hasPrefix("None set on this account."))
        #expect(AccountPolicyPresentation.isStricter("reserve", than: "auto"))
        #expect(!AccountPolicyPresentation.isStricter("reserve", than: "manual"))
    }

    @Test func aKeepPercentIsAWholeNumberFromZeroToOneHundred() {
        for (text, value) in [("", nil), ("  ", nil), ("-0", nil), ("+0", nil), (" 35 ", 35), ("0", 0), ("100", 100), ("101", nil), ("-1", nil), ("2.5", nil), ("a", nil)] as [(String, Int?)] {
            #expect(AccountPolicyEdits.percent(text) == value, "\(text)")
        }
    }
}

@MainActor
struct AccountPolicySaveTests {
    private let key = AccountPolicyFixtures.work

    private func until(_ condition: () async -> Bool) async throws {
        for _ in 0..<400 {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        Issue.record("condition never held")
    }

    @Test func aSaveSendsThatOneAccountThenReadsThePoolAgain() async throws {
        let fixture = ResourceAppFixture()
        defer { fixture.handler = nil }
        let recorder = ResourceAppRecorder()
        let stored = AccountPolicyFixtures.settingsJSON(policies: #"{"work":{"role":"reserve"}}"#)
        fixture.handler = { request in
            await recorder.record(request)
            if request.url.path == "/v2/settings" { return (200, Data(stored.utf8)) }
            return (404, Data())
        }
        let model = AppModel(client: fixture.gateway(), requestNotificationAuthorization: false)
        model.credentialProfiles = try AccountPolicyFixtures.profiles()
        model.settingsSnapshot = try AccountPolicyFixtures.settings(AccountPolicyFixtures.settingsJSON())
        model.accountsNextUpAuthorityFresh[.local] = true

        model.accountPolicyEdits.setRole("reserve", for: key, model: model)
        try await until {
            await recorder.requests.contains { $0.url.path == "/v2/credential-profiles" }
        }
        let writes = await recorder.requests.filter { $0.method == "POST" && $0.url.path == "/v2/settings" }
        #expect(writes.count == 1)
        let body = try #require(JSONSerialization.jsonObject(with: writes[0].body) as? [String: Any])
        #expect(NSDictionary(dictionary: body) == [
            "harnesses": ["claude": ["accountPolicy": ["profileId": "work", "role": "reserve",
                "expectedRegistration": ["credential_kind": "config_dir_login", "created_at": "2026-12-01T00:00:00Z",
                                         "isolation_locator": "/fixture/work"]]]],
        ] as NSDictionary)
        #expect(model.accountPolicyEdits.drafts[key.role] == nil)
        #expect(model.settingsSnapshot?.harnesses?["claude"]?.accountPolicies?["work"]?.role == "reserve")
        #expect(model.accountsNextUpAuthorityFresh[.local] != true)
    }

    @Test func aWrongPercentNeverReachesTheEngineAndARefusedSaveKeepsTheDraft() async throws {
        let fixture = ResourceAppFixture()
        defer { fixture.handler = nil }
        let recorder = ResourceAppRecorder()
        fixture.handler = { request in
            await recorder.record(request)
            return (503, Data())
        }
        let model = AppModel(client: fixture.gateway(), requestNotificationAuthorization: false)
        model.credentialProfiles = try AccountPolicyFixtures.profiles()
        model.settingsSnapshot = try AccountPolicyFixtures.settings(AccountPolicyFixtures.settingsJSON())

        for text in ["", "120", "25.5"] {
            model.accountPolicyEdits.keepText[key] = text
            model.accountPolicyEdits.applyKeep(key, model: model)
            #expect(model.accountPolicyEdits.drafts[key.keep] == nil)
        }
        #expect(await recorder.requests.isEmpty)

        model.accountPolicyEdits.keepText[key] = "25"
        model.accountPolicyEdits.applyKeep(key, model: model)
        try await until {
            if case .failed = model.accountPolicyEdits.phase(key.keep) { return true }
            return false
        }
        #expect(model.accountPolicyEdits.drafts[key.keep]?.weeklyKeepPercent == 25)
        #expect(await recorder.requests.filter { $0.method == "POST" }.count == 1)

        model.accountPolicyEdits.retry(key.keep, model: model)
        try await until { await recorder.requests.filter { $0.method == "POST" }.count == 2 }
    }

    /// A switch changed by another client: the held pick was made without it.
    @Test func aSettingsReadExpiresANextUpPickedUnderOtherSwitches() async throws {
        func nextUpSurvives(heldBonus: Bool, heldSkip: Bool, supported: Bool = true) async throws -> Bool {
            let fixture = ResourceAppFixture()
            defer { fixture.handler = nil }
            let body = AccountPolicyFixtures.settingsJSON(supported: supported, bonus: true, skip: false)
            fixture.handler = { _ in (200, Data(body.utf8)) }
            let model = AppModel(client: fixture.gateway(), requestNotificationAuthorization: false)
            model.storeCredentialProfiles(
                try AccountPolicyFixtures.profiles(),
                accountPools: try AccountPolicyFixtures.pools(
                    [AccountPolicyFixtures.account("work")], bonus: heldBonus, skip: heldSkip),
                at: .local)
            model.accountsNextUpAuthorityFresh[.local] = true
            #expect(await model.refreshSettings(locationID: .local) == nil)
            return model.accountsNextUpAuthorityFresh[.local] == true
        }
        #expect(try await nextUpSurvives(heldBonus: true, heldSkip: false))
        #expect(try await !nextUpSurvives(heldBonus: false, heldSkip: false))
        #expect(try await !nextUpSurvives(heldBonus: true, heldSkip: true))
        #expect(try await nextUpSurvives(heldBonus: false, heldSkip: true, supported: false))
    }

    @Test func theHarnessSwitchesAreTheirOwnSettingsLanes() throws {
        let stored = try #require(try AccountPolicyFixtures.settings(
            AccountPolicyFixtures.settingsJSON(bonus: true)).harnesses?["claude"])
        let draft = HarnessSettingsDraft.from(stored)
        #expect(draft.prioritizeExpiringBonus && !draft.skipExtraUsage)
    }
}
