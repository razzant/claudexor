import ClaudexorKit
import Foundation
import Observation
import Testing
@testable import ClaudexorApp

@Suite(.timeLimit(.minutes(1)))
@MainActor
struct AccountPolicyInteractionTests {
    private let f = AccountPolicyFixtures.self
    private let key = AccountPolicyFixtures.work

    private func posted(_ recorder: ResourceAppRecorder) async throws -> [AccountPolicyUpdate] {
        struct Request: Decodable { let harnesses: [String: HarnessSettingsPatch] }
        return try await recorder.requests.filter { $0.url.path == "/v2/settings" && $0.method == "POST" }
            .map { request in
                let body = try JSONDecoder().decode(Request.self, from: request.body)
                return try #require(body.harnesses["claude"]?.accountPolicy)
            }
    }

    // A POST may still have a newer edit queued behind it. Observe the reducer
    // through the trailing save, even if the first response has already arrived.
    private func settledPhase(_ edits: AccountPolicyEdits, for lane: AccountPolicyKey.Lane) async throws -> SettingsLanePhase {
        let phases = Observations { edits.phase(lane) }
        for await phase in phases where phase != .queued && phase != .saving {
            return phase
        }
        throw CancellationError()
    }

    private func waitForSave(_ model: AppModel, for target: AccountPolicyKey? = nil) async throws {
        let key = target ?? self.key
        for lane in [key.keep, key.role] {
            let phase = try await settledPhase(model.accountPolicyEdits, for: lane)
            try #require(phase == .saved || phase == .clean)
            try #require(model.accountPolicyEdits.drafts[lane] == nil)
        }
    }

    @Test func aPauseAndARoleChangeNeverApplyAPartialPercentage() async throws {
        let local = ResourceAppFixture()
        defer { local.handler = nil }
        let recorder = ResourceAppRecorder()
        let stored = f.settingsJSON(policies: #"{"work":{"weeklyKeepPercent":20}}"#)
        let reserved = f.settingsJSON(policies: #"{"work":{"role":"reserve","weeklyKeepPercent":20}}"#)
        let cleared = f.settingsJSON(policies: #"{"work":{"role":"reserve"}}"#)
        local.handler = { request in
            guard request.url.path == "/v2/settings" else { return (404, Data()) }
            await recorder.record(request)
            let answer = await recorder.requests.count == 1 ? reserved : cleared
            return (200, Data(answer.utf8))
        }
        let model = AppModel(client: local.gateway(), requestNotificationAuthorization: false)
        model.credentialProfiles = try f.profiles()
        model.settingsSnapshot = try f.settings(stored)
        let edits = model.accountPolicyEdits
        for text in ["", "2"] {
            edits.keepText[key] = text
            try await Task.sleep(for: .milliseconds(750))
            #expect(try await posted(recorder).isEmpty)
        }
        edits.setRole("reserve", for: key, model: model)
        try await waitForSave(model)
        #expect(edits.keepText[key] == "2")
        #expect(try await posted(recorder) == [
            .init(profileId: "work", role: "reserve", expectedRegistration: key.registration),
        ])
        edits.keepText[key] = "0"
        edits.applyKeep(key, model: model)
        edits.applyKeep(key, model: model)
        try await waitForSave(model)
        #expect(try await posted(recorder) == [
            .init(profileId: "work", role: "reserve", expectedRegistration: key.registration),
            .init(profileId: "work", weeklyKeepPercent: 0, expectedRegistration: key.registration),
        ])
    }

    @Test func lastSubmittedPairWinsWhileTheFirstSaveIsOutstandingAndNewTypingSurvives() async throws {
        let local = ResourceAppFixture(), remote = ResourceAppFixture()
        defer { local.handler = nil; remote.handler = nil }
        let recorder = ResourceAppRecorder(), elsewhere = ResourceAppRecorder()
        let gate = ResourceResponseGate()
        let first = f.settingsJSON(policies: #"{"work":{"weeklyKeepPercent":20}}"#)
        let last = f.settingsJSON(policies: #"{"work":{"role":"reserve","weeklyKeepPercent":31}}"#)
        local.handler = { request in
            guard request.url.path == "/v2/settings" else { return (404, Data()) }
            await recorder.record(request)
            if await recorder.requests.count == 1 {
                await gate.pause()
                return (200, Data(first.utf8))
            }
            return (200, Data(last.utf8))
        }
        remote.handler = { request in await elsewhere.record(request); return (404, Data()) }
        let model = AppModel(client: local.gateway(), requestNotificationAuthorization: false)
        model.credentialProfiles = try f.profiles()
        model.settingsSnapshot = try f.settings(f.settingsJSON())
        let location = ExecutionLocationID.remote(UUID())
        model.remoteClients[location] = remote.gateway()
        model.remoteSettingsSnapshots[location] = model.settingsSnapshot
        let edits = model.accountPolicyEdits
        edits.keepText[key] = "20"
        edits.applyKeep(key, model: model)
        try #require(edits.drafts[key.keep] != nil)
        await gate.waitForStart()
        edits.setRole("manual", for: key, model: model)
        edits.keepText[key] = "31"
        edits.applyKeep(key, model: model)
        edits.setRole("reserve", for: key, model: model)
        edits.keepText[key] = "5"
        model.draftExecutionLocation = location
        edits.applyKeep(key, model: model)
        await gate.finish()
        try await waitForSave(model)
        let updates = try await posted(recorder)
        #expect(updates.compactMap(\.role) == ["reserve"])
        #expect(updates.compactMap(\.weeklyKeepPercent) == [20, 31])
        #expect(updates.count == 3)
        #expect(updates.allSatisfy { $0.expectedRegistration == key.registration })
        #expect(edits.keepText[key] == "5")
        #expect(await elsewhere.requests.isEmpty)
        #expect(model.activeSettingsSnapshot?.harnesses?["claude"]?.accountPolicies?.isEmpty == true)

        model.draftExecutionLocation = .local
        model.settingsEpoch += 1
        model.retireAccountsRequests(at: .local)
        #expect(edits.keepText[key] == nil)
        edits.setRole("manual", for: key, model: model)
        #expect(edits.drafts[key.role] == nil)
    }

    @Test func roleAndKeepDoNotOverwriteAnExternalEditToTheOtherField() async throws {
        let local = ResourceAppFixture()
        defer { local.handler = nil }
        let recorder = ResourceAppRecorder()
        // The first POST encounters a reserve raised by the CLI from 20 to 40.
        // Before the next, the CLI makes this account manual-only.
        let afterRole = f.settingsJSON(policies: #"{"work":{"role":"reserve","weeklyKeepPercent":40}}"#)
        let afterKeep = f.settingsJSON(policies: #"{"work":{"role":"manual","weeklyKeepPercent":30}}"#)
        local.handler = { request in
            guard request.url.path == "/v2/settings" else { return (404, Data()) }
            await recorder.record(request)
            let answer = await recorder.requests.count == 1 ? afterRole : afterKeep
            return (200, Data(answer.utf8))
        }
        let model = AppModel(client: local.gateway(), requestNotificationAuthorization: false)
        model.credentialProfiles = try f.profiles()
        model.settingsSnapshot = try f.settings(f.settingsJSON(policies: #"{"work":{"weeklyKeepPercent":20}}"#))
        let edits = model.accountPolicyEdits
        edits.setRole("reserve", for: key, model: model)
        try await waitForSave(model)
        #expect(model.settingsSnapshot?.harnesses?["claude"]?.accountPolicies?["work"]?.weeklyKeepPercent == 40)
        edits.keepText[key] = "30"
        edits.applyKeep(key, model: model)
        try await waitForSave(model)
        #expect(model.settingsSnapshot?.harnesses?["claude"]?.accountPolicies?["work"]?.role == "manual")
        #expect(try await posted(recorder) == [
            .init(profileId: "work", role: "reserve", expectedRegistration: key.registration),
            .init(profileId: "work", weeklyKeepPercent: 30, expectedRegistration: key.registration),
        ])
    }

    @Test func claudeSetupTokenSavesOnlyARole() async throws {
        let engine = ResourceAppFixture()
        defer { engine.handler = nil }
        let recorder = ResourceAppRecorder()
        let stored = f.settingsJSON(policies: #"{"work":{"role":"manual"}}"#)
        engine.handler = { request in
            guard request.url.path == "/v2/settings" else { return (404, Data()) }
            await recorder.record(request)
            return (200, Data(stored.utf8))
        }
        let model = AppModel(client: engine.gateway(), requestNotificationAuthorization: false)
        model.settingsSnapshot = try f.settings(f.settingsJSON())
        model.credentialProfiles = try JSONDecoder().decode([CredentialProfileEntry].self, from: Data(#"""
        [{"profile":{"profile_id":"work","harness_id":"claude","display_name":"Setup","credential_kind":"oauth_token",
                     "secret_ref":"claude_oauth:work","enabled":true},
          "status":{"availability":"available","verification":"passed","detail":null,"last_verified_at":null}}]
        """#.utf8))
        let policy = try #require(AccountsPresentation.rows(model: model).first?.policy)
        let key = policy.key
        #expect(policy.support.role && !policy.support.weeklyKeep)
        #expect(key.registration.secretRef == "claude_oauth:work")
        model.accountPolicyEdits.keepText[key] = "20"
        model.accountPolicyEdits.applyKeep(key, model: model)
        #expect(model.accountPolicyEdits.drafts[key.keep] == nil)
        model.accountPolicyEdits.setRole("manual", for: key, model: model)
        try await waitForSave(model, for: key)
        #expect(try await posted(recorder) == [
            .init(profileId: "work", role: "manual", expectedRegistration: key.registration),
        ])
    }

    @Test func aReplacementInTheSameFolderRejectsOldControlsAndRetiresDrafts() async throws {
        let engine = ResourceAppFixture()
        defer { engine.handler = nil }
        let recorder = ResourceAppRecorder()
        engine.handler = { request in await recorder.record(request); return (503, Data()) }
        let model = AppModel(client: engine.gateway(), requestNotificationAuthorization: false)
        model.settingsSnapshot = try f.settings(f.settingsJSON())
        model.credentialProfiles = try f.profiles()
        let old = try #require(AccountsPresentation.rows(model: model).first?.policy?.key)
        let edits = model.accountPolicyEdits
        edits.keepText[old] = "0"
        edits.setRole("auto", for: old, model: model)
        let phase = try await settledPhase(edits, for: old.role)
        guard case .failed = phase else {
            Issue.record("Expected the rejected role save to fail, got \(phase)")
            return
        }
        try #require(edits.drafts[old.role] != nil)
        let renamed = try f.profiles([("work", "Renamed")])
        model.storeCredentialProfiles(renamed, accountPools: [], at: .local)
        #expect(edits.keepText[old] == "0" && edits.drafts[old.role] != nil)
        let replaced = String(decoding: try JSONEncoder().encode(renamed), as: UTF8.self)
            .replacingOccurrences(of: "2026-12-01", with: "2026-12-02")
        let rows = try JSONDecoder().decode([CredentialProfileEntry].self, from: Data(replaced.utf8))
        model.storeCredentialProfiles(rows, accountPools: [], at: .local)
        let fresh = try #require(AccountsPresentation.rows(model: model).first?.policy?.key)
        #expect(fresh != old && edits.keepText[fresh] == nil && edits.keepText[old] == nil)
        #expect(edits.drafts[old.role] == nil)
        edits.retry(old.role, model: model)
        edits.setRole("auto", for: old, model: model)
        edits.keepText[old] = "0"
        edits.applyKeep(old, model: model)
        #expect(edits.drafts.isEmpty)
        #expect(try await posted(recorder).map(\.expectedRegistration) == [old.registration])
    }

    @Test func settingsReadWithdrawsContradictedRulesIncludingAChangeOnASharedSibling() async throws {
        let local = ResourceAppFixture()
        defer { local.handler = nil }
        let remote = ExecutionLocationID.remote(UUID())
        for shared in [false, true] {
            for rule in [#"{"role":"manual"}"#, #"{"weeklyKeepPercent":30}"#, #"{}"#] {
                let name = shared ? "spare" : "work"
                let updated = f.settingsJSON(policies: rule == "{}" ? "{}" : #"{"\#(name)":\#(rule)}"#)
                local.handler = { _ in (200, Data(updated.utf8)) }
                let model = AppModel(client: local.gateway(), requestNotificationAuthorization: false)
                let old = f.settingsJSON(policies: #"{"\#(name)":{"role":"reserve","weeklyKeepPercent":20}}"#)
                model.settingsSnapshot = try f.settings(old)
                model.credentialProfiles = try f.profiles()
                model.accountPools = try f.pools([
                    f.account("work", role: "reserve", keep: 20, shared: shared ? ["spare"] : []),
                    f.account("spare", role: shared ? "reserve" : "auto", keep: shared ? 20 : 0, shared: shared ? ["work"] : []),
                ])
                model.accountsNextUpAuthorityFresh = [.local: true, remote: true]
                model.storeSettings(try f.settings(old), at: .local)
                #expect(model.authoritativeNextUp(for: "claude") != nil)
                #expect(await model.refreshSettings() == nil)
                let row = try #require(AccountsPresentation.rows(model: model).first)
                #expect(!row.nextUp && row.policy?.effectiveUnknown == true)
                #expect(row.policy?.sharedNames == [])
                #expect(model.accountsNextUpAuthorityFresh[remote] == true)
                #expect(model.accountPolicyInvalidations[remote] == nil)
            }
        }
    }

    @Test func changingTheDefaultModelRetiresItsPickAndWeekEvenForALatePool() async throws {
        let engine = ResourceAppFixture(), gate = ResourceResponseGate()
        defer { engine.handler = nil }
        let model = AppModel(client: engine.gateway(), requestNotificationAuthorization: false)
        let remote = ExecutionLocationID.remote(UUID())
        let week = "2099-01-01T12:00:00Z"
        let listing = Data(#"""
        {"profiles":[{"profile":{"harness_id":"agy","profile_id":"work","display_name":"Work",
          "credential_kind":"config_dir_login","enabled":true},"status":{"availability":"available","verification":"passed"}}],
         "accountPools":[{"harness_id":"agy","order":"weekly_reset_first","next_up":{"kind":"profile","profileId":"work"},
          "policy":{"accounts":[\#(f.account("work", week: week))],"prioritize_expiring_bonus":false,"skip_extra_usage":false}}]}
        """#.utf8)
        let pool = try JSONDecoder().decode(CredentialProfilesResponse.self, from: listing)
        func settings(_ name: String) -> String {
            #"""
            {"sources":[],"routing":{"goal":"auto","paidFallback":"when_unavailable","qualityTiers":{},
              "eligibleHarnesses":[],"envInheritance":"mirror_native"},"budget":{"paidBudgetPerRun":{"kind":"unlimited"}},
             "profilePolicySupport":{"agy":["role","weeklyKeepPercent"]},"profileOrders":{"agy":["default","weekly_reset_first"]},
             "harnesses":{"agy":{"enabled":true,"defaultModel":"\#(name)","toolsAllow":[],"toolsDeny":[],
              "web":"auto","profileOrder":"weekly_reset_first"}}}
            """#
        }
        let first = try f.settings(settings("model-a"))
        let changed = Data(settings("model-b").utf8)
        engine.handler = { request in
            switch request.url.path {
            case "/v2/settings": return (200, changed)
            case "/v2/credential-profiles":
                await gate.pause()
                return (200, listing)
            default: return (404, Data())
            }
        }
        model.storeCredentialProfiles(pool.profiles, accountPools: pool.accountPools, at: .local)
        model.accountsNextUpAuthorityFresh = [.local: true, remote: true]
        model.storeSettings(first, at: .local)
        model.storeSettings(first, at: .local)
        func row() throws -> AccountRowModel { try #require(AccountsPresentation.rows(model: model).first) }
        #expect(try row().nextUp)
        #expect(try row().policy?.weeklyResetsAt == week)
        let stamp = model.accountPolicyInvalidations[.local]
        #expect(await model.refreshSettings() == nil)
        model.storeCredentialProfiles(pool.profiles, accountPools: pool.accountPools, at: .local,
                                      policyInvalidation: stamp, atomic: true)
        #expect(try !row().nextUp)
        #expect(try row().policy?.weeklyResetsAt == nil)
        #expect(model.accountsNextUpAuthorityFresh[remote] == true && model.accountPolicyInvalidations[remote] == nil)

        // Even the first pool may already be reading model A when the save succeeds.
        model.accountPools = []
        model.storeSettings(first, at: .local)
        let reading = Task { await model.loadCredentialProfiles() }
        await gate.waitForStart()
        let patch = SettingsUpdateRequest(harnesses: ["agy": HarnessSettingsPatch(defaultModel: "model-b")])
        let saved = await model.saveSettings(patch)
        await gate.finish()
        #expect(saved && model.activeDefaultModel(for: "agy") == "model-b")
        #expect(await reading.value == nil)
        #expect(try row().policy?.weeklyResetsAt == nil)
    }

    @Test func aDisabledSharerContributesItsReserveButNotItsRole() throws {
        let model = AppModel(client: nil, requestNotificationAuthorization: false)
        let disabled = try JSONDecoder().decode(CredentialProfileEntry.self, from: Data(#"""
        {"profile":{"profile_id":"spare","harness_id":"claude","display_name":"Disabled",
          "credential_kind":"config_dir_login","enabled":false},
         "status":{"availability":"unavailable","verification":"not_run","detail":null,"last_verified_at":null}}
        """#.utf8))
        model.credentialProfiles = try f.profiles([("work", "Work")]) + [disabled]
        model.accountPools = try f.pools([f.account("work", keep: 20, shared: ["spare"])])
        model.accountsNextUpAuthorityFresh[.local] = true
        func read(_ role: String, _ keep: Int) throws {
            let policies = #"{"spare":{"role":"\#(role)","weeklyKeepPercent":\#(keep)}}"#
            model.storeSettings(try f.settings(f.settingsJSON(policies: policies)), at: .local)
        }
        for role in ["manual", "reserve"] {
            try read(role, 20)
            let rows = AccountsPresentation.rows(model: model)
            #expect(rows[0].nextUp && rows[0].policy?.role == "auto")
            #expect(rows[0].policy?.keep == 20 && rows[0].policy?.sharedNames == ["Disabled"])
            #expect(!rows[1].enabled && rows[1].policy?.savedRole == role)
            #expect(model.autoBalanceHarnessIds.isEmpty)
        }
        try read("reserve", 30)
        #expect(model.authoritativeNextUp(for: "claude") == nil)
        #expect(AccountsPresentation.rows(model: model)[0].policy?.effectiveUnknown == true)
    }

    @Test func resourceReadRetiresEarlierSharedPaymentAndBonusFactsEvenIfARegistryReadLandsLate() async throws {
        let engine = ResourceAppFixture()
        defer { engine.handler = nil }
        let model = AppModel(client: engine.gateway(), requestNotificationAuthorization: false)
        model.credentialProfiles = try f.profiles()
        model.settingsSnapshot = try f.settings(f.settingsJSON(skip: true))
        let accounts = [
            f.account("work", shared: ["spare"], bonus: "2099-01-02T12:00:00Z", extra: true),
            f.account("spare", shared: ["work"], extra: true),
        ]
        model.accountPools = try f.pools(accounts, skip: true)
        model.accountsNextUpAuthorityFresh[.local] = true
        let connection = try #require(model.accountResourceConnection(at: .local))
        let target = AccountTarget(harness: "claude", profileId: "work")
        let observation = connection.observe(target)
        let old = try #require(AccountsPresentation.rows(model: model).first?.policy)
        #expect(old.bonusExpiresAt != nil && old.extraUsageEnabled == true && old.sharedNames == ["Claude Spare"])
        connection.accept(ControlQuotaResponse(snapshots: [], refreshedAt: nil), target, observation)
        let first = model.accountPolicyInvalidations[.local]
        model.noteQuotaProjectionMarker(at: .local, invalidateNextUp: true)
        model.storeCredentialProfiles(model.credentialProfiles, accountPools: model.accountPools,
                                      at: .local, policyInvalidation: first)
        let row = try #require(AccountsPresentation.rows(model: model).first)
        let policy = try #require(row.policy)
        #expect(!row.nextUp && policy.effectiveUnknown)
        #expect(policy.sharedNames.isEmpty && policy.bonusExpiresAt == nil && policy.extraUsageEnabled == nil)
        #expect(AccountPolicyPresentation.extraUsageLine(policy) == "Paid extra usage unknown")
        let fresh = try f.pools([f.account("work", extra: false), f.account("spare", extra: true)], skip: true)
        model.storeCredentialProfiles(model.credentialProfiles, accountPools: fresh, at: .local,
                                      policyInvalidation: model.accountPolicyInvalidations[.local])
        let renewed = try #require(AccountsPresentation.rows(model: model).first)
        #expect(renewed.policy?.extraUsageEnabled == false && !renewed.nextUp)
    }

    @Test func aChangedResourceDisplayCannotKeepAnOldBonus() throws {
        let model = AppModel(client: nil, requestNotificationAuthorization: false)
        model.credentialProfiles = try f.profiles()
        model.settingsSnapshot = try f.settings(f.settingsJSON())
        model.storeAccountsQuotaSnapshot(try AccountResourcesFixtures.quota(), at: .local)
        model.accountPools = try f.pools([f.account("work", bonus: "2099-01-02T12:00:00Z")])
        model.accountsNextUpAuthorityFresh[.local] = true
        let updated = AccountResourcesFixtures.resources
            .replacingOccurrences(of: #""available_count":2"#, with: #""available_count":1"#)
        model.storeAccountsQuotaSnapshot(
            try JSONDecoder().decode(ControlQuotaResponse.self, from: Data(updated.utf8)), at: .local)
        let row = try #require(AccountsPresentation.rows(model: model).first)
        #expect(!row.nextUp && row.policy?.bonusExpiresAt == nil)
    }

    @Test func onlyTheSnapshotObserverExpiresItsPickAndAutoSwitchAfterADisplayRead() throws {
        let model = AppModel(client: nil, requestNotificationAuthorization: false)
        let profiles = try f.profiles()
        let week = "2099-01-02T12:00:00Z"
        let pools = try f.pools([f.account("work", week: week, bonus: week), f.account("spare")])
        model.settingsSnapshot = try f.settings(f.settingsJSON())
        model.storeAccountsQuotaSnapshot(try AccountResourcesFixtures.quota(), at: .local)
        let changed = AccountResourcesFixtures.resources
            .replacingOccurrences(of: #""available_count":2"#, with: #""available_count":1"#)
        let response = try JSONDecoder().decode(ControlQuotaResponse.self, from: Data(changed.utf8))
        model.storeAccountsQuotaSnapshot(response, at: .local)
        model.storeCredentialProfiles(profiles, accountPools: pools, at: .local)
        #expect(model.accountPolicyInvalidations[.local] != nil)
        model.storeCredentialProfiles(profiles, accountPools: pools, at: .local, atomic: true)
        #expect(model.accountPolicyInvalidations[.local] == nil)
        model.accountsNextUpAuthorityFresh[.local] = true
        model.accountsQuotaStreamTokens[.local] = UUID()
        model.storeAccountsQuotaSnapshot(try AccountResourcesFixtures.quota(), at: .local)
        let rows = AccountsPresentation.rows(model: model)
        #expect(rows[0].nextUp && model.autoBalanceHarnessIds == ["claude"])
        #expect(rows[0].policy?.weeklyResetsAt == week)
        #expect(rows[1].policy?.weeklyResetsAt == nil)
        model.rememberAccountsQuotaDisplayMarker("already-shown", at: .local)
        model.noteQuotaProjectionMarker(at: .local, invalidateNextUp: true, cursor: "already-shown")
        let expired = AccountsPresentation.rows(model: model)
        #expect(!expired[0].nextUp && model.autoBalanceHarnessIds.isEmpty)
        #expect(expired[0].policy?.weeklyResetsAt == nil && expired[0].policy?.bonusExpiresAt == nil)
        #expect(expired.map { $0.policy?.effectiveUnknown } == [true, false])
        // Even a later cheap GET cannot erase a stronger invalidation.
        model.storeAccountsQuotaSnapshot(response, at: .local)
        model.storeCredentialProfiles(profiles, accountPools: pools, at: .local, atomic: true)
        #expect(model.accountPolicyInvalidations[.local] != nil)
    }

    @Test func autoBalanceCountsSeparateEligibleLimitsWithoutMergingRows() throws {
        let model = AppModel(client: nil, requestNotificationAuthorization: false)
        model.credentialProfiles = try f.profiles([("a", "Same"), ("b", "Same"), ("c", "Third")])
        model.accountsNextUpAuthorityFresh[.local] = true
        let duplicate = [f.account("a", shared: ["b"]), f.account("b", shared: ["a"])]
        for excluded in [f.account("c", role: "manual"), f.account("c", excluded: "weekly reserve reached"),
                         f.account("c", extra: true, excluded: "paid extra usage is on")] {
            model.accountPools = try f.pools(duplicate + [excluded], nextUp: "a")
            #expect(model.autoBalanceHarnessIds.isEmpty)
            #expect(AccountsPresentation.rows(model: model).map(\.profileId) == ["a", "b", "c"])
        }
        model.accountPools = try f.pools(duplicate + [f.account("c", role: "reserve")], nextUp: "a")
        #expect(model.autoBalanceHarnessIds == ["claude"])
        model.accountPools = try f.pools([f.account("a"), f.account("b"), f.account("c", role: "manual")], nextUp: "a")
        #expect(model.autoBalanceHarnessIds == ["claude"])
        model.accountPools = try JSONDecoder().decode([HarnessAccountPool].self, from: Data(
            #"[{"harness_id":"claude","next_up":{"kind":"profile","profileId":"a"}}]"#.utf8))
        #expect(model.autoBalanceHarnessIds == ["claude"])
    }
}
