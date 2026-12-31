import ClaudexorKit
import SwiftUI

/// Used by the shared AccountsSurface in the popover and Settings. Only this
/// connector knows AppModel; the row and details are service-free native leaves.
struct AccountResourcesRow: View {
    @Environment(AppModel.self) private var model
    let row: AccountRowModel
    let contentWidth: CGFloat
    let login: () -> Void
    let loginDisabled: Bool
    let setEnabled: (Bool) -> Void
    let delete: (() -> Void)?
    @State private var expanded = false
    @State private var selectionExpanded = false
    @State private var confirmation: Confirmation?
    @State private var creditConfirmation: CreditConfirmation?

    private struct Confirmation {
        let title: String
        let message: String
        let request: ControlAccountResetRequest
        let label: String
        let connection: AccountResourceConnection
    }
    private struct CreditConfirmation {
        let account: ControlAccountCredit
        let connection: AccountCreditConnection
        let message: String
        var title: String { AccountCreditPresentation.confirmationTitle(account) }
        var action: String { AccountCreditPresentation.allowAction(account) }
    }
    private var target: AccountTarget { AccountTarget(harness: row.harnessId, profileId: row.profileId) }
    private var location: ExecutionLocationID { model.activeExecutionLocation }
    private var snapshot: AccountResourceSnapshot? {
        model.activeQuotaResponse?.resources?.first { $0.target == target }
    }
    private var attempts: [AccountResetAttempt] {
        model.accountResourceActions.attempts(for: target, at: location)
    }
    private var capabilities: AccountResourceCapabilities? {
        model.accountResourceActions.capabilities(at: location, client: model.gateway(for: location))
    }

    var body: some View {
        AccountRowView(row: row, login: login, loginDisabled: loginDisabled,
                       setEnabled: setEnabled, delete: delete,
                       resourceSummary: AccountResourcePresentation.summary(snapshot, attempts: attempts),
                       resourceStatus: compactStatus, expanded: expanded,
                       toggleResources: { expanded.toggle() },
                       selectionExpanded: selectionExpanded,
                       toggleSelection: { selectionExpanded.toggle() })
            .confirmationDialog(confirmation?.title ?? "Use reset", isPresented: Binding(
                get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }),
                titleVisibility: .visible) {
                    if let confirmation {
                        Button(confirmation.title) {
                            self.confirmation = nil
                            Task {
                                await model.accountResourceActions.startReset(
                                    confirmation.request, label: confirmation.label,
                                    using: confirmation.connection)
                            }
                        }
                    }
                    Button("Cancel", role: .cancel) { confirmation = nil }
                } message: { Text(confirmation?.message ?? "") }
            .onChange(of: location) { _, _ in confirmation = nil; expanded = false; selectionExpanded = false }
            .onChange(of: model.activeAccountCreditConnection) { _, _ in creditConfirmation = nil }
        if selectionExpanded, let policy = row.policy, policy.support.editsAccounts {
            GridRow {
                AccountPolicySection(row: row, policy: policy)
                    .frame(width: contentWidth, alignment: .leading)
                    .gridCellColumns(AccountsPresentation.AccountRowColumn.allCases.count + 1)
                    .gridCellUnsizedAxes(.horizontal)
                    .padding(.bottom, Theme.Spacing.sm)
            }
        }
        if expanded {
            GridRow {
                AccountResourceDetails(
                    row: row, snapshot: snapshot, capabilities: capabilities,
                    capabilityError: model.accountResourceActions.capabilityErrors[location],
                    recoveryNotice: model.accountResourceActions.recoveryNotice,
                    absences: model.activeQuotaResponse?.absences.filter {
                        $0.subject.harness == target.harness && $0.subject.subjectId == target.profileId
                    } ?? [],
                    attempts: attempts,
                    refreshState: model.accountResourceActions.refreshes[location]?[target],
                    creditSection: creditSection, creditNotice: creditNotice,
                    refresh: refresh,
                    recover: recover,
                    reset: requestReset)
                .frame(width: contentWidth, alignment: .leading)
                .gridCellColumns(AccountsPresentation.AccountRowColumn.allCases.count + 1)
                .gridCellUnsizedAxes(.horizontal)
                .padding(.bottom, Theme.Spacing.sm)
                .alert(creditConfirmation?.title ?? "", isPresented: Binding(
                    get: { creditConfirmation != nil }, set: { if !$0 { creditConfirmation = nil } }),
                    presenting: creditConfirmation) { selection in
                        Button("Cancel", role: .cancel) { creditConfirmation = nil }
                        Button(selection.action) {
                            creditConfirmation = nil
                            Task { await model.changeAccountCredits(selection.account, at: selection.connection) }
                        }
                    } message: { selection in Text(selection.message) }
            }
        }
    }

    private var compactStatus: String? {
        if let latest = attempts.last, latest.unconfirmed || latest.usageNeedsRefresh {
            return latest.unconfirmed ? "Reset result unconfirmed" : "Reset applied · usage not updated"
        }
        if model.accountResourceActions.refreshes[location]?[target]?.error != nil {
            return "Resources stale · refresh failed"
        }
        if row.quotaGroups.contains(where: { $0.freshness != "fresh" }) { return "Last-known quota" }
        return nil
    }

    private func refresh() {
        guard let connection = model.accountResourceConnection(at: location) else { return }
        let creditConnection = model.activeAccountCreditConnection
        Task {
            await model.accountResourceActions.refresh(target, using: connection)
            if let creditConnection { await model.refreshAccountCredits(creditConnection) }
        }
    }

    private var creditNotice: String? {
        let snapshot = model.accountCreditControls.snapshot(at: model.activeAccountCreditConnection)
        return snapshot.changeTarget == target ? snapshot.changeNotice : nil
    }

    private var creditSection: AccountCreditSection? {
        guard let connection = model.activeAccountCreditConnection else { return nil }
        let snapshot = model.accountCreditControls.snapshot(at: connection)
        guard let credit = snapshot.accounts.first(where: {
            $0.harnessId == target.harness && $0.profileId == target.profileId
        }) else { return nil }
        let confirmed = snapshot.changeConfirmed && snapshot.changeTarget == target
        return AccountCreditSection(credit: credit, accountName: row.displayName,
            busy: snapshot.busy, readProblem: snapshot.readProblem, changeNotice: creditNotice,
            readback: confirmed ? AccountCreditPresentation.readback(credit) : nil) {
                if credit.enabled {
                    Task { await model.changeAccountCredits(credit, at: connection) }
                } else if let payer = credit.payerLabel {
                    creditConfirmation = CreditConfirmation(account: credit, connection: connection,
                        message: AccountCreditPresentation.confirmation(credit, account: row.displayName, payer: payer))
                }
            }
    }
    private func recover(_ key: String) {
        guard let connection = model.accountResourceConnection(at: location) else { return }
        Task { await model.accountResourceActions.recoverReset(key: key, using: connection) }
    }
    private func requestReset(_ offer: AccountResetOffer, _ grant: AccountResetGrant?) {
        guard let connection = model.accountResourceConnection(at: location) else { return }
        let previous = attempts.last
        let freshness: ResourceFreshness = attempts.contains(where: \.usageNeedsRefresh)
            ? .stale : snapshot?.resets.freshness ?? .unknown
        confirmation = Confirmation(
            title: AccountResourcePresentation.action(offer, another: previous != nil),
            message: AccountResourcePresentation.confirmation(account: row.displayName,
                offer: offer, grant: grant, freshness: freshness, previous: previous),
            request: ControlAccountResetRequest(target: target, offerId: offer.id, grantId: grant?.id),
            label: offer.label, connection: connection)
    }
}
