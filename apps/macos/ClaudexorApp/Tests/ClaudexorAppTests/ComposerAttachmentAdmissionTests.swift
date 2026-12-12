import Foundation
import Testing
@testable import ClaudexorApp

@Suite struct ComposerAttachmentAdmissionTests {
    private let textInput = HarnessAttachmentInput(
        kind: "file", mimeTypes: ["text/plain"], maxBytes: 20, maxCount: 1,
        transport: "text_inline"
    )
    private let attachment = ComposerAttachmentDescriptor(
        id: "a1", kind: "file", mime: "text/plain", name: "notes.txt", sizeBytes: 12
    )

    @Test func explicitMixedPoolRefusesBeforeSend() {
        let result = ComposerAttachmentAdmission.resolve(
            poolMode: .explicit,
            attachments: [attachment],
            lanes: [
                .init(id: "claude", inputs: [textInput]),
                .init(id: "cursor", inputs: []),
            ]
        )
        #expect(result.outcome == .refused)
        #expect(result.admittedLaneIDs.isEmpty)
        #expect(result.rejected.map(\.laneID) == ["cursor"])
        #expect(
            result.message
                == "Attachments are incompatible with cursor. Only claude accepts them: keep only it in the explicit pool, or remove them."
        )
    }

    @Test func explicitUnavailableLaneWithoutManifestTruthStaysInPoolAndFailsClosed() {
        let lanes = [
            ComposerAttachmentAdmission.projectLane(
                id: "claude", inputs: [textInput], available: true, poolMode: .explicit
            ),
            ComposerAttachmentAdmission.projectLane(
                id: "cursor", inputs: nil, available: false, poolMode: .explicit
            ),
        ].compactMap { $0 }

        let result = ComposerAttachmentAdmission.resolve(
            poolMode: .explicit,
            attachments: [attachment],
            lanes: lanes
        )

        #expect(lanes.map(\.id) == ["claude", "cursor"])
        #expect(result.outcome == .refused)
        #expect(result.rejected.map(\.laneID) == ["cursor"])
    }

    @Test func autoPoolProjectsOnlyAvailableAttachmentLanes() {
        let lanes = [
            ComposerAttachmentAdmission.projectLane(
                id: "claude", inputs: [textInput], available: true, poolMode: .auto
            ),
            ComposerAttachmentAdmission.projectLane(
                id: "cursor", inputs: [textInput], available: false, poolMode: .auto
            ),
        ].compactMap { $0 }

        #expect(lanes.map(\.id) == ["claude"])
    }

    @Test func autoMixedPoolDegradesAndDeduplicatesIdentity() {
        let result = ComposerAttachmentAdmission.resolve(
            poolMode: .auto,
            attachments: [attachment],
            lanes: [
                .init(id: "claude", inputs: [textInput]),
                .init(id: "cursor", inputs: []),
                .init(id: "claude", inputs: [textInput]),
            ]
        )
        #expect(result.outcome == .degraded)
        #expect(result.admittedLaneIDs == ["claude"])
        #expect(result.rejected.map(\.laneID) == ["cursor"])
    }

    @Test func severalAcceptingLanesAreNamedInThePlural() {
        let result = ComposerAttachmentAdmission.resolve(
            poolMode: .explicit,
            attachments: [attachment],
            lanes: [
                .init(id: "claude", inputs: [textInput]),
                .init(id: "codex", inputs: [textInput]),
                .init(id: "cursor", inputs: []),
            ]
        )
        #expect(
            result.message
                == "Attachments are incompatible with cursor. Only claude, codex accept them: keep only those in the explicit pool, or remove them."
        )
    }

    /// From Auto a manual-only lane is never admitted, but when no Auto lane
    /// takes the file it is named with the step that makes it usable.
    @Test func autoNamesAManualLaneThatWouldTakeTheFileWithItsModelStep() {
        let video = ComposerAttachmentDescriptor(
            id: "v1", kind: "file", mime: "video/mp4", name: "clip.mp4", sizeBytes: 12
        )
        let videoInput = HarnessAttachmentInput(
            kind: "file", mimeTypes: ["video/mp4"], maxBytes: 20, maxCount: 2,
            transport: "base64_inline"
        )
        let lanes: [ComposerAttachmentLane] = [
            .init(id: "codex", inputs: [textInput]),
            .init(id: "claude", inputs: [textInput]),
            .init(id: "openrouter", inputs: [videoInput], manualOnly: true),
        ]
        let result = ComposerAttachmentAdmission.resolve(
            poolMode: .auto, attachments: [video], lanes: lanes
        )
        #expect(result.outcome == .refused)
        #expect(result.admittedLaneIDs.isEmpty)
        #expect(result.rejected.map(\.laneID) == ["codex", "claude"])
        #expect(
            result.message
                == "Attachments are incompatible with codex, claude. openrouter (manual) accepts them: choose it as the pool and pick its model in More options, or remove them."
        )
        // A manual lane that would not take it either is not offered.
        let none = ComposerAttachmentAdmission.resolve(
            poolMode: .auto,
            attachments: [video],
            lanes: [lanes[0], .init(id: "openrouter", inputs: [textInput], manualOnly: true)]
        )
        #expect(none.message == "Attachments are incompatible with codex. No available harness accepts them: remove them.")
        // Files the Auto lanes take are admitted there; the manual lane stays
        // out of the selection.
        let kept = ComposerAttachmentAdmission.resolve(
            poolMode: .auto, attachments: [attachment], lanes: lanes
        )
        #expect(kept.outcome == .admitted)
        #expect(kept.admittedLaneIDs == ["codex", "claude"])
    }

    /// An oversized video with Codex and OpenRouter: the type narrows the
    /// pool to OpenRouter, and its size limit still refuses this file. The help
    /// names both changes and admits nothing: the limits stay the lanes' own.
    @Test func anOversizedVideoInAMixedPoolNamesBothTheSmallerFileAndThePool() {
        let video = ComposerAttachmentDescriptor(
            id: "v1", kind: "file", mime: "video/mp4", name: "clip.mp4", sizeBytes: 30
        )
        let videoInput = HarnessAttachmentInput(
            kind: "file", mimeTypes: ["video/mp4"], maxBytes: 20, maxCount: 2,
            transport: "base64_inline"
        )
        let codex = ComposerAttachmentLane(id: "codex", inputs: [textInput])
        let openrouter = ComposerAttachmentLane(id: "openrouter", inputs: [videoInput])

        let explicit = ComposerAttachmentAdmission.resolve(
            poolMode: .explicit, attachments: [video], lanes: [codex, openrouter]
        )
        #expect(explicit.outcome == .refused)
        #expect(explicit.admittedLaneIDs.isEmpty)
        #expect(explicit.rejected.map(\.reason) == [.unsupportedInput, .maxBytesExceeded])
        #expect(explicit.remedy == .smallerFileAndPool)
        #expect(
            explicit.message
                == "Attachments are incompatible with codex, openrouter. Only openrouter accepts this type, within its size limit: choose a smaller file and keep only openrouter in the explicit pool, or remove the oversized attachment."
        )

        // Auto omits Codex by itself: only the file has to change.
        let auto = ComposerAttachmentAdmission.resolve(
            poolMode: .auto, attachments: [video], lanes: [codex, openrouter]
        )
        #expect(auto.outcome == .refused)
        #expect(auto.remedy == .smallerFile)
        #expect(
            auto.message
                == "Attachments are incompatible with codex, openrouter. Choose a smaller file or remove the oversized attachment."
        )

        // A manual OpenRouter that would take only a smaller file is named with
        // its limit and both steps, and stays out of the selection.
        let manual = ComposerAttachmentAdmission.resolve(
            poolMode: .auto, attachments: [video],
            lanes: [codex, .init(id: "openrouter", inputs: [videoInput], manualOnly: true)]
        )
        #expect(manual.outcome == .refused)
        #expect(manual.admittedLaneIDs.isEmpty)
        #expect(manual.remedy == .smallerFileAndPool)
        #expect(
            manual.message
                == "Attachments are incompatible with codex. openrouter (manual) accepts this type within a size limit (openrouter limits video/mp4 to 20 bytes.): choose a smaller file, choose it as the pool and pick its model in More options, or remove the oversized attachment."
        )

        // Within the limit the same explicit pool still keeps OpenRouter only.
        var small = video
        small.sizeBytes = 12
        let fits = ComposerAttachmentAdmission.resolve(
            poolMode: .explicit, attachments: [small], lanes: [codex, openrouter]
        )
        #expect(fits.outcome == .refused)
        #expect(fits.remedy == .changePool)
        #expect(fits.message?.hasSuffix("Only openrouter accepts them: keep only it in the explicit pool, or remove them.") == true)
    }

    @Test func attachmentsWithNoCandidateLanesAreRefused() {
        let result = ComposerAttachmentAdmission.resolve(
            poolMode: .auto,
            attachments: [attachment],
            lanes: []
        )
        #expect(result.outcome == .refused)
        #expect(result.admittedLaneIDs.isEmpty)
    }

    @Test func finiteSizeAndCountAreTypedRefusals() {
        let oversized = ComposerAttachmentDescriptor(
            id: "big", kind: "file", mime: "text/plain", name: "big.txt", sizeBytes: 21
        )
        let sizeResult = ComposerAttachmentAdmission.resolveLane(
            lane: .init(id: "claude", inputs: [textInput]), attachments: [oversized]
        )
        #expect(sizeResult.reason == .maxBytesExceeded)

        let countResult = ComposerAttachmentAdmission.resolveLane(
            lane: .init(id: "claude", inputs: [textInput]),
            attachments: [attachment, .init(
                id: "a2", kind: "file", mime: "text/plain", name: "two.txt", sizeBytes: 1
            )]
        )
        #expect(countResult.reason == .maxCountExceeded)
    }
}
