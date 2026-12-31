import ClaudexorKit
import SwiftUI

enum AccountCreditPresentation {
    static let claudeUsage = URL(string: "https://claude.ai/settings/usage")!

    /// Codex calls its paid continuation credits; Claude calls it Extra usage.
    /// The engine row decides support and state; this only names it.
    static func isClaude(_ credit: ControlAccountCredit) -> Bool { credit.harnessId == "claude" }
    static func noun(_ credit: ControlAccountCredit) -> String { isClaude(credit) ? "Extra usage" : "credits" }

    /// Claude rows also show the provider's own Extra usage setting, so this
    /// names Claudexor's permission for the account, never the provider state.
    static func status(_ credit: ControlAccountCredit) -> String {
        if isClaude(credit) {
            guard credit.enabled else { return "Not allowed in Claudexor" }
            return credit.reportsCurrentPayer ? "Allowed in Claudexor" : "Saved in Claudexor"
        }
        guard credit.enabled else { return "Credits off" }
        return credit.reportsCurrentPayer ? "Credits allowed" : "Saved permission"
    }

    static func allowAction(_ credit: ControlAccountCredit) -> String { "Allow \(noun(credit))" }

    static func confirmationTitle(_ credit: ControlAccountCredit) -> String {
        "Allow \(noun(credit)) after included usage?"
    }

    static func revokeHelp(_ credit: ControlAccountCredit) -> String {
        isClaude(credit)
            ? "Turn off Claudexor's permission on this account. Started work and Claude's Extra usage settings are unchanged."
            : "Revoke for future requests without changing provider auto-reload or stopping work already started."
    }

    static func availability(_ credit: ControlAccountCredit) -> String? {
        let claude = isClaude(credit)
        let noun = noun(credit)
        switch credit.reason {
        case "payer_changed": return "This permission cannot be used for the current sign-in."
        case "payer_unconfirmed" where credit.enabled:
            return "The current payer is unconfirmed. This permission cannot be used now."
        case "payer_unconfirmed": return "The current payer has not been confirmed."
        case "profile_disabled": return "This account is excluded from routing."
        case "paid_fallback_disabled": return "Paid fallback is off in the engine settings."
        case "paired_poll_unavailable":
            return claude ? "The remaining Extra usage allowance for this account could not be verified. Refresh to check again."
                : "The current balance could not be verified. Refresh to check again."
        case "credits_unavailable": return "The conditions for using \(noun) are not met right now."
        case "owner_reserve": return "The configured reserve prevents \(claude ? "Extra usage" : "credit use") now."
        case "quota_blocked": return claude ? "A Claude limit prevents Extra usage now." : "A provider limit prevents credit use now."
        case "provider_spending_blocked":
            return claude ? "Extra usage is unavailable. Check Claude usage settings." : "The provider is blocking credit spending."
        case "included_usage_remaining": return "Included usage remains. \(claude ? "Extra usage is" : "Credits are") not needed now."
        case "pool_not_exhausted" where claude:
            return "Another Claude account may still have included usage. Refresh Accounts to check."
        case "included_usage_unconfirmed" where claude:
            return "This account may still have included usage. Refresh to check."
        case "subscription_unconfirmed" where claude:
            return "This subscription is unsupported or unconfirmed for Extra usage. Refresh to check."
        case "automatic_use_excluded" where claude:
            return "Skipped for automatic selection. Pin this account or check its role and Claude settings under Harnesses."
        case "prepaid_balance_unconfirmed" where claude:
            return "Prepaid balance isn't confirmed. Refresh or check Claude usage settings."
        case "model_allowance_unconfirmed" where claude:
            return "Included allowance for this model isn't confirmed. Choose an included model or refresh."
        case "auth_revoked" where claude:
            return "Sign-in needs attention on this account. Log in again or refresh Accounts."
        case "capability_refused" where claude:
            return "A model or capability isn't available on this account. Choose another model or check this account."
        case "verification_failed" where claude:
            return "Account verification failed. Refresh Accounts or log in again."
        case "consent_disabled": return nil
        case nil where credit.eligible && credit.enabled:
            return claude
                ? "Available after included usage runs out for the requested model on every enabled automatic Claude account, reserves included, within the run's limits."
                : "Available after included usage, subject to the run's limits."
        case nil where !credit.enabled: return nil
        default: return claude ? "Extra usage is not available for continuation now." : "Credits are not available for continuation now."
        }
    }

    static func confirmation(_ credit: ControlAccountCredit, account: String, payer: String) -> String {
        isClaude(credit) ? claudeConfirmation(account: account, payer: payer) : confirmation(account: account, payer: payer)
    }

    static func confirmation(account: String, payer: String) -> String {
        "Account: \(account)\nPayer: \(payer)\n\n"
            + "After included usage runs out, the provider may charge this payer's credits for the Claudexor app and CLI, including background work.\n\n"
            + "Several requests in a row can use credits. A spending limit above $0 for the run does not cap what the provider can charge. "
            + "If the charge cannot be verified, a run with that limit fails budget verification, even if its output is saved. "
            + "Without a spending limit, an unreported charge still shows as unknown.\n\n"
            + "Permission stays on until revoked. Revoking applies to future requests and does not stop work already started. Manage credit auto-reload with the provider."
    }

    static func claudeConfirmation(account: String, payer: String) -> String {
        "Account: \(account)\nPayer: \(payer)\n\n"
            + "New app and CLI requests, background work included, can use Extra usage here only after included usage "
            + "for the requested model runs out on every enabled automatic Claude account, reserves included. "
            + "A request pinned here never switches accounts and follows the same rule; manual-only and disabled accounts don't count.\n\n"
            + "A Team organization's balance may be hidden; Claudexor can try while this member's allowance remains, "
            + "and Anthropic may refuse or charge. It may also charge running work regardless of this permission.\n\n"
            + "Several requests can use Extra usage. A run spending limit above $0 doesn't cap Anthropic's charges; "
            + "an unverifiable charge fails that run's budget verification, even with saved output. Without one, it shows as unknown.\n\n"
            + "Stays on until revoked. Revoking doesn't stop work in progress. Claude spend limits, auto-reload, Extra usage and Fast settings stay unchanged."
    }

    /// Shown only after the engine read back the exact requested change.
    /// Scoped to Claudexor's permission on this account: provider settings,
    /// provider charges and started work are outside what the engine read back.
    static func readback(_ credit: ControlAccountCredit) -> String {
        if isClaude(credit) {
            return credit.enabled
                ? "Saved. Extra usage is allowed in Claudexor for this account. What Anthropic charges still follows the Extra usage settings at Claude."
                : "Saved. Extra usage is no longer allowed in Claudexor for this account. Started work and Claude's Extra usage settings are unchanged."
        }
        return credit.enabled
            ? "Saved. Credits are allowed in Claudexor for this account. Manage credit auto-reload with the provider."
            : "Saved. Credits are no longer allowed in Claudexor for this account. Started work and provider auto-reload are unchanged."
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
    var readback: String? = nil
    let change: () -> Void

    private var claude: Bool { AccountCreditPresentation.isClaude(credit) }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
            Divider()
            Text("After included usage").font(.caption.weight(.semibold))
            if credit.mode == .providerManaged {
                Text("Extra usage is managed by the provider.")
                    .font(.caption2).foregroundStyle(.secondary)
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
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if let readProblem { Text(readProblem).font(.caption2).foregroundStyle(.primary) }
            if let changeNotice { Text(changeNotice).font(.caption2).foregroundStyle(.primary) }
            if readProblem == nil, changeNotice == nil, let readback {
                Label(readback, systemImage: "checkmark.circle")
                    .font(.caption2).foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if claude {
                Link("Open Claude usage settings", destination: AccountCreditPresentation.claudeUsage)
                    .font(.caption)
                    .help("Open the Extra usage settings at Claude. Claudexor does not change them.")
            }
        }
    }

    private var permissionLine: some View {
        let status = AccountCreditPresentation.status(credit)
        let noun = AccountCreditPresentation.noun(credit)
        return HStack(alignment: .firstTextBaseline, spacing: Theme.Spacing.sm) {
            Text(readProblem != nil ? "Last known: \(status)" : status)
                .font(.caption)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if credit.hasCreditAction {
                Button(busy ? "Checking…" : credit.enabled ? "Revoke" : "\(AccountCreditPresentation.allowAction(credit))…",
                       action: change)
                    .buttonStyle(.bordered).controlSize(.small).fixedSize()
                    .disabled(busy || readProblem != nil)
                    .accessibilityLabel(credit.enabled ? "Revoke \(noun) for \(accountName)" : "Allow \(noun) for \(accountName)")
                    .help(readProblem ?? (busy ? "Waiting for the current credit request."
                          : credit.enabled ? AccountCreditPresentation.revokeHelp(credit)
                          : "Review the payer and what this permission allows."))
            }
        }
    }
}
