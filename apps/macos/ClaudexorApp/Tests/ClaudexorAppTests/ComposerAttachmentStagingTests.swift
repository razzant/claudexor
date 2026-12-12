import Darwin
import Foundation
import Testing
@testable import ClaudexorApp

@Suite struct ComposerAttachmentStagingTests {
    private let textLane = ComposerAttachmentLane(
        id: "claude",
        inputs: [HarnessAttachmentInput(
            kind: "file",
            mimeTypes: ["text/plain"],
            maxBytes: 20,
            maxCount: 2,
            transport: "text_inline"
        )]
    )

    /// The OpenRouter lane's native media classes as its manifest declares them
    /// (packages/harness-raw-api/src/request.ts `rawApiAttachmentInputs`).
    private let openRouterMediaLane = ComposerAttachmentLane(
        id: "openrouter",
        inputs: [
            HarnessAttachmentInput(
                kind: "file", mimeTypes: ["video/mp4", "video/mpeg", "video/webm", "video/quicktime", "video/mov"],
                maxBytes: 20 * 1_024 * 1_024, maxCount: 2, transport: "base64_inline"),
            HarnessAttachmentInput(
                kind: "file",
                mimeTypes: ["audio/wav", "audio/wave", "audio/x-wav", "audio/vnd.wave", "audio/mpeg",
                            "audio/mp3", "audio/ogg", "audio/flac", "audio/x-flac", "audio/aac",
                            "audio/aiff", "audio/x-aiff", "audio/mp4", "audio/m4a", "audio/x-m4a"],
                maxBytes: 20 * 1_024 * 1_024, maxCount: 4, transport: "base64_inline"),
            HarnessAttachmentInput(
                kind: "file", mimeTypes: ["application/pdf"],
                maxBytes: 20 * 1_024 * 1_024, maxCount: 4, transport: "base64_inline"),
        ]
    )

    /// The paperclip names media by the system type, and those names are the
    /// ones the OpenRouter lane admits; a text-only lane refuses them visibly.
    @Test func pickedMediaIsAdmittedByTheNativeMediaLaneOnly() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("composer-media-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        // macOS 26 CoreTypes names an Opus voice note `audio/ogg` and declares WebM too.
        let expected = [
            "clip.mp4": "video/mp4", "clip.webm": "video/webm", "voice.ogg": "audio/ogg",
            "note.opus": "audio/ogg", "tone.wav": "audio/vnd.wave", "memo.m4a": "audio/x-m4a",
            "scan.pdf": "application/pdf",
        ]
        var sources: [ComposerAttachmentSource] = []
        for (name, mime) in expected.sorted(by: { $0.key < $1.key }) {
            let url = dir.appendingPathComponent(name)
            try Data([0x00, 0xFF, 0x80]).write(to: url)
            let source = ComposerAttachmentSource.pickedFile(url)
            #expect(source.kind == "file")
            #expect(source.mime == mime)
            sources.append(source)
        }

        let admitted = ComposerAttachmentStager.stage(
            sources: sources, existing: [], poolMode: .explicit, lanes: [openRouterMediaLane])
        #expect(admitted.notices.isEmpty)
        #expect(admitted.attachments.map(\.mime).sorted() == expected.values.sorted())
        #expect(admitted.attachments.allSatisfy { $0.data == Data([0x00, 0xFF, 0x80]) })

        let refused = ComposerAttachmentStager.stage(
            sources: sources, existing: [], poolMode: .explicit, lanes: [textLane])
        #expect(refused.attachments.isEmpty)
        #expect(refused.notices.count == sources.count)
    }

    /// A mixed selection skips the video and says how to send it: keep only the
    /// lane that takes it, then pick the skipped file again.
    @Test func aMixedSelectionNamesTheAcceptingLaneAndAsksToPickTheFileAgain() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("composer-mixed-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("clip.mp4")
        try Data([0x00, 0xFF, 0x80]).write(to: url)
        let codex = ComposerAttachmentLane(id: "codex", inputs: textLane.inputs)
        let result = ComposerAttachmentStager.stage(
            sources: [.pickedFile(url)], existing: [], poolMode: .explicit,
            lanes: [codex, openRouterMediaLane])
        #expect(result.attachments.isEmpty)
        #expect(result.notices == [
            "Skipped clip.mp4: codex does not accept file video/mp4. Attachments are incompatible with codex. Only openrouter accepts them: keep only it in the explicit pool, or remove them. It was not attached: pick it again after changing the pool.",
        ])
    }

    /// An oversized video picked with Codex and OpenRouter selected: no byte is
    /// read, and the notice says the file and the pool both change before the
    /// person picks it again.
    @Test func anOversizedVideoInAMixedPoolAsksForASmallerFileAndThePool() {
        var loadCount = 0
        let codex = ComposerAttachmentLane(id: "codex", inputs: textLane.inputs)
        let result = ComposerAttachmentStager.stage(
            sources: [.init(
                url: URL(fileURLWithPath: "/tmp/clip.mp4"), name: "clip.mp4",
                kind: "file", mime: "video/mp4"
            )],
            existing: [],
            poolMode: .explicit,
            lanes: [codex, openRouterMediaLane],
            metadata: { _ in .init(sizeBytes: 20 * 1_024 * 1_024 + 1) },
            load: { _, _ in
                loadCount += 1
                return Data()
            }
        )
        #expect(loadCount == 0)
        #expect(result.attachments.isEmpty)
        #expect(result.notices == [
            "Skipped clip.mp4: codex does not accept file video/mp4. openrouter limits video/mp4 to 20971520 bytes. Attachments are incompatible with codex, openrouter. Only openrouter accepts this type, within its size limit: choose a smaller file and keep only openrouter in the explicit pool, or remove the oversized attachment. It was not attached: pick a smaller file after changing the pool.",
        ])
    }

    /// Two small videos already selected with Codex and OpenRouter, then a third
    /// over the size limit: OpenRouter's count check meets the first small file
    /// before the third's bytes, yet the notice names both of its limits and the
    /// pool, and nothing is read or admitted.
    @Test func aCountRefusalInAMixedPoolStillNamesTheSizeLimitAndThePool() {
        var loadCount = 0
        let codex = ComposerAttachmentLane(id: "codex", inputs: textLane.inputs)
        let small = { (name: String) in
            ComposerAttachmentDescriptor(
                id: name, kind: "file", mime: "video/mp4", name: name, sizeBytes: 1_024 * 1_024
            )
        }
        let result = ComposerAttachmentStager.stage(
            sources: [.init(
                url: URL(fileURLWithPath: "/tmp/third.mp4"), name: "third.mp4",
                kind: "file", mime: "video/mp4"
            )],
            existing: [small("one.mp4"), small("two.mp4")],
            poolMode: .explicit,
            lanes: [codex, openRouterMediaLane],
            metadata: { _ in .init(sizeBytes: 20 * 1_024 * 1_024 + 1) },
            load: { _, _ in
                loadCount += 1
                return Data()
            }
        )
        #expect(loadCount == 0)
        #expect(result.attachments.isEmpty)
        #expect(result.notices == [
            "Skipped third.mp4: codex does not accept file video/mp4. openrouter accepts at most 2 matching attachment(s). Attachments are incompatible with codex, openrouter. Only openrouter accepts this type, within its limits (openrouter limits video/mp4 to 20971520 bytes. openrouter accepts at most 2 matching attachment(s).): keep only openrouter in the explicit pool, remove matching attachments to fit the count and choose a smaller file, or remove them. It was not attached: pick a smaller file after changing the pool and removing attachments to fit its count.",
        ])
    }

    @Test func oversizedMetadataSkipsTheByteLoader() {
        var loadCount = 0
        let result = ComposerAttachmentStager.stage(
            sources: [.init(
                url: URL(fileURLWithPath: "/tmp/large.txt"),
                name: "large.txt",
                kind: "file",
                mime: "text/plain"
            )],
            existing: [],
            poolMode: .explicit,
            lanes: [textLane],
            metadata: { _ in .init(sizeBytes: 21) },
            load: { _, _ in
                loadCount += 1
                return Data()
            }
        )

        #expect(loadCount == 0)
        #expect(result.attachments.isEmpty)
        #expect(result.notice?.contains("limits text/plain to 20 bytes") == true)
        #expect(result.notice?.contains("Choose a smaller file") == true)
        #expect(result.notice?.localizedCaseInsensitiveContains("chang") == false)
    }

    @Test func incompatibleMetadataSkipsTheByteLoader() {
        var loadCount = 0
        let result = ComposerAttachmentStager.stage(
            sources: [.init(
                url: URL(fileURLWithPath: "/tmp/image.png"),
                name: "image.png",
                kind: "image",
                mime: "image/png"
            )],
            existing: [],
            poolMode: .explicit,
            lanes: [textLane],
            metadata: { _ in .init(sizeBytes: 5) },
            load: { _, _ in
                loadCount += 1
                return Data()
            }
        )

        #expect(loadCount == 0)
        #expect(result.attachments.isEmpty)
        #expect(result.notice?.contains("does not accept image image/png") == true)
    }

    @Test func selectedMetadataAccumulatesBeforeTheNextRead() {
        var loadCount = 0
        let oneFileLane = ComposerAttachmentLane(
            id: "claude",
            inputs: [HarnessAttachmentInput(
                kind: "file",
                mimeTypes: ["text/plain"],
                maxBytes: 20,
                maxCount: 1,
                transport: "text_inline"
            )]
        )
        let sources = ["one.txt", "two.txt"].map { name in
            ComposerAttachmentSource(
                url: URL(fileURLWithPath: "/tmp/\(name)"),
                name: name,
                kind: "file",
                mime: "text/plain"
            )
        }
        let result = ComposerAttachmentStager.stage(
            sources: sources,
            existing: [],
            poolMode: .explicit,
            lanes: [oneFileLane],
            metadata: { _ in .init(sizeBytes: 1) },
            load: { _, _ in
                loadCount += 1
                return Data([0x61])
            }
        )

        #expect(loadCount == 1)
        #expect(result.attachments.map(\.name) == ["one.txt"])
        #expect(result.notice?.contains("at most 1 matching attachment") == true)
        #expect(result.notice?.contains("Remove one or more matching attachments") == true)
        #expect(result.notice?.localizedCaseInsensitiveContains("chang") == false)
    }

    @Test func admittedRegularFileUsesTheBoundedProductionRead() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("claudexor-staging-\(UUID().uuidString).txt")
        let bytes = Data("normal file".utf8)
        try bytes.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }

        let result = ComposerAttachmentStager.stage(
            sources: [.pickedFile(url)],
            existing: [],
            poolMode: .explicit,
            lanes: [textLane]
        )

        #expect(result.notices.isEmpty)
        #expect(result.attachments.count == 1)
        #expect(result.attachments.first?.data == bytes)
        #expect(result.attachments.first?.name == url.lastPathComponent)
    }

    @Test func sameSizePathReplacementIsRejectedByTheOpenedDescriptor() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("claudexor-staging-replace-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appendingPathComponent("picked.txt")
        let replacement = root.appendingPathComponent("replacement.txt")
        try Data("AAAA".utf8).write(to: url)
        try Data("BBBB".utf8).write(to: replacement)

        let result = ComposerAttachmentStager.stage(
            sources: [.pickedFile(url)],
            existing: [],
            poolMode: .explicit,
            lanes: [textLane],
            open: { source in
                let opened = try ComposerAttachmentStager.openFile(source)
                let replaced = replacement.path.withCString { from in
                    source.path.withCString { to in Darwin.rename(from, to) }
                }
                #expect(replaced == 0)
                return opened
            }
        )

        #expect(result.attachments.isEmpty)
        #expect(result.notice?.contains("changed while it was being read") == true)
    }

    @Test func sameSizeInPlaceRewriteIsRejectedByTheDescriptorFingerprint() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("claudexor-staging-rewrite-\(UUID().uuidString).txt")
        try Data("AAAA".utf8).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }

        let result = ComposerAttachmentStager.stage(
            sources: [.pickedFile(url)],
            existing: [],
            poolMode: .explicit,
            lanes: [textLane],
            open: { source in
                let opened = try ComposerAttachmentStager.openFile(source)
                usleep(1_000)
                let writer = Darwin.open(source.path, O_WRONLY | O_CLOEXEC)
                #expect(writer >= 0)
                if writer >= 0 {
                    defer { Darwin.close(writer) }
                    let bytes = Array("BBBB".utf8)
                    let written = bytes.withUnsafeBytes { buffer in
                        Darwin.write(writer, buffer.baseAddress, buffer.count)
                    }
                    #expect(written == bytes.count)
                }
                return opened
            }
        )

        #expect(result.attachments.isEmpty)
        #expect(result.notice?.contains("changed while it was being read") == true)
    }

    @Test func sizeChangeDuringReadIsSkipped() {
        var metadataCall = 0
        let result = ComposerAttachmentStager.stage(
            sources: [.init(
                url: URL(fileURLWithPath: "/tmp/changing.txt"),
                name: "changing.txt",
                kind: "file",
                mime: "text/plain"
            )],
            existing: [],
            poolMode: .explicit,
            lanes: [textLane],
            metadata: { _ in
                metadataCall += 1
                return .init(sizeBytes: metadataCall == 1 ? 12 : 13)
            },
            load: { _, expectedSize in Data(repeating: 0x61, count: expectedSize) }
        )

        #expect(result.attachments.isEmpty)
        #expect(result.notice?.contains("changed while it was being read") == true)
    }

    @Test func delayedFileCompletionCannotPublishAfterSelectionSwitch() async {
        let a = ComposerSelectionContext(locationID: "local", threadID: "A", repoRoot: "/repo")
        let b = ComposerSelectionContext(locationID: "local", threadID: "B", repoRoot: "/repo")
        var coordinator = ComposerAttachmentOperationCoordinator()
        let lease = coordinator.begin(from: a)

        await Task.yield()
        coordinator.invalidateSelection()

        #expect(coordinator.owned("file completion", for: lease, current: b) == nil)
    }

    @Test func delayedCaptureCompletionCannotPublishAfterABASwitch() async {
        let a = ComposerSelectionContext(locationID: "local", threadID: "A", repoRoot: "/repo")
        var coordinator = ComposerAttachmentOperationCoordinator()
        let lease = coordinator.begin(from: a)

        await Task.yield()
        coordinator.invalidateSelection() // A -> B
        coordinator.invalidateSelection() // B -> A

        #expect(coordinator.owned("capture completion", for: lease, current: a) == nil)
    }

    @Test func parallelOperationsInOneGenerationRemainOwned() {
        let context = ComposerSelectionContext(
            locationID: "local", threadID: "A", repoRoot: "/repo"
        )
        var coordinator = ComposerAttachmentOperationCoordinator()
        let picker = coordinator.begin(from: context)
        let capture = coordinator.begin(from: context)

        #expect(coordinator.owns(picker, current: context))
        #expect(coordinator.owns(capture, current: context))
    }

    @Test func stagingOwnershipBlocksUntilFinishedAndCancellationRetiresEveryCompletion() {
        let context = ComposerSelectionContext(
            locationID: "local", threadID: "A", repoRoot: "/repo"
        )
        var coordinator = ComposerAttachmentOperationCoordinator()
        let picker = coordinator.begin(from: context)
        let capture = coordinator.begin(from: context)
        #expect(coordinator.inFlightCount == 2)

        coordinator.finish(picker)
        #expect(coordinator.inFlightCount == 1)
        #expect(coordinator.owns(capture, current: context))

        coordinator.cancelAll()
        #expect(coordinator.inFlightCount == 0)
        #expect(!coordinator.owns(capture, current: context))
    }

    @Test func parallelCompletionRevalidatesAgainstTheLiveCount() {
        let oneFileLane = ComposerAttachmentLane(
            id: "claude",
            inputs: [HarnessAttachmentInput(
                kind: "file",
                mimeTypes: ["text/plain"],
                maxBytes: 20,
                maxCount: 1,
                transport: "text_inline"
            )]
        )
        let staged = ComposerAttachmentStagingResult(attachments: [PendingAttachment(
            kind: "file",
            mime: "text/plain",
            name: "second.txt",
            data: Data([0x62])
        )])
        let publication = ComposerAttachmentStager.revalidated(
            staged,
            existing: [ComposerAttachmentDescriptor(
                id: "first",
                kind: "file",
                mime: "text/plain",
                name: "first.txt",
                sizeBytes: 1
            )],
            poolMode: .explicit,
            lanes: [oneFileLane]
        )

        #expect(publication.attachments.isEmpty)
        #expect(publication.notice?.contains("at most 1 matching attachment") == true)
    }

    @Test func explicitSelectionDropsPrivateAttachmentsButMaterializationRetainsThem() {
        let attachment = PendingAttachment(
            kind: "file",
            mime: "text/plain",
            name: "private.txt",
            data: Data("private context".utf8)
        )

        #expect(ComposerAttachmentSelectionPolicy.retained(
            [attachment], after: .explicitSelection
        ).isEmpty)
        #expect(ComposerAttachmentSelectionPolicy.retained(
            [attachment], after: .internalMaterialization
        ) == [attachment])
    }
}
