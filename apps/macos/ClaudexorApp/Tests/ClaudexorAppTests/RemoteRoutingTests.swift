import ClaudexorKit
import Foundation
import Testing
@testable import ClaudexorApp

@Suite struct RemoteSetupLoginRoutingTests {
    @MainActor @Test func coldRoutingAwaitsTheCurrentProjectionBeforeSelectingTransport() async throws {
        let cases: [(SetupHarness, String?, SetupJobTransport)] = [
            (.claude, "in_app", .daemon), (.cursor, "in_app", .daemon),
            (.codex, "external_terminal", .clientPty),
            (.codex, nil, .daemon), (.cursor, nil, .clientPty),
        ]
        for (harness, mode, expected) in cases {
            let login = mode.map { #","setupLogin":{"mode":"\#($0)"}"# } ?? ""
            let data = Data(#"{"id":"\#(harness.rawValue)","status":"ok","enabledIntents":["implement"]\#(login)}"#.utf8)
            let row = try JSONDecoder().decode(HarnessStatus.self, from: data)
            var loads = 0
            let decision = await RemoteSetupLoginRouting.decisionAfterLoadingCurrentProjection(harness: harness) {
                await Task.yield()
                loads += 1
                return AppModel.mapHarnessStatuses([row])
            }
            #expect(loads == 1)
            #expect(decision == .transport(expected))
        }
    }

    @MainActor @Test func missingAndExplicitlyUnavailableLoginHaveDistinctReasons() async throws {
        let data = Data(#"{"id":"agy","status":"ok","setupLogin":null}"#.utf8)
        let unsupported = try JSONDecoder().decode(HarnessStatus.self, from: data)
        let cases: [(SetupHarness, [HarnessInfo]?, String)] = [
            (.claude, nil, "current managed-login capability"),
            (.claude, [], "current managed-login capability"),
            (.agy, AppModel.mapHarnessStatuses([unsupported]), "no managed login"),
        ]
        for (harness, rows, reason) in cases {
            var attempts = 0
            let decision = await RemoteSetupLoginRouting.decisionAfterLoadingCurrentProjection(harness: harness) {
                attempts += 1
                await Task.yield()
                return rows
            }
            #expect(attempts == 1)
            guard case .unavailable(let message) = decision else {
                Issue.record("A missing or explicitly unavailable login must refuse")
                continue
            }
            #expect(message.contains(reason))
        }
    }
}

@Suite struct RemoteRoutingTests {
    private func task(id: String, phase: RunPhase) -> TaskRun {
        TaskRun(
            id: id, title: id, prompt: "", mode: .agent, phase: phase,
            project: "Project", harnesses: [], n: 1,
            createdAt: .now, updatedAt: .now,
            spendUsd: 0, capUsd: 0, spendKnown: false, capKnown: false,
            routeProof: .unverified, attentionNote: nil, plan: [], activity: [],
            candidates: [], findings: [], diff: [])
    }

    @MainActor
    @Test func duplicateDaemonRunIdsRemainLocationScoped() {
        let model = AppModel(client: nil, requestNotificationAuthorization: false)
        let locationID = ExecutionLocationID.remote(UUID())
        model.liveTasks = [task(id: "same-run", phase: .running)]
        model.remoteTasks[locationID] = [task(id: "same-run", phase: .succeeded)]

        #expect(model.task("same-run", at: .local)?.phase == .running)
        #expect(model.task("same-run", at: locationID)?.phase == .succeeded)

        model.mutateTask("same-run", at: locationID) { $0.phase = .cancelled }
        #expect(model.task("same-run", at: .local)?.phase == .running)
        #expect(model.task("same-run", at: locationID)?.phase == .cancelled)
    }

    @Test func terminalSetupAndInstallAreOneShotBlockingOperations() {
        let id = UUID()
        let setupLease = RemoteActionLease(
            lane: .setupLogin, connectionID: id, generation: 1, token: UUID())
        let installLease = RemoteActionLease(
            lane: .harnessInstall, connectionID: id, generation: 1, token: UUID())
        #expect(RemoteTerminalPurpose.authentication(id, 1).blocksDismissalWhileRunning)
        #expect(RemoteTerminalPurpose.setup(setupLease, "setup-job").blocksDismissalWhileRunning)
        #expect(RemoteTerminalPurpose.install(installLease, "cursor").blocksDismissalWhileRunning)
        #expect(!RemoteTerminalPurpose.shell.blocksDismissalWhileRunning)
        #expect(!RemoteTerminalPurpose.log.blocksDismissalWhileRunning)
    }

    @Test func installDisclosureUsesPreparedCommandsAndTheSameRuntime() throws {
        let lease = RemoteActionLease(lane: .harnessInstall, connectionID: UUID(), generation: 3, token: UUID())
        for version in [nil, "1.2.3"] as [String?] {
            let payload = installDisclosureFixture(version: version)
            let prompt = try #require(AppModel.parseHarnessInstallDisclosure(
                try JSONSerialization.data(withJSONObject: payload), lease: lease,
                harness: "codex", runtimeTarget: "versions/test"))
            #expect(prompt.installationHome == "/fixture/home")
            #expect(prompt.commands[0].script?.url == "https://vendor.example/install.sh")
            #expect(prompt.requestedVersion == version)
            #expect(prompt.confirmedInstallCommand ==
                "~/.claudexor/remote/'versions/test'/bin/claudexor harness install 'codex'"
                + (version.map { " --vendor-version '\($0)'" } ?? "") + " --yes --json")
        }
    }

    @Test func incompleteOrContradictoryDisclosureNeverOffersConfirmation() throws {
        let lease = RemoteActionLease(lane: .harnessInstall, connectionID: UUID(), generation: 1, token: UUID())
        let valid = installDisclosureFixture()
        for field in valid.keys {
            var payload = valid; payload.removeValue(forKey: field)
            #expect(AppModel.parseHarnessInstallDisclosure(
                try JSONSerialization.data(withJSONObject: payload), lease: lease,
                harness: "codex", runtimeTarget: "versions/test") == nil)
        }
        for (field, value) in [("ok", false), ("dryRun", false), ("harness", "claude"),
            ("installationHome", ""), ("commands", []),
            ("target", ["kind": "latest", "version": "1.2.3"]),
            ("target", ["kind": "unrecognized"])] as [(String, Any)] {
            var payload = valid; payload[field] = value
            #expect(AppModel.parseHarnessInstallDisclosure(
                try JSONSerialization.data(withJSONObject: payload), lease: lease,
                harness: "codex", runtimeTarget: "versions/test") == nil)
        }
    }

    @Test func refusedInstallPreparationShowsTheRemoteRefusal() {
        let refusal = "The vendor installer could not be read; nothing was executed."
        #expect(AppModel.harnessInstallPreparationFailure(
            SSHConnectionError.commandFailed(refusal), harness: "codex") == "Codex was not installed: " + refusal)
        #expect(AppModel.harnessInstallPreparationFailure(
            SSHConnectionError.commandFailed(""), harness: "codex") == "Codex was not installed: the host reported no reason.")
        #expect(AppModel.harnessInstallPreparationFailure(
            SSHConnectionError.unavailable("connect first"), harness: "codex") == nil)
    }

    /// The installer and the harness install share ONE pointer owner: only a
    /// single immutable `versions/<id>` closure may name the CLI that runs.
    @Test func runtimePointerTargetAcceptsOnlyOneImmutableVersionDirectory() throws {
        #expect(try RemoteRuntimeInstaller.currentPointerTarget(
            fromProbe: Data("versions/4.3.1-0123abcd\n".utf8)) == "versions/4.3.1-0123abcd")
        #expect(try RemoteRuntimeInstaller.currentPointerTarget(fromProbe: Data()) == nil)
        for unsafe in ["current", "versions/a/b", "versions/../x", "versions/..", "/abs/versions/x"] {
            #expect(throws: SSHConnectionError.self) {
                try RemoteRuntimeInstaller.currentPointerTarget(fromProbe: Data(unsafe.utf8))
            }
        }
    }

    /// The install guards refuse on a surface that does not need the
    /// connection's own row: a connection deleted between the disclosure
    /// dialog and the confirmation has no ForEach row left to render a
    /// per-connection message, so the refusal goes to threadStatus.
    @MainActor @Test func installGuardRefusalsAndStaleConfirmationAreDistinct() async {
        let model = AppModel(client: nil, requestNotificationAuthorization: false)
        let vanished = UUID()
        let staleLease = RemoteActionLease(
            lane: .harnessInstall, connectionID: vanished, generation: 0, token: UUID())

        await model.confirmRemoteHarnessInstall(
            remoteInstallTestPrompt(lease: staleLease, harness: "codex"))
        // A completion retired by explicit removal is inert. The direct start
        // guard below remains loud because it is a new user action.
        #expect(model.threadStatus == nil)
        #expect(model.remoteConnectionMessages[vanished] == nil)

        model.threadStatus = nil
        await model.startRemoteHarnessInstall(connectionID: vanished, harness: "codex")
        #expect(model.threadStatus == "That connection no longer exists; nothing was installed.")

        model.threadStatus = nil
        await model.startRemoteHarnessInstall(connectionID: vanished, harness: "not-a-harness")
        #expect(
            model.threadStatus
                == "That connection no longer exists; nothing was installed.")
    }

    @MainActor @Test func onlyConnectionFailuresSuggestRemoteReconnect() {
        let model = AppModel(client: nil, requestNotificationAuthorization: false, loadPersistedState: false)
        for code in [URLError.Code.cannotConnectToHost, .networkConnectionLost, .timedOut] {
            #expect(model.userMessageForRemote(URLError(code)) == "The SSH tunnel is unavailable. Reconnect the host.")
        }
        let other: [Error] = [URLError(.cancelled), GatewayError.http(status: 404, body: ""),
                              GatewayError.decoding("bad payload")]
        for error in other {
            #expect(!model.userMessageForRemote(error).contains("Reconnect"))
        }
    }

    @Test func deviceLoginReconcilesOnlyTheKnownProtocolFalseNegative() {
        func terminal(_ state: SetupJobState = .failed,
                      _ reason: AuthCapabilitySelectionReason = .protocolViolation,
                      _ route: CredentialRoute = .vendorNative,
                      _ source: AuthSourceKind = .nativeSession,
                      verified: Bool = true, routable: Bool = true) -> RemoteDeviceLoginTerminalPresentation {
            RemoteDeviceLoginTerminalPresentation(
                jobState: state, selectionReason: reason, effectiveRoute: route, effectiveSource: source,
                nativeSessionVerified: verified, harnessRoutable: routable)
        }
        #expect(terminal(.failed, .routeMismatch, .managedAPIKey, .apiKeyEnvironment) == .failed)
        #expect(terminal(.failed, .routeMismatch) == .failed)
        #expect(terminal(.failed, .protocolViolation, .managedAPIKey) == .failed)
        #expect(terminal(.failed, .protocolViolation, .vendorNative, .apiKeyEnvironment) == .failed)
        #expect(terminal(verified: false) == .failed)
        #expect(terminal(routable: false) == .failed)
        #expect(terminal(.cancelled) == .failed)

        let recovered = terminal()
        #expect(recovered == .readyWithWarning)
        #expect(recovered.label == "Signed in; setup check failed")

        #expect(RemoteDeviceLoginTerminalPresentation(
            jobState: .succeeded,
            selectionReason: nil,
            effectiveRoute: nil,
            effectiveSource: nil,
            nativeSessionVerified: false,
            harnessRoutable: false
        ) == .verified)

        // A finished command whose account is not ready (#793: perhaps signed in but
        // refused where it is) is no failed login; every other failure still is.
        func ended(_ reason: SetupJobOutcomeReason?) -> RemoteDeviceLoginTerminalPresentation {
            RemoteDeviceLoginTerminalPresentation(
                jobState: .failed, outcomeReason: reason, selectionReason: nil, effectiveRoute: nil,
                effectiveSource: nil, nativeSessionVerified: false, harnessRoutable: false)
        }
        #expect(ended(.authNotReady) == .notReady)
        #expect(ended(.authNotReady).label == "Setup ended — account not ready")
        #expect(ended(.commandFailed) == .failed && ended(.commandFailed).label == "Login failed")
        #expect(ended(nil) == .failed)
    }

    @MainActor @Test func profileReadinessUsesTheExactProfile() async throws {
        let good = #"{"profile":{"profile_id":"work","harness_id":"codex","display_name":"Work","credential_kind":"config_dir_login","enabled":true},"status":{"availability":"available","verification":"passed","detail":null,"last_verified_at":null}}"#
        let failed = #"{"profile":{"profile_id":"work","harness_id":"codex","display_name":"Work","credential_kind":"config_dir_login","enabled":true},"status":{"availability":"available","verification":"failed","detail":"wrong account","last_verified_at":null}}"#
        let otherProfile = good.replacingOccurrences(of: "work", with: "personal")
        let otherHarness = good.replacingOccurrences(of: "codex", with: "claude")
        let fixture = ResourceAppFixture()
        let connection = RemoteConnection(id: UUID(), sshAlias: "build-box")
        let model = AppModel(client: nil, requestNotificationAuthorization: false, loadPersistedState: false)
        model.remoteConnections = [connection]
        model.remoteClients[connection.locationID] = fixture.gateway()
        defer { model.cancelRemoteStreams(connection.locationID) }
        func load(_ work: String, harness: String = "codex") async throws -> RemoteNativeLoginReadiness {
            fixture.handler = { request in
                guard request.url.path == "/v2/credential-profiles" else { return (404, Data()) }
                let body = """
                {"profiles":[\(otherProfile),\(otherHarness),\(work)],"harnesses":[],
                 "git":{"status":"available","version":"fixture","detail":null,"remediation":null},
                 "quotaEventCursor":"fixture","quota":{"snapshots":[],"absences":[],"refreshed_at":null}}
                """
                return (200, Data(body.utf8))
            }
            let actual = await model.refreshRemoteNativeLoginReadiness(
                connectionID: connection.id, harnessID: harness, profileID: "work")
            return try #require(actual)
        }
        let disabled = good.replacingOccurrences(of: #""enabled":true"#, with: #""enabled":false"#)
        #expect(try await load(good) == .init(nativeSessionVerified: true, harnessRoutable: true))
        #expect(try await load(disabled) == .init(nativeSessionVerified: true, harnessRoutable: false))
        let rejected = try await load(failed)
        #expect(rejected == .init(nativeSessionVerified: false, harnessRoutable: false))
        #expect(model.remoteConnectionMessages[connection.id] == "wrong account")

        // #793: the job's exact account, refreshed once it ended, keeps its refusal in the
        // Accounts row's words beside the job's own outcome, the vendor's sentence once.
        let refused = #"{"profile":{"profile_id":"work","harness_id":"agy","display_name":"Work","credential_kind":"config_dir_login","enabled":true},"status":{"availability":"available","verification":"failed","verification_source":"vendor","verification_reason":"unsupported_location","detail":"Not available in your location.","last_verified_at":null}}"#
        let readiness = try await load(refused, harness: "agy")
        #expect(!readiness.nativeSessionVerified && !readiness.harnessRoutable)
        #expect(readiness.refusal?.line(beside: "agy login exited with code 1")
            == "Signed in — not available through build-box. Not available in your location.")
        #expect(readiness.refusal?.line(beside: "agy: Not available in your location.")
            == "Signed in — not available through build-box")
        // Any other failure, and a harness-level readiness, carries none.
        #expect(rejected.refusal == nil)
        #expect(RemoteNativeLoginReadiness(nativeSessionVerified: false, harnessRoutable: false)
            .refusal == nil)
    }

    @Test func failedLoginBesideALocationRefusalReadsAsItsCommandsResult() throws {
        func readiness(_ status: String) throws -> RemoteNativeLoginReadiness {
            let json = #"{"profile":{"profile_id":"work","harness_id":"agy","display_name":"Work","credential_kind":"config_dir_login","enabled":true},"status":"# + status + "}"
            let entry = try JSONDecoder().decode(CredentialProfileEntry.self, from: Data(json.utf8))
            return .profile(entry, place: "through build-box")
        }
        let refused = try readiness(#"{"availability":"available","verification":"failed","verification_source":"vendor","verification_reason":"unsupported_location","detail":"Not available in your location.","last_verified_at":null}"#)
        let rejected = try readiness(#"{"availability":"unavailable","verification":"failed","verification_source":"vendor","detail":"authentication required","last_verified_at":null}"#)
        func ended(_ readiness: RemoteNativeLoginReadiness?, exitCode: Int? = 1,
                   reason: SetupJobOutcomeReason = .commandFailed)
            -> RemoteDeviceLoginTerminalPresentation {
            RemoteDeviceLoginTerminalPresentation(job: SetupJob(
                jobId: "setup-work", harness: .agy, action: .login, state: .failed, phase: .completed,
                outcome: SetupJobOutcome(reason: reason, exitCode: exitCode),
                message: "agy login exited with code 1", createdAt: "2026-12-12T10:00:00Z",
                profileId: "work"), readiness: readiness)
        }
        // #793: the job's exact account, refreshed once it ended, is signed in but refused
        // where it is, so its failed command reads by that command's own result.
        #expect(refused.refusal != nil)
        #expect(ended(refused) == .commandResult("Failed (exit 1)"))
        #expect(ended(refused).label == "Failed (exit 1)")
        #expect(ended(refused).systemImage == "xmark.circle")
        #expect(ended(refused, exitCode: nil).label == "Failed (command failed)")
        #expect(ended(refused, exitCode: 0, reason: .authNotReady) == .notReady)
        // Without that refusal (another failure, or no readiness yet) it is a failed login.
        #expect(rejected.refusal == nil)
        #expect(ended(rejected) == .failed && ended(rejected).label == "Login failed")
        #expect(ended(nil) == .failed)
    }
}
