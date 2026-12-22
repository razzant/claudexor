import ClaudexorKit

// MARK: - Credential profile presentation

extension AppModel {
    // MARK: Footer profile (M5c) — the active credential binding in the sidebar

    /// The harness + credential profile the NEXT turn of the current thread/draft
    /// will authenticate as, resolved from the wire (thread sticky > draft). The
    /// profile name is looked up in the registered profiles; nil = the engine's
    /// automatic account routing (no pinned profile). Truth from the wire only.
    var activeAccountFooter: (harnessLabel: String, accountLabel: String)? {
        guard let harnessId = effectivePrimaryHarness else { return nil }
        let label = HarnessFamily(rawValue: harnessId).label
        let profileId = selectedThreadId == nil
            ? draftCredentialProfileId
            : currentThread?.credentialProfileId
        let account = AccountsPresentation.composerAccountSegment(
            model: self, harnessId: harnessId, pinnedProfileId: profileId)
        return (label, account.label)
    }

    /// The human ACCOUNT label for a native thread session (QA-065): resolve the
    /// session's credential `profileId` against the loaded non-secret profile
    /// registry to a display name, falling back to the raw id if the row is
    /// absent. A verified transfer can change the holder. A nil profileId
    /// cannot distinguish an unregistered API key from a legacy login.
    func sessionAccountLabel(harnessId: String, profileId: String?) -> String {
        guard let profileId else { return "No profile ID" }
        let name = activeCredentialProfiles.first {
            $0.profile.profileId == profileId && $0.profile.harnessId == harnessId
        }?.profile.displayName
        return name ?? profileId
    }
}
