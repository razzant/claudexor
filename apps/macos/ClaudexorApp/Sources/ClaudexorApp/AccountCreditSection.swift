import ClaudexorKit
import SwiftUI

enum AccountCreditPresentation {
    static let claudeUsage = URL(string: "https://claude.ai/settings/usage")!

    static func availability(_ credit: ControlAccountCredit) -> String? {
        switch credit.reason {
        case "payer_changed": return "This permission cannot be used for the current sign-in."
        case "payer_unconfirmed" where credit.enabled:
            return "The current payer is unconfirmed. This permission cannot be used now."
        case "payer_unconfirmed": return "The current payer has not been confirmed."
        case "profile_disabled": return "This account is excluded from routing."
        case "paid_fallback_disabled": return "Paid fallback is off in the engine settings."
        case "paired_poll_unavailable": return "The current balance could not be verified. Refresh to check again."
        case "credits_unavailable": return "The conditions for using credits are not met right now."
        case "owner_reserve": return "The configured reserve prevents credit use now."
        case "quota_blocked": return "A provider limit prevents credit use now."
        case "provider_spending_blocked": return "The provider is blocking credit spending."
        case "included_usage_remaining": return "Included usage remains. Credits are not needed now."
        case "consent_disabled": return nil
        case nil where credit.eligible && credit.enabled:
            return "Available after included usage, subject to the run's limits."
        case nil where !credit.enabled: return nil
        default: return "Credits are not available for continuation now."
        }
    }

    static func confirmation(account: String, payer: String) -> String {
        "Account: \(account)\nPayer: \(payer)\n\n"
            + "After included usage runs out, the provider may charge this payer's credits for the Claudexor app and CLI, including background work.\n\n"
            + "Several requests in a row can use credits. A spending limit above $0 for the run does not cap what the provider can charge. "
            + "If the charge cannot be verified, a run with that limit fails budget verification, even if its output is saved. "
            + "Without a spending limit, an unreported charge still shows as unknown.\n\n"
            + "Permission stays on until revoked. Revoking applies to future requests and does not stop work already started. Manage credit auto-reload with the provider."
    }
}

/// Shown above the shared accounts list when its independent credit read fails.
@MainActor @ViewBuilder
func accountCreditReadNotice(model: AppModel) -> some View {
    if let connection = model.activeAccountCreditConnection {
        let state = model.accountCreditControls.snapshot(at: connection)
        if let problem = state.readProblem {
            VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                Label(problem, systemImage: "exclamationmark.triangle").font(.caption2)
                Button("Reload credit permissions") { Task { await model.refreshAccountCredits(connection) } }
                    .buttonStyle(.bordered).controlSize(.small).disabled(state.busy)
                    .help(state.busy ? "Waiting for the current credit read." : "Read permissions without changing them.")
            }
        }
    }
}

/// Native leaf inside Resources, beside reported balances and resets. Layout
/// and wording only: every status and control comes from the credit read.
struct AccountCreditSection: View {
    let credit: ControlAccountCredit
    let accountName: String
    var busy = false
    var readProblem: String? = nil
    var changeNotice: String? = nil
    let change: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
            Divider()
            Text("After included usage").font(.caption.weight(.semibold))
            if credit.mode == .providerManaged {
                Text("Extra usage is managed by the provider.")
                    .font(.caption2).foregroundStyle(.secondary)
                if credit.harnessId == "claude" {
                    Link("Open Claude usage settings", destination: AccountCreditPresentation.claudeUsage)
                        .font(.caption)
                        .help("View or change extra usage at Claude. Claudexor does not change it here.")
                }
            } else {
                permissionLine
                if let label = credit.payerLabel, !label.isEmpty {
                    Text(label)
                        .font(.caption2).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if credit.enabled, credit.reportsCurrentPayer, readProblem == nil {
                    Text("Covers the Claudexor app and CLI, including background work.")
                        .font(.caption2).foregroundStyle(.secondary)
                }
                if readProblem == nil, let availability = AccountCreditPresentation.availability(credit) {
                    Text(availability).font(.caption2).foregroundStyle(.secondary)
                }
            }
            if let readProblem { Text(readProblem).font(.caption2).foregroundStyle(.primary) }
            if let changeNotice { Text(changeNotice).font(.caption2).foregroundStyle(.primary) }
        }
    }

    private var permissionLine: some View {
        let status = credit.enabled
            ? (credit.reportsCurrentPayer ? "Credits allowed" : "Saved permission") : "Credits off"
        return HStack(alignment: .firstTextBaseline, spacing: Theme.Spacing.sm) {
            Text(readProblem != nil ? "Last known: \(status)" : status)
                .font(.caption)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if credit.hasCreditAction {
                Button(busy ? "Checking…" : credit.enabled ? "Revoke" : "Allow credits…", action: change)
                    .buttonStyle(.bordered).controlSize(.small).fixedSize()
                    .disabled(busy || readProblem != nil)
                    .accessibilityLabel(credit.enabled ? "Revoke credits for \(accountName)" : "Allow credits for \(accountName)")
                    .help(readProblem ?? (busy ? "Waiting for the current credit request."
                          : credit.enabled ? "Revoke for future requests without changing provider auto-reload or stopping work already started."
                          : "Review the payer and what this permission allows."))
            }
        }
    }
}
