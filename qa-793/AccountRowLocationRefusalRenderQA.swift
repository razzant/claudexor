import AppKit
import ClaudexorKit
import Foundation
import SwiftUI
import Testing
@testable import ClaudexorApp

// QA helper inserted into this test target by a one-use workflow; it is not
// part of the product. It renders the real AccountsSurface (real AccountRowView
// rows) offscreen, in light and dark, from a synthetic Antigravity listing that
// travels through the real GatewayClient and AppModel. No window, daemon,
// network, credentials or preferences are involved. Like the engine, the fake
// listing includes the typed reason only when the request carries
// `X-Claudexor-Profile-Reasons: 1`, so a missing header would show in the pixels.

private enum LocationRefusalWire {
    static let sentence =
        "Your current account is not eligible for Antigravity, because it is not currently available in your location."

    static func row(_ id: String, _ name: String, _ status: [String: Any]) -> [String: Any] {
        [
            "profile": [
                "profile_id": id, "harness_id": "agy", "display_name": name,
                "credential_kind": "config_dir_login", "isolation_locator": "/fixture/profiles/agy-\(id)",
                "secret_ref": NSNull(), "enabled": true, "created_at": NSNull(),
            ] as [String: Any],
            "status": (["profile_id": id, "harness_id": "agy"] as [String: Any]).merging(status) { $1 },
            "identity": NSNull(),
        ]
    }

    /// Five synthetic rows in the shapes the agy adapter returns (no
    /// machine-readable identity): the typed location refusal, fresh and past
    /// the display TTL (with its age, without refresh advice), an authentication
    /// rejection and a generic probe failure that still invite a login, and a
    /// verified account.
    static func listing(withReasons: Bool) throws -> Data {
        func refused(_ detail: String) -> [String: Any] {
            var status: [String: Any] = [
                "availability": "available", "verification": "failed", "verification_source": "vendor",
                "detail": detail, "last_verified_at": (detail == sentence
                    ? ISO8601DateFormatter().string(from: Date()) : "2026-12-12T10:00:00.000Z"),
            ]
            if withReasons { status["verification_reason"] = "unsupported_location" }
            return status
        }
        let body: [String: Any] = [
            "profiles": [
                row("abroad", "Agy Abroad", refused(sentence)),
                row("aged", "Agy Abroad Aged", refused(sentence + " Last checked 2026-12-12T10:00:00.000Z.")),
                row("expired", "Agy Expired", [
                    "availability": "unavailable", "verification": "failed", "verification_source": "vendor",
                    "detail": "Antigravity rejected the named binding credential: authentication required",
                    "last_verified_at": NSNull(),
                ]),
                row("unknown", "Agy Unknown", [
                    "availability": "unknown", "verification": "not_run",
                    "detail": "agy returned an unsuccessful status (exit 1; status ERROR)",
                ]),
                row("home", "Agy Home", [
                    "availability": "available", "verification": "passed", "verification_source": "vendor",
                    "detail": "Antigravity accepted the named binding; whether the credential is backed by a keyring or file is not inferred",
                    "last_verified_at": ISO8601DateFormatter().string(from: Date()),
                ]),
            ],
            "harnessAccounts": [], "accountPools": [],
        ]
        return try JSONSerialization.data(withJSONObject: body)
    }
}

private final class LocationRefusalWireProtocol: URLProtocol {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var operations = Data()
    nonisolated(unsafe) private static var evidence = Data()
    nonisolated(unsafe) private static var reasonHeaders: [String?] = []
    nonisolated(unsafe) private static var quotaQueries: [String] = []

    /// The quota read the generated catalog negotiates: it advertises `view=resources` on
    /// `get:quota`, so the app asks for it and requires the `resources` key in the answer.
    static let negotiatedQuotaQuery = "view=resources"

    static func install() throws {
        let url = try #require(Bundle.module.url(forResource: "accounts-opt-in-wire", withExtension: "json"))
        let root = try #require(
            try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let ops = try JSONSerialization.data(withJSONObject: try #require(root["operations"]))
        let routing = try #require(root["routingEvidence"] as? [String: Any])
        let optIn = try JSONSerialization.data(withJSONObject: try #require(routing["optIn"]))
        lock.withLock { operations = ops; evidence = optIn; reasonHeaders = []; quotaQueries = [] }
    }

    static var recordedReasonHeaders: [String?] { lock.withLock { reasonHeaders } }
    static var recordedQuotaQueries: [String] { lock.withLock { quotaQueries } }

    private static func answer(_ request: URLRequest) -> (Int, Data) {
        let path = request.url!.path
        let reasons = request.value(forHTTPHeaderField: "X-Claudexor-Profile-Reasons")
        return lock.withLock {
            switch path {
            case "/v2/operations": return (200, operations)
            case "/v2/credential-profiles":
                reasonHeaders.append(reasons)
                return (200, (try? LocationRefusalWire.listing(withReasons: reasons == "1")) ?? Data())
            case "/v2/quota":
                // An engine with nothing to report answers the negotiated read empty,
                // `resources` included; the test checks the recorded query.
                quotaQueries.append(request.url?.query ?? "")
                return (200, Data(#"{"snapshots":[],"absences":[],"refreshed_at":null,"resources":[]}"#.utf8))
            case "/v2/accounts/routing-evidence":
                return (200, evidence) // the shared fixture's marks; none belongs to an agy row
            default:
                return (404, Data(#"{"code":"not_found","message":"no fixture","retryable":false}"#.utf8))
            }
        }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let (status, body) = Self.answer(request)
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status,
            httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}

    static func gateway() -> GatewayClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [Self.self]
        return GatewayClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "fixture",
                             session: URLSession(configuration: configuration))
    }
}

@MainActor @Suite(.serialized)
struct AccountRowLocationRefusalRenderQA {
    static let width: CGFloat = 400

    private func settled(_ condition: () -> Bool) async throws {
        for _ in 0..<1000 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        Issue.record("the awaited state never arrived")
    }

    private func raiseContentsScale(_ layer: CALayer?, to scale: CGFloat) {
        guard let layer else { return }
        layer.contentsScale = scale
        layer.setNeedsDisplay()
        layer.displayIfNeeded()
        layer.sublayers?.forEach { raiseContentsScale($0, to: scale) }
    }

    private func orNull(_ text: String?) -> Any { text ?? NSNull() }

    /// What a refused row's action opens at a remote location (as in
    /// `AccountsPopover.login`): the confirmation copy from the real builder for a
    /// fixture host. The dialog itself needs a window; other rows record null.
    private func remoteConfirmation(_ row: AccountRowModel) -> Any {
        guard let harness = SetupHarness(rawValue: row.family.setupHarnessId),
              AccountsPresentation.rowAction(for: row, remote: true) == .confirmRemoteLogin
        else { return NSNull() }
        let target = AccountsPresentation.remoteLoginConfirmation(
            for: row, connectionID: UUID(), harness: harness, host: "fixture-host")
        return ["title": target.title, "message": target.message]
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["CX_LOCATION_REFUSAL_RENDER_QA"] == "1"))
    func renderTheAccountRows() async throws {
        let environment = ProcessInfo.processInfo.environment
        let output = try #require(environment["CX_LOCATION_REFUSAL_RENDER_OUTPUT"])
        let directory = URL(fileURLWithPath: output, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let application = NSApplication.shared
        let previousPolicy = application.activationPolicy()
        application.setActivationPolicy(.prohibited)
        defer { application.setActivationPolicy(previousPolicy) }
        var records: [[String: Any]] = []
        let appearances: [(String, NSAppearance.Name, ColorScheme)] = [
            ("light", .aqua, .light), ("dark", .darkAqua, .dark),
        ]
        for (name, appearance, scheme) in appearances {
            try LocationRefusalWireProtocol.install()
            let model = AppModel(client: LocationRefusalWireProtocol.gateway(), requestNotificationAuthorization: false)
            model.health = .connected
            #expect(await model.loadCredentialProfiles(locationID: .local) == nil)
            let rows = AccountsPresentation.rows(model: model)
            let host = NSHostingView(rootView: AccountsSurface(family: nil, login: { _ in })
                .padding(Theme.Spacing.lg)
                .frame(width: Self.width)
                .background(Color(nsColor: .windowBackgroundColor))
                .environment(model)
                .environment(\.colorScheme, scheme)
                .environment(\.locale, Locale(identifier: "en_US_POSIX")))
            host.appearance = NSAppearance(named: appearance)
            host.frame = NSRect(x: 0, y: 0, width: Self.width, height: 600)
            host.layoutSubtreeIfNeeded()
            let quota = model.beginAccountsQuotaSubscription()
            defer { model.endAccountsQuotaSubscription(quota) }
            try await settled { model.activeQuotaResponse != nil }
            // Every listing read opted in to typed reasons, and every quota read so
            // far asked exactly the query the catalog negotiates.
            let reasonHeaders = LocationRefusalWireProtocol.recordedReasonHeaders
            #expect(!reasonHeaders.isEmpty && reasonHeaders.allSatisfy { $0 == "1" })
            #expect(Set(LocationRefusalWireProtocol.recordedQuotaQueries)
                == Set([LocationRefusalWireProtocol.negotiatedQuotaQuery]))
            try await Task.sleep(for: .milliseconds(150))
            host.frame = NSRect(x: 0, y: 0, width: Self.width, height: host.fittingSize.height.rounded(.up))
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(150))
            raiseContentsScale(host.layer, to: 2)
            host.displayIfNeeded()
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            let png = try #require(bitmap.representation(using: .png, properties: [:]))
            #expect(host.window == nil && application.windows.isEmpty)
            try png.write(to: directory.appendingPathComponent("agy-rows-\(name).png"))
            records.append([
                "file": "agy-rows-\(name).png",
                "reason_headers": LocationRefusalWireProtocol.recordedReasonHeaders.map { $0 ?? "absent" },
                "quota_queries": LocationRefusalWireProtocol.recordedQuotaQueries,
                "rows": rows.map { row in
                    [
                        "profile": row.profileId,
                        "readiness": String(describing: row.readiness),
                        "summary": row.readinessSummary,
                        "action": row.offersLogin ? "Log in" : "Manage",
                        "location_refused": row.locationRefused,
                        "detail": orNull(row.detail),
                        "refusal_detail": orNull(row.refusalDetail),
                        "secondary": row.secondaryLines,
                        "local_action": String(describing: AccountsPresentation.rowAction(for: row, remote: false)),
                        "remote_action": String(describing: AccountsPresentation.rowAction(for: row, remote: true)),
                        "remote_confirmation": remoteConfirmation(row),
                    ] as [String: Any]
                },
            ])
        }
        let manifest: [String: Any] = [
            "base": orNull(environment["QA_BASE"]),
            "candidate_tree": orNull(environment["QA_PRODUCT_TREE"]),
            "records": records,
        ]
        try JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .sortedKeys])
            .write(to: directory.appendingPathComponent("manifest.json"))
    }
}
