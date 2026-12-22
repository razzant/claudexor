import Foundation
import ClaudexorKit

// MARK: - Harness readiness projection
//
// Extracted from `AppModel.swift` (INV-124 readability ratchet): how the
// composer decides whether a harness chip is offered for an intent. Pure move
// — zero behavior change. (W14 later re-bases this on the server-side
// `routableIntents` projection.)

extension AppModel {
    /// True when at least one REAL harness is currently routable per the
    /// SERVER projection (W15/R18). Secrets are deliberately not consulted:
    /// a stored key is not readiness.
    var hasRoutableHarness: Bool {
        harnesses.contains { $0.family != .fake && $0.family != .raw && !$0.routableIntents.isEmpty }
    }

    /// Onboarding is DERIVED, never a sticky completion flag (W15/R18):
    /// needed exactly while the connected engine reports harness rows and
    /// NONE of them is routable — unless the user explicitly dismissed the
    /// wizard (their choice persists; the Doctor is the way back in).
    /// While connecting / before the first doctor load there is no verdict,
    /// so the wizard must not flash.
    func needsOnboarding(userDismissed: Bool) -> Bool {
        let locationID = activeExecutionLocation
        let connected = locationID == .local
            ? health == .connected
            : gateway(for: locationID) != nil
        guard connected,
              activeHarnessReadinessFresh,
              !harnesses.isEmpty
        else { return false }
        return !userDismissed && !hasRoutableHarness
    }

    func harnessInfo(for family: HarnessFamily) -> HarnessInfo? {
        harnesses.first { $0.family == family }
    }

    func availability(for family: HarnessFamily, mode: RunMode) -> HarnessAvailability {
        let intent = mode.requiredIntent
        guard let info = harnessInfo(for: family) else {
            return HarnessAvailability(family: family, available: false,
                                       reason: "Harness Doctor has not loaded \(family.label). Reconnect the engine, then recheck.",
                                       intent: intent, info: nil)
        }
        guard activeHarnessReadinessFresh else {
            return HarnessAvailability(
                family: family, available: false,
                reason: "Harness readiness is stale. Refresh Accounts or Harness Doctor.",
                intent: intent, info: info)
        }
        // Engine-level per-harness settings gate routing; the composer must
        // mirror that truth instead of offering a chip the engine will reject.
        if activeSettingsSnapshot?.harnesses?[family.rawValue]?.enabled == false {
            return HarnessAvailability(family: family, available: false,
                                       reason: "\(family.label) is disabled in Settings (Per-Harness Defaults).",
                                       intent: intent, info: info)
        }
        // Server-side routability truth (R8/W14): the doctor gates
        // routableIntents on the engine, so a degraded/unauth'd harness ships
        // an EMPTY list. The app formats that verdict — it no longer
        // re-derives availability from health + enabled intents.
        guard info.routableIntents.contains(intent) else {
            let reason = info.reasons.first
                ?? (info.health == .ok
                    ? "\(family.label) is not routable for \(intent). Fix auth/install status in Harness Doctor."
                    : info.auth)
            return HarnessAvailability(family: family, available: false,
                                       reason: reason, intent: intent, info: info)
        }
        return HarnessAvailability(family: family, available: true,
                                   reason: "\(family.label) can handle \(intent).",
                                   intent: intent, info: info)
    }

    /// Entries in the composer's More options, including explicit-only choices.
    func composerPoolEntries(mode: RunMode, projectScoped: Bool) -> [HarnessPoolSection.Entry] {
        // Unlike the primary/Auto choices this includes enabled manual-only
        // lanes, e.g. raw-api. Their Auto eligibility still comes from Doctor.
        selectableHarnesses.map {
            .init(family: $0, lane: poolLane(for: $0, mode: mode, projectScoped: projectScoped))
        }
    }

    /// The composer pool lane for one harness (#133). `availability(for:mode:)`
    /// stays the Auto truth; this adds explicit eligibility from the doctor's
    /// enabled intents. Blocks that bind every selection — no doctor row, stale
    /// readiness, disabled in Settings — keep the chip unavailable with that reason.
    func poolLane(for family: HarnessFamily, mode: RunMode, projectScoped: Bool) -> HarnessPoolPresentation.Lane {
        let auto = availability(for: family, mode: mode)
        guard let info = auto.info, activeHarnessReadinessFresh,
              activeSettingsSnapshot?.harnesses?[family.rawValue]?.enabled != false
        else { return .unavailable(reason: auto.reason) }
        return HarnessPoolPresentation.lane(
            label: family.label,
            intent: auto.intent,
            routableIntents: info.routableIntents,
            enabledIntents: info.intents,
            readsFiles: info.readsFiles,
            projectScoped: projectScoped,
            reasons: info.reasons,
            healthOk: info.health == .ok,
            auth: info.auth)
    }

    func availableHarnesses(for mode: RunMode, selected: Set<HarnessFamily>) -> [HarnessFamily] {
        selectableHarnesses
            .filter { selected.contains($0) }
            .filter { availability(for: $0, mode: mode).available }
    }
}
