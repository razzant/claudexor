import AppKit
import ClaudexorKit
import SwiftUI
import Testing
@testable import ClaudexorApp

/// Only product leaves in an isolated hosting view. No AppModel, app lifecycle,
/// network, credentials, preferences, provider action or daemon is constructed.
@MainActor @Suite(.serialized)
struct AccountResourcesRenderingTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["CX_RESOURCE_RENDER_QA"] == "1"))
    func nativeResourcesWithTwentyFourAccounts() async throws {
        let application = NSApplication.shared
        let previousPolicy = application.activationPolicy()
        application.setActivationPolicy(.prohibited)
        defer { application.setActivationPolicy(previousPolicy) }
        let regularRows = try (0..<24).map(AccountResourcesFixtures.row)
        let quota = try AccountResourcesFixtures.quota()
        let regularSnapshot = try #require(quota.resources?.first)
        let cursorURL = try #require(Bundle.module.url(forResource: "cursor-resources-freshness", withExtension: "json"))
        let cursor = try JSONDecoder().decode(ControlQuotaResponse.self, from: Data(contentsOf: cursorURL))
        let cursorSnapshot = try #require(cursor.resources?.first)
        // Separate synthetic absence exercises its coexistence with real producer resources.
        let cursorAbsence = try JSONDecoder().decode(QuotaAbsence.self, from: Data(#"{"subject":{"harness":"cursor","credential_route":"vendor_native","subject_id":"chosen","plan_label":null},"reason":"no_source","detail":null,"observed_at":"2026-10-15T13:04:58.000Z"}"#.utf8))
        let cursorRow = AccountRowModel(id: "cursor-fixture", displayName: "Cursor fixture",
            harnessId: "cursor", family: .cursor, readiness: .ready, verified: true,
            profileId: "chosen", detail: "Verified", quotaGroups: [], enabled: true, nextUp: false, identity: nil)
        let fixture = ResourceAppFixture()
        fixture.handler = { _ in (200, Data(AccountResourcesFixtures.catalog.utf8)) }
        defer { fixture.handler = nil }
        let capabilities = try await fixture.gateway().accountResourceCapabilities()
        let scenarios: [(String, Int?, [AccountResetAttempt])] = [
            ("collapsed-24", nil, []), ("expanded", 0, []),
            ("unconfirmed", 0, [try AccountResourcesFixtures.attempt()]),
            ("applied-readback-failed", 0, [try AccountResourcesFixtures.attempt("reset")]),
            ("disabled", 3, []),
            ("scrolled-bottom-24", nil, []),
            ("full-details", 0, []),
            ("source-details", 0, []),
            ("cursor-collapsed", nil, []),
            ("cursor-full-details", 0, []),
            ("cursor-source-details", 0, []),
        ]
        var files: [String] = []
        var controlEvidence: [[String: Any]] = []
        for (scenario, expanded, attempts) in scenarios {
            let isCursor = scenario.hasPrefix("cursor-")
            let rows = isCursor ? [cursorRow] : regularRows
            let snapshot = isCursor ? cursorSnapshot : regularSnapshot
            for (name, appearance, scheme) in [("light", NSAppearance.Name.aqua, ColorScheme.light),
                                                ("dark", .darkAqua, .dark)] {
                let height: CGFloat = scenario == "cursor-full-details" ? 1200 : scenario == "full-details" ? 820 : 700
                var refreshInvocations = 0
                var rootEnabled: Bool?
                var controlActiveState: String?
                let content = Group {
                    if scenario.hasSuffix("source-details") {
                        VStack {
                            AccountResourceSourceDetails(groups: rows[0].quotaGroups, snapshot: snapshot,
                                absences: isCursor ? [cursorAbsence] : [], expanded: true)
                            Spacer(minLength: 0)
                        }.padding(Theme.Spacing.lg).frame(width: 400, height: height)
                            .background(Color(nsColor: .windowBackgroundColor))
                    } else if scenario.hasSuffix("full-details") {
                        VStack {
                            AccountResourceDetails(row: rows[0], snapshot: snapshot, capabilities: capabilities,
                                absences: isCursor ? [cursorAbsence] : [],
                                refresh: { refreshInvocations += 1 }, recover: { _ in }, reset: { _, _ in })
                                .frame(width: 400 - 2 * Theme.Spacing.lg)
                            Spacer(minLength: 0)
                        }.padding(Theme.Spacing.lg).frame(width: 400, height: height)
                            .background(Color(nsColor: .windowBackgroundColor))
                    } else {
                        ResourceFixtureSurface(rows: rows, snapshot: snapshot,
                            capabilities: capabilities, expanded: expanded, attempts: attempts,
                            scrollToBottom: scenario == "scrolled-bottom-24")
                    }
                }
                let host = NSHostingView(rootView: content
                    .background(ResourceControlEnvironmentProbe { enabled, state in
                        rootEnabled = enabled
                        controlActiveState = state
                    })
                    .environment(\.colorScheme, scheme)
                    .environment(\.locale, Locale(identifier: "en_US_POSIX")))
                let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: height),
                    styleMask: [.borderless], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                window.contentView = host
                host.frame = NSRect(x: 0, y: 0, width: 400, height: height)
                host.appearance = NSAppearance(named: appearance)
                host.layoutSubtreeIfNeeded()
                try await Task.sleep(for: .milliseconds(150))
                host.displayIfNeeded()
                let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: bitmap)
                let png = try #require(bitmap.representation(using: .png, properties: [:]))
                let filename = "\(scenario)-\(name).png"
                if let root = ProcessInfo.processInfo.environment["CX_RESOURCE_RENDER_OUTPUT"] {
                    let directory = URL(fileURLWithPath: root, isDirectory: true)
                    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                    try png.write(to: directory.appendingPathComponent(filename))
                }
                files.append(filename)
                #expect(host.frame.width == 400 && host.frame.height == height)
                #expect(!window.isVisible && !window.isKeyWindow)
                #expect(rootEnabled == true)
                if scenario == "unconfirmed" || scenario == "applied-readback-failed" {
                    let labels = hostedAccessibilityText(host)
                    #expect(labels.contains("Retry refresh"), "\(filename)")
                    #expect(labels.contains("Check result") == (scenario == "unconfirmed"), "\(filename)")
                    #expect(labels.contains("Reset applied") == (scenario == "applied-readback-failed"), "\(filename)")
                } else if scenario == "disabled" {
                    let labels = hostedAccessibilityText(host)
                    #expect(labels.contains { $0.hasPrefix("Excluded from routing.") }, "\(filename)")
                }
                if scenario.hasSuffix("full-details") {
                    let nodes = accessibilityNodes(host)
                    // Unshown SwiftUI hosts omit button AX actions. Record the
                    // actual environment/window evidence; do not claim a click.
                    controlEvidence.append(["file": filename, "root_environment_enabled": rootEnabled == true,
                        "swiftui_control_active_state": controlActiveState ?? "not observed",
                        "refresh_capability": capabilities.refresh, "in_flight_actions": 0,
                        "fixture_refresh_callback_count": refreshInvocations, "window_key": window.isKeyWindow,
                        "window_shown": window.isVisible, "application_active": application.isActive,
                        "native_progress_enabled": nodes.filter { $0.accessibilityRole() == .progressIndicator }.map { $0.isAccessibilityEnabled() },
                        "quota_freshness": rows[0].quotaGroups.flatMap(\.windows).map(\.freshness)])
                }
                window.close()
            }
        }
        if let root = ProcessInfo.processInfo.environment["CX_RESOURCE_RENDER_OUTPUT"] {
            let manifest: [String: Any] = ["files": files, "account_count": 24, "width_points": 400,
                "height_points": 700, "full_details_height_points": 820,
                "cursor_account_count": 1, "cursor_full_details_height_points": 1200,
                "capture": "NSHostingView.cacheDisplay", "app_model": false,
                "window_shown": false, "provider_actions": false, "control_evidence": controlEvidence]
            try JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .sortedKeys])
                .write(to: URL(fileURLWithPath: root).appendingPathComponent("manifest.json"))
        }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["CX_RESOURCE_RENDER_QA"] == "1"))
    func nativeAccountCreditRows() async throws {
        let application = NSApplication.shared
        let previous = application.activationPolicy()
        application.setActivationPolicy(.prohibited)
        defer { application.setActivationPolicy(previous) }
        let fixture = ResourceAppFixture()
        fixture.handler = { request in
            guard request.method == "GET", request.url.path == "/v2/operations" else { throw URLError(.unsupportedURL) }
            let catalog = #"{"operations":[\#(AccountResourcesFixtures.operations),\#(AccountCreditFixture.operations)]}"#
            return (200, Data(catalog.utf8))
        }
        let capabilities = try await fixture.gateway().accountResourceCapabilities()
        try #require(capabilities.read && capabilities.refresh && capabilities.accountCredits)
        let claudeQuota = try AccountResourcesFixtures.quota()
        let codexQuota = try JSONDecoder().decode(ControlQuotaResponse.self, from: Data(#"""
        {"snapshots":[{"subject":{"harness":"codex","credential_route":"local_session","subject_id":"work","plan_label":"Pro"},"constraints":[{"id":"five_hour","label":"5-hour session","used_ratio":1,"resets_at":"2026-12-15T04:00:00Z"}],"source":"codex_app_server","observed_at":"2026-12-15T00:00:00Z","freshness":"fresh"}],"resources":[{"target":{"harness":"codex","profile_id":"work"},"balances":{"value":[{"id":"credits","label":"Credits","amount":"24","unit":"credits","currency":null,"decimal_places":0,"has_balance":true,"unlimited":false}],"source":"codex_app_server","observed_at":"2026-12-15T00:00:00Z","freshness":"fresh","last_attempt_at":"2026-12-15T00:00:00Z","last_error":null},"spending":\#(creditAbsentFacet),"resets":\#(creditAbsentFacet),"diagnostics":\#(creditAbsentFacet)}]}
        """#.utf8))
        let modes: [(String, String, String, String?)] = [
            ("off", AccountCreditFixture.native(), "Credits off", "Allow credits"),
            ("allowed", AccountCreditFixture.native(revision: "on-alpha", enabled: true, reason: nil, eligible: true),
             "Available after included usage", "Revoke credits"),
            ("positive-balance-unavailable", AccountCreditFixture.native(
                revision: "on-alpha", enabled: true, reason: "credits_unavailable"),
             "The conditions for using credits are not met", "Revoke credits"),
            ("previous-payer", AccountCreditFixture.native(revision: "on-alpha", enabled: true, reason: "payer_changed"),
             "This permission cannot be used for the current sign-in", "Revoke credits"),
            ("unknown-payer", AccountCreditFixture.unknownPayer, "The current payer has not been confirmed", nil),
            ("provider-managed", AccountCreditFixture.providerManaged, "Extra usage is managed by the provider", nil),
        ] + ClaudeExtraUsageFixture.renderModes
        for (name, wire, explanation, action) in modes {
            let credit = try AccountCreditFixture.row(wire)
            let claude = credit.harnessId == "claude"
            // Supported Claude rows render one coherent synthetic snapshot;
            // the old provider-managed row keeps its original fixture.
            let claudeExtra = claude && credit.mode == .nativeCredits
            let readback = ClaudeExtraUsageFixture.readback(name, credit)
            let quota = claudeExtra ? try ClaudeExtraUsageFixture.quota(ClaudeExtraUsageFixture.provider(name))
                : claude ? claudeQuota : codexQuota
            let snapshot = try #require(quota.resources?.first)
            if name == "positive-balance-unavailable" {
                #expect(snapshot.balances.freshness == .fresh)
                #expect(snapshot.balances.value?.first?.amount == "24")
                #expect(credit.enabled && !credit.eligible && credit.reason == "credits_unavailable")
            }
            let row: AccountRowModel
            if claudeExtra {
                row = try ClaudeExtraUsageFixture.row(long: name.contains("long"), quota: quota)
            } else if claude {
                row = try AccountResourcesFixtures.row()
            } else {
                row = AccountRowModel(id: "fixture-credit", displayName: "Example Work Codex Subscription",
                    harnessId: "codex", family: .codex, readiness: .ready, verified: true,
                    profileId: "work", detail: "Verified", quotaGroups: QuotaPresentation.groups(from: quota.snapshots),
                    enabled: true, nextUp: false)
            }
            for (theme, appearance, scheme) in [("light", NSAppearance.Name.aqua, ColorScheme.light),
                                                ("dark", .darkAqua, .dark)] {
                let content = ResourceFixtureSurface(rows: [row], snapshot: snapshot,
                    capabilities: capabilities, expanded: 0, attempts: [], scrollToBottom: false, credit: credit,
                    creditReadback: readback)
                    .environment(\.colorScheme, scheme)
                    .environment(\.locale, Locale(identifier: "en_US_POSIX"))
                let host = NSHostingView(rootView: content)
                let bounds = NSRect(x: 0, y: 0, width: 400, height: 700)
                let window = NSWindow(contentRect: bounds, styleMask: [.borderless], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                defer { window.close() }
                window.contentView = host
                host.frame = bounds
                host.appearance = NSAppearance(named: appearance)
                host.layoutSubtreeIfNeeded()
                try await Task.sleep(for: .milliseconds(150))
                host.displayIfNeeded()
                let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: bounds))
                host.cacheDisplay(in: bounds, to: bitmap)
                let png = try #require(bitmap.representation(using: .png, properties: [:]))
                #expect(bitmap.pixelsWide >= 400 && !png.isEmpty)
                #expect(!window.isVisible && !window.isKeyWindow)
                let labels = hostedAccessibilityText(host)
                let sample = "\(name)-\(theme)"
                #expect(labels.contains("After included usage"), "\(sample)")
                #expect(labels.contains { $0.hasPrefix(explanation) }, "\(sample)")
                let actions = labels.filter { label in
                    ["Allow credits for ", "Revoke credits for ", "Allow Extra usage for ", "Revoke Extra usage for "]
                        .contains { label.hasPrefix($0) }
                }
                #expect(Set(actions) == Set(action.map { ["\($0) for \(row.displayName)"] } ?? []), "\(sample)")
                #expect(labels.contains("Open Claude usage settings") == claude, "\(sample)")
                if let readback { #expect(labels.contains(readback), "\(sample)") }
                if claude, credit.mode == .nativeCredits, let payer = credit.payerLabel {
                    #expect(labels.contains(payer), "\(sample)")
                }
                if claudeExtra {
                    // Permission vocabulary never reads as Claude's own setting,
                    // and the synthetic snapshot has no lapsed reset.
                    #expect(!labels.contains { $0.contains("reset time passed") }, "\(sample)")
                    #expect(!labels.contains { $0.hasPrefix("Extra usage allowed") || $0.hasPrefix("Extra usage off") }, "\(sample)")
                }
                if let root = ProcessInfo.processInfo.environment["CX_RESOURCE_RENDER_OUTPUT"] {
                    let dir = URL(fileURLWithPath: root, isDirectory: true)
                    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                    try png.write(to: dir.appendingPathComponent("credits-\(name)-\(theme).png"))
                }
            }
        }
    }

    private var creditAbsentFacet: String {
        #"{"value":null,"source":null,"observed_at":null,"freshness":"unknown","last_attempt_at":null,"last_error":null}"#
    }

    private func accessibilityNodes(_ root: NSView) -> [any NSAccessibilityProtocol] {
        var pending: [Any] = [root]
        if let window = root.window { pending.append(window) }
        var seen: Set<ObjectIdentifier> = []
        var result: [any NSAccessibilityProtocol] = []
        while let next = pending.popLast() {
            guard seen.insert(ObjectIdentifier(next as AnyObject)).inserted else { continue }
            if let view = next as? NSView { pending.append(contentsOf: view.subviews) }
            guard let node = next as? any NSAccessibilityProtocol else { continue }
            result.append(node)
            pending.append(contentsOf: node.accessibilityChildren() ?? [])
            pending.append(contentsOf: NSAccessibility.unignoredChildren(from: node.accessibilityChildren() ?? []))
        }
        return result
    }

}

private struct ResourceControlEnvironmentProbe: View {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.controlActiveState) private var activeState
    let report: (Bool, String) -> Void
    var body: some View {
        Color.clear.onAppear { report(enabled, String(describing: activeState)) }
    }
}

private struct ResourceFixtureSurface: View {
    let rows: [AccountRowModel]
    let snapshot: AccountResourceSnapshot
    let capabilities: AccountResourceCapabilities
    let expanded: Int?
    let attempts: [AccountResetAttempt]
    let scrollToBottom: Bool
    var credit: ControlAccountCredit? = nil
    var creditReadback: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Accounts").font(.headline)
                Spacer()
                Image(systemName: "gauge.with.dots.needle.67percent")
                Image(systemName: "arrow.clockwise")
            }
            .padding(.horizontal, Theme.Spacing.lg)
            .padding(.top, Theme.Spacing.lg)
            .padding(.bottom, Theme.Spacing.md)
            Divider().opacity(0.55)
            ScrollViewReader { proxy in
                ScrollView(.vertical, showsIndicators: true) {
                    VStack(alignment: .leading, spacing: Theme.Spacing.md) {
                        AlignedList {
                            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                                AccountRowView(row: row, login: {}, setEnabled: { _ in }, delete: {},
                                    resourceSummary: AccountResourcePresentation.summary(snapshot, attempts: index == expanded ? attempts : []),
                                    resourceStatus: index == expanded ? attempts.last.map {
                                        $0.unconfirmed ? "Reset result unconfirmed" : "Reset applied · usage not updated"
                                    } : nil,
                                    expanded: index == expanded, toggleResources: {})
                                if index == expanded {
                                    GridRow {
                                        AccountResourceDetails(row: row, snapshot: snapshot, capabilities: capabilities,
                                            attempts: attempts,
                                            creditSection: credit.map { AccountCreditSection(credit: $0, accountName: row.displayName,
                                                readback: creditReadback, change: {}) },
                                            refresh: {}, recover: { _ in }, reset: { _, _ in })
                                        .frame(width: 400 - 2 * Theme.Spacing.lg, alignment: .leading)
                                        .gridCellColumns(4).gridCellUnsizedAxes(.horizontal)
                                        .padding(.bottom, Theme.Spacing.sm)
                                    }
                                }
                            }
                        }
                        Divider()
                        Text("Add another account").font(.subheadline.weight(.semibold))
                        Text("Auto-switch accounts at quota limit").font(.callout)
                    }
                    .padding(Theme.Spacing.lg)
                    .id("fixture-content")
                }.scrollIndicators(.visible)
                .task {
                    // Explicit bottom-only fixture. Product never forces a
                    // first-row scroll that would bypass its top padding.
                    if scrollToBottom { proxy.scrollTo("fixture-content", anchor: .bottom) }
                }
            }
        }
        .frame(width: 400, height: 700)
        .background(Color(nsColor: .windowBackgroundColor))
        .textSelection(.enabled)
    }
}
