import ClaudexorKit
import Foundation

/// The account-selection settings one harness accepts, from settings
/// `profilePolicySupport`. An engine without them supports none, so the app
/// shows nothing new.
struct AccountPolicySupport: Equatable {
    var role = false
    var weeklyKeep = false
    var expiringBonus = false
    var skipExtraUsage = false

    init(_ features: [String] = []) {
        role = features.contains("role")
        weeklyKeep = features.contains("weeklyKeepPercent")
        expiringBonus = features.contains("prioritizeExpiringBonus")
        skipExtraUsage = features.contains("skipExtraUsage")
    }

    static func of(_ harnessId: String, in snapshot: SettingsSnapshot?) -> Self {
        Self(snapshot?.profilePolicySupport?[harnessId] ?? [])
    }

    static func forProfile(_ profile: CredentialProfileEntry.Profile, in snapshot: SettingsSnapshot?) -> Self {
        var support = of(profile.harnessId, in: snapshot)
        if profile.credentialKind != "config_dir_login" {
            // A Claude setup token is a subscription but has no weekly poll.
            support.role = support.role && profile.harnessId == "claude" && profile.credentialKind == "oauth_token"
            support.weeklyKeep = false
        }
        return support
    }

    /// Whether an account row has anything of its own to set.
    var editsAccounts: Bool { role || weeklyKeep }
}

/// What one account row knows about how the engine picks it. Every value is the
/// engine's: nothing here ranks or filters accounts.
struct AccountRowPolicy: Equatable {
    let key: AccountPolicyKey
    var support = AccountPolicySupport()
    /// This row's own stored setting.
    var savedRole = "auto"
    var savedKeep = 0
    var weekUnavailable = false
    var effectiveUnknown = false
    /// What applies: the stored setting, or the stricter one of a shared allowance.
    var role = "auto"
    var keep = 0
    /// Other accounts the engine confirmed spend the same allowance.
    var sharedNames: [String] = []
    var weeklyResetsAt: String?
    var bonusExpiresAt: String?
    var extraUsageEnabled: Bool?
    var skipsExtraUsage = false
    /// Why the engine does not pick this account by itself, from the same
    /// calculation as `next_up`.
    var excludedReason: String?
    var showsWeeklyRenewal = false
}

enum AccountPolicyPresentation {
    static let roles = ["auto", "reserve", "manual"]

    static func roleLabel(_ role: String) -> String {
        switch role {
        case "auto": "Automatic"
        case "reserve": "Reserve"
        case "manual": "Manual only"
        default: role
        }
    }

    static func roleCaption(_ role: String) -> String {
        switch role {
        case "auto": "Picked in the account order."
        case "reserve": "Picked only after ordinary accounts."
        case "manual": "Never picked by itself. Pin it on a thread or run to use it."
        default: "Set by a newer engine."
        }
    }

    static func summary(role: String, keep: Int) -> String {
        keep > 0 ? "\(roleLabel(role)) · keeps \(keep)% of week" : roleLabel(role)
    }

    /// Strictest first matters on a shared allowance: manual, then reserve.
    static func isStricter(_ role: String, than other: String) -> Bool {
        (roles.firstIndex(of: role) ?? 0) > (roles.firstIndex(of: other) ?? 0)
    }

    /// A shared reserve can apply even to a row without its own reserve.
    static func keepCaption(_ keep: Int, shared: Bool = false) -> String {
        guard keep > 0 else {
            return shared
                ? "None set on this account. Enter 1–100 to hold back part of the weekly limit."
                : "Off. Enter 1–100 to hold back part of the weekly limit."
        }
        return "New work stops at \(keep)% remaining or below, even if pinned. A fresh weekly reading is required. Include a margin for delays and work in progress."
    }

    static func sharedLine(_ names: [String]) -> String? {
        guard !names.isEmpty else { return nil }
        let quoted = names.map { "“\($0)”" }
        return "Same subscription as \(AccountsPresentation.listed(quoted, joiner: "and")) · one shared limit"
    }

    /// The weekly renewal and the bonus-reset expiry side by side, only where
    /// one of them can decide the pick.
    static func dateLine(
        _ policy: AccountRowPolicy, now: Date = Date(), timeZone: TimeZone = .current
    ) -> String? {
        let bonus = futureDate(policy.bonusExpiresAt, now: now)
        guard bonus != nil || policy.showsWeeklyRenewal else { return nil }
        let format = dayFormat(timeZone)
        var parts = [futureDate(policy.weeklyResetsAt, now: now)
            .map { "Week renews \(format.string(from: $0))" } ?? "Week renewal unknown"]
        if let bonus { parts.append("Bonus reset expires \(format.string(from: bonus))") }
        return parts.joined(separator: " · ")
    }

    static func extraUsageLine(_ policy: AccountRowPolicy) -> String? {
        switch policy.extraUsageEnabled {
        // A manual-only or reserve refusal can coexist with paid usage.
        case true?: policy.excludedReason?.lowercased().contains("paid extra usage is on") == true
            ? nil : "Paid extra usage is on"
        case false?: nil
        case nil: policy.skipsExtraUsage ? "Paid extra usage unknown" : nil
        }
    }

    /// The engine's own words, with any instant it quotes shown as the other
    /// dates on the row are.
    static func excludedLine(_ reason: String?, timeZone: TimeZone = .current) -> String? {
        guard var text = reason else { return nil }
        let format = dayFormat(timeZone)
        while let range = text.range(
            of: #"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})"#,
            options: .regularExpression),
            let date = parse(String(text[range])) {
            text.replaceSubrange(range, with: format.string(from: date))
        }
        return "Skipped: \(text)"
    }

    private static func dayFormat(_ timeZone: TimeZone) -> DateFormatter {
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.timeZone = timeZone
        format.dateFormat = "MMM d, HH:mm"
        return format
    }

    private static func futureDate(_ value: String?, now: Date) -> Date? {
        guard let value, let date = parse(value), date > now else { return nil }
        return date
    }

    private static func parse(_ value: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }

    /// nil when neither settings nor the pool says anything about this row.
    @MainActor
    static func rowPolicy(
        model: AppModel, profile: CredentialProfileEntry.Profile
    ) -> AccountRowPolicy? {
        let harnessId = profile.harnessId, profileId = profile.profileId
        let support = AccountPolicySupport.forProfile(profile, in: model.activeSettingsSnapshot)
        let setupToken = profile.credentialKind == "oauth_token" && support.role
        let location = model.activeExecutionLocation
        let expired = model.accountPolicyInvalidations[location] != nil
        let pool = model.activeAccountPools.first { $0.harnessId == harnessId }
        let previous = pool?.policy?.accounts.first { $0.profileId == profileId }
        let fact = expired ? nil : previous
        guard support.editsAccounts || fact != nil else { return nil }
        let stored = model.activeSettingsSnapshot?.harnesses?[harnessId]
        let saved = stored?.accountPolicies?[profileId]
        let key = AccountPolicyKey(locationID: location, harnessId: harnessId, profileId: profileId,
            connection: model.executionLocationGeneration(for: location), registration: profile.policyRegistration)
        var policy = AccountRowPolicy(key: key, support: support)
        policy.savedRole = saved?.role ?? "auto"
        policy.savedKeep = saved?.weeklyKeepPercent ?? 0
        policy.weekUnavailable = setupToken
        policy.skipsExtraUsage = (expired ? nil : pool?.policy?.skipExtraUsage) ?? stored?.skipExtraUsage ?? false
        // A supported editor by itself is no reason to warn about stale data.
        policy.effectiveUnknown = expired && (policy.savedRole != "auto" || policy.savedKeep > 0
            || previous?.hasSelectionDetails == true
            || (policy.skipsExtraUsage && previous?.extraUsageEnabled == false)
            || (pool?.order == "weekly_reset_first" && previous?.weeklyResetsAt != nil))
        policy.sharedNames = (fact?.sharedWith ?? []).map { id in
            model.activeCredentialProfiles.first {
                $0.profile.harnessId == harnessId && $0.profile.profileId == id
            }?.profile.displayName ?? id
        }
        policy.role = fact?.role ?? policy.savedRole
        policy.keep = fact?.weeklyKeepPercent ?? policy.savedKeep
        policy.weeklyResetsAt = fact?.weeklyResetsAt
        policy.bonusExpiresAt = fact?.bonusExpiresAt
        policy.extraUsageEnabled = fact?.extraUsageEnabled
        // Only a current pool entry can report a missing week for this row.
        policy.showsWeeklyRenewal = fact != nil && (policy.keep > 0 || (!setupToken && pool?.order == "weekly_reset_first"))
        policy.excludedReason = model.authoritativePool(for: harnessId) == nil ? nil : fact?.excludedReason
        return policy
    }
}

private extension AccountPoolPolicy.Account {
    var hasSelectionDetails: Bool {
        role != "auto" || weeklyKeepPercent > 0 || !sharedWith.isEmpty
            || bonusExpiresAt != nil || extraUsageEnabled == true || excludedReason != nil
    }
}
