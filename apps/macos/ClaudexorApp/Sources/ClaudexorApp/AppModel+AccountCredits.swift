import ClaudexorKit
import Foundation

extension AppModel {
    var activeAccountCreditConnection: AccountCreditConnection? {
        let location = activeExecutionLocation
        guard let client = gateway(for: location) else { return nil }
        return creditConnection(using: client, at: location)
    }

    private func creditConnection(using client: GatewayClient, at location: ExecutionLocationID) -> AccountCreditConnection {
        AccountCreditConnection(location: location, client: client,
                                generation: executionLocationGeneration(for: location))
    }

    private func isCurrentCreditConnection(_ connection: AccountCreditConnection) -> Bool {
        isCurrentGateway(connection.client, at: connection.location)
            && executionLocationGeneration(for: connection.location) == connection.generation
    }

    func refreshAccountCredits(_ connection: AccountCreditConnection) async {
        await accountCreditControls.refresh(connection) { isCurrentCreditConnection(connection) }
    }

    /// Header refresh keeps the credit read independent of the quota result and
    /// bound to the connection selected at the click, even across the quota await.
    func refreshAccountsAndCredits() {
        let location = activeExecutionLocation
        let creditConnection = activeAccountCreditConnection
        Task {
            _ = await refreshAccounts(locationID: location)
            guard let creditConnection, isCurrentCreditConnection(creditConnection) else { return }
            // The pool has effective rules. Fetch this account's own settings
            // too, since the CLI may have changed them while Accounts was open.
            let pools = location == .local ? accountPools : remoteAccountPools[location] ?? []
            if pools.contains(where: { $0.policy != nil }) { await refreshSettings(locationID: location) }
            await refreshAccountCredits(creditConnection)
        }
    }

    func changeAccountCredits(_ row: ControlAccountCredit, at connection: AccountCreditConnection) async {
        guard activeAccountCreditConnection == connection else { return }
        await accountCreditControls.change(row, at: connection) { isCurrentCreditConnection(connection) }
    }

    /// Only explicit new App launches call these wrappers. Retry, live answers,
    /// continuations and the edit-only Run Again read all retain their old API.
    func startNewRun(_ body: StartRunRequest, using client: GatewayClient) async throws -> RunStartResult {
        let connection = creditConnection(using: client, at: .local)
        var request = body
        request.creditApproval = await newCreditApproval(connection, budget: body.paidBudget,
                                                          authPreference: body.authPreference)
        try requireCurrentCreditConnection(connection)
        return try await client.startRun(request)
    }

    func sendNewTurn(_ body: ThreadTurnRequest, threadId: String, using client: GatewayClient,
                     at location: ExecutionLocationID) async throws -> RunStartResult {
        let connection = creditConnection(using: client, at: location)
        var request = body
        request.creditApproval = await newCreditApproval(connection, budget: body.paidBudget,
                                                          authPreference: body.authPreference)
        try requireCurrentCreditConnection(connection)
        return try await client.sendTurn(threadId: threadId, body: request)
    }

    func sendNewRunAgain(_ draft: JSONValue, prompt: String, access: String?,
                         using client: GatewayClient, at location: ExecutionLocationID) async throws -> RunStartResult {
        let connection = creditConnection(using: client, at: location)
        let authPreference = draft["authPreference"]?.stringValue
        let approval: CreditApproval?
        if let rawBudget = draft["paidBudget"] {
            // Read the schema-owned draft's limit; do not reinterpret malformed
            // values as permission, or replace unrelated fields in the draft.
            if let budget = try? JSONDecoder().decode(PaidBudget.self, from: JSONEncoder().encode(rawBudget)) {
                approval = await newCreditApproval(connection, budget: budget, authPreference: authPreference)
            } else {
                approval = nil
            }
        } else {
            approval = await newCreditApproval(connection, budget: nil, authPreference: authPreference)
        }
        try requireCurrentCreditConnection(connection)
        return try await client.startRunAgain(request: draft, prompt: prompt, access: access, creditApproval: approval)
    }

    private func requireCurrentCreditConnection(_ connection: AccountCreditConnection) throws {
        guard isCurrentCreditConnection(connection) else {
            throw GatewayError.transport(Self.turnStartConnectionChangedMessage)
        }
        try Task.checkCancellation()
    }

    private func newCreditApproval(_ connection: AccountCreditConnection, budget: PaidBudget?,
                                   authPreference: String?) async -> CreditApproval? {
        let location = connection.location
        func settings() -> SettingsSnapshot? {
            location == .local ? settingsSnapshot : remoteSettingsSnapshots[location]
        }
        func canPrepare(_ snapshot: SettingsSnapshot?) -> Bool {
            if let limit = (budget ?? snapshot?.budget.paidBudgetPerRun)?.finiteMaxUsd, limit <= 0 { return false }
            return (authPreference ?? snapshot?.routing.authPreference) != "api_key"
                && snapshot?.routing.paidFallback != "never"
        }
        guard isCurrentCreditConnection(connection), canPrepare(settings()),
              !accountCreditControls.snapshot(at: connection).submitting else { return nil }
        // Compatibility and failure both omit approval, never the entire launch.
        // The engine owns current policy, budgets and account selection; this only
        // transports fresh, client-scoped revisions and honors explicit vetoes.
        let client = connection.client
        guard (try? await client.accountResourceCapabilities().accountCredits) == true,
              isCurrentCreditConnection(connection) else { return nil }
        let observed: SettingsSnapshot?
        if let current = settings() {
            observed = current
        } else {
            observed = try? await client.settings()
        }
        guard let observed, isCurrentCreditConnection(connection), canPrepare(settings() ?? observed),
              let response = await accountCreditControls.readForSend(connection, isCurrent: {
                  isCurrentCreditConnection(connection)
              }),
              isCurrentCreditConnection(connection), canPrepare(settings() ?? observed),
              !accountCreditControls.snapshot(at: connection).submitting else { return nil }
        let revisions = response.accounts.compactMap { row in
            row.mode == .nativeCredits && row.enabled && row.reportsCurrentPayer
                && row.reason != "paid_fallback_disabled" && row.payerId != nil ? row.revision : nil
        }
        return revisions.isEmpty ? nil : CreditApproval(client: AccountCreditControls.clientScope, revisions: revisions)
    }
}
