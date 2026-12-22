// TEMPORARY: QA branch only, never merged. Loaded from
// apps/macos/ClaudexorApp/Tests/ClaudexorAppTests/AttachmentRenderProbe.swift
import AppKit
import ClaudexorKit
import SwiftUI
import Testing
@testable import ClaudexorApp

/// What the adapters declare, cut to the types used below, in the shape of the engine's
/// harness list. The app's own mapper turns the rows into recipients.
private let doctorRows = #"""
[{"id":"agy","status":"ok","enabledIntents":["explain"],"routableIntents":["explain"],
  "manifest":{"capabilities":{"read_files":true},"capability_profile":{"attachment_inputs":[
   {"kind":"image","mime_types":["image/png"],"max_bytes":20971520,"max_count":4,"transport":"file_path"},
   {"kind":"file","mime_types":["application/pdf","video/mp4"],"max_bytes":20971520,"max_count":4,"transport":"file_path"}]}}},
 {"id":"codex","status":"ok","enabledIntents":["explain"],"routableIntents":["explain"],
  "manifest":{"capabilities":{"read_files":true},"capability_profile":{"attachment_inputs":[
   {"kind":"image","mime_types":["image/png"],"max_bytes":20971520,"max_count":20,"transport":"file_path"},
   {"kind":"file","mime_types":["application/pdf"],"max_bytes":20971520,"max_count":20,"transport":"file_path"},
   {"kind":"file","mime_types":["audio/wav","audio/mpeg","audio/mp4","audio/webm","audio/ogg"],
    "max_bytes":20971520,"max_count":20,"max_total_bytes":20971520,"transport":"base64_inline"}]}}},
 {"id":"claude","status":"ok","enabledIntents":["explain"],"routableIntents":["explain"],
  "manifest":{"capabilities":{"read_files":true},"capability_profile":{"attachment_inputs":[
   {"kind":"image","mime_types":["image/png"],"max_bytes":5242880,"max_count":20,"transport":"base64_stream"},
   {"kind":"file","mime_types":["application/pdf"],"max_bytes":20971520,"max_count":10,"max_turn_bytes":20971520,"transport":"base64_stream"}]}}},
 {"id":"openrouter","status":"degraded","enabledIntents":["explain"],"routableIntents":[],
  "reasons":["key present but route unproven (no isolated smoke)"],
  "manifest":{"capabilities":{"read_files":false},"capability_profile":{"attachment_inputs":[
   {"kind":"file","mime_types":["video/mp4","video/webm"],"max_bytes":20971520,"max_count":2,"transport":"base64_inline"},
   {"kind":"file","mime_types":["audio/wav","audio/mpeg"],"max_bytes":20971520,"max_count":4,"transport":"base64_inline"},
   {"kind":"file","mime_types":["application/pdf"],"max_bytes":20971520,"max_count":4,"transport":"base64_inline"}]}}},
 {"id":"raw-api","status":"degraded","enabledIntents":["explain"],"routableIntents":[],
  "reasons":["key present but route unproven (no isolated smoke)"],
  "manifest":{"capabilities":{"read_files":false},"capability_profile":{"attachment_inputs":[
   {"kind":"file","mime_types":["audio/wav","audio/mpeg"],"max_bytes":20971520,"max_count":4,"transport":"base64_inline"},
   {"kind":"file","mime_types":["application/pdf"],"max_bytes":20971520,"max_count":4,"max_total_bytes":50000000,"transport":"base64_inline"}]}}}]
"""#

/// The pool one tap on OpenRouter makes out of Auto, by the production rule.
private let afterOneTap = HarnessPoolPresentation.toggling("openrouter", pool: [], available: ["agy", "codex", "claude"])

/// `composerAttachmentStagingMessage` has no initial value, so its memberwise parameter is
/// either the value or its `State` wrapper. The call compiles in both cases.
@MainActor private func seed<V>(_ value: V) -> V { value }
@MainActor private func seed<V>(_ value: V) -> State<V> { State(initialValue: value) }

@MainActor @Suite(.serialized)
struct AttachmentRenderProbe {
    private struct Shot {
        let name: String, shows: String
        var pool: [String] = []
        var files: [String]
        var skipped: String?
        var project = ""
        var primary: String?
    }
    private enum Ending { case answered, readNotObserved, notSent }

    private static let offered = "Attachment routes: agy: offered through the read_file tool"
    private static let shots: [Shot] = [
        Shot(name: "01-auto-video", shows: offered, files: ["demo-walkthrough.mp4"]),
        Shot(name: "02-auto-pdf", shows: "codex: file reference; claude: inline attachment", files: ["contract-signed-scan.pdf"]),
        Shot(name: "03-antigravity-six-files", shows: offered, pool: ["agy"], files: [
            "Quarterly product review, final cut for approval v12.mp4", "customer-interview-2026-12-18.mp4",
            "contract-signed-scan.pdf", "appendix-b.pdf", "storyboard.png", "cover-frame.png"]),
        Shot(name: "04-auto-video-and-audio-refused", shows: "openrouter (manual) accepts them",
             files: ["demo-walkthrough.mp4", "voice-memo.wav"]),
        Shot(name: "05-openrouter-after-one-tap", shows: "keep only it in the explicit pool", pool: afterOneTap,
             files: ["demo-walkthrough.mp4", "voice-memo.wav"]),
        Shot(name: "06-codex-skipped-webm", shows: "save a copy with the .weba extension", pool: ["codex"],
             files: ["voice-memo.wav"], skipped: "screen-recording.webm"),
        Shot(name: "07-project-codex-chosen-video", shows: offered, files: ["demo-walkthrough.mp4"],
             project: "/synthetic/product-review", primary: "codex"),
    ]

    @Test func renderAttachmentSurfaces() async throws {
        let out = URL(fileURLWithPath: try #require(ProcessInfo.processInfo.environment["CX_ATTACHMENT_RENDER_OUT"]))
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let app = NSApplication.shared
        let policy = app.activationPolicy(), appearance = app.appearance
        app.setActivationPolicy(.prohibited)
        defer { app.setActivationPolicy(policy); app.appearance = appearance }
        let choices: [(name: String, pool: [String], project: Bool)] = [
            ("auto", [], false), ("openrouter-after-one-tap", afterOneTap, false),
            ("openrouter-only", ["openrouter"], false), ("auto-in-a-project", [], true)]
        let endings: [(Ending, String, String)] = [
            (.answered, "09-answered", "demo-walkthrough.mp4"),
            (.readNotObserved, "10-read-not-observed", "No read output was observed for 2 files"),
            (.notSent, "11-attachments-not-sent", "could not send the required attachments")]
        var frames: [[String: Any]] = []
        for dark in [false, true] {
            for shot in Self.shots {
                let widths: [CGFloat] = shot.files.count > 3 ? [1280, 760] : [1280]
                for width in widths {
                    let (model, fixture) = try makeModel(pool: shot.pool, project: shot.project, primary: shot.primary)
                    frames.append(try await shoot("\(shot.name)-\(Int(width))", shows: shot.shows, screen(shot, model),
                                                  size: NSSize(width: width, height: 820), dark: dark, to: out) {
                        // In a project Send waits for the engine's Git answer, so the frame waits too.
                        if case .ready? = model.activeRunApplicabilityProjection { true } else { shot.project.isEmpty }
                    })
                    withExtendedLifetime(fixture) {}
                }
            }
            for choice in choices {
                let (model, fixture) = try makeModel(pool: choice.pool)
                frames.append(try await shoot("08-recipient-\(choice.name)", shows: "Raw API",
                                              recipient(model, inProject: choice.project), dark: dark, to: out))
                withExtendedLifetime(fixture) {}
            }
            for (ending, name, shows) in endings {
                frames.append(try await shoot(name, shows: shows, finishedTurn(ending), dark: dark, to: out))
            }
        }
        let manifest: [String: Any] = ["control_active_state": "key, forced by the probe", "frames": frames]
        try JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .sortedKeys])
            .write(to: out.appendingPathComponent("manifest.json"))
    }

    /// In-process client: 501 is the app's own "engine without threads" answer, so no banner and no network.
    private func makeModel(pool: [String], project: String = "", primary: String? = nil) throws -> (AppModel, ResourceAppFixture) {
        let gitReady = try JSONEncoder().encode(testRunApplicabilityResponse(root: project))
        let fixture = ResourceAppFixture()
        fixture.handler = { request in
            let path = request.url.path
            if path.contains("run-applicability") { return (200, gitReady) }
            return path.contains("trust") ? (200, Data(#"{"entries":[]}"#.utf8)) : (501, Data())
        }
        let model = AppModel(client: fixture.gateway(), requestNotificationAuthorization: false, loadPersistedState: false)
        model.didAutoCheckRuntime = true   // the sidebar must not ask GitHub for releases
        model.projectRoot = project
        model.liveHarnesses = AppModel.mapHarnessStatuses(
            try JSONDecoder().decode([HarnessStatus].self, from: Data(doctorRows.utf8)))
        model.draftEligiblePool = pool
        model.draftPrimaryHarness = primary
        return (model, fixture)
    }

    private static func source(_ name: String) -> ComposerAttachmentSource {
        .pickedFile(URL(fileURLWithPath: "/synthetic/\(name)"))
    }

    private func screen(_ shot: Shot, _ model: AppModel) -> some View {
        let files = shot.files.map { name in
            let source = Self.source(name)
            return PendingAttachment(kind: source.kind, mime: source.mime, name: source.name, data: Data(count: 64))
        }
        // The same mix as ThreadsScreen.composerAttachmentLanes: chosen lanes plus manual alternatives.
        let lanes = model.composerPoolEntries(mode: .ask, projectScoped: false).compactMap { entry -> ComposerAttachmentLane? in
            let chosen = shot.pool.contains(entry.family.rawValue)
            guard chosen || entry.lane.isManualOnly else { return nil }
            return ComposerAttachmentLane(id: entry.family.rawValue,
                                          inputs: model.harnessInfo(for: entry.family)?.attachmentInputs ?? [], manualOnly: !chosen)
        }
        let notice = shot.skipped.flatMap { name in
            ComposerAttachmentStager.stage(sources: [Self.source(name)], existing: [], poolMode: .explicit, lanes: lanes,
                                           metadata: { _ in .init(sizeBytes: 64) }, load: { _, _ in Data() }).notice
        }
        return ThreadsScreen(composerText: "Compare what is said in the files with the script.", composerAttachments: files,
                             composerAttachmentStagingMessage: seed(notice), composerMode: .ask).environment(model)
    }

    /// The recipient list as the "⋯" popover hosts it (ComposerOptionsPopover.swift:77-88).
    private func recipient(_ model: AppModel, inProject: Bool) -> some View {
        OptionSection(title: "Harness pool — Best-of runs these; the primary answers in chat") {
            HarnessPoolSection(entries: model.composerPoolEntries(mode: .ask, projectScoped: inProject),
                               pool: model.effectiveEligiblePool, selectAuto: {}, toggle: { _ in })
        }
        .padding(Theme.Spacing.lg).frame(width: Theme.Layout.composerOptionsWidth, alignment: .leading).environment(model)
    }

    /// A reopened turn: everything comes from the history page, nothing from a live run.
    private func finishedTurn(_ ending: Ending) throws -> some View {
        let source = try HistoryTestSource(count: 1)
        source.runs[0].answerText = ending == .notSent ? nil
            : "The interview and the walkthrough agree on the launch date. The contract names an earlier one."
        source.transform = { page in
            var turns = page["turns"] as! [[String: Any]]
            var run = turns[0]["run"] as! [String: Any]
            let prompt = "Compare what is said in the files with the script."
            turns[0]["prompt"] = prompt
            turns[0]["promptInfo"] = ["textBytes": prompt.utf8.count, "totalTextBytes": prompt.utf8.count,
                                      "truncated": false] as [String: Any]
            turns[0]["attachments"] = [
                ["kind": "file", "mime": "video/mp4", "name": "demo-walkthrough.mp4", "sizeBytes": 1_200_000],
                ["kind": "file", "mime": "video/mp4", "name": "customer-interview-2026-12-18.mp4", "sizeBytes": 900_000],
                ["kind": "file", "mime": "application/pdf", "name": "contract-signed-scan.pdf", "sizeBytes": 80_000],
                ["kind": "image", "mime": "image/png", "name": "storyboard.png", "sizeBytes": 40_000]] as [[String: Any]]
            run["harnesses"] = ["agy"]
            if ending == .readNotObserved { run["agyUnconfirmedAttachmentReadCount"] = 2 }
            if ending == .notSent {
                run["state"] = "failed"
                // Placeholder wording: judge the layout here, not the engine's text.
                run["failure"] = ["code": "native_attachment_unavailable", "harnessId": "agy",
                                  "safeMessage": "This Antigravity version cannot read attached files. Nothing was sent.",
                                  "nextActions": ["Update Antigravity or choose another recipient, then send again."]] as [String: Any]
            }
            turns[0]["run"] = run
            page["turns"] = turns
        }
        let model = HistoryMockupFixtures.model(detail: source.detail, runs: [], source: source)
        let history = try #require(model.selectedHistory)
        let row = try #require(history.rows.first)
        let target = TurnStartTarget.existing(locationID: .local, threadID: row.threadId, repoRoot: nil,
                                              workspaceMode: "in_place", eligibleHarnesses: [])
        return TurnCard(turn: row.turnInfo, target: target, routingOptions: TurnOptions(), executionRoot: nil, historyRow: row)
            .padding().frame(width: 660).environment(model).environment(history.presentation)
    }

    private func shoot(_ name: String, shows: String, _ content: some View, size: NSSize? = nil, dark: Bool, to out: URL,
                       settled: () -> Bool = { true }) async throws -> [String: Any] {
        let look = try #require(NSAppearance(named: dark ? .darkAqua : .aqua))
        NSApplication.shared.appearance = look
        let host = NSHostingView(rootView: content.tint(Theme.accent)
            .foregroundStyle(Color(nsColor: .labelColor), Color(nsColor: .secondaryLabelColor), Color(nsColor: .tertiaryLabelColor))
            .environment(\.controlActiveState, .key).environment(\.colorScheme, dark ? .dark : .light)
            .environment(\.locale, Locale(identifier: "en_US_POSIX")).background(Theme.surfaceBase))
        host.appearance = look
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size ?? host.fittingSize),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = look
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        var quiet = 0
        for _ in 0..<60 where quiet < 5 {
            look.performAsCurrentDrawingAppearance { host.layoutSubtreeIfNeeded() }
            try await Task.sleep(for: .milliseconds(60))
            if size == nil { window.setContentSize(host.fittingSize) }
            host.displayIfNeeded()
            quiet = settled() ? quiet + 1 : 0
        }
        #expect(quiet == 5, "\(name) did not settle")
        #expect(!window.isVisible)
        let file = "\(name)-\(dark ? "dark" : "light")"
        func save(_ bitmap: NSBitmapImageRep, _ suffix: String = "") throws {
            try #require(bitmap.representation(using: .png, properties: [:]))
                .write(to: out.appendingPathComponent("\(file)\(suffix).png"))
        }
        var taken: Result<NSBitmapImageRep, any Error>?
        look.performAsCurrentDrawingAppearance { taken = Result { try RenderQABitmap.capture(host) } }
        let sharp = try #require(taken).get()
        if size == nil {
            try save(sharp)
        } else {
            // The way HistoryMockupRenderingTests already draws the real ThreadsScreen.
            let plain = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            look.performAsCurrentDrawingAppearance { host.cacheDisplay(in: host.bounds, to: plain) }
            try save(plain)
            // 2x and without the sidebar: most viewers shrink a whole window until the captions disappear.
            let whole = try #require(sharp.cgImage)
            let composer = try #require(whole.cropping(
                to: CGRect(x: 580, y: whole.height - 800, width: whole.width - 580, height: 800)))
            try save(NSBitmapImageRep(cgImage: composer), "-composer@2x")
        }
        let text = hostedAccessibilityText(host)
        return ["file": "\(file).png", "size_pt": "\(Int(host.bounds.width))x\(Int(host.bounds.height))",
                "expected_text": shows, "expected_text_found": text.contains { $0.contains(shows) }, "accessibility": text]
    }
}
