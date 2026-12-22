import Foundation

struct HarnessAttachmentInput: Hashable, Sendable {
    var kind: String
    var mimeTypes: [String]
    var maxBytes: Int
    var maxCount: Int
    var transport: String
    var maxTotalBytes: Int? = nil
    var maxTurnBytes: Int? = nil

    func matches(_ attachment: ComposerAttachmentDescriptor) -> Bool {
        kind == attachment.kind && mimeTypes.contains(attachment.mime)
    }
}

struct ComposerAttachmentDescriptor: Hashable, Sendable {
    var id: String
    var kind: String
    var mime: String
    var name: String
    var sizeBytes: Int
}

struct ComposerAttachmentLane: Hashable, Sendable {
    var id: String
    var inputs: [HarnessAttachmentInput]
    /// A manual-only lane outside the selection (Auto never picks it). It is
    /// never admitted; when no selected lane takes the files, it is named as
    /// the choice that would, so nothing switches route or payer implicitly.
    var manualOnly: Bool = false
}

enum ComposerAttachmentPoolMode: Equatable, Sendable { case auto, explicit }
enum ComposerAttachmentOutcome: Equatable { case admitted, degraded, refused }
enum ComposerAttachmentRefusalReason: String, Equatable {
    case admitted
    case unsupportedInput = "unsupported_input"
    case maxBytesExceeded = "max_bytes_exceeded"
    case maxCountExceeded = "max_count_exceeded"
    case maxAggregateBytesExceeded = "max_aggregate_bytes_exceeded"
}

struct ComposerAttachmentLaneAdmission: Equatable {
    var laneID: String
    var admitted: Bool
    var reason: ComposerAttachmentRefusalReason
    var message: String?
}

/// What the person can do about a refusal, so a skipped file's notice says
/// how to pick it again without guessing from the lanes' reasons.
enum ComposerAttachmentRemedy: Equatable {
    case remove, changePool, fewerFiles, smallerFile
    /// Only a lane outside the current choice takes this type, and only a
    /// smaller file: both the file and the pool change.
    case smallerFileAndPool
    /// Only a lane outside the current choice takes this type, within its
    /// count limit and, when `smaller`, its size limit too.
    case fewerFilesAndPool(smaller: Bool)
}

struct ComposerAttachmentPoolAdmission: Equatable {
    var outcome: ComposerAttachmentOutcome
    var admittedLaneIDs: [String]
    var rejected: [ComposerAttachmentLaneAdmission]
    var message: String?
    var remedy: ComposerAttachmentRemedy? = nil

    var canSend: Bool { outcome != .refused }
}

enum ComposerAttachmentAdmission {
    /// Auto may discard unavailable candidates before launch. An explicit pool
    /// is an exact user request, so every selected lane remains represented;
    /// missing manifest truth becomes an empty declaration and fails closed.
    static func projectLane(
        id: String,
        inputs: [HarnessAttachmentInput]?,
        available: Bool,
        poolMode: ComposerAttachmentPoolMode
    ) -> ComposerAttachmentLane? {
        if poolMode == .auto && !available { return nil }
        return .init(id: id, inputs: inputs ?? [])
    }

    static func resolveLane(
        lane: ComposerAttachmentLane,
        attachments: [ComposerAttachmentDescriptor]
    ) -> ComposerAttachmentLaneAdmission {
        for attachment in attachments {
            let matching = matchingInputs(lane, attachment)
            guard !matching.isEmpty else {
                return .init(
                    laneID: lane.id,
                    admitted: false,
                    reason: .unsupportedInput,
                    message: "\(lane.id) does not accept \(attachment.kind) \(attachment.mime)."
                )
            }
            let sizeCompatible = matching.filter { attachment.sizeBytes <= $0.maxBytes }
            guard !sizeCompatible.isEmpty else {
                let limit = matching.map(\.maxBytes).max() ?? 0
                return .init(
                    laneID: lane.id,
                    admitted: false,
                    reason: .maxBytesExceeded,
                    message: "\(lane.id) limits \(attachment.mime) to \(limit) bytes."
                )
            }
            let countCompatible = sizeCompatible.filter { fitsCount($0, attachments) }
            guard !countCompatible.isEmpty else {
                let limit = sizeCompatible.map(\.maxCount).max() ?? 0
                return .init(
                    laneID: lane.id,
                    admitted: false,
                    reason: .maxCountExceeded,
                    message: "\(lane.id) accepts at most \(limit) matching attachment(s)."
                )
            }
            let excess = countCompatible.compactMap { aggregateRefusal($0, attachments) }
            if excess.count == countCompatible.count, let first = excess.first {
                return .init(laneID: lane.id, admitted: false, reason: .maxAggregateBytesExceeded,
                             message: "\(lane.id) \(first)")
            }
        }
        return .init(laneID: lane.id, admitted: true, reason: .admitted, message: nil)
    }

    static func matchingInputs(_ lane: ComposerAttachmentLane, _ attachment: ComposerAttachmentDescriptor) -> [HarnessAttachmentInput] {
        lane.inputs.filter { $0.matches(attachment) }
    }

    static func fitsCount(_ input: HarnessAttachmentInput, _ attachments: [ComposerAttachmentDescriptor]) -> Bool {
        attachments.filter(input.matches).count <= input.maxCount
    }

    static func aggregateRefusal(_ input: HarnessAttachmentInput, _ attachments: [ComposerAttachmentDescriptor]) -> String? {
        func exceeds(_ limit: Int, _ files: some Sequence<ComposerAttachmentDescriptor>) -> Bool {
            var remaining = limit
            for file in files {
                guard file.sizeBytes >= 0, file.sizeBytes <= remaining else { return true }
                remaining -= file.sizeBytes
            }
            return false
        }
        if let limit = input.maxTotalBytes, exceeds(limit, attachments.lazy.filter(input.matches)) {
            return "limits matching attachments to \(limit) bytes combined."
        }
        if let limit = input.maxTurnBytes, exceeds(limit, attachments) {
            return "limits all attachments on this turn to \(limit) bytes combined."
        }
        return nil
    }

    static func resolve(
        poolMode: ComposerAttachmentPoolMode,
        attachments: [ComposerAttachmentDescriptor],
        lanes: [ComposerAttachmentLane]
    ) -> ComposerAttachmentPoolAdmission {
        var seen: Set<String> = []
        let manual = lanes.filter(\.manualOnly)
        let uniqueLanes = lanes.filter { !$0.manualOnly && seen.insert($0.id).inserted }
        if !attachments.isEmpty && uniqueLanes.isEmpty {
            return .init(
                outcome: .refused,
                admittedLaneIDs: [],
                rejected: [],
                message: "No available harness lane can receive the selected attachments.",
                remedy: .changePool
            )
        }
        let admissions = uniqueLanes.map { resolveLane(lane: $0, attachments: attachments) }
        let rejected = admissions.filter { !$0.admitted }
        let admitted = admissions.filter(\.admitted).map(\.laneID)
        guard !rejected.isEmpty else {
            return .init(outcome: .admitted, admittedLaneIDs: admitted, rejected: [], message: nil)
        }
        if poolMode == .explicit || admitted.isEmpty {
            let refusing = rejected.map(\.laneID).joined(separator: ", ")
            let manualAdmissions = manual.map { resolveLane(lane: $0, attachments: attachments) }
            let lanesByID = Dictionary(lanes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            // Every declared limit a lane that takes these types refuses, not
            // only the first one its file-by-file check met.
            let limits = { (admission: ComposerAttachmentLaneAdmission) in
                admission.reason == .unsupportedInput
                    ? nil : lanesByID[admission.laneID].flatMap { limitRefusals($0, attachments) }
            }
            // A lane only a file's size refuses would take a smaller one. It is
            // named so, never admitted: the limits stay the lane's own.
            let bySize = { (admission: ComposerAttachmentLaneAdmission) in
                limits(admission)?.map(\.reason) == [.maxBytesExceeded]
            }
            let limited = rejected.compactMap { admission in
                limits(admission).map { (laneID: admission.laneID, refusals: $0) }
            }
            let step = nextStep(
                poolMode: poolMode,
                admitted: admitted,
                manual: manualAdmissions.filter(\.admitted).map(\.laneID),
                sized: rejected.filter(bySize).map(\.laneID),
                manualSized: manualAdmissions.filter(bySize),
                limited: limited,
                rejected: rejected
            )
            return .init(
                outcome: .refused,
                admittedLaneIDs: [],
                rejected: rejected,
                message: "Attachments are incompatible with \(refusing). " + step.text,
                remedy: step.remedy
            )
        }
        let lanes = rejected.map(\.laneID).joined(separator: ", ")
        return .init(
            outcome: .degraded,
            admittedLaneIDs: admitted,
            rejected: rejected,
            message: "Auto will omit attachment-incompatible lanes before launch: \(lanes)."
        )
    }

    /// The lane's own refusals of these files' size and of their count, each
    /// checked with the other limit lifted; nil when it refuses one's type.
    private static func limitRefusals(
        _ lane: ComposerAttachmentLane, _ attachments: [ComposerAttachmentDescriptor]
    ) -> [ComposerAttachmentLaneAdmission]? {
        var uncounted = lane
        uncounted.inputs = lane.inputs.map { var input = $0; input.maxCount = .max; return input }
        let bySize = resolveLane(lane: uncounted, attachments: attachments)
        if bySize.reason == .unsupportedInput { return nil }
        let byCount = resolveLane(
            lane: lane, attachments: attachments.map { var a = $0; a.sizeBytes = 0; return a }
        )
        return [bySize, byCount].filter { !$0.admitted }
    }

    /// The way forward names the lanes that would take the files: the selected
    /// ones to keep, else a manual lane to choose with its model, else the lanes
    /// that would take a smaller file, with the pool change that still needs.
    /// Choosing stays the user's decision of route and payer.
    private static func nextStep(
        poolMode: ComposerAttachmentPoolMode, admitted: [String], manual: [String],
        sized: [String], manualSized: [ComposerAttachmentLaneAdmission],
        limited: [(laneID: String, refusals: [ComposerAttachmentLaneAdmission])],
        rejected: [ComposerAttachmentLaneAdmission]
    ) -> (text: String, remedy: ComposerAttachmentRemedy) {
        if let only = admitted.first, admitted.count == 1 {
            return ("Only \(only) accepts them: keep only it in the explicit pool, or remove them.", .changePool)
        }
        if !admitted.isEmpty {
            return (
                "Only \(admitted.joined(separator: ", ")) accept them: keep only those in the explicit pool, or remove them.",
                .changePool
            )
        }
        if !manual.isEmpty {
            let names = manual.map { "\($0) (manual)" }.joined(separator: ", ")
            return (
                manual.count == 1
                    ? "\(names) accepts them: choose it as the pool and pick its model in More options, or remove them."
                    : "\(names) accept them: choose one as the pool and pick its model in More options, or remove them.",
                .changePool
            )
        }
        // In an explicit pool every lane must take the file: a smaller file
        // alone is not enough while another selected lane refuses its type.
        if !sized.isEmpty, poolMode == .explicit, rejected.contains(where: { !sized.contains($0.laneID) }) {
            let names = sized.joined(separator: ", ")
            return (
                sized.count == 1
                    ? "Only \(names) accepts this type, within its size limit: choose a smaller file and keep only \(names) in the explicit pool, or remove the oversized attachment."
                    : "Only \(names) accept this type, within their size limits: choose a smaller file and keep only those in the explicit pool, or remove the oversized attachment.",
                .smallerFileAndPool
            )
        }
        // A count or aggregate limit can hide a single-file limit: both are
        // named, with the pool that would take the files.
        let counted = limited.filter { $0.refusals.contains { $0.reason == .maxCountExceeded || $0.reason == .maxAggregateBytesExceeded } }
        if !counted.isEmpty, poolMode == .explicit,
           rejected.contains(where: { refused in !limited.contains { $0.laneID == refused.laneID } }) {
            let names = counted.map(\.laneID).joined(separator: ", ")
            let stated = counted.flatMap(\.refusals).compactMap(\.message).joined(separator: " ")
            let smaller = counted.contains { $0.refusals.contains { $0.reason == .maxBytesExceeded } }
            return (
                "Only \(names) \(counted.count == 1 ? "accepts" : "accept") this type, within \(counted.count == 1 ? "its" : "their") limits (\(stated)): keep only \(counted.count == 1 ? names : "those") in the explicit pool, remove attachments to fit the limits\(smaller ? " and choose a smaller file" : ""), or remove them.",
                .fewerFilesAndPool(smaller: smaller)
            )
        }
        if !sized.isEmpty {
            return ("Choose a smaller file or remove the oversized attachment.", .smallerFile)
        }
        if !manualSized.isEmpty {
            let names = manualSized.map { "\($0.laneID) (manual)" }.joined(separator: ", ")
            let limits = manualSized.compactMap(\.message).joined(separator: " ")
            return (
                "\(names) \(manualSized.count == 1 ? "accepts" : "accept") this type within a size limit (\(limits)): choose a smaller file, choose \(manualSized.count == 1 ? "it" : "one") as the pool and pick its model in More options, or remove the oversized attachment.",
                .smallerFileAndPool
            )
        }
        if rejected.contains(where: { $0.reason == .maxAggregateBytesExceeded }) {
            return ("Remove attachments or choose smaller files to fit the combined byte limit.", .fewerFiles)
        }
        if rejected.contains(where: { $0.reason == .maxCountExceeded }) {
            return ("Remove one or more matching attachments to fit the selected lane's limit.", .fewerFiles)
        }
        if rejected.contains(where: { $0.reason == .maxBytesExceeded }) {
            return ("Choose a smaller file or remove the oversized attachment.", .smallerFile)
        }
        return poolMode == .explicit
            ? ("Change the explicit pool or remove them.", .changePool)
            : ("No available harness accepts them: remove them.", .remove)
    }
}
