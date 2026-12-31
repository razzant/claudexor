import AppKit
import ClaudexorKit
import SwiftUI
import Testing
@testable import ClaudexorApp

/// Windowless renders of the real Accounts surface and Settings harness row
/// with synthetic account-selection data, for human inspection. No window is
/// shown; the "engine" is an in-process fixture, so no daemon, account or
/// provider is opened.
@MainActor @Suite(.serialized)
struct AccountPolicyRenderingTests {
    private nonisolated static let environment = ProcessInfo.processInfo.environment

    /// id, harness, name, share of the week used, days until it renews
    private typealias Account = (id: String, harness: String, name: String, used: Double, days: Double)
    private static let accounts: [Account] = [
        ("claude-work", "claude", "Claude Work", 0.41, 3.4),
        ("claude-desktop", "claude", "Claude Desktop", 0.08, 1.2),
        ("claude-personal", "claude", "Claude Personal", 0.55, 5.6),
        ("claude-studio", "claude", "Claude Studio", 0.74, 2.3),
        ("claude-token", "claude", "Claude setup token", 0, 0),
        ("codex-team", "codex", "Codex Team", 0.35, 5.1),
        ("codex-laptop", "codex", "Codex Team laptop", 0.35, 5.1),
        ("codex-personal", "codex", "Codex Personal", 0.22, 4.2),
    ]

    private func instant(_ days: Double) -> String {
        ISO8601DateFormatter().string(from: Date().addingTimeInterval(days * 86_400))
    }

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    private func settings() throws -> SettingsSnapshot {
        let common = #""enabled":true,"nativeCredentialsEnabled":true,"defaultModel":null,"effort":null,"maxTurns":null,"maxRounds":null,"toolsAllow":[],"toolsDeny":[],"fallbackModel":null,"web":"auto","authPreference":"auto","profileLimitAction":"auto""#
        let claude = #"{\#(common),"profileOrder":"weekly_reset_first","accountPolicies":{"claude-work":{"weeklyKeepPercent":20},"claude-desktop":{"role":"manual"},"claude-studio":{"role":"reserve","weeklyKeepPercent":30}},"prioritizeExpiringBonus":true,"skipExtraUsage":true}"#
        let codex = #"{\#(common),"profileOrder":"default","accountPolicies":{"codex-laptop":{"role":"reserve","weeklyKeepPercent":15}},"prioritizeExpiringBonus":true}"#
        return try decode(SettingsSnapshot.self, #"""
        {"sources":[],"routing":{"goal":"auto","paidFallback":"when_unavailable","qualityTiers":{},"primaryHarness":null,"eligibleHarnesses":[],"envInheritance":"mirror_native","authPreference":"auto"},
         "budget":{"paidBudgetPerRun":{"kind":"unlimited"}},"runtime":null,"interactionTimeoutMs":900000,
         "harnesses":{"claude":\#(claude),"codex":\#(codex)},
         "profileOrders":{"claude":["default","weekly_reset_first"],"codex":["default","weekly_reset_first"]},
         "profilePolicySupport":{"claude":["role","weeklyKeepPercent","prioritizeExpiringBonus","skipExtraUsage"],"codex":["role","weeklyKeepPercent","prioritizeExpiringBonus"]}}
        """#)
    }

    private enum Scene { case normal, disabledSharer, stale, failedSave, failedRole }

    private func pools(_ scene: Scene) throws -> [HarnessAccountPool] {
        let fixtures = AccountPolicyFixtures.self
        let claude = [
            fixtures.account("claude-work", keep: 20, week: instant(3.4), bonus: instant(1.6)),
            fixtures.account("claude-desktop", role: "manual", week: instant(1.2), extra: true, excluded: "manual only; pin it to use it"),
            fixtures.account("claude-token", extra: nil),
            fixtures.account("claude-personal", week: instant(5.6), extra: true, excluded: "paid extra usage is on; pin it to use it"),
            fixtures.account("claude-studio", role: "reserve", keep: 30, week: instant(2.3), extra: nil,
                             excluded: "weekly reserve of 30% reached; resets \(instant(2.3))"),
        ]
        // Only Codex proves that two sign-ins spend one allowance.
        var codex = [
            fixtures.account("codex-team", role: scene == .disabledSharer ? "auto" : "reserve",
                             keep: 15, shared: ["codex-laptop"], week: instant(5.1), extra: nil),
            fixtures.account("codex-personal", week: instant(4.2),
                             bonus: scene == .stale ? nil : instant(2.9), extra: nil),
        ]
        if scene != .disabledSharer {
            codex.append(fixtures.account("codex-laptop", role: "reserve", keep: 15, shared: ["codex-team"],
                                          week: instant(5.1), extra: nil))
        }
        func pool(_ harness: String, _ accounts: [String], _ next: String, _ order: String, skip: Bool) -> String {
            #"{"harness_id":"\#(harness)","next_up":{"kind":"profile","profileId":"\#(next)"},"order":"\#(order)","policy":{"accounts":[\#(accounts.joined(separator: ","))],"prioritize_expiring_bonus":true,"skip_extra_usage":\#(skip)}}"#
        }
        return try decode([HarnessAccountPool].self, "[\(pool("claude", claude, "claude-work", "weekly_reset_first", skip: true)),\(pool("codex", codex, "codex-personal", "default", skip: false))]")
    }

    private func makeModel(_ harness: String?, engine: ResourceAppFixture, scene: Scene) throws -> AppModel {
        let shown = Self.accounts.filter { harness == nil || $0.harness == harness }
        let snapshots = shown.filter { $0.id != "claude-token" }.map { account in
            #"{"id":"\#(account.id)","subject":{"harness":"\#(account.harness)","credential_route":"local_session","plan_label":null,"subject_id":"\#(account.id)"},"constraints":[{"id":"seven_day","label":"Weekly","used_ratio":\#(account.used),"window_seconds":604800,"resets_at":"\#(instant(account.days))","cooldown_until":null}],"source":"provider","observed_at":"\#(instant(0))","freshness":"fresh"}"#
        }
        let quota = #"{"snapshots":[\#(snapshots.joined(separator: ","))],"absences":[],"refreshed_at":"\#(instant(0))"}"#
        engine.handler = { request in
            switch request.url.path {
            case "/v2/quota": (200, Data(quota.utf8))
            case "/v2/settings":
                (400, Data(#"""
                {"code":"invalid_request","message":"Account 'codex/codex-team' changed during the update. Refresh Accounts and try again.",
                 "retryable":false,"fieldErrors":{},"requiredActions":[]}
                """#.utf8))
            case "/v2/harnesses/claude/models":
                (200, Data(#"{"harnessId":"claude","models":[],"source":"manifest","routingVariants":[]}"#.utf8))
            default: (404, Data())
            }
        }
        let model = AppModel(client: engine.gateway(), requestNotificationAuthorization: false)
        model.health = .connected
        model.credentialProfiles = try decode([CredentialProfileEntry].self, "[" + shown.map { account in
            let enabled = scene != .disabledSharer || account.id != "codex-laptop"
            let binding = account.id == "claude-token"
                ? #""secret_ref":"claude_oauth:claude-token""#
                : #""isolation_locator":"/fixture/\#(account.id)""#
            return #"""
            {"profile":{"profile_id":"\#(account.id)","harness_id":"\#(account.harness)","display_name":"\#(account.name)",
              "credential_kind":"\#(account.id == "claude-token" ? "oauth_token" : "config_dir_login")",
              "created_at":"2026-12-01T00:00:00Z",\#(binding),"enabled":\#(enabled)},
             "status":{"availability":"available","verification":"passed","detail":null,"last_verified_at":null},
             "identity":{"email":"\#(account.id)@example.test","plan":"Max"}}
            """#
        }.joined(separator: ",") + "]")
        model.quotaResponse = try decode(ControlQuotaResponse.self, quota)
        model.accountPools = try pools(scene)
        model.settingsSnapshot = try settings()
        model.accountsNextUpAuthorityFresh[.local] = true
        model.accountsRegistryLoadStates[.local] = .loaded
        return model
    }

    private struct HarnessFixture: View {
        @Environment(AppModel.self) private var model
        @State private var autosave = HarnessSettingsAutosaveState()

        var body: some View {
            HarnessDefaultsRow(
                family: .claude,
                settings: model.activeSettingsSnapshot?.harnesses?["claude"],
                autosave: $autosave)
        }
    }

    private func render<V: View>(
        _ view: V, harness: String? = nil, width: CGFloat, name: String, pressing label: String? = nil,
        scene: Scene = .normal
    ) async throws -> [String] {
        let root = try #require(Self.environment["CX_ACCOUNT_POLICY_RENDER_OUTPUT"])
        let directory = URL(fileURLWithPath: root, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var texts: [String] = []
        for (suffix, appearance, scheme) in [("light", NSAppearance.Name.aqua, ColorScheme.light), ("dark", NSAppearance.Name.darkAqua, ColorScheme.dark)] {
            let engine = ResourceAppFixture()
            defer { engine.handler = nil }
            let model = try makeModel(harness, engine: engine, scene: scene)
            let host = NSHostingView(rootView: view
                .padding(Theme.Spacing.lg)
                .frame(width: width, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .background(Color(nsColor: .windowBackgroundColor))
                .environment(model)
                .environment(\.controlActiveState, .key)
                .environment(\.colorScheme, scheme)
                .environment(\.locale, Locale(identifier: "en_US_POSIX")))
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: 2400),
                                  styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.appearance = NSAppearance(named: appearance)
            window.contentView = host
            defer { window.close() }
            host.frame = window.frame
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(400))
            switch scene {
            case .stale:
                model.noteAccountsQuotaStreamFailure(at: .local, reason: "Connection interrupted.", invalidateNextUp: true)
                #expect(model.autoBalanceState == .unavailable)
            case .disabledSharer:
                let rows = AccountsPresentation.rows(model: model)
                #expect(!rows[1].enabled && rows[0].policy?.keep == 15 && rows[0].policy?.role == "auto")
            case .failedSave:
                let key = try #require(AccountsPresentation.rows(model: model).first?.policy?.key)
                model.accountPolicyEdits.keepText[key] = "20"
                model.accountPolicyEdits.applyKeep(key, model: model)
            case .failedRole:
                let key = try #require(AccountsPresentation.rows(model: model).first?.policy?.key)
                model.accountPolicyEdits.setRole("manual", for: key, model: model)
            case .normal:
                if harness == "codex" { #expect(model.autoBalanceState == .auto) }
            }
            if let label {
                _ = hostedAccessibilityText(host, pressing: label)
                try await Task.sleep(for: .milliseconds(300))
                host.layoutSubtreeIfNeeded()
            }
            if label == "Selection for Claude Work" {
                do { try await checkEntry(host, window, model, directory, suffix) }
                catch { Issue.record("Native entry in \(suffix): \(error)") }
            }
            #expect(host.fittingSize.width <= width + 1)
            let height = host.fittingSize.height.rounded(.up)
            window.setContentSize(NSSize(width: width, height: height))
            host.frame = NSRect(x: 0, y: 0, width: width, height: height)
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(200))
            texts = hostedAccessibilityText(host)
            #expect(!texts.contains { $0.contains("Engine offline") }, "\(name)-\(suffix)")
            let bitmap = try RenderQABitmap.capture(host)
            let png = try #require(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: directory.appendingPathComponent("\(name)-\(suffix).png"))
            #expect(!window.isVisible && !window.isKeyWindow)
            if label == "Selection for Claude Work" {
                do { try await submitReserve(host, window, engine, model, directory, suffix) }
                catch { Issue.record("Native apply in \(suffix): \(error)") }
            }
        }
        return texts
    }

    @Test(.enabled(if: environment["CX_ACCOUNT_POLICY_RENDER_QA"] == "1"))
    func rendersAccountSelectionForInspection() async throws {
        let application = NSApplication.shared
        let previousPolicy = application.activationPolicy()
        application.setActivationPolicy(.prohibited)
        defer { application.setActivationPolicy(previousPolicy) }

        // 400 pt is the toolbar popover's width.
        let surface = AccountsSurface(family: nil, login: { _ in })
        let contents = VStack(alignment: .leading, spacing: Theme.Spacing.md) {
            surface
            AccountsAutoBalanceControl()
        }
        _ = try await render(contents, width: 400, name: "accounts-rows")
        let own = try await render(
            surface, harness: "claude", width: 400, name: "accounts-selection",
            pressing: "Selection for Claude Work")
        #expect(own.contains { $0.contains("Percent") && $0.contains("Claude Work") })
        #expect(own.contains("Paid extra usage is on"))
        let token = try await render(
            surface, harness: "claude", width: 400, name: "accounts-token",
            pressing: "Selection for Claude setup token")
        #expect(token.contains { $0.contains("setup tokens") && $0.contains("weekly usage") })
        #expect(!token.contains { $0.contains("Percent") && $0.contains("Claude setup token") })
        let shared = try await render(
            surface, harness: "codex", width: 400, name: "accounts-selection-shared",
            pressing: "Selection for Codex Team")
        #expect(shared.contains { $0.contains("Reserve") && $0.contains("15%") })
        for name in ["Codex Team", "Codex Team laptop"] {
            #expect(shared.contains("Remove \(name)"))
            #expect(shared.contains("Enabled for \(name)"))
        }
        _ = try await render(HarnessFixture(), width: 640, name: "harness-switches")
        _ = try await render(contents, harness: "codex", width: 400, name: "accounts-auto-switch")
        _ = try await render(contents, harness: "codex", width: 400, name: "accounts-disabled-sharer",
                             pressing: "Selection for Codex Team", scene: .disabledSharer)
        let stale = try await render(contents, harness: "codex", width: 400, name: "accounts-stale", scene: .stale)
        #expect(stale.contains { $0.contains("Reload selection") })
        for (scene, name) in [(Scene.failedSave, "accounts-error"), (.failedRole, "accounts-role-error")] {
            let failed = try await render(surface, harness: "codex", width: 400, name: name,
                                          pressing: "Selection for Codex Team", scene: scene)
            #expect(failed.contains("Retry") && failed.contains { $0.contains("Refresh Accounts") })
        }
    }
}

private extension AccountPolicyRenderingTests {
    func reserveField(_ host: NSView) throws -> NSTextField {
        func fields(_ view: NSView) -> [NSTextField] {
            ([view as? NSTextField].compactMap { $0 }) + view.subviews.flatMap { fields($0) }
        }
        return try #require(fields(host).first { $0.isEditable && $0.stringValue == "20" })
    }

    /// Route editing only to the field editor of this unshown window. Capture
    /// the real SwiftUI validation, Apply and Cancel controls before dismissal.
    func checkEntry(_ host: NSView, _ window: NSWindow, _ model: AppModel,
                    _ directory: URL, _ suffix: String) async throws {
        let key = try #require(AccountsPresentation.rows(model: model).first?.policy?.key)
        let field = try reserveField(host)
        try #require(window.makeFirstResponder(field))
        let editor = try #require(field.currentEditor() as? NSTextView)
        for (text, scene) in [("", "empty"), ("2", "typing")] {
            if text.isEmpty {
                editor.selectAll(nil)
                editor.deleteBackward(nil)
            } else {
                editor.insertText(text, replacementRange: editor.selectedRange())
            }
            try await Task.sleep(for: .milliseconds(750))
            host.layoutSubtreeIfNeeded()
            let edits = model.accountPolicyEdits
            #expect(edits.keepText[key] == text)
            #expect(edits.phase(key.keep) == .clean)
            #expect(!window.isVisible)
            let labels = hostedAccessibilityText(host)
            #expect(labels.contains("Apply") && labels.contains("Cancel"))
            #expect(labels.contains(AccountPolicyEdits.invalidKeep) == text.isEmpty)
            let size = NSSize(width: 400, height: host.fittingSize.height.rounded(.up))
            window.setContentSize(size)
            host.frame.size = size
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(150))
            let png = try #require(RenderQABitmap.capture(host).representation(using: .png, properties: [:]))
            try png.write(to: directory.appendingPathComponent("accounts-\(scene)-\(suffix).png"))
        }
        #expect(window.makeFirstResponder(nil))
        _ = hostedAccessibilityText(host, pressing: "Cancel")
        try await Task.sleep(for: .milliseconds(200))
        #expect(model.accountPolicyEdits.keepText[key] == nil)
        #expect(model.accountPolicyEdits.phase(key.keep) == .clean)
        #expect(field.stringValue == "20")
        #expect(!hostedAccessibilityText(host).contains("Apply"))
    }

    private func submitReserve(_ host: NSView, _ window: NSWindow, _ engine: ResourceAppFixture,
                               _ model: AppModel, _ directory: URL, _ suffix: String) async throws {
        let recorder = ResourceAppRecorder()
        let zero = AccountPolicyFixtures.settingsJSON()
        engine.handler = { request in
            guard request.url.path == "/v2/settings" else { return (404, Data()) }
            await recorder.record(request)
            return (200, Data(zero.utf8))
        }
        let key = try #require(AccountsPresentation.rows(model: model).first?.policy?.key)
        let field = try reserveField(host)
        try #require(window.makeFirstResponder(field))
        let editor = try #require(field.currentEditor() as? NSTextView)
        editor.selectAll(nil)
        editor.insertText("0", replacementRange: editor.selectedRange())
        try await Task.sleep(for: .milliseconds(200))
        #expect(model.accountPolicyEdits.keepText[key] == "0")
        if suffix == "light" {
            _ = hostedAccessibilityText(host, pressing: "Apply")
        } else {
            window.sendEvent(try #require(NSEvent.keyEvent(
                with: .keyDown, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, characters: "\r",
                charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36)))
        }
        for _ in 0..<100 {
            if await !recorder.requests.isEmpty { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let requests = await recorder.requests
        try #require(requests.count == 1)
        let data = requests[0].body
        let sent = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(NSDictionary(dictionary: sent) == [
            "harnesses": ["claude": ["accountPolicy": ["profileId": "claude-work", "weeklyKeepPercent": 0,
                "expectedRegistration": ["credential_kind": "config_dir_login", "created_at": "2026-12-01T00:00:00Z",
                                         "isolation_locator": "/fixture/claude-work"]]]],
        ] as NSDictionary)
        try data.write(to: directory.appendingPathComponent("apply-\(suffix).json"))
        #expect(!window.isVisible)
    }
}
