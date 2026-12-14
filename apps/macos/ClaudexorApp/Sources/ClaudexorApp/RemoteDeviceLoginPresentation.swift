import ClaudexorKit
import SwiftUI

/// Keeps the setup-job outcome and the independently refreshed doctor truth
/// visible at once. A recovered native session is ready, but its failed setup
/// job never gets relabeled as a verified setup. A login whose command finished
/// but whose account was not ready (`auth_not_ready`, e.g. #793's refusal of a
/// signed-in account) is not called a failed login. Nor is a job whose exact
/// account, refreshed once it ended, the vendor refused where it is (#793): it
/// reads by its command's own result in the local sheet's words, "Failed (exit 1)".
enum RemoteDeviceLoginTerminalPresentation: Equatable {
    case verified
    case readyWithWarning
    case notReady
    case failed
    case commandResult(String)

    init(
        jobState: SetupJobState,
        outcomeReason: SetupJobOutcomeReason? = nil,
        exitCode: Int? = nil,
        accountRefused: Bool = false,
        selectionReason: AuthCapabilitySelectionReason?,
        effectiveRoute: CredentialRoute?,
        effectiveSource: AuthSourceKind?,
        nativeSessionVerified: Bool,
        harnessRoutable: Bool
    ) {
        if jobState == .succeeded {
            self = .verified
        } else if remoteDeviceLoginRecoveredFromProtocolMismatch(
            jobState: jobState,
            selectionReason: selectionReason,
            effectiveRoute: effectiveRoute,
            effectiveSource: effectiveSource,
            nativeSessionVerified: nativeSessionVerified,
            harnessRoutable: harnessRoutable)
        {
            self = .readyWithWarning
        } else if outcomeReason == .authNotReady {
            self = .notReady
        } else if accountRefused {
            self = .commandResult(AuthSheetPresentation.jobStatusLine(
                state: jobState, phase: .completed,
                outcomeReason: outcomeReason?.rawValue, exitCode: exitCode))
        } else {
            self = .failed
        }
    }

    /// The remote sheet's finished job beside its exact account as refreshed after it ended.
    init(job: SetupJob, readiness: RemoteNativeLoginReadiness?) {
        self.init(
            jobState: job.state, outcomeReason: job.outcome?.reason,
            exitCode: job.outcome?.exitCode, accountRefused: readiness?.refusal != nil,
            selectionReason: job.authCapability?.receipt?.selectionReason,
            effectiveRoute: job.authCapability?.receipt?.effective,
            effectiveSource: job.authCapability?.receipt?.effectiveSource,
            nativeSessionVerified: readiness?.nativeSessionVerified == true,
            harnessRoutable: readiness?.harnessRoutable == true)
    }

    var label: String {
        switch self {
        case .verified: "Login verified"
        case .readyWithWarning: "Signed in; setup check failed"
        case .notReady: AuthSheetPresentation.notReadyLine
        case .failed: "Login failed"
        case .commandResult(let line): line
        }
    }

    var systemImage: String {
        switch self {
        case .verified: "checkmark.circle.fill"
        case .readyWithWarning, .notReady: "exclamationmark.triangle.fill"
        case .failed, .commandResult: "xmark.circle"
        }
    }

    var color: Color {
        self == .verified ? Theme.status(.positive) : .orange
    }
}
