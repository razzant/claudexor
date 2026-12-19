import AppKit
import ClaudexorKit
import SwiftUI
import Testing
@testable import ClaudexorApp

@MainActor @Suite(.serialized)
struct HistoryWidthReadingTests {
    @Test(arguments: ["light", "dark"])
    func resizingPreservesTheReadingCharacterAndFollowing(name: String) async throws {
        try await Self.exercise(name: name)
    }

    @Test func resizingKeepsTheSecondOfTwoIdenticalReplies() async throws {
        try await Self.exercise(name: "light", duplicateReplies: true)
    }

    static func exercise(name: String, duplicateReplies: Bool = false,
        capture: ((NSView, NSWindow, String, String, ConversationFeedState, [String: Any]) throws -> Void)? = nil) async throws {
        let app = NSApplication.shared
        let policy = app.activationPolicy()
        app.setActivationPolicy(.prohibited)
        defer { app.setActivationPolicy(policy) }
        let source = try HistoryTestSource(count: 3)
        source.runs[1].answerText = (0..<40).map { "Passage \($0): " + HistoryMockupFixtures.paragraph($0) }.joined(separator: "\n\n")
        let model = HistoryMockupFixtures.model(detail: source.detail, runs: source.runs, source: source)
        if duplicateReplies {
            let runID = source.runs[1].id
            for seq in 1...2 {
                model.apply(BusEnvelope(seq: seq, kind: "harness.event", event: .object([
                    "run_id": .string(runID), "type": .string("harness.event"), "payload": .object([
                        "type": .string("message"), "harness_id": .string("claude"), "final": .bool(true),
                        "after_stop": .bool(false), "attempt_id": .string("try-\(seq)"),
                        "session_id": .string("session"), "text": .string("Entrance hours\n\n" +
                            String(repeating: "Both entrances are open on weekdays. ", count: 8) + "Meet at nine.")
                    ])
                ])), to: runID)
            }
        }
        let history = try #require(model.selectedHistory)
        history.presentation.expanded["answer:mock-turn-1"] = true
        let state = ConversationFeedState()
        let scheme: ColorScheme = name == "dark" ? .dark : .light
        let root = ConversationFeed(state: state, history: history, routingOptions: .init())
            .environment(model).environment(\.colorScheme, scheme).tint(Theme.accent)
            .foregroundStyle(Color(nsColor: .labelColor), Color(nsColor: .secondaryLabelColor))
            .background(Theme.surfaceBase)
        let host = NSHostingView(rootView: root)
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 680, height: 700),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.appearance = NSAppearance(named: name == "dark" ? .darkAqua : .aqua)
        host.appearance = window.appearance
        host.frame = window.frame
        defer { window.close() }
        await settle(host)
        let prose = try #require(views(host).compactMap { $0 as? ProseTextView }.first {
            duplicateReplies ? $0.shownID?.hasPrefix("reply-2:") == true : $0.string.hasPrefix("Passage 0:")
        })
        let layout = try #require(prose.layoutManager)
        let container = try #require(prose.textContainer)
        let range = (prose.string as NSString).range(of: duplicateReplies ? "Meet at nine." : "Passage 20:")
        #expect(range.location != NSNotFound)
        layout.ensureLayout(for: container)
        let glyph = layout.glyphIndexForCharacter(at: range.location)
        let line = layout.lineFragmentUsedRect(forGlyphAt: glyph, effectiveRange: nil)
        var ancestor = prose.superview
        var scroll: NSScrollView?
        while let view = ancestor {
            if let candidate = view as? NSScrollView, candidate.hasVerticalScroller { scroll = candidate }
            ancestor = view.superview
        }
        let feed = try #require(scroll)
        let document = try #require(feed.documentView)
        state.viewport = .reading(anchor: "mock-turn-1")
        state.navigate(toY: prose.convert(line, to: document).minY + 4)
        await settle(host)
        let passage = try #require(state.readingPosition.passage)
        #expect(passage.turnID == "mock-turn-1" && passage.documentID == prose.shownID)
        #expect(passage.character > (duplicateReplies ? 0 : 1_000))
        let before = try #require(lineOffset(prose, at: passage.character, in: feed))
        for (width, scene) in [(680.0, "19-width-change-before"), (420.0, "19-width-change-after"), (680.0, "19-width-change-restored")] {
            window.setContentSize(NSSize(width: width, height: 700))
            host.setFrameSize(NSSize(width: width, height: 700))
            await settle(host)
            // Measure the selected native view, even when two replies have identical text.
            #expect(prose.window === window && prose.shownID == passage.documentID)
            let y = try #require(lineOffset(prose, at: passage.character, in: feed))
            #expect(abs(host.bounds.width - width) <= 1)
            #expect(abs(y - before) <= line.height)
            #expect(!history.following && history.readingAnchor == passage.turnID)
            let claim = "Column \(Int(width)) pt: turn \(passage.turnID), character \(passage.character), line y = \(y) pt (before \(before) pt); tolerance one line (\(line.height) pt)."
            print("WIDTH \(name): \(claim)")
            try capture?(host, window, scene, claim, state, ["anchor_character": passage.character,
                "anchor_turn_id": passage.turnID, "anchor_y": y, "anchor_before_y": before,
                "anchor_line_height": line.height, "column_width": width, "prose_width": prose.bounds.width])
        }
        await history.jump()
        await settle(host)
        window.setContentSize(NSSize(width: 420, height: 700))
        host.setFrameSize(NSSize(width: 420, height: 700))
        await settle(host)
        #expect(state.atBottom && history.following && history.readingAnchor == nil)
    }

    private static func settle(_ host: NSView) async {
        for _ in 0..<10 {
            host.layoutSubtreeIfNeeded()
            try? await Task.sleep(for: .milliseconds(60))
        }
    }
    private static func views(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(views) }
}
