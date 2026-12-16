import Foundation
import Testing
@testable import ClaudexorApp

// Exercise the real probe and replacement stop through a private Node script.
// The real-engine drills cover the packaged protocol and coordination separately.

@Suite(.serialized) struct AppRuntimeDaemonControlTests {
    /// Resolve a real `node` binary from PATH (CI setup-node / the operator's
    /// bundled runtime), or nil when none is available (test then skips).
    private static func resolveNode() -> URL? {
        let candidates =
            ["\(NSHomeDirectory())/.claudexor/node/bin/node"]
            + (ProcessInfo.processInfo.environment["PATH"] ?? "")
            .split(separator: ":").map { "\($0)/node" }
            + ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
        return candidates.first { FileManager.default.isExecutableFile(atPath: $0) }
            .map { URL(fileURLWithPath: $0) }
    }

    private func writeScript(busy: Bool = false) throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("cx-probe-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let script = dir.appendingPathComponent("fake-daemon.cjs")
        let body = """
            const a = process.argv.slice(2);
            if (a.length === 1 && a[0] === "--probe") {
              process.stdout.write(JSON.stringify({ version: "3.4.0", buildSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }) + "\\n");
            } else if (a.length === 3 && a[0] === "--stop") {
              if (\(busy)) {
                if (a[1] !== "3.4.0" || a[2] !== "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb") process.exit(4);
                process.stdout.write(JSON.stringify({ stopped: false, code: "runtime_replacement_busy", retryable: true }) + "\\n");
                process.exitCode = 1;
              } else {
                require("node:fs").writeFileSync(__filename + ".stop", JSON.stringify(a));
                process.stdout.write(JSON.stringify({ stopped: true, outcome: "clean" }) + "\\n");
              }
            } else {
              process.exit(3);
            }
            """
        try Data(body.utf8).write(to: script)
        return script
    }

    private let expected = RuntimeClosureIdentity(version: "3.4.0", buildSha: String(repeating: "b", count: 40))

    @Test(.enabled(if: AppRuntimeDaemonControlTests.resolveNode() != nil))
    func parsesProbeAndStopJSONFromARealNodeProcess() async throws {
        let node = try #require(Self.resolveNode())
        let script = try writeScript()
        defer { try? FileManager.default.removeItem(at: script.deletingLastPathComponent()) }
        let port = AppRuntimeDaemonControl(isBusyProbe: { false }, node: node, bundledDaemon: script)
        #expect(await port.probeIdentity(scriptURL: script) == expected)
        try await port.stopForRuntimeReplacement(expectedIdentity: expected)
        let receipt = script.appendingPathExtension("stop")
        try #require(FileManager.default.fileExists(atPath: receipt.path))
        let data = try Data(contentsOf: receipt)
        #expect(try JSONDecoder().decode([String].self, from: data) == ["--stop", expected.version, expected.buildSha])
    }

    @Test(.enabled(if: AppRuntimeDaemonControlTests.resolveNode() != nil))
    func returnsNilOnNonZeroExit() throws {
        let node = try #require(Self.resolveNode())
        let script = try writeScript(busy: true)
        defer { try? FileManager.default.removeItem(at: script.deletingLastPathComponent()) }
        // Unrecognized request (empty stdout) and an otherwise valid JSON refusal.
        #expect(AppRuntimeDaemonControl.runNodeJSON([script.path], node: node, timeout: 10) == nil)
        #expect(AppRuntimeDaemonControl.runNodeJSON([
            script.path, "--stop", expected.version, expected.buildSha
        ], node: node, timeout: 10) == nil)
    }

    @Test(.enabled(if: AppRuntimeDaemonControlTests.resolveNode() != nil))
    func preservesTypedJSONFromANonZeroReplacementRefusal() async throws {
        let node = try #require(Self.resolveNode())
        let script = try writeScript(busy: true)
        defer { try? FileManager.default.removeItem(at: script.deletingLastPathComponent()) }
        let execution = try #require(AppRuntimeDaemonControl.runNodeJSONExecution(
            [script.path, "--stop", expected.version, expected.buildSha], node: node, timeout: 10))
        #expect(execution.status == 1)
        #expect(execution.payload?["code"] as? String == "runtime_replacement_busy")
        let port = AppRuntimeDaemonControl(isBusyProbe: { false }, node: node, bundledDaemon: script)
        await #expect(throws: RuntimeReplacementStopError.busy) {
            try await port.stopForRuntimeReplacement(expectedIdentity: expected)
        }
    }

    @Test func exactIdentityParserRejectsMissingOrUnstampedBuildSha() {
        #expect(AppRuntimeDaemonControl.runtimeIdentity(from: ["version": "3.4.0"]) == nil)
        #expect(AppRuntimeDaemonControl.runtimeIdentity(
            from: ["version": "3.4.0", "buildSha": "unknown"]) == nil)
        #expect(AppRuntimeDaemonControl.runtimeIdentity(
            version: "3.4.0", buildSha: String(repeating: "A", count: 40)) == nil)
        #expect(AppRuntimeDaemonControl.runtimeIdentity(
            version: "3.4.0", buildSha: String(repeating: "a", count: 39)) == nil)
    }
}
