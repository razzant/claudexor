import SwiftUI
import ClaudexorKit

/// One account row inside the popover, built on the shared `AlignedListRow`
/// component (UI cut 3 §1). The identity block (status dot + name + SINGLE-LINE
/// quota/detail) and the shared-Grid trailing columns are owned by the
/// component, so this row cannot reintroduce the owner-round-3 wrap/drift bug.
/// The F1 engine cut deleted user-settable Active: the Enabled toggle is the
/// only routing control, and the row first in ordinary pool order carries a quiet
/// informational "Next up" badge (never a control); per-thread pinning lives on
/// the composer chip.
struct AccountRowView: View {
    let row: AccountRowModel
    let login: () -> Void
    var loginDisabled = false
    /// V11b: live Enabled toggle action — PATCHes the profile / native setting.
    /// nil renders a read-only toggle (defensive; the surface always supplies it).
    var setEnabled: ((Bool) -> Void)? = nil
    /// The confirmed Remove action — EVERY row carries one under the unified
    /// account model (nil only while another delete is settling).
    var delete: (() -> Void)? = nil
    var resourceSummary: String? = nil
    var resourceStatus: String? = nil
    var expanded = false
    var toggleResources: (() -> Void)? = nil
    var selectionExpanded = false
    var toggleSelection: (() -> Void)? = nil

    /// Per-cell width FLOORS for the trailing control columns (owner F8). The
    /// shared Grid in `AlignedList` pins the true collinear edge; these only stop
    /// a cell collapsing narrower than its siblings. The column SET is stable
    /// across rows (`AccountsPresentation.columns`), so the toggle and Manage
    /// button never shift between rows.
    private enum Col {
        static let enabled: CGFloat = 30
        static let manage: CGFloat = 64
        static let delete: CGFloat = 18
    }

    var body: some View {
        AlignedListRow(leading: {
            VStack(alignment: .leading, spacing: Theme.Spacing.xxs) {
                identity
                if let toggleResources {
                    Button(action: toggleResources) {
                        HStack(spacing: Theme.Spacing.xs) {
                            Image(systemName: expanded ? "chevron.down" : "chevron.right")
                                .accessibilityHidden(true)
                            Text("Resources · \(resourceSummary ?? "Details")")
                                .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                                .multilineTextAlignment(.leading)
                        }
                        .font(.caption2)
                    }
                    .buttonStyle(.plain).foregroundStyle(Theme.accent)
                    .accessibilityLabel("Resources for \(row.displayName)")
                    .accessibilityValue(expanded ? "Expanded" : "Collapsed")
                    .help("\(expanded ? "Hide" : "Show") resources for this account. \(resourceSummary ?? "")")
                }
                if let toggleSelection, let policy = row.policy, policy.support.editsAccounts {
                    let summary = (policy.effectiveUnknown ? "Saved · " : "")
                        + AccountPolicyPresentation.summary(role: policy.role, keep: policy.keep)
                    Button(action: toggleSelection) {
                        HStack(spacing: Theme.Spacing.xs) {
                            Image(systemName: selectionExpanded ? "chevron.down" : "chevron.right")
                                .accessibilityHidden(true)
                            Text("Selection · \(summary)")
                                .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                                .multilineTextAlignment(.leading)
                        }
                        .font(.caption2)
                    }
                    .buttonStyle(.plain).foregroundStyle(Theme.accent)
                    .accessibilityLabel("Selection for \(row.displayName)")
                    .accessibilityValue("\(summary), \(selectionExpanded ? "Expanded" : "Collapsed")")
                    .help("\(selectionExpanded ? "Hide" : "Show") how Claudexor picks this account.")
                }
            }
        }) {
            // Column 0 (enabled): the collinear anchor across every row.
            enabledToggle.alignedControlColumn(minWidth: Col.enabled)
            // Column 1 (manage / log in).
            manageButton.alignedControlColumn(minWidth: Col.manage)
            // Column 2 (delete): a clear spacer reserves the column when absent.
            deleteCell.alignedControlColumn(minWidth: Col.delete)
        }
    }

    /// The identity block: readiness dot + name (+ harness badge + optional
    /// "Next up") + the ONE single-line quota line + optional single-line detail.
    private var identity: AlignedRowIdentity {
        var badges: [AlignedRowBadge] = [
            // Every account is a registry row of its harness (unified account
            // model — the "CLI login" pseudo-row is retired). API keys are
            // routes, not synthetic account rows.
            AlignedRowBadge(row.harnessId, emphasis: .secondary)
        ]
        if row.nextUp {
            // F1 informational hint: first in ordinary pool order for the configured
            // default model, not a promise for any run — never a forecast for another model.
            var help = "First in ordinary pool order for the configured default model. A run's own pin, thread, model, mode, paid limit or auth preference can choose another account or route."
            if row.accountOrderLine != nil { help += " The account order is set in Settings → Harnesses." }
            if row.policy != nil { help += " Reserve accounts follow ordinary ones; manual-only accounts are never picked." }
            badges.append(AlignedRowBadge(
                AccountsPresentation.nextUpLabel, systemImage: "arrow.turn.down.right", emphasis: .accent,
                help: help))
        }
        var details: [AlignedRowDetail] = []
        details.append(quotaDetail)
        // Wrapped rather than cut short.
        if let order = row.accountOrderLine {
            details.append(AlignedRowDetail(103, order, lineLimit: 2))
        }
        if let policy = row.policy {
            if let excluded = AccountPolicyPresentation.excludedLine(policy.excludedReason) {
                details.append(AlignedRowDetail(104, excluded, emphasis: .warning, lineLimit: 3))
            }
            if let shared = AccountPolicyPresentation.sharedLine(policy.sharedNames) {
                details.append(AlignedRowDetail(105, shared, emphasis: .warning, lineLimit: 3))
            }
            if let dates = AccountPolicyPresentation.dateLine(policy) {
                details.append(AlignedRowDetail(106, dates, monospacedDigit: true, lineLimit: 2))
            }
            if let extra = AccountPolicyPresentation.extraUsageLine(policy) {
                details.append(AlignedRowDetail(107, extra,
                    emphasis: policy.extraUsageEnabled == true ? .warning : .secondary, lineLimit: 2))
            }
        }
        // #793: the vendor's fixed sentence, its "Last checked" age and any "Last known"
        // label are a refused row's main fact; the limit leaves the popover room for all.
        if let reason = row.refusalDetail {
            details.append(AlignedRowDetail(102, reason, emphasis: .warning, lineLimit: 7))
        }
        // Model-scoped routing evidence, never a readiness verdict.
        if let refusals = AccountsPresentation.refusalLine(
            row.refusalMarks, credentialUnusable: row.credentialUnusable) {
            // The row's only statement of which model was refused, why and when,
            // so it wraps instead of truncating; newest first when it is bounded.
            details.append(AlignedRowDetail(100, refusals, emphasis: .warning, lineLimit: 3))
        }
        if let served = AccountsPresentation.lastServedLine(row.lastService) {
            details.append(AlignedRowDetail(101, served, emphasis: .secondary))
        }
        // Identity and readiness are different facts. Failures stay inline;
        // healthy rows with identity keep the detail in status-marker help so a
        // long account list remains compact.
        for (index, line) in row.secondaryLines.enumerated() {
            details.append(AlignedRowDetail(index + 1, line, emphasis: .secondary))
        }
        return AlignedRowIdentity(
            dotColor: row.readiness.color,
            dotHelp: readinessHelp,
            title: row.displayName,
            badges: badges,
            details: details)
    }

    private var readinessHelp: String {
        let summary = row.readinessSummary
        guard let detail = row.hiddenReadinessDetail else { return summary }
        return "\(summary)\n\(detail)"
    }

    /// ONE compact quota detail: the account-wide window's used-% and reset, or
    /// a measured scoped fallback when no account-wide text window exists. The
    /// component enforces single-line + tail truncation.
    private var quotaDetail: AlignedRowDetail {
        if let resourceStatus { return AlignedRowDetail(0, resourceStatus, emphasis: .secondary) }
        if row.quotaAvailabilityState == "exhausted" {
            var text = "Quota exhausted"
            if let reset = AccountResourcePresentation.compactResetDate(row.quotaAvailabilityResetAt) {
                text += " · \(reset)"
            }
            return AlignedRowDetail(0, text, emphasis: .warning)
        }
        if row.quotaAvailabilityState == "cooldown" {
            var text = "Quota cooling down"
            if let reset = AccountResourcePresentation.compactResetDate(row.quotaAvailabilityResetAt) {
                text += " · \(reset)"
            }
            return AlignedRowDetail(0, text, emphasis: .warning)
        }
        if let window = row.compactWindow, let ratio = window.usedRatio {
            let pct = Int((ratio * 100).rounded())
            var text = "\(pct)% used"
            let models = window.appliesToModels ?? []
            let scope = models.isEmpty ? nil : QuotaPresentation.modelScopeLabel(models)
            if let scope {
                if window.freshness != "fresh" { text = "Last known: " + text }
                text += " · \(scope)"
            }
            if let reset = AccountResourcePresentation.compactResetDate(window.resetsAt) { text += " · \(reset)" }
            if let scoped = row.scopedQuotaLabel, scoped != scope {
                text += " · \(scoped)"
            }
            return AlignedRowDetail(
                0, text,
                emphasis: pct >= 90 || !row.quotaGroups.flatMap(\.scopedExhaustions).isEmpty
                    ? .warning : .secondary,
                monospacedDigit: true)
        }
        if let scoped = row.scopedQuotaLabel {
            return AlignedRowDetail(0, scoped, emphasis: .warning)
        }
        return AlignedRowDetail(0, "Quota unknown", emphasis: .secondary)
    }

    /// D25 Enabled: symmetric on every row and LIVE — every row PATCHes its own
    /// `enabled` through the profile route (unified account model). Reads wire
    /// truth; the set fires the PATCH (reload-after-PATCH — no faked client
    /// state).
    private var enabledToggle: some View {
        Toggle("", isOn: Binding(get: { row.enabled }, set: { setEnabled?($0) }))
            .toggleStyle(.switch)
            .controlSize(.mini)
            .labelsHidden()
            .tint(Theme.accent)
            .disabled(setEnabled == nil)
            .accessibilityLabel("Enabled for \(row.displayName)")
            .help(enabledHelp)
    }

    private var enabledHelp: String {
        row.enabled
            ? "Enabled — available to pin. Automatic selection also depends on the account rules and quota."
            : "Disabled — excluded from account pickers and the auto-rotation pool."
    }

    private var manageButton: some View {
        Button(row.offersLogin ? "Log in" : "Manage", action: login)
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(loginDisabled)
            .fixedSize()
            .help(row.offersLogin
                ? "Start the official vendor login for this account."
                : "Manage this account's vendor login.")
    }

    /// The delete control, or a clear spacer that still holds the column (so the
    /// toggle/Manage columns to its left never shift while another delete is
    /// settling and the action is briefly absent).
    @ViewBuilder private var deleteCell: some View {
        if let delete {
            Button(role: .destructive, action: delete) { Image(systemName: "trash") }
                .buttonStyle(.borderless)
                .controlSize(.small)
                .accessibilityLabel("Remove \(row.displayName)")
                .help("Remove this Claudexor binding and any Claudexor-owned state or managed secret. A vendor credential for this OS user may be left unchanged.")
        } else {
            AlignedColumnSpacer(width: Col.delete)
        }
    }
}

extension AccountRowModel {
    /// The line that explains "Next up" when its pick was not made by the default
    /// account order, in the words of the Settings picker.
    @MainActor var accountOrderLine: String? {
        guard nextUp else { return nil }
        let order = accountOrder == "default" ? nil : accountOrder
        // With both on, one date decides: whichever of the two comes sooner.
        let words: String? = switch (order, bonusFirst) {
        case (nil, false): nil
        case (nil, true): "Soonest bonus reset expiry first"
        case ("weekly_reset_first"?, true): "Sooner of weekly reset or bonus expiry"
        case (let order?, false): HarnessDefaultsRow.accountOrderLabel(order)
        case (let order?, true): "\(HarnessDefaultsRow.accountOrderLabel(order)), or a sooner bonus expiry"
        }
        return words.map { "\(HarnessDefaultsRow.accountOrderTitle): \($0)" }
    }
}
