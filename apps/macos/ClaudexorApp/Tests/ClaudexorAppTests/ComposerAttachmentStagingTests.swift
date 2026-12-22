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
            "note.opus": "audio/ogg", "tone.wav": "audio/wav", "memo.m4a": "audio/mp4",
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

    @Test func ordinaryAudiosUseCanonicalMIMEsAndDoNotChangeThePool() {
        let mimeTypes = ["audio/wav", "audio/mp4", "audio/mpeg", "audio/ogg", "audio/webm"]
        let names = ["Tone.WAV", "Voice.M4A", "Track.mp3", "Note.ogg", "Clip.WEBA"]
        let sources = names.map { ComposerAttachmentSource.pickedFile(URL(fileURLWithPath: "/synthetic/\($0)")) }
        let bytes = Data([0x52, 0x49, 0x46, 0x46])
        let audio = ComposerAttachmentLane(id: "audio", inputs: [
            .init(kind: "file", mimeTypes: mimeTypes, maxBytes: 8, maxCount: 5, transport: "base64_inline")
        ])
        let legacy = ComposerAttachmentLane(id: "older", inputs: textLane.inputs)
        let manual = ComposerAttachmentLane(id: "paid-manual", inputs: audio.inputs, manualOnly: true)

        func stage(_ mode: ComposerAttachmentPoolMode) -> ComposerAttachmentStagingResult {
            ComposerAttachmentStager.stage(sources: sources, existing: [], poolMode: mode,
                lanes: [audio, legacy, manual], metadata: { _ in .init(sizeBytes: bytes.count) },
                load: { _, _ in bytes })
        }
        let auto = stage(.auto)
        #expect(auto.notices.isEmpty)
        #expect(auto.attachments.map(\.mime) == mimeTypes)
        #expect(auto.attachments.map(\.name) == names)
        #expect(auto.attachments.allSatisfy { $0.kind == "file" && $0.data == bytes })
        let descriptors = auto.attachments.map {
            ComposerAttachmentDescriptor(id: $0.id.uuidString, kind: $0.kind, mime: $0.mime,
                                         name: $0.name, sizeBytes: $0.data.count)
        }
        let decision = ComposerAttachmentAdmission.resolve(poolMode: .auto, attachments: descriptors,
                                                          lanes: [audio, legacy, manual])
        #expect(decision.admittedLaneIDs == ["audio"])
        #expect(stage(.explicit).attachments.isEmpty)
        #expect(ComposerAttachmentDisclosure.preview(descriptors, lanes: [audio, legacy, manual],
            admittedIDs: decision.admittedLaneIDs) ==
            "Attachment routes: audio: inline attachment. The engine resolves the actual recipient when you send.")
    }

    @Test func ambiguousWebMOffersTheExplicitAudioExtensionOnlyWhenItFits() {
        let lane = ComposerAttachmentLane(id: "codex", inputs: [
            .init(kind: "file", mimeTypes: ["audio/webm"], maxBytes: 8,
                  maxCount: 1, transport: "base64_inline")
        ])
        var reads = 0
        func stage(_ name: String, size: Int) -> ComposerAttachmentStagingResult {
            let source = ComposerAttachmentSource.pickedFile(URL(fileURLWithPath: "/synthetic/\(name)"))
            return ComposerAttachmentStager.stage(sources: [source], existing: [],
                poolMode: .explicit, lanes: [lane], metadata: { _ in .init(sizeBytes: size) },
                load: { _, _ in reads += 1; return Data(repeating: 7, count: size) })
        }
        let ambiguous = stage("clip.WEBM", size: 4)
        #expect(ambiguous.attachments.isEmpty)
        #expect(ambiguous.notice?.contains("If it contains only audio, save a copy with the .weba extension") == true)
        #expect(stage("clip.webm", size: 9).notice?.contains(".weba extension") == false)
        #expect(reads == 0)
        let audio = stage("clip.weba", size: 4)
        #expect(audio.notices.isEmpty)
        #expect(audio.attachments.map(\.mime) == ["audio/webm"])
        #expect(audio.attachments.map(\.data) == [Data(repeating: 7, count: 4)])
        #expect(reads == 1)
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
            "Skipped third.mp4: codex does not accept file video/mp4. openrouter accepts at most 2 matching attachment(s). Attachments are incompatible with codex, openrouter. Only openrouter accepts this type, within its limits (openrouter limits video/mp4 to 20971520 bytes. openrouter accepts at most 2 matching attachment(s).): keep only openrouter in the explicit pool, remove attachments to fit the limits and choose a smaller file, or remove them. It was not attached: pick a smaller file after changing the pool and removing attachments to fit its limits.",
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

    @Test func sizeChangeDuringReadIsSkipped() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("growing-\(UUID().uuidString).txt")
        defer { try? FileManager.default.removeItem(at: url) }
        let bytes = Data(repeating: 0x61, count: 12)
        func openGrowingFile(_ source: URL) throws -> ComposerAttachmentOpenedFile {
            try bytes.write(to: source)
            let opened = try ComposerAttachmentStager.openFile(source)
            let writer = try FileHandle(forWritingTo: source)
            defer { try? writer.close() }
            try writer.truncate(atOffset: 13)
            return opened
        }

        // Test the bounded read separately: the later fingerprint check
        // would also refuse the file if the reader silently took a prefix.
        let opened = try openGrowingFile(url)
        defer { opened.close() }
        #expect(throws: (any Error).self) { try opened.read(12) }
        let result = ComposerAttachmentStager.stage(
            sources: [.pickedFile(url)], existing: [], poolMode: .explicit,
            lanes: [textLane], open: openGrowingFile)
        #expect(result.attachments.isEmpty)
        #expect(result.notice?.contains("changed while it was being read") == true)
    }

    @Test func lateCompletionsCannotFollowASelectionSwitchOrReturn() {
        let a = ComposerSelectionContext(locationID: "local", threadID: "A", repoRoot: "/repo")
        let b = ComposerSelectionContext(locationID: "local", threadID: "B", repoRoot: "/repo")
        var coordinator = ComposerAttachmentOperationCoordinator()
        let lease = coordinator.begin(from: a)
        #expect(coordinator.owned("file completion", for: lease, current: a) == "file completion")
        #expect(coordinator.owned("file completion", for: lease, current: b) == nil)

        coordinator.invalidateSelection() // A → B
        #expect(coordinator.owned("file completion", for: lease, current: b) == nil)
        coordinator.invalidateSelection() // B → A
        #expect(coordinator.owned("capture completion", for: lease, current: a) == nil)
    }

    @Test func stagingOwnershipBlocksUntilFinishedAndCancellationRetiresEveryCompletion() {
        let context = ComposerSelectionContext(
            locationID: "local", threadID: "A", repoRoot: "/repo"
        )
        var coordinator = ComposerAttachmentOperationCoordinator()
        let picker = coordinator.begin(from: context)
        let capture = coordinator.begin(from: context)
        #expect(coordinator.inFlightCount == 2)
        #expect(coordinator.owns(picker, current: context))
        #expect(coordinator.owns(capture, current: context))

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
