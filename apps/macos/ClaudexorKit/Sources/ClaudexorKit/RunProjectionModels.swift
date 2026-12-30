import Foundation

public struct RunProjectInfo: Codable, Sendable, Equatable {
    public let kind: String
    public let root: String?
    public let projectName: String?
    public let context: String
}

/// Run-level route evidence: requested vs STREAM-OBSERVED model. `verified`
/// is true only when the harness stream itself disclosed a model identity.
public struct RouteInfo: Codable, Sendable, Hashable {
    public let requestedHarness: String?
    public let requestedModel: String?
    public let submittedModel: String?
    /// Id a model-id effort carrier prepared for the adapter; not proof that its CLI started.
    public let submittedNativeModel: String?
    public private(set) var observedModel: String?
    public private(set) var harnessId: String?
    public let harnessFallback: Bool?
    /// The immediately preceding harness that this handoff replaced.
    public let fallbackFromHarness: String?
    /// See unprovenOverride for explicit null versus an absent field.
    public let modelFallback: Bool?
    public let fallbackFromModel: String?
    public let adapterHandoff: Bool?
    /// With no deciding try, the one harness every try used; never a model claim.
    public let soleHarness: String?
    public private(set) var verified: Bool?
    // What an older daemon reported; only the typed history projection can bind it.
    private let releasedHarness: String?
    private let releasedModel: String?
    private let releasedVerified: Bool?

    // An explicit null on a reached adapter means that an override could not
    // be resolved through the catalog. A missing field promises nothing.
    public let unprovenOverride: Bool
    private enum CodingKeys: String, CodingKey {
        case requestedHarness, requestedModel, submittedModel, submittedNativeModel, observedModel
        case harnessId, harnessFallback, fallbackFromHarness, modelFallback, fallbackFromModel
        case adapterHandoff, soleHarness, verified
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // A previous daemon could project the first observed try even if it lost.
        let bound = c.contains(.adapterHandoff)
        requestedHarness = bound ? try c.decodeIfPresent(String.self, forKey: .requestedHarness) : nil
        requestedModel = try c.decodeIfPresent(String.self, forKey: .requestedModel)
        submittedModel = bound ? try c.decodeIfPresent(String.self, forKey: .submittedModel) : nil
        submittedNativeModel = bound ? try c.decodeIfPresent(String.self, forKey: .submittedNativeModel) : nil
        let model = try c.decodeIfPresent(String.self, forKey: .observedModel)
        let harness = try c.decodeIfPresent(String.self, forKey: .harnessId)
        observedModel = bound ? model : nil
        harnessId = bound ? harness : nil
        releasedModel = bound ? nil : model
        releasedHarness = bound ? nil : harness
        harnessFallback = bound ? try c.decodeIfPresent(Bool.self, forKey: .harnessFallback) : nil
        fallbackFromHarness = bound ? try c.decodeIfPresent(String.self, forKey: .fallbackFromHarness) : nil
        let fallback = bound ? try c.decodeIfPresent(Bool.self, forKey: .modelFallback) : nil
        modelFallback = fallback
        fallbackFromModel = bound ? try c.decodeIfPresent(String.self, forKey: .fallbackFromModel) : nil
        let handoff = try c.decodeIfPresent(Bool.self, forKey: .adapterHandoff)
        adapterHandoff = handoff
        soleHarness = bound ? try c.decodeIfPresent(String.self, forKey: .soleHarness) : nil
        let proof = try c.decodeIfPresent(Bool.self, forKey: .verified)
        verified = bound ? proof : false
        releasedVerified = bound ? nil : proof
        unprovenOverride = handoff == true && c.contains(.modelFallback) && fallback == nil
    }

    /// Released history turns, unlike run summaries, bound this route to the final
    /// attempt. Its first reported model names the answer only in a Plan, whose final
    /// attempt makes one native call (mirrors `readTurnRoute` in the engine schema).
    public func historyTurn(mode: String?) -> RouteInfo {
        guard let releasedHarness else { return self }
        var turn = self
        turn.harnessId = releasedHarness
        if mode == "plan", releasedVerified == true {
            turn.observedModel = releasedModel
            turn.verified = releasedModel != nil
        }
        return turn
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(requestedHarness, forKey: .requestedHarness)
        try c.encodeIfPresent(requestedModel, forKey: .requestedModel)
        try c.encodeIfPresent(submittedModel, forKey: .submittedModel)
        try c.encodeIfPresent(submittedNativeModel, forKey: .submittedNativeModel)
        try c.encodeIfPresent(observedModel, forKey: .observedModel)
        try c.encodeIfPresent(harnessId, forKey: .harnessId)
        try c.encodeIfPresent(harnessFallback, forKey: .harnessFallback)
        try c.encodeIfPresent(fallbackFromHarness, forKey: .fallbackFromHarness)
        if unprovenOverride { try c.encodeNil(forKey: .modelFallback) }
        else { try c.encodeIfPresent(modelFallback, forKey: .modelFallback) }
        try c.encodeIfPresent(fallbackFromModel, forKey: .fallbackFromModel)
        try c.encode(adapterHandoff, forKey: .adapterHandoff)
        try c.encodeIfPresent(soleHarness, forKey: .soleHarness)
        try c.encodeIfPresent(verified, forKey: .verified)
    }
}

/// Engine-owned Delegate outcome facts. `requested` records the user's
/// permission, `effective` records whether the Claudexor belt was actually
/// injected, and `used` records typed evidence that the harness called a
/// Claudexor belt tool. A capable belt that the model did not use is therefore
/// distinct from a pre-start downgrade. `reason` is the daemon's closed state/
/// cause vocabulary (`pending`, `not_requested`, `injected_unused`, `used`,
/// the three pre-start causes, `partially_degraded`, or `startup_failed`).
public struct RunDelegationInfo: Codable, Sendable, Equatable, Hashable {
    public let requested: Bool
    public let effective: Bool
    public let used: Bool
    public let reason: String
    /// Engine-owned recovery guidance for degraded or failed Delegate setup.
    /// Nil for healthy states and legacy runtimes that did not project it.
    public let remediation: String?

    public init(
        requested: Bool,
        effective: Bool,
        used: Bool,
        reason: String,
        remediation: String? = nil
    ) {
        self.requested = requested
        self.effective = effective
        self.used = used
        self.reason = reason
        self.remediation = remediation
    }
}

/// Honest terminal outcome of a run (projected from work_product.yaml): answers
/// "what did this turn actually do?" — `plan` means a plan, NO files changed.
/// `applyState` decouples honest application from a clean terminal: a winner can be
/// `applied` (live tree mutated AND review clean) or `applied_review_blocked` (mutated
/// but review unconverged — never a green "succeeded"). `revertable` is true while the
/// live mutation can still be safely restored to `preTurnSha` (tree unchanged since).
public struct RunResult: Codable, Sendable, Equatable {
    public struct DiffStat: Codable, Sendable, Equatable {
        public let files: Int
        public let additions: Int
        public let deletions: Int
    }
    public let kind: String          // patch | answer | plan | report | none
    public let diffStat: DiffStat?
    public let blockers: Int
    public let adopted: Bool?
    /// not_applied | applied | applied_review_blocked | reverted.
    public let applyState: String
    /// Commit of the tree before this turn mutated it in place (revert restore target). For a
    /// tree with uncommitted changes the engine's object store holds it, not the repository.
    public let preTurnSha: String?
    /// Commit of the tree right after this turn's mutation (revert divergence fence).
    public let postTurnSha: String?
    /// Immutable external content-addressed revert anchor (survives git gc).
    public let revertAnchorId: String?
    /// True when the in-place mutation can still be safely reverted.
    public let revertable: Bool

    enum CodingKeys: String, CodingKey {
        case kind, diffStat, blockers, adopted, applyState, preTurnSha, postTurnSha, revertAnchorId, revertable
    }

    public init(kind: String, diffStat: DiffStat?, blockers: Int, adopted: Bool?,
                applyState: String = "not_applied", preTurnSha: String? = nil,
                postTurnSha: String? = nil, revertAnchorId: String? = nil, revertable: Bool = false) {
        self.kind = kind
        self.diffStat = diffStat
        self.blockers = blockers
        self.adopted = adopted
        self.applyState = applyState
        self.preTurnSha = preTurnSha
        self.postTurnSha = postTurnSha
        self.revertAnchorId = revertAnchorId
        self.revertable = revertable
    }

    /// Tolerate older runs (and the embedded turn-card payloads) that predate the
    /// honest apply-state fields: default applyState "not_applied", revertable false.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "none"
        diffStat = try c.decodeIfPresent(DiffStat.self, forKey: .diffStat)
        blockers = try c.decodeIfPresent(Int.self, forKey: .blockers) ?? 0
        adopted = try c.decodeIfPresent(Bool.self, forKey: .adopted)
        applyState = try c.decodeIfPresent(String.self, forKey: .applyState) ?? "not_applied"
        preTurnSha = try c.decodeIfPresent(String.self, forKey: .preTurnSha)
        postTurnSha = try c.decodeIfPresent(String.self, forKey: .postTurnSha)
        revertAnchorId = try c.decodeIfPresent(String.self, forKey: .revertAnchorId)
        revertable = try c.decodeIfPresent(Bool.self, forKey: .revertable) ?? false
    }
}
