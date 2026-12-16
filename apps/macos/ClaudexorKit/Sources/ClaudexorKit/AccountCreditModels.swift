import Foundation

/// Read-only projection of the account-credit wire contract. Readiness, payer
/// identity, and the meaning of a consent remain owned by the engine.
public enum AccountCreditMode: String, Codable, Sendable, Equatable {
    case nativeCredits = "native_credits"
    case providerManaged = "provider_managed"
}

public struct ControlAccountCredit: Decodable, Sendable, Equatable {
    public let harnessId: String
    public let profileId: String
    public let mode: AccountCreditMode
    public let payerId: String?
    public let payerLabel: String?
    public let enabled: Bool
    public let revision: String?
    public let eligible: Bool
    public let reason: String?
}

public struct ControlAccountCreditsResponse: Decodable, Sendable, Equatable {
    public let client: String
    public let accounts: [ControlAccountCredit]
}

/// The caller supplies the exact observed binding and revision. PATCH has no
/// automatic replay rule; a conflict or lost response requires a fresh GET.
public struct ControlAccountCreditsUpdateRequest: Encodable, Sendable {
    public let client: String
    public let harnessId: String
    public let profileId: String
    public let payerId: String
    public let revision: String
    public let enabled: Bool

    public init(client: String, harnessId: String, profileId: String, payerId: String,
                revision: String, enabled: Bool) {
        self.client = client
        self.harnessId = harnessId
        self.profileId = profileId
        self.payerId = payerId
        self.revision = revision
        self.enabled = enabled
    }
}

/// Request-local opt-in. Kit does not select a consent scope or obtain approval
/// for an embedder. It forwards only the explicit value its caller supplies.
public struct CreditApproval: Codable, Sendable, Equatable {
    public let client: String
    public let revisions: [String]

    public init(client: String, revisions: [String]) {
        self.client = client
        self.revisions = revisions
    }
}

/// An admission selected the paid credit mode, without proving dispatch or a debit.
public struct CreditAdmission: Codable, Sendable, Hashable {
    public let client: String
    public let harnessId: String
    public let profileId: String
    public let payerId: String
}

/// Only the consumed fields of `AttemptExecutionEvidence` in run detail.
public struct RunAttemptCreditEvidence: Codable, Sendable, Hashable, Identifiable {
    public let attemptId: String
    public let creditAdmissions: [CreditAdmission]?
    public var id: String { attemptId }
}
