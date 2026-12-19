import Foundation
import Synchronization
import Testing
import ClaudexorKit
@testable import ClaudexorApp

/// Only this serialized suite installs the protocol, on its own ephemeral
/// session. Both conditional and unconditional second checks see a 304.
private final class ReleaseURLProtocol: URLProtocol {
    static let state = Mutex((requests: [URLRequest](), manifest: Data()))
    static var requests: [URLRequest] { state.withLock { $0.requests } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let url = request.url!
        let (status, data) = Self.state.withLock { state -> (Int, Data) in
            state.requests.append(request)
            switch url.path {
            case "/manifest": return (200, state.manifest)
            case "/latest" where state.requests.count == 1:
                let release = #"{"assets":[{"name":"runtime-manifest.json","browser_download_url":"https://release.invalid/manifest"}]}"#
                return (200, Data(release.utf8))
            case "/latest": return (304, Data())
            default: return (404, Data())
            }
        }
        let reply = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil,
                                    headerFields: ["ETag": "\"etag-v1\""])!
        client?.urlProtocol(self, didReceive: reply, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

// MARK: - Fixtures

@Suite(.serialized) struct RuntimeUpdaterTests {
    /// The Kit's signed cross-language test vectors (read by repo path — the App
    /// test bundle has no copy of the Kit fixtures).
    private static let fixtureDir = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()  // ClaudexorAppTests
        .deletingLastPathComponent()  // Tests
        .deletingLastPathComponent()  // ClaudexorApp
        .deletingLastPathComponent()  // macos
        .deletingLastPathComponent()  // apps
        .deletingLastPathComponent()  // repo root
        .appendingPathComponent(
            "apps/macos/ClaudexorKit/Tests/ClaudexorKitTests/Fixtures/runtime-update")

    private func signedManifestData() throws -> Data {
        try Data(contentsOf: Self.fixtureDir.appendingPathComponent("valid-manifest.json"))
    }

    private func testAuthority() throws -> RuntimeUpdateAuthority {
        struct A: Decodable { let keyId: String; let algorithm: String; let publicKeyPem: String }
        let a = try JSONDecoder().decode(
            A.self, from: Data(contentsOf: Self.fixtureDir.appendingPathComponent("authority.json")))
        return RuntimeUpdateAuthority(
            keyId: a.keyId, algorithm: a.algorithm, publicKeyPem: a.publicKeyPem)
    }

    /// A scratch `runtime/` root that is cleaned up.
    private func tempRoot() -> URL {
        let url = runtimeTestTemporaryDirectory
            .appendingPathComponent("claudexor-runtime-test-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    /// Lay down an installed pointer directly for launch selection.
    private func writePointer(_ pointer: RuntimeCurrent, to installer: RuntimeInstaller) throws {
        let data = try JSONEncoder().encode(pointer)
        try data.write(to: installer.currentPointerURL, options: .atomic)
    }

    private func updater() throws -> RuntimeUpdater {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ReleaseURLProtocol.self]
        let bytes = try signedManifestData()
        ReleaseURLProtocol.state.withLock { $0 = ([], bytes) }
        let transport = GitHubRuntimeReleaseTransport(
            session: URLSession(configuration: config),
            latestReleaseURL: URL(string: "https://release.invalid/latest")!)
        return RuntimeUpdater(transport: transport, authority: try testAuthority())
    }

    @Test(arguments: [false, true])
    func secondCheckUsesTheETagUntilInstallationAndKeepsTheDecisionOn304(installed: Bool) async throws {
        let updater = try updater()
        let manifest = try #require(RuntimeManifest.verified(try signedManifestData(), authority: try testAuthority()))
        let first = try await updater.check(runningEngineVersion: "3.1.0", appVersion: "dev")
        #expect(first == .decided(.available(manifest)))
        #expect(ReleaseURLProtocol.requests.map { $0.url?.path } == ["/latest", "/manifest"])

        if installed {
            await updater.recordObservedVersion("3.4.0", appVersion: "dev")
            #expect(await updater.cachedDecision == .upToDate)
        }
        let second = try await updater.check(
            runningEngineVersion: installed ? "3.4.0" : "3.1.0", appVersion: "dev")
        #expect(second == .notModified)
        #expect(await updater.cachedDecision == (installed ? .upToDate : .available(manifest)))
        let requests = ReleaseURLProtocol.requests
        #expect(requests.map { $0.url?.path } == ["/latest", "/manifest", "/latest"])
        let tags = requests.map { $0.value(forHTTPHeaderField: "If-None-Match") }
        #expect(tags == [nil, nil, installed ? nil : "\"etag-v1\""])
    }

    /// The serving engine (3.1.0) is older than the release (3.4.0)
    /// even though the app (4.2.0) is newer.
    @MainActor
    @Test func checkPrefersHandshakeEngineVersionOverAppVersion() async throws {
        let model = AppModel(requestNotificationAuthorization: false, loadPersistedState: false)
        model.appVersionOverrideForUpdates = "4.2.0"
        model.engineIdentity = EngineBuildIdentity(version: "3.1.0", sha: "deadbee", entry: "/x")
        model.runtimeUpdater = try updater()

        await model.checkForRuntimeUpdate(force: true)

        #expect(model.updateAvailability?.version == "3.4.0")
    }

    // MARK: - Dev-build chip suppression (Р16/F9, display-only)

    /// A source-built dev app (app version "dev") must not PRESENT an automatic
    /// update chip: both the dev binary and the installed packaged app recompute
    /// the running-engine fallback from the shared runtime pointer, so the auto
    /// check would advertise the installed app's decision. The dev app skips the
    /// automatic check entirely (no fetch), shows the honest dev status, and
    /// stores no availability.
    @MainActor
    @Test func devAppAutoCheckPresentsNoChipAndDoesNotFetch() async throws {
        let model = AppModel(requestNotificationAuthorization: false, loadPersistedState: false)
        model.appVersionOverrideForUpdates = "dev"
        model.engineIdentity = EngineBuildIdentity(version: "3.1.0", sha: "deadbee", entry: "/x")
        model.runtimeUpdater = try updater()

        await model.checkForRuntimeUpdate(force: false)

        #expect(model.updateAvailability == nil)
        #expect(model.runtimeUpdateStatus == "Dev build — update check not applicable")
        // The automatic check never ran: no release fetch was attempted.
        #expect(ReleaseURLProtocol.requests.isEmpty)
    }

    /// A PACKAGED app version keeps the existing automatic behavior byte-for-byte:
    /// the auto check runs and the available chip is presented.
    @MainActor
    @Test func packagedAppAutoCheckStillPresentsTheAvailableChip() async throws {
        let model = AppModel(requestNotificationAuthorization: false, loadPersistedState: false)
        model.appVersionOverrideForUpdates = "3.3.0"  // packaged, satisfies minAppVersion 2.1.0
        model.engineIdentity = EngineBuildIdentity(version: "3.1.0", sha: "deadbee", entry: "/x")
        model.runtimeUpdater = try updater()

        await model.checkForRuntimeUpdate(force: false)

        #expect(model.updateAvailability?.version == "3.4.0")
        #expect(model.runtimeUpdateStatus == "Update available: v3.4.0")
    }

    /// The MANUAL Check for Updates (force) still works in a dev build and shows
    /// its real result — suppression is automatic-path-only.
    @MainActor
    @Test func devAppManualForceCheckStillRunsAndShowsItsResult() async throws {
        let model = AppModel(requestNotificationAuthorization: false, loadPersistedState: false)
        model.appVersionOverrideForUpdates = "dev"
        model.engineIdentity = EngineBuildIdentity(version: "3.1.0", sha: "deadbee", entry: "/x")
        model.runtimeUpdater = try updater()

        await model.checkForRuntimeUpdate(force: true)

        #expect(model.updateAvailability?.version == "3.4.0")
        #expect(model.runtimeUpdateStatus == "Update available: v3.4.0")
    }

    // MARK: - DaemonLauncher resolution (the pointer READ side that stays)

    @Test func daemonResolvesToVersionDirOnlyWhenCurrentIsStrictlyNewerThanBundle() throws {
        let root = tempRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let installer = RuntimeInstaller(root: root)
        let bundled = root.appendingPathComponent("bundled.cjs")
        try Data("// bundled".utf8).write(to: bundled)
        // Lay down versions/3.2.1/claudexord.bundle.cjs and point current.json at it.
        let versionDir = root.appendingPathComponent("versions/3.2.1", isDirectory: true)
        try FileManager.default.createDirectory(at: versionDir, withIntermediateDirectories: true)
        try Data("// daemon".utf8).write(to: versionDir.appendingPathComponent("claudexord.bundle.cjs"))
        try writePointer(RuntimeCurrent(
            version: "3.2.1", path: "versions/3.2.1",
            sha256: String(repeating: "a", count: 64), installedAt: "x", engineSha: nil),
            to: installer)

        let resolved = DaemonLauncher.resolvedDaemon(
            installer: installer, bundledDaemon: bundled, bundledVersion: "3.2.0")
        #expect(resolved?.path == versionDir.appendingPathComponent("claudexord.bundle.cjs").path)
    }

    @Test(arguments: ["3.1.2", "3.2.0", "latest"])
    func daemonUsesBundleUnlessCurrentIsProvablyNewer(_ currentVersion: String) throws {
        let root = tempRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let installer = RuntimeInstaller(root: root)
        let bundled = root.appendingPathComponent("bundled.cjs")
        try Data("// bundled".utf8).write(to: bundled)
        let versionDir = root.appendingPathComponent("versions/\(currentVersion)", isDirectory: true)
        try FileManager.default.createDirectory(at: versionDir, withIntermediateDirectories: true)
        try Data("// current".utf8).write(
            to: versionDir.appendingPathComponent("claudexord.bundle.cjs"))
        try writePointer(
            RuntimeCurrent(
                version: currentVersion, path: "versions/\(currentVersion)",
                sha256: String(repeating: "a", count: 64), installedAt: "x", engineSha: nil),
            to: installer)

        #expect(DaemonLauncher.resolvedDaemon(
            installer: installer, bundledDaemon: bundled, bundledVersion: "3.2.0") == bundled)
    }

    private func expectBundledFallback(_ installer: RuntimeInstaller) throws {
        // SwiftPM's default bundle may be absent. Supply a real older script as well.
        #expect(DaemonLauncher.resolvedDaemon(installer: installer) == DaemonLauncher.bundledDaemon)
        let bundled = installer.root.appendingPathComponent("bundled.cjs")
        try Data("// bundled".utf8).write(to: bundled)
        #expect(DaemonLauncher.resolvedDaemon(
            installer: installer, bundledDaemon: bundled, bundledVersion: "3.1.0") == bundled)
    }

    @Test func daemonFallsBackToBundledWhenPointerMissing() throws {
        let root = tempRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let installer = RuntimeInstaller(root: root)  // no current.json
        try expectBundledFallback(installer)
    }

    @Test func daemonFallsBackWhenPointerReferencesMissingScript() throws {
        let root = tempRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let installer = RuntimeInstaller(root: root)
        // Pointer present but the version dir has no claudexord.bundle.cjs.
        try writePointer(RuntimeCurrent(
            version: "9.9.9", path: "versions/9.9.9",
            sha256: String(repeating: "a", count: 64), installedAt: "x", engineSha: nil),
            to: installer)
        try expectBundledFallback(installer)
        let dir = installer.versionsDir.appendingPathComponent("9.9.9", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try expectBundledFallback(installer)
        let script = dir.appendingPathComponent("claudexord.bundle.cjs")
        try Data("// current".utf8).write(to: script)
        #expect(DaemonLauncher.resolvedDaemon(installer: installer,
            bundledDaemon: root.appendingPathComponent("bundled.cjs"), bundledVersion: "3.1.0") == script)
    }

    // MARK: - QA-073 containment (read side)

    /// A pointer whose `path` does not match `versions/<version>` (e.g. it points
    /// outside the versions dir) resolves to the bundled runtime, never the
    /// escaped path.
    @Test func pointerPathMustMatchVersionsVersion() throws {
        let root = tempRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let installer = RuntimeInstaller(root: root)
        // Plant a script OUTSIDE versions/ and try to point at it via traversal.
        let outside = root.appendingPathComponent("evil", isDirectory: true)
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        try Data("// evil".utf8).write(to: outside.appendingPathComponent("claudexord.bundle.cjs"))
        // A resolver that ignores the mismatched path would otherwise still
        // reject the candidate merely because the normal directory is absent.
        let dir = installer.versionsDir.appendingPathComponent("3.2.0", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data("// current".utf8).write(to: dir.appendingPathComponent("claudexord.bundle.cjs"))
        try writePointer(
            RuntimeCurrent(
                version: "3.2.0", path: "../evil",
                sha256: String(repeating: "a", count: 64), installedAt: "x", engineSha: nil),
            to: installer)
        let current = try #require(installer.readCurrent())
        #expect(installer.containedVersionDir(current) == nil)
        try expectBundledFallback(installer)
    }

    /// A version dir that is a SYMLINK pointing outside versions/ is refused
    /// (symlink-escape guard).
    @Test func symlinkedVersionDirIsRefused() throws {
        let root = tempRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let installer = RuntimeInstaller(root: root)
        let versions = root.appendingPathComponent("versions", isDirectory: true)
        try FileManager.default.createDirectory(at: versions, withIntermediateDirectories: true)
        // Real closure outside versions/, then versions/3.2.0 -> that dir.
        let elsewhere = root.appendingPathComponent("elsewhere", isDirectory: true)
        try FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: true)
        try Data("// planted".utf8).write(
            to: elsewhere.appendingPathComponent("claudexord.bundle.cjs"))
        try FileManager.default.createSymbolicLink(
            at: versions.appendingPathComponent("3.2.0"), withDestinationURL: elsewhere)
        try writePointer(
            RuntimeCurrent(
                version: "3.2.0", path: "versions/3.2.0",
                sha256: String(repeating: "a", count: 64), installedAt: "x", engineSha: nil),
            to: installer)
        #expect(installer.containedVersionDir(installer.readCurrent()!) == nil)
        try expectBundledFallback(installer)
    }

    /// A daemon SCRIPT that is a symlink (even to a file inside the version dir)
    /// is refused — only a REGULAR file launches.
    @Test func symlinkedDaemonScriptIsRefused() throws {
        let root = tempRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let installer = RuntimeInstaller(root: root)
        let versionDir = root.appendingPathComponent("versions/3.2.0", isDirectory: true)
        try FileManager.default.createDirectory(at: versionDir, withIntermediateDirectories: true)
        let realTarget = versionDir.appendingPathComponent("real.cjs")
        try Data("// real".utf8).write(to: realTarget)
        try FileManager.default.createSymbolicLink(
            at: versionDir.appendingPathComponent("claudexord.bundle.cjs"),
            withDestinationURL: realTarget)
        try writePointer(
            RuntimeCurrent(
                version: "3.2.0", path: "versions/3.2.0",
                sha256: String(repeating: "a", count: 64), installedAt: "x", engineSha: nil),
            to: installer)
        #expect(installer.containedDaemonScript(installer.readCurrent()!) == nil)
        try expectBundledFallback(installer)
    }
}
