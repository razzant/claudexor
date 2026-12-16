import Foundation
import Testing
@testable import ClaudexorKit

@Suite struct QuotaPresentationTests {
    /// Fixed "now" so cooldown expiry is deterministic.
    private let now = ISO8601DateFormatter().date(from: "2026-07-16T12:00:00Z")!

    private func snapshot(
        harness: String = "claude",
        route: String = "vendor_native",
        source: String = "claude_statusline",
        observedAt: String = "2026-07-16T11:59:00Z",
        freshness: String = "fresh",
        plan: String? = "Max",
        subjectId: String? = nil,
        snapshotId: String? = nil,
        constraints: [[String: Any]]
    ) throws -> QuotaSnapshot {
        var object: [String: Any] = [
            "subject": [
                "harness": harness,
                "credential_route": route,
                "plan_label": plan as Any,
                "subject_id": subjectId as Any? ?? NSNull(),
            ],
            "constraints": constraints,
            "source": source,
            "observed_at": observedAt,
            "freshness": freshness,
        ]
        if let snapshotId { object["snapshot_id"] = snapshotId }
        let data = try JSONSerialization.data(withJSONObject: object)
        return try JSONDecoder().decode(QuotaSnapshot.self, from: data)
    }

    private func window(
        _ id: String, label: String, used: Double? = 0.5,
        resetsAt: String? = nil, cooldownUntil: String? = nil,
        appliesToModels: [String]? = nil
    ) -> [String: Any] {
        [
            "id": id,
            "label": label,
            "applies_to_models": appliesToModels as Any? ?? NSNull(),
            "used_ratio": used as Any,
            "window_seconds": 3600,
            "resets_at": resetsAt as Any,
            "cooldown_until": cooldownUntil as Any,
        ]
    }

    @Test func scopedExhaustionStaysScopedAndUsesServerAvailability() throws {
        let object: [String: Any] = [
            "subject": [
                "harness": "claude", "credential_route": "vendor_native",
                "plan_label": "max", "subject_id": "work",
            ],
            "constraints": [window(
                "weekly_fable", label: "Week", used: 1,
                resetsAt: "2026-08-10T00:00:00Z",
                appliesToModels: ["fable", "claude-fable-5", "best"])],
            "source": "claude_oauth_usage",
            "observed_at": "2026-08-09T00:00:00Z",
            "freshness": "fresh",
            "availability": [
                "state": "available",
                "blocking_constraints": [],
                "resets_at": NSNull(),
                "model_scoped_exhaustions": [[
                    "constraint_id": "weekly_fable",
                    "applies_to_models": ["fable", "claude-fable-5", "best"],
                    "resets_at": "2026-08-10T00:00:00Z",
                ]],
            ],
        ]
        let snapshot = try JSONDecoder().decode(
            QuotaSnapshot.self,
            from: JSONSerialization.data(withJSONObject: object))
        let group = try #require(QuotaPresentation.groups(from: [snapshot]).first)

        #expect(group.availability?.state == "available")
        #expect(group.hasOnlyScopedWindows)
        #expect(group.scopedExhaustions.map(\.scopeLabel) == ["Fable only"])
        #expect(group.windows.first?.appliesToModels == ["fable", "claude-fable-5", "best"])
    }

    @Test func modelScopeLabelCollapsesEveryVersionedFableAliasOntoTheFamily() {
        // The live Fable window carries two versioned ids next to the family
        // alias (claude-fable-5-1 joined claude-fable-5); both fold onto the
        // family label and the generic `best` alias drops.
        let models = ["fable", "claude-fable-5-1", "claude-fable-5", "best"]
        #expect(QuotaPresentation.modelScopeLabel(models) == "Fable only")
    }

    @Test func availabilityFoldUnionsScopedExhaustionsWithoutRatioInference() throws {
        func decorated(_ source: String, availability: [String: Any]) throws -> QuotaSnapshot {
            let object: [String: Any] = [
                "subject": [
                    "harness": "claude", "credential_route": "vendor_native",
                    "plan_label": "max", "subject_id": "work",
                ],
                "constraints": [],
                "source": source,
                "observed_at": source == "claude_oauth_usage"
                    ? "2026-08-09T00:00:02Z" : "2026-08-09T00:00:01Z",
                "freshness": "fresh",
                "availability": availability,
            ]
            return try JSONDecoder().decode(
                QuotaSnapshot.self,
                from: JSONSerialization.data(withJSONObject: object))
        }
        let primary = try decorated("claude_oauth_usage", availability: [
            "state": "exhausted",
            "blocking_constraints": ["five_hour"],
            "resets_at": "2026-08-09T13:00:00Z",
            "model_scoped_exhaustions": [[
                "constraint_id": "weekly_fable", "applies_to_models": ["fable"],
                "resets_at": "2026-08-10T00:00:00Z",
            ]],
        ])
        let reactive = try decorated("claude_api_retry", availability: [
            "state": "cooldown",
            "blocking_constraints": ["cooldown"],
            "resets_at": "2026-08-09T12:30:00Z",
            "model_scoped_exhaustions": [[
                "constraint_id": "weekly_fable", "applies_to_models": ["fable"],
                "resets_at": "2026-08-11T00:00:00Z",
            ], [
                "constraint_id": "weekly_sonnet", "applies_to_models": ["sonnet"],
                "resets_at": "2026-08-12T00:00:00Z",
            ]],
        ])
        let group = try #require(QuotaPresentation.groups(from: [reactive, primary]).first)

        #expect(group.availability?.state == "exhausted")
        #expect(group.availability?.blockingConstraints == ["cooldown", "five_hour"])
        #expect(group.availability?.resetsAt == "2026-08-09T12:30:00Z")
        #expect(group.scopedExhaustions == [
            .init(constraintId: "weekly_fable", appliesToModels: ["fable"], resetsAt: "2026-08-10T00:00:00Z"),
            .init(constraintId: "weekly_sonnet", appliesToModels: ["sonnet"], resetsAt: "2026-08-12T00:00:00Z"),
        ])
    }

    @Test func everyPrimaryWindowSurvivesGrouping() throws {
        let usage = try snapshot(constraints: [
            window("w5h", label: "5h", used: 0.63, resetsAt: "2026-07-16T14:00:00Z"),
            window("wweek", label: "Week", used: 0.41, resetsAt: "2026-07-20T00:00:00Z"),
        ])
        let groups = QuotaPresentation.groups(from: [usage], now: now)
        #expect(groups.count == 1)
        #expect(groups.first?.windows.map(\.label) == ["5h", "Week"])
        #expect(groups.first?.nextResetAt == "2026-07-16T14:00:00Z")
        #expect(groups.first?.routeLabel == "Subscription")
    }

    @Test func duplicateCooldownSnapshotFoldsIntoOneGroupWithBadge() throws {
        // The server keeps cooldown as a SEPARATE snapshot (source
        // claude_api_retry) that clones the usage windows it knew about —
        // naively that is a second card. It must fold into the SAME group:
        // one copy of each window, cooldown as a badge, no extra card.
        let usage = try snapshot(
            observedAt: "2026-07-16T11:59:00Z",
            constraints: [window("w5h", label: "5h", used: 0.63)]
        )
        let cooldown = try snapshot(
            source: "claude_api_retry",
            observedAt: "2026-07-16T11:30:00Z",
            constraints: [
                window("w5h", label: "5h", used: 0.60),
                window("cooldown", label: "Cooldown", used: nil, cooldownUntil: "2026-07-16T12:30:00Z"),
            ]
        )
        let groups = QuotaPresentation.groups(from: [usage, cooldown], now: now)
        #expect(groups.count == 1)
        let group = try #require(groups.first)
        // Superseded copy hidden: the newer usage snapshot's 63% wins.
        #expect(group.windows.map(\.label) == ["5h"])
        #expect(group.windows.first?.usedRatio == 0.63)
        // Cooldown rides as a badge, never as a window row.
        #expect(group.cooldownUntil == "2026-07-16T12:30:00Z")
        #expect(group.sources.count == 2)
    }

    @Test func imageQuotaStaysVisibleWithoutBlockingTheTextAccountBadge() throws {
        var image = window("image_gen:primary", label: "Image generation", used: nil,
                           cooldownUntil: "2026-07-16T12:30:00Z")
        image["applies_to_request_kinds"] = ["image"]
        var text = image
        text["applies_to_request_kinds"] = ["text"]
        let imageSnapshot = try snapshot(harness: "codex", source: "codex_image_response", constraints: [image])
        let group = try #require(QuotaPresentation.groups(from: [imageSnapshot], now: now).first)
        #expect(group.cooldownUntil == nil)
        #expect(group.windows.first?.label == "Image generation (images)")
        #expect(group.windows.first?.appliesToText == false)
        // Only a retry delay is known: that is the engine's cooldown, not a
        // vendor reset, so the row never says "Resets".
        #expect(group.windows.first?.resetsAt == nil)
        #expect(group.windows.first?.cooldownUntil == "2026-07-16T12:30:00Z")
        #expect(group.nextResetAt == nil)
        // A vendor-reported reset stays the reset; the equal cooldown is not repeated.
        var imageWithReset = image
        imageWithReset["resets_at"] = "2026-07-16T13:00:00Z"
        imageWithReset["cooldown_until"] = "2026-07-16T13:00:00Z"
        let resetSnapshot = try snapshot(harness: "codex", source: "codex_image_response", constraints: [imageWithReset])
        let reset = try #require(QuotaPresentation.groups(from: [resetSnapshot], now: now).first?.windows.first)
        #expect(reset.resetsAt == "2026-07-16T13:00:00Z")
        #expect(reset.cooldownUntil == nil)
        #expect(imageSnapshot.constraints.first?.appliesToRequestKinds == ["image"])
        let textSnapshot = try snapshot(harness: "codex", constraints: [text])
        #expect(imageSnapshot.constraints.first?.presentationID != textSnapshot.constraints.first?.presentationID)
        let combined = try #require(QuotaPresentation.groups(from: [imageSnapshot, textSnapshot], now: now).first)
        #expect(combined.windows.count == 2)
        #expect(Set(combined.windows.map(\.appliesToText)) == [false, true])
        #expect(combined.cooldownUntil == "2026-07-16T12:30:00Z")
    }

    @Test func memberCooldownIsItsScopedRowNotTheAccountBadge() throws {
        // The daemon names a cooldown on one Cursor member `cooldown:model:<ids>`.
        let member = try snapshot(
            harness: "cursor", source: "cursor_rate_limit",
            constraints: [
                window("cooldown:model:grok-4.7-high", label: "Cooldown", used: nil,
                       cooldownUntil: "2026-07-16T12:30:00Z", appliesToModels: ["grok-4.7-high"]),
            ]
        )
        let group = try #require(QuotaPresentation.groups(from: [member], now: now).first)
        #expect(group.cooldownUntil == nil)
        #expect(group.windows.count == 1)
        #expect(group.windows.first?.appliesToModels == ["grok-4.7-high"])
        // Cursor's vendor limit reports no reset (resets_at null); the engine's
        // own recheck time is the row's cooldown, never a vendor reset.
        #expect(group.windows.first?.resetsAt == nil)
        #expect(group.windows.first?.cooldownUntil == "2026-07-16T12:30:00Z")
        #expect(group.nextResetAt == nil)
        // An account-wide cooldown beside it is still the account's badge.
        let wide = try snapshot(
            harness: "cursor", source: "cursor_rate_limit",
            constraints: [window("cooldown", label: "Cooldown", used: nil, cooldownUntil: "2026-07-16T12:40:00Z")]
        )
        let both = try #require(QuotaPresentation.groups(from: [member, wide], now: now).first)
        #expect(both.cooldownUntil == "2026-07-16T12:40:00Z")
        #expect(both.windows.count == 1)
        #expect(both.windows.first?.cooldownUntil == "2026-07-16T12:30:00Z")
    }

    @Test func memberCooldownNeverBecomesTheNearestVendorReset() throws {
        // A real vendor window resets at 14:00; a member cools down until 12:30.
        // The chip's nearest reset must stay the vendor's 14:00.
        let usage = try snapshot(harness: "cursor", source: "cursor_usage", constraints: [
            window("monthly", label: "Month", used: 0.4, resetsAt: "2026-07-16T14:00:00Z"),
        ])
        let member = try snapshot(harness: "cursor", source: "cursor_rate_limit", constraints: [
            window("cooldown:model:grok-4.7-high", label: "Cooldown", used: nil,
                   cooldownUntil: "2026-07-16T12:30:00Z", appliesToModels: ["grok-4.7-high"]),
        ])
        let group = try #require(QuotaPresentation.groups(from: [usage, member], now: now).first)
        #expect(group.nextResetAt == "2026-07-16T14:00:00Z")
        #expect(group.windows.first { $0.id == usage.constraints[0].presentationID }?.cooldownUntil == nil)
    }

    @Test func memberCooldownWithAVendorResetShowsTheResetOnly() throws {
        // When the vendor names the reset, the engine cools down exactly until it:
        // the row says "Resets" and does not repeat the same instant as a cooldown.
        let member = try snapshot(harness: "cursor", source: "cursor_rate_limit", constraints: [
            window("cooldown:model:grok-4.7-high", label: "Cooldown", used: nil,
                   resetsAt: "2026-07-16T12:30:00Z", cooldownUntil: "2026-07-16T12:30:00Z",
                   appliesToModels: ["grok-4.7-high"]),
        ])
        let row = try #require(QuotaPresentation.groups(from: [member], now: now).first?.windows.first)
        #expect(row.resetsAt == "2026-07-16T12:30:00Z")
        #expect(row.cooldownUntil == nil)
    }

    @Test func expiredMemberCooldownLeavesNoDateOnItsRow() throws {
        let member = try snapshot(harness: "cursor", source: "cursor_rate_limit", constraints: [
            window("cooldown:model:grok-4.7-high", label: "Cooldown", used: nil,
                   cooldownUntil: "2026-07-16T11:00:00Z", appliesToModels: ["grok-4.7-high"]),
        ])
        let row = try #require(QuotaPresentation.groups(from: [member], now: now).first?.windows.first)
        #expect(row.resetsAt == nil)
        #expect(row.cooldownUntil == nil)
    }

    @Test func expiredCooldownIsHidden() throws {
        let cooldown = try snapshot(
            source: "claude_api_retry",
            constraints: [
                window("cooldown", label: "Cooldown", used: nil, cooldownUntil: "2026-07-16T11:00:00Z")
            ]
        )
        let groups = QuotaPresentation.groups(from: [cooldown], now: now)
        #expect(groups.first?.cooldownUntil == nil)
        #expect(groups.first?.windows.isEmpty == true)
    }

    @Test func credentialProfilesOfOneRouteStaySeparateGroups() throws {
        // INV-135: two claude subscriptions (default + profile) must never
        // merge into one chip — each carries its own windows and signature.
        let base = try snapshot(
            source: "claude_oauth_usage",
            constraints: [window("five_hour", label: "5 hour", used: 0.10)]
        )
        let profile = try snapshot(
            source: "claude_oauth_usage",
            plan: "max",
            subjectId: "exp-a",
            constraints: [window("five_hour", label: "5 hour", used: 0.45)]
        )
        let groups = QuotaPresentation.groups(from: [base, profile])
        #expect(groups.count == 2)
        let byId = Dictionary(uniqueKeysWithValues: groups.map { ($0.subjectId ?? "default", $0) })
        #expect(byId["default"]?.windows.first?.usedRatio == 0.10)
        #expect(byId["exp-a"]?.windows.first?.usedRatio == 0.45)
        #expect(byId["exp-a"]?.planLabel == "max")
    }

    @Test func routesOfOneHarnessStaySeparateGroups() throws {
        let native = try snapshot(route: "vendor_native", constraints: [window("w5h", label: "5h")])
        let api = try snapshot(
            route: "managed_api_key", source: "claude_api_retry",
            constraints: [window("wapi", label: "API")]
        )
        let groups = QuotaPresentation.groups(from: [native, api], now: now)
        #expect(groups.count == 2)
        #expect(Set(groups.map(\.routeLabel)) == ["Subscription", "API key"])
    }

    @Test func simultaneousPartialWindowsHaveDistinctServerAndProvenanceIDs() throws {
        let five = try snapshot(source: "claude_rate_limit_event", snapshotId: "window-five",
                                constraints: [window("five_hour", label: "5 hour", used: 0.2)])
        let week = try snapshot(source: "claude_rate_limit_event", snapshotId: "window-week",
                                constraints: [window("seven_day", label: "Week", used: 0.4)])
        let group = try #require(QuotaPresentation.groups(from: [five, week], now: now).first)
        #expect(five.id != week.id)
        #expect(group.windows.count == 2)
        #expect(Set(group.sources.map(\.id)).count == 2)
        let updated = try snapshot(source: "claude_rate_limit_event", observedAt: "2026-07-16T12:00:00Z",
                                   snapshotId: "window-five", constraints: [window("five_hour", label: "Renamed", used: 0.7)])
        #expect(updated.id == five.id)
        #expect(updated.constraints.first?.presentationID == five.constraints.first?.presentationID)
        let legacy = try snapshot(constraints: [window("five_hour", label: "5 hour")])
        #expect(legacy.id == "claude:vendor_native::claude_statusline")
    }

    @Test func sameVendorWindowWithDifferentApplicabilityIsNotDeduplicated() throws {
        let opus = try snapshot(source: "claude_rate_limit_event", snapshotId: "opus-week",
                                constraints: [window("weekly", label: "Opus", appliesToModels: ["opus", "best", "opus"])])
        let sonnet = try snapshot(source: "claude_rate_limit_event", snapshotId: "sonnet-week",
                                  constraints: [window("weekly", label: "Sonnet", appliesToModels: ["sonnet"])])
        let group = try #require(QuotaPresentation.groups(from: [opus, sonnet], now: now).first)
        #expect(group.windows.count == 2)
        #expect(Set(group.windows.map(\.id)).count == 2)
        let sameOpus = try snapshot(constraints: [window("weekly", label: "Alias", appliesToModels: ["best", "opus"])])
        #expect(sameOpus.constraints.first?.presentationID == opus.constraints.first?.presentationID)
    }

    @Test func prefixScopeParticipatesInWindowIdentityWithoutChangingLegacyIDs() throws {
        let bare = window("weekly", label: "Week", appliesToModels: [])
        func scoped(_ prefixes: [String]) -> [String: Any] {
            var value = bare
            value["applies_to_model_prefixes"] = prefixes
            return value
        }
        let claude = try snapshot(source: "claude_rate_limit_event", snapshotId: "window-claude",
                                  constraints: [scoped(["claude-", "gpt-", "claude-"])])
        let gemini = try snapshot(source: "claude_rate_limit_event", snapshotId: "window-gemini",
                                  constraints: [scoped(["gemini-"])])
        let group = try #require(QuotaPresentation.groups(from: [claude, gemini], now: now).first)
        #expect(group.windows.count == 2)
        #expect(Set(group.windows.map(\.id)).count == 2)
        #expect(group.hasOnlyScopedWindows)
        #expect(Set(group.windows.map { QuotaPresentation.modelScopeLabel($0.appliesToModels ?? []) })
                == ["Claude, Gpt only", "Gemini only"])
        let equivalent = try snapshot(constraints: [scoped(["gpt-", "claude-"])])
        #expect(equivalent.constraints.first?.presentationID == claude.constraints.first?.presentationID)
        let legacy = try snapshot(constraints: [bare])
        let empty = try snapshot(constraints: [scoped([])])
        #expect(legacy.constraints.first?.presentationID == empty.constraints.first?.presentationID)
        #expect(legacy.constraints.first?.presentationID == #"["weekly",3600,[],false]"#)
        #expect(legacy.constraints.first?.presentationID != claude.constraints.first?.presentationID)
    }

    @Test func agyRateLimitFoldsIntoAgyGroupAndPreservesTruthfulSource() throws {
        var thirdParty = window(
            "cooldown:prefix:claude-,gpt-", label: "Cooldown", used: nil,
            resetsAt: "2026-07-16T13:00:00Z", cooldownUntil: "2026-07-16T13:00:00Z",
            appliesToModels: []
        )
        thirdParty["applies_to_model_prefixes"] = ["claude-", "gpt-"]
        let individual = window(
            "cooldown", label: "Cooldown", used: nil,
            resetsAt: "2026-07-16T14:00:00Z", cooldownUntil: "2026-07-16T14:00:00Z"
        )
        var gemini = window("gemini-5h", label: "Gemini 5h", used: 0.25, appliesToModels: [])
        gemini["applies_to_model_prefixes"] = ["gemini-"]
        let usage = try snapshot(
            harness: "agy", source: "agy_command_usage", observedAt: "2026-07-16T11:55:00Z",
            subjectId: "acct-a", constraints: [gemini]
        )
        let rateLimit = try snapshot(
            harness: "agy", source: "agy_rate_limit", observedAt: "2026-07-16T11:59:00Z",
            subjectId: "acct-a", constraints: [individual, thirdParty]
        )
        let group = try #require(QuotaPresentation.groups(from: [usage, rateLimit], now: now).first)
        #expect(group.harness == "agy")
        #expect(group.subjectId == "acct-a")
        #expect(group.cooldownUntil == "2026-07-16T14:00:00Z")
        #expect(Set(group.sources.map(\.source)) == ["agy_command_usage", "agy_rate_limit"])
        #expect(group.windows.contains { $0.resetsAt == "2026-07-16T13:00:00Z" })
    }

    @Test func unknownReopeningCooldownKeepsFoldedAvailabilityResetNil() throws {
        var dated = try snapshot(
            harness: "agy", source: "agy_command_usage", observedAt: "2026-07-16T11:58:00Z",
            subjectId: "acct-a",
            constraints: [window("w5h", label: "5h", used: 1.0, resetsAt: "2026-07-16T15:00:00Z")]
        )
        var unknown = try snapshot(
            harness: "agy", source: "agy_rate_limit", observedAt: "2026-07-16T11:59:00Z",
            subjectId: "acct-a",
            constraints: [window("cooldown:reopening_unknown", label: "Cooldown", used: nil, cooldownUntil: "2026-07-16T12:05:00Z")]
        )
        let decodeWithAvailability: (QuotaSnapshot, [String: Any]) throws -> QuotaSnapshot = { base, availability in
            var obj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(base)) as! [String: Any]
            obj["availability"] = availability
            return try JSONDecoder().decode(QuotaSnapshot.self, from: JSONSerialization.data(withJSONObject: obj))
        }
        dated = try decodeWithAvailability(dated, [
            "state": "exhausted",
            "blocking_constraints": ["w5h"],
            "resets_at": "2026-07-16T15:00:00Z",
            "model_scoped_exhaustions": [],
        ])
        unknown = try decodeWithAvailability(unknown, [
            "state": "cooldown",
            "blocking_constraints": ["cooldown:reopening_unknown"],
            "resets_at": NSNull(),
            "model_scoped_exhaustions": [],
        ])
        let datedOnly = try #require(QuotaPresentation.groups(from: [dated], now: now).first?.availability)
        #expect(datedOnly.resetsAt == "2026-07-16T15:00:00Z")
        let group = try #require(QuotaPresentation.groups(from: [dated, unknown], now: now).first)
        let availability = try #require(group.availability)
        #expect(availability.blockingConstraints == ["cooldown:reopening_unknown", "w5h"])
        #expect(availability.resetsAt == nil)
        #expect(group.cooldownUntil == "2026-07-16T12:05:00Z")
    }

    @Test func credentialRouteHumanizerCoversEveryWireValueAndDegradesHonestly() {
        #expect(humanizeCredentialRoute("vendor_native") == "Subscription")
        #expect(humanizeCredentialRoute("managed_api_key") == "API key")
        #expect(humanizeCredentialRoute("local") == "Local")
        #expect(humanizeCredentialRoute("future_route") == "Future Route")
    }

    @Test func modelsRouteParamMapsPreferencesAndLeavesAutoUnfiltered() {
        #expect(modelsRouteParam(forAuthPreference: "subscription") == "local_session")
        #expect(modelsRouteParam(forAuthPreference: "api_key") == "api_key")
        #expect(modelsRouteParam(forAuthPreference: "auto") == nil)
        #expect(modelsRouteParam(forAuthPreference: nil) == nil)
    }

    @Test func harnessModelDecodesRouteAnnotationsAndRunSummaryDecodesAuthRoute() throws {
        let annotated = try JSONDecoder().decode(
            HarnessModel.self,
            from: Data(#"{"id":"gpt-5.6-sol","label":null,"context_window":null,"routes":["api_key"]}"#.utf8)
        )
        #expect(annotated.routes == ["api_key"])
        let bare = try JSONDecoder().decode(
            HarnessModel.self, from: Data(#"{"id":"gpt-5.6-sol"}"#.utf8)
        )
        #expect(bare.routes == nil)

        let summary = try JSONDecoder().decode(RunSummary.self, from: Data(#"""
        {"runId":"run-1","state":"succeeded","authRoute":{
          "requested":"auto","effective":"subscription","source":"native_session",
          "reason":"native_first","harnessId":"claude","attemptId":"a01",
          "profileId":"work",
          "modelMismatch":{"requested":"claude-fable-5","observed":"claude-opus-4-8"}
        }}
        """#.utf8))
        #expect(summary.authRoute?.effective == "subscription")
        #expect(summary.authRoute?.profileId == "work")
        #expect(summary.authRoute?.modelMismatch == RunAuthRoute.ModelMismatch(
            requested: "claude-fable-5", observed: "claude-opus-4-8"
        ))
    }
}
