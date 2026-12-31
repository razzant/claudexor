import Foundation
import Testing
@testable import ClaudexorKit

/// The account-selection wire: additive on settings and on the pool, absent
/// from an engine that predates it.
struct AccountPolicyWireTests {
    @Test func aPoolCarriesItsEffectiveRulesAndAnOlderOneDoesNot() throws {
        let pools = try JSONDecoder().decode([HarnessAccountPool].self, from: Data(#"""
        [{"harness_id":"claude","next_up":{"kind":"none","reason":"x"},"order":"default","policy":{
            "accounts":[{"profile_id":"work","role":"reserve","weekly_keep_percent":20,"shared_with":["spare"],
              "weekly_resets_at":"2026-12-29T10:59:00Z","bonus_expires_at":"2026-12-28T10:59:00Z",
              "extra_usage_enabled":null,"excluded_reason":"weekly keep reached"},
             {"profile_id":"spare","role":"a_newer_role","weekly_keep_percent":0,"shared_with":[],
              "bonus_expires_at":null,"extra_usage_enabled":false,"excluded_reason":null}],
            "prioritize_expiring_bonus":true,"skip_extra_usage":false}},
         {"harness_id":"codex","next_up":{"kind":"api_key_route"}}]
        """#.utf8))
        let policy = try #require(pools[0].policy)
        #expect(policy.prioritizeExpiringBonus && !policy.skipExtraUsage)
        #expect(policy.accounts[0].sharedWith == ["spare"])
        #expect(policy.accounts[0].weeklyKeepPercent == 20)
        #expect(policy.accounts[0].weeklyResetsAt == "2026-12-29T10:59:00Z")
        #expect(policy.accounts[1].weeklyResetsAt == nil)
        #expect(policy.accounts[0].extraUsageEnabled == nil)
        #expect(policy.accounts[0].excludedReason == "weekly keep reached")
        #expect(policy.accounts[1].role == "a_newer_role")
        #expect(policy.accounts[1].extraUsageEnabled == false)
        #expect(pools[1].policy == nil)
    }

    @Test func settingsReadStoredRulesAndSupportAndOlderSnapshotsReadNone() throws {
        let harness = #""enabled":true,"defaultModel":null,"effort":null,"maxTurns":null,"maxRounds":null,"toolsAllow":[],"toolsDeny":[],"fallbackModel":null,"web":"auto""#
        let stored = try JSONDecoder().decode(HarnessSettings.self, from: Data(
            "{\(harness),\"accountPolicies\":{\"work\":{\"role\":\"manual\"},\"spare\":{\"weeklyKeepPercent\":15}},\"prioritizeExpiringBonus\":true,\"skipExtraUsage\":true}".utf8))
        #expect(stored.accountPolicies?["work"] == AccountPolicySettings(role: "manual"))
        #expect(stored.accountPolicies?["spare"] == AccountPolicySettings(weeklyKeepPercent: 15))
        #expect(stored.prioritizeExpiringBonus == true && stored.skipExtraUsage == true)
        let older = try JSONDecoder().decode(HarnessSettings.self, from: Data("{\(harness)}".utf8))
        #expect(older.accountPolicies == nil && older.prioritizeExpiringBonus == nil && older.skipExtraUsage == nil)
    }

    @Test func aPatchSendsOneAccountAndOnlyTheSwitchItChanges() throws {
        func json(_ patch: HarnessSettingsPatch) throws -> NSDictionary {
            try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(patch)) as? NSDictionary)
        }
        #expect(try json(HarnessSettingsPatch(accountPolicy: AccountPolicyUpdate(
            profileId: "work", role: "auto", weeklyKeepPercent: 0)))
            == ["accountPolicy": ["profileId": "work", "role": "auto", "weeklyKeepPercent": 0]] as NSDictionary)
        #expect(try json(HarnessSettingsPatch(accountPolicy: AccountPolicyUpdate(
            profileId: "work", role: "reserve")))
            == ["accountPolicy": ["profileId": "work", "role": "reserve"]] as NSDictionary)
        #expect(try json(HarnessSettingsPatch(accountPolicy: AccountPolicyUpdate(
            profileId: "work", weeklyKeepPercent: 0)))
            == ["accountPolicy": ["profileId": "work", "weeklyKeepPercent": 0]] as NSDictionary)
        #expect(try json(HarnessSettingsPatch(prioritizeExpiringBonus: false))
            == ["prioritizeExpiringBonus": false] as NSDictionary)
        #expect(try json(HarnessSettingsPatch(skipExtraUsage: true)) == ["skipExtraUsage": true] as NSDictionary)
    }

    @Test func anEmptyAccountPatchIsInvalid() {
        #expect(throws: DecodingError.self) {
            try JSONDecoder().decode(AccountPolicyUpdate.self, from: Data(#"{"profileId":"work"}"#.utf8))
        }
    }

    @Test func requestsAskForTheEffectiveRules() {
        let client = GatewayClient(baseURL: URL(string: "https://fixture.invalid")!, token: "fixture")
        let request = client.request("credential-profiles", method: "GET")
        #expect(request.value(forHTTPHeaderField: "X-Claudexor-Account-Policy") == "1")
        #expect(request.value(forHTTPHeaderField: "X-Claudexor-Account-Order") == "1")
    }
}
