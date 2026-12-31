// MARK: - Auto-switch-at-quota control (tri-state Off/Auto/On since A6)
//
// Split from AccountsPopover.swift to a smaller owner (complexity ratchet):
// the pure target-set/aggregate logic (AccountsAutoBalance) and the popover's
// control surface.
import SwiftUI

struct AccountsAutoBalanceControl: View {
    @Environment(AppModel.self) private var model

    @ViewBuilder var body: some View {
        let state = model.autoBalanceState
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: Theme.Spacing.sm) {
                Text("Auto-switch accounts at quota limit").font(.callout)
                // Per-harness actions disagree → the aggregate is indeterminate:
                // show "—" (no selected segment) rather than misreporting it.
                if state == .mixed {
                    Text("—")
                        .font(.callout.weight(.semibold)).foregroundStyle(Theme.status(.caution))
                        .help("Harnesses disagree — pick a mode to set them all consistently.")
                }
                Spacer(minLength: Theme.Spacing.sm)
                Picker("", selection: Binding<AccountsAutoBalance.Choice?>(
                    get: { choice(state) },
                    set: { choice in
                        guard let choice else { return }
                        let location = model.activeExecutionLocation
                        Task {
                            guard model.activeExecutionLocation == location else { return }
                            await model.setAutoBalance(choice)
                        }
                    }
                )) {
                    Text("Off").tag(AccountsAutoBalance.Choice?.some(.fail))
                    Text("Auto").tag(AccountsAutoBalance.Choice?.some(.auto))
                    Text("On").tag(AccountsAutoBalance.Choice?.some(.rotate))
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .fixedSize()
                .disabled(state == .unavailable || model.autoBalanceOverrides[model.activeExecutionLocation] != nil)
            }
            Text(caption(state))
                .font(.caption2).foregroundStyle(.secondary)
        }
    }

    /// The selected segment for the aggregate state; `mixed`/`unavailable`
    /// select nothing.
    private func choice(_ state: AccountsAutoBalance.State) -> AccountsAutoBalance.Choice? {
        switch state {
        case .on: return .rotate
        case .auto: return .auto
        case .off: return .fail
        case .mixed, .unavailable: return nil
        }
    }

    private func caption(_ state: AccountsAutoBalance.State) -> String {
        switch state {
        case .unavailable:
            return "Refresh Accounts to check for two ready subscriptions with separate limits for the same harness. Manual-only and skipped accounts don’t count."
        case .mixed:
            return "Harnesses disagree (—) — pick a mode to set them all consistently."
        case .auto:
            return "Subscription accounts switch to another enabled account at their quota limit; metered API keys stop instead."
        case .on:
            return "When one account hits its quota, runs continue on another enabled account of the same harness."
        case .off:
            return "Runs stop at a quota limit instead of switching accounts."
        }
    }
}

// MARK: - Auto-switch-at-quota (batch-6 item b; tri-state since A6)
//
// The accounts-popover control maps to each eligible harness's per-harness
// `profile_limit_action` (On = `rotate`, Auto = the stored kind-aware `auto`
// default, Off = `fail`). Only harnesses that actually have a SECOND account
// can rotate. The model passes one entry per available allowance.
enum AccountsAutoBalance {
    /// Aggregate across the eligible harnesses. `auto` = every harness is on the
    /// stored kind-aware default; `mixed` = they disagree (rendered as "—");
    /// `unavailable` = no harness has a second account yet.
    enum State: Equatable { case on, off, auto, mixed, unavailable }

    /// The user's tri-state pick (A6): Off pins `fail`, Auto restores the stored
    /// kind-aware default (rotate for subscription subjects, fail for metered),
    /// On pins `rotate`. Raw values are the wire `profileLimitAction` strings.
    enum Choice: String, CaseIterable { case fail, auto, rotate }

    /// Harnesses eligible for the toggle: a server-projected pool with enough
    /// identities to rotate BETWEEN. Every account is a registry row (unified
    /// model) and rotation only draws from the ENABLED pool, so that uniformly
    /// means two or more ENABLED rows — a disabled row is not a rotation
    /// target, and counting it offered a toggle with nothing to switch to.
    /// An absent `enabled` (nil) fails open as enabled, the same rule the
    /// rest of the surface applies.
    static func eligibleHarnessIds(
        profiles: [(harnessId: String, enabled: Bool?)],
        serverEligibleHarnessIds: Set<String>
    ) -> [String] {
        var counts: [String: Int] = [:]
        for profile in profiles where profile.enabled != false {
            counts[profile.harnessId, default: 0] += 1
        }
        return counts.keys
            .filter { serverEligibleHarnessIds.contains($0) && (counts[$0] ?? 0) >= 2 }
            .sorted()
    }

    /// Aggregate on/off/auto/mixed/unavailable from each eligible harness's
    /// stored action. A hand-configured `ask` counts toward Off (it is not
    /// auto-switch), matching the setter that never erases it.
    static func state(actions: [String]) -> State {
        guard !actions.isEmpty else { return .unavailable }
        if actions.allSatisfy({ $0 == "rotate" }) { return .on }
        if actions.allSatisfy({ $0 == "auto" }) { return .auto }
        if actions.allSatisfy({ $0 == "fail" || $0 == "ask" }) { return .off }
        return .mixed
    }

    /// The wire value one harness should be patched to for a pick, or nil for
    /// no-op. Off (`fail`) downgrades rotation — explicit `rotate` or the
    /// kind-aware `auto` — but never erases a hand-configured `ask`; Auto and
    /// On set their exact value everywhere (an explicit pick of a mode).
    static func patchValue(current: String, choice: Choice) -> String? {
        if current == choice.rawValue { return nil }
        if choice == .fail, current == "ask" { return nil }
        return choice.rawValue
    }
}
