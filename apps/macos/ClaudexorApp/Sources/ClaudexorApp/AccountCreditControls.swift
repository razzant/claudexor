import ClaudexorKit
import Foundation
import Observation

/// Mac and the human CLI share the Claudexor scope. No other Kit consumer
/// inherits it. A view action additionally binds the exact engine connection.
struct AccountCreditConnection: Hashable {
    let location: ExecutionLocationID
    let client: GatewayClient
    let generation: Int

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.location == rhs.location && lhs.client === rhs.client && lhs.generation == rhs.generation
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(location)
        hasher.combine(ObjectIdentifier(client))
        hasher.combine(generation)
    }
}

extension ControlAccountCredit {
    var reportsCurrentPayer: Bool { reason != "payer_changed" && reason != "payer_unconfirmed" }

    /// An OFF grant reports `eligible: false`; that is not a reason to disable
    /// the enable button. Revocation uses the saved binding, not live eligibility.
    var hasCreditAction: Bool {
        guard mode == .nativeCredits, payerId != nil, revision != nil else { return false }
        return enabled || (reportsCurrentPayer && reason != "profile_disabled"
            && reason != "paid_fallback_disabled" && payerLabel?.isEmpty == false)
    }

    func creditChange(client: String) -> ControlAccountCreditsUpdateRequest? {
        guard hasCreditAction, let payerId, let revision else { return nil }
        return ControlAccountCreditsUpdateRequest(client: client, harnessId: harnessId,
            profileId: profileId, payerId: payerId, revision: revision, enabled: !enabled)
    }
}

/// Display state only, never a launch authorization cache. A send reads its
/// own permissions. The latest read owns display, and a PATCH supersedes all
/// earlier reads on that connection.
@MainActor @Observable
final class AccountCreditControls {
    nonisolated static let clientScope = "claudexor"

    struct Snapshot {
        var accounts: [ControlAccountCredit] = []
        var busy = false
        var submitting = false
        var readProblem: String?
        var changeNotice: String?
        var changeTarget: AccountTarget?
        /// The engine read back the requested change for `changeTarget`.
        var changeConfirmed = false
    }

    private struct Entry {
        let connection: AccountCreditConnection
        let token: UUID
        var latestRead: UUID? = nil
        var snapshot: Snapshot
    }

    private var entries: [ExecutionLocationID: Entry] = [:]

    func snapshot(at connection: AccountCreditConnection?) -> Snapshot {
        guard let connection, let entry = entries[connection.location],
              entry.connection == connection else { return Snapshot() }
        return entry.snapshot
    }

    func retire(at location: ExecutionLocationID) {
        entries[location] = nil
    }

    func refresh(_ connection: AccountCreditConnection, isCurrent: () -> Bool) async {
        guard !snapshot(at: connection).busy else { return }
        _ = await readCurrent(connection, showBusy: true, isCurrent: isCurrent)
    }

    func readForSend(_ connection: AccountCreditConnection, isCurrent: () -> Bool) async -> ControlAccountCreditsResponse? {
        await readCurrent(connection, showBusy: false, isCurrent: isCurrent)
    }

    private func readCurrent(_ connection: AccountCreditConnection, showBusy: Bool,
                             isCurrent: () -> Bool) async -> ControlAccountCreditsResponse? {
        guard isCurrent(), !snapshot(at: connection).submitting else { return nil }
        let location = connection.location
        var entry = entries[location].flatMap { $0.connection == connection ? $0 : nil }
            ?? Entry(connection: connection, token: UUID(), snapshot: Snapshot())
        let readId = UUID()
        entry.latestRead = readId
        if showBusy { entry.snapshot.busy = true }
        entries[location] = entry
        let result = await read(connection.client)
        guard isCurrent(), var current = entries[location], current.token == entry.token else { return nil }
        if current.latestRead == readId {
            switch result {
            case .success(let response):
                // Missing catalog operations are the ordinary legacy path.
                current.snapshot.accounts = response?.accounts ?? []
                current.snapshot.readProblem = nil
            case .failure:
                current.snapshot.readProblem = "Could not read credit permissions. Refresh to check the current state."
            }
            current.snapshot.changeNotice = nil
            current.snapshot.changeTarget = nil
            current.snapshot.changeConfirmed = false
            current.snapshot.busy = false
            entries[location] = current
        }
        return try? result.get()
    }

    func change(_ shown: ControlAccountCredit, at connection: AccountCreditConnection,
                isCurrent: () -> Bool) async {
        guard isCurrent() else { return }
        var next = snapshot(at: connection)
        guard !next.busy, next.readProblem == nil else { return }
        let target = AccountTarget(harness: shown.harnessId, profileId: shown.profileId)
        guard let current = next.accounts.first(where: {
                  $0.harnessId == shown.harnessId && $0.profileId == shown.profileId
              }), current.payerId == shown.payerId, current.revision == shown.revision,
              current.enabled == shown.enabled, current.payerLabel == shown.payerLabel,
              let request = current.creditChange(client: Self.clientScope) else {
            if entries[connection.location]?.connection == connection {
                next.changeNotice = "This payer or permission changed. Review the current permission before changing it."
                next.changeTarget = target
                next.changeConfirmed = false
                entries[connection.location]?.snapshot = next
            }
            return
        }

        next.busy = true
        next.submitting = true
        next.changeNotice = nil
        next.changeTarget = target
        next.changeConfirmed = false
        let token = UUID()
        entries[connection.location] = Entry(connection: connection, token: token, snapshot: next)
        do {
            let response = try await connection.client.updateAccountCredits(request)
            guard isCurrent(), entries[connection.location]?.token == token else { return }
            next.accounts = response.accounts
            next.changeConfirmed = true
        } catch {
            guard isCurrent(), entries[connection.location]?.token == token else { return }
            next.changeNotice = switch error {
            case GatewayError.http(409, _): "This payer or permission changed. Review the current permission before changing it."
            case GatewayError.http(403, _) where AccountCreditPresentation.isClaude(shown):
                "Claudexor couldn't change this permission. Check your subscription, account status and Routing settings."
            case GatewayError.http(403, _): "The engine's paid fallback policy does not allow this change."
            default: "The change was not confirmed. Check the current permission before trying again."
            }
            // A write may have landed. Read once; never resubmit an ambiguous PATCH.
            let result = await read(connection.client)
            guard isCurrent(), entries[connection.location]?.token == token else { return }
            switch result {
            case .success(let response): next.accounts = response?.accounts ?? []
            case .failure:
                next.readProblem = "Could not confirm the current credit permission. Reload before making another change."
            }
        }
        next.busy = false
        next.submitting = false
        entries[connection.location]?.snapshot = next
    }

    private func read(_ client: GatewayClient) async -> Result<ControlAccountCreditsResponse?, Error> {
        do {
            guard try await client.accountResourceCapabilities().accountCredits else { return .success(nil) }
            return .success(try await client.accountCredits(client: Self.clientScope))
        } catch {
            return .failure(error)
        }
    }
}
