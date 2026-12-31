import ClaudexorKit
import Foundation
import Observation

struct AccountPolicyKey: Hashable, Sendable {
    let locationID: ExecutionLocationID
    let harnessId: String
    let profileId: String
    let connection: Int
    let registration: AccountPolicyRegistration

    func matches(_ entry: CredentialProfileEntry) -> Bool {
        let row = entry.profile
        return row.harnessId == harnessId && row.profileId == profileId && row.policyRegistration == registration
    }

    var role: Lane { Lane(account: self, field: .role) }
    var keep: Lane { Lane(account: self, field: .keep) }

    struct Lane: Hashable {
        enum Field { case role, keep }
        let account: AccountPolicyKey
        let field: Field
    }
}

/// Typing never submits a percentage. Each confirmed change patches only
/// its own field, even on retry or while another field is still saving.
@MainActor @Observable
final class AccountPolicyEdits {
    typealias Lane = AccountPolicyKey.Lane
    static let invalidKeep = "Enter a whole number from 0 to 100."
    var keepText: [AccountPolicyKey: String] = [:]
    private(set) var drafts: [Lane: AccountPolicyUpdate] = [:]
    private var reducers: [Lane: SettingsLaneReducer] = [:]
    @ObservationIgnored private var saving: Set<Lane> = []

    nonisolated static func percent(_ text: String) -> Int? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.allSatisfy({ $0.isASCII && $0.isNumber }),
              let value = Int(trimmed), (0...100).contains(value) else { return nil }
        return value
    }

    func phase(_ lane: Lane) -> SettingsLanePhase { reducers[lane]?.phase ?? .clean }

    func retire(at location: ExecutionLocationID, keeping profiles: [CredentialProfileEntry] = []) {
        guard !keepText.isEmpty || !drafts.isEmpty || !reducers.isEmpty else { return }
        func keep(_ key: AccountPolicyKey) -> Bool {
            key.locationID != location || profiles.contains(where: key.matches)
        }
        keepText = keepText.filter { keep($0.key) }
        drafts = drafts.filter { keep($0.key.account) }
        reducers = reducers.filter { keep($0.key.account) }
    }

    func applyKeep(_ key: AccountPolicyKey, model: AppModel) {
        guard let text = keepText[key], let keep = Self.percent(text) else { return }
        let patch = AccountPolicyUpdate(profileId: key.profileId, weeklyKeepPercent: keep,
                                        expectedRegistration: key.registration)
        if submit(patch, to: key.keep, model: model) { keepText[key] = nil }
    }

    func setRole(_ role: String, for key: AccountPolicyKey, model: AppModel) {
        submit(.init(profileId: key.profileId, role: role, expectedRegistration: key.registration),
               to: key.role, model: model)
    }

    func retry(_ lane: Lane, model: AppModel) {
        guard case .failed = phase(lane), let draft = drafts[lane] else { return }
        submit(draft, to: lane, model: model)
    }

    @discardableResult
    private func submit(_ patch: AccountPolicyUpdate, to lane: Lane, model: AppModel) -> Bool {
        let key = lane.account
        guard model.activeExecutionLocation == key.locationID,
              model.executionLocationGeneration(for: key.locationID) == key.connection,
              let profile = model.activeCredentialProfiles.first(where: key.matches)?.profile else { return false }
        let support = AccountPolicySupport.forProfile(profile, in: model.activeSettingsSnapshot)
        guard (lane.field == .role ? support.role : support.weeklyKeep) else { return false }
        drafts[lane] = patch
        _ = reducers[lane, default: SettingsLaneReducer()].admit(validationError: nil)
        Task { await save(lane, model: model) }
        return true
    }

    private func save(_ lane: Lane, model: AppModel) async {
        guard saving.insert(lane).inserted else { return }
        defer { saving.remove(lane) }

        let key = lane.account
        while let update = drafts[lane], var reducer = reducers[lane] {
            let generation = reducer.generation
            guard reducer.beginSave(generation: generation) else { return }
            reducers[lane] = reducer
            model.accountsNextUpAuthorityFresh[key.locationID] = false
            let result = await model.writeSettings(
                SettingsUpdateRequest(harnesses: [
                    key.harnessId: HarnessSettingsPatch(accountPolicy: update),
                ]),
                at: key.locationID,
                admittedGeneration: key.connection)

            guard var current = reducers[lane] else { return }
            let reduction = current.complete(
                generation: generation,
                outcome: result.succeeded
                    ? .saved
                    : .failed(result.failureMessage ?? "Could not save this setting."))
            reducers[lane] = current
            if reduction == .saveTrailing { continue }
            guard result.succeeded else { return }
            drafts[lane] = nil
            clearSavedLater(lane, generation: generation)
            // A newer change may be queued while the cached pool is read.
            await model.refreshCredentialProfilesAfterMutation(locationID: key.locationID)
        }
    }

    private func clearSavedLater(_ lane: Lane, generation: Int) {
        Task {
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard var reducer = reducers[lane], reducer.generation == generation else { return }
            reducer.clearSaved()
            reducers[lane] = reducer
        }
    }
}
