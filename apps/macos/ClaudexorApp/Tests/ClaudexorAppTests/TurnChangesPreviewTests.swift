import Foundation
import Testing
import ClaudexorKit
@testable import ClaudexorApp

/// Owner choice 27.11: Changes opens ONE run's patch under its answer. These pin
/// the exact-location lookup, the no-eager-read rule, the distinguishable
/// outcomes and the drawn-row bound that leaves the full diff intact.
@MainActor @Suite struct TurnChangesPreviewTests {
    nonisolated static let iconsA = """
    diff --git a/icons/README.md b/icons/README.md
    --- a/icons/README.md
    +++ b/icons/README.md
    @@ -1,3 +1,3 @@
     # Icons
    -Sizes: 16
    +Sizes: 16/32
     End
    """
    nonisolated static let iconsB = """
    diff --git a/icons/README.md b/icons/README.md
    --- a/icons/README.md
    +++ b/icons/README.md
    @@ -1,3 +1,3 @@
     # Icons
    -Sizes: 16
    +Sizes: 20/40/80
     End
    """

    private func run(_ id: String, phase: RunPhase = .succeeded, mode: RunMode = .agent) -> TaskRun {
        TaskRun(id: id, title: "Run", prompt: "p", mode: mode, phase: phase, project: "p",
            harnesses: [], n: 1, createdAt: Date(timeIntervalSince1970: 0),
            updatedAt: Date(timeIntervalSince1970: 0), spendUsd: 0, capUsd: 0,
            spendKnown: false, capKnown: false, routeProof: .unverified, attentionNote: nil,
            plan: [], activity: [], candidates: [], findings: [], diff: [])
    }

    private func model(host: String?) -> AppModel {
        guard let host else {
            return AppModel(client: nil, requestNotificationAuthorization: false, loadPersistedState: false)
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [TurnChangesStubURLProtocol.self]
        let client = GatewayClient(baseURL: URL(string: "http://\(host)")!, token: "fixture",
            session: URLSession(configuration: config))
        return AppModel(client: client, requestNotificationAuthorization: false, loadPersistedState: false)
    }

    private static func client(_ host: String) -> GatewayClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [TurnChangesStubURLProtocol.self]
        return GatewayClient(baseURL: URL(string: "http://\(host)")!, token: "fixture",
            session: URLSession(configuration: config))
    }

    /// No primary output: a preview must not perform the legacy answer fallback.
    private static func detailJSON(_ runId: String) -> String {
        #"{"summary":{"runId":"\#(runId)","state":"succeeded","mode":"agent"},"artifacts":[{"path":"final/answer.md","kind":"file","bytes":23},{"path":"final/patch.diff","kind":"file","bytes":180}],"lastSeq":2}"#
    }

    private static func addedLines(_ slice: TurnChangesPreview) -> [String] {
        slice.rows.compactMap(\.line).filter { $0.kind == .add }.map(\.text)
    }

    // MARK: bounded preview

    @Test func previewBoundsRowsAndLongLinesButKeepsTheFullDiff() {
        let long = String(repeating: "x", count: 1_000_000)
        var patch = "diff --git a/big.txt b/big.txt\n--- a/big.txt\n+++ b/big.txt\n@@ -1,0 +1,300 @@\n+\(long)\n"
        for i in 1..<300 { patch += "+line \(i)\n" }
        patch += "diff --git a/tail.txt b/tail.txt\n--- a/tail.txt\n+++ b/tail.txt\n@@ -1 +1 @@\n-old\n+LAST LINE OF LAST FILE\n"
        let files = AppModel.parseUnifiedDiff(patch)
        let preview = TurnChangesPreview(files: files)

        #expect(preview.rows.count <= TurnChangesPreview.maxRows)
        #expect(preview.rows.allSatisfy { $0.text.utf8.count <= TurnChangesPreview.maxLineBytes + 3 })
        #expect(preview.shortenedLines == 1)
        #expect(preview.omittedFiles == 1)
        #expect(preview.omittedPaths == ["tail.txt"])
        #expect(preview.omissionNote?.contains("tail.txt") == true)
        #expect(preview.omittedLines > 0)
        #expect(preview.omissionNote?.contains("Open full changes") == true)
        #expect(preview.fileCount == 2)
        // The source is untouched: the full view still reaches the last line.
        #expect(files.last?.hunks.last?.lines.last?.text == "LAST LINE OF LAST FILE")
        #expect(files.first?.hunks.first?.lines.first?.text.count == 1_000_000)
    }

    @Test func oneHugeGraphemeIsBoundedByBytes() {
        // "e" plus 5,000 combining accents is ONE Character of ~10 KB.
        let bomb = "e" + String(repeating: "\u{301}", count: 5_000)
        #expect(bomb.count == 1)
        let files = AppModel.parseUnifiedDiff(
            "diff --git a/g b/g\n--- a/g\n+++ b/g\n@@ -0,0 +1 @@\n+\(bomb)\n")
        let preview = TurnChangesPreview(files: files)
        #expect(preview.shortenedLines == 1)
        #expect(preview.rows.allSatisfy { $0.text.utf8.count <= TurnChangesPreview.maxLineBytes + 3 })
    }

    @Test func smallDiffIsCompleteWithoutOmissionNote() {
        let preview = TurnChangesPreview(files: AppModel.parseUnifiedDiff(Self.iconsA))
        #expect(preview.isComplete)
        #expect(preview.omissionNote == nil)
        #expect(preview.rows.contains { $0.text == "Sizes: 16/32" })
    }

    @Test func firstTextChangeSurvivesMetadataOnlyFilesAndLongContext() throws {
        let markers = (0..<23).map {
            "diff --git a/markers/\($0) b/markers/\($0)\nnew file mode 100644\n"
        }.joined()
        let context = (0..<27).map { " context \($0)\n" }.joined()
        let patch = markers + "diff --git a/z.txt b/z.txt\n@@ -1,28 +1,28 @@\n" + context + "---old\n+++new\n"
        let slice = TurnChangesPreview(files: AppModel.parseUnifiedDiff(patch))
        let first = try #require(slice.firstChangedRowID)
        #expect(slice.rows[first].text == "--old")
        #expect(slice.rows.count <= TurnChangesPreview.maxRows)
        #expect(slice.fileCount == 24 && slice.added == 1 && slice.removed == 1)
        #expect(slice.omittedLines > 0)
    }

    @Test func aTextFileNeedsRoomForHeaderHunkAndLine() {
        let patch = Self.iconsA + "\ndiff --git a/b.txt b/b.txt\n@@ -0,0 +1,1 @@\n+next\n"
        let slice = TurnChangesPreview(files: AppModel.parseUnifiedDiff(patch), maxRows: 8)
        #expect(slice.omittedFiles == 1)
        #expect(slice.omittedPaths == ["b.txt"])
        #expect(!slice.rows.contains { $0.text == "b.txt" })
        let clipped = TurnChangesPreview(files: AppModel.parseUnifiedDiff(Self.iconsA), maxLineBytes: 7)
        #expect(clipped.shortenedLabels == 2)
        #expect(clipped.shortenedLines == 2)
    }

    // MARK: exact location + run

    @Test func sameRunIdAtTwoLocationsNeverMixes() async {
        let model = model(host: nil)
        let remote = ExecutionLocationID.remote(UUID())
        var local = run("run-1"); local.diff = AppModel.parseUnifiedDiff(Self.iconsA)
        var far = run("run-1"); far.diff = AppModel.parseUnifiedDiff(Self.iconsB)
        model.liveTasks = [local]
        model.remoteTasks[remote] = [far]

        guard case .loaded(let a) = await model.loadTurnChanges("run-1", locationID: .local),
              case .loaded(let b) = await model.loadTurnChanges("run-1", locationID: remote) else {
            Issue.record("both hydrated diffs should load"); return
        }
        #expect(Self.addedLines(a) == ["Sizes: 16/32"])
        #expect(Self.addedLines(b) == ["Sizes: 20/40/80"])
    }

    // MARK: requests only on the gesture, exact path

    @Test func quickLookFetchesOnlyItsPatchWhileFullReaderKeepsEveryLine() async {
        let host = "patch-ok.invalid"
        TurnChangesStubURLProtocol.reset(host)
        let model = model(host: host)
        var row = run("run-1"); row.artifactPaths = ["final/patch.diff"]
        model.liveTasks = [row]
        #expect(TurnChangesStubURLProtocol.paths(host).isEmpty)

        guard case .loaded(let files) = await model.loadTurnChanges("run-1", locationID: .local) else {
            Issue.record("patch should load"); return
        }
        #expect(TurnChangesStubURLProtocol.paths(host) == ["/v2/runs/run-1/artifacts/final/patch.diff"])
        #expect(files.rows.first?.text == "icons/README.md")
        #expect(model.liveTasks[0].diff.isEmpty)
        guard case .loaded(let full) = await model.readFullRunChanges("run-1", locationID: .local) else {
            Issue.record("Full Changes must read the complete artifact separately"); return
        }
        #expect(full.last?.hunks.last?.lines.last?.text == "End")
        #expect(model.liveTasks[0].diff == full)
        #expect(TurnChangesStubURLProtocol.paths(host).count == 2)
    }

    @Test func typedNoChangeAndOrdinaryActiveWorkspaceRequestNothing() async {
        let host = "patch-none.invalid"
        TurnChangesStubURLProtocol.reset(host)
        let model = model(host: host)
        var done = run("done")
        done.outcomeFacts = RunOutcomeFacts(lifecycle: "succeeded", noChanges: true,
            checks: "not_configured", review: "not_run", reason: nil)
        model.liveTasks = [done, run("live", phase: .running)]
        #expect(await model.loadTurnChanges("done", locationID: .local) == .noChanges)
        #expect(await model.loadTurnChanges("history-only", locationID: .local, historyNoChanges: true) == .noChanges)
        #expect(await model.readFullRunChanges("live", locationID: .local) == .pending)
        #expect(TurnChangesStubURLProtocol.paths(host).isEmpty)
    }

    @Test func noPatchFinalizingAndLostStreamStayDistinct() async {
        let host = "patch-nopatch.invalid"
        let model = model(host: host)
        model.liveTasks = [run("plain"), run("finishing"), run("lost", phase: .unknown)]
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, "/v2/runs/plain",
            body: #"{"summary":{"runId":"plain","state":"succeeded"},"artifacts":[]}"#)
        TurnChangesStubURLProtocol.route(host, "/v2/runs/finishing",
            body: #"{"summary":{"runId":"finishing","state":"succeeded","outputReadyState":"finalizing"},"artifacts":[]}"#)
        TurnChangesStubURLProtocol.route(host, "/v2/runs/lost",
            body: #"{"summary":{"runId":"lost","state":"unknown"},"artifacts":[]}"#)
        #expect(await model.loadTurnChanges("plain", locationID: .local) == .noPatch)
        #expect(await model.loadTurnChanges("finishing", locationID: .local) == .pending)
        #expect(await model.loadTurnChanges("lost", locationID: .local) == .failed(AppModel.lostChanges))
        TurnChangesStubURLProtocol.route(host, "/v2/runs/finishing", body: Self.detailJSON("finishing"))
        guard case .loaded = await model.loadTurnChanges("finishing", locationID: .local) else {
            Issue.record("terminal disclosure must be reloadable after artifacts arrive"); return
        }
        #expect(TurnChangesStubURLProtocol.paths(host) == ["/v2/runs/plain", "/v2/runs/finishing", "/v2/runs/lost",
            "/v2/runs/finishing", "/v2/runs/finishing/artifacts/final/patch.diff"])
    }

    @Test func listOnlyDetail500ThenRetryLoadsTheCorrectPatch() async throws {
        let host = "detail-500.invalid"
        let model = model(host: host)
        let source = try HistoryTestSource(count: 1)
        model.selectedThreadId = source.detail.thread.id
        model.selectedHistory = try source.store(loaded: true)
        model.liveTasks = [run("mock-run-0")]
        TurnChangesStubURLProtocol.reset(host)
        let path = "/v2/runs/mock-run-0"
        let failed = await model.loadTurnChanges("mock-run-0", locationID: .local)
        guard case .failed = failed else { Issue.record("expected a real 500, not empty"); return }
        #expect(TurnChangesStubURLProtocol.paths(host) == [path])
        TurnChangesStubURLProtocol.route(host, path, body: Self.detailJSON("mock-run-0"))
        TurnChangesStubURLProtocol.route(host, path + "/artifacts/final/patch.diff", body: Self.iconsA)
        guard case .loaded(let slice) = await model.loadTurnChanges("mock-run-0", locationID: .local) else {
            Issue.record("Retry must read the addressed patch"); return
        }
        #expect(Self.addedLines(slice) == ["Sizes: 16/32"])
        #expect(TurnChangesStubURLProtocol.paths(host) == [path, path, path + "/artifacts/final/patch.diff"])
    }

    @Test func offlineListOnlyAndColdRemoteAreOfflineNotNoChange() async {
        let model = model(host: nil)
        model.liveTasks = [run("run-1")]
        #expect(await model.loadTurnChanges("run-1", locationID: .local) == .failed(AppModel.turnChangesOffline))
        #expect(await model.loadTurnChanges("run-1", locationID: .remote(UUID()))
            == .failed(AppModel.turnChangesOffline))
    }

    @Test func typed413AndMissingListedPatchStayDistinct() async {
        let large = "status-413.invalid", missing = "status-404.invalid"
        TurnChangesStubURLProtocol.reset(large); TurnChangesStubURLProtocol.reset(missing)
        var row = run("run-1"); row.artifactPaths = ["final/patch.diff"]
        let m413 = model(host: large); m413.liveTasks = [row]
        let m404 = model(host: missing); m404.liveTasks = [row]
        guard case .notRenderable(let message) = await m413.loadTurnChanges("run-1", locationID: .local) else {
            Issue.record("typed 413 must stay notRenderable"); return
        }
        #expect(message.contains("Apply and Revert still work"))
        guard case .failed(let reason) = await m404.loadTurnChanges("run-1", locationID: .local) else {
            Issue.record("a listed but missing patch must fail with Retry"); return
        }
        #expect(reason.contains("final/patch.diff"))
    }

    @Test func folderPatch404RequiresAnArtifactSpecificAnswerFromTheEngine() async {
        let host = "folder404.invalid"
        let path = "/v2/runs/run-1/artifacts/final/patch.diff"
        let model = model(host: nil)
        let remote = ExecutionLocationID.remote(UUID())
        model.remoteClients[remote] = Self.client(host)
        model.selectedExecutionLocation = remote
        var row = run("run-1")
        row.artifactPaths = ["final/work_product.yaml"]
        row.outcomeFacts = RunOutcomeFacts(lifecycle: "succeeded", noChanges: false,
            checks: "not_configured", review: "not_run", reason: nil)
        model.remoteTasks[remote] = [row]

        let cases: [(String, TurnChangesOutcome)] = [
            (#"{"code":"http_404","message":"no such artifact","retryable":false,"context":{}}"#, .noPatch),
            (#"{"error":"no such artifact"}"#, .noPatch),
            (#"{"code":"http_404","message":"no such run","retryable":false,"context":{}}"#,
             .failed(AppModel.changesRunNotFound)),
            (#"{"error":"no such run"}"#, .failed(AppModel.changesRunNotFound)),
            (#"{"code":"http_404","message":"not found","retryable":false,"context":{}}"#,
             .failed("final/patch.diff could not be read (HTTP 404). Check the engine connection and retry.")),
            ("upstream: no such artifact", .failed("final/patch.diff could not be read (HTTP 404). Check the engine connection and retry.")),
        ]
        for (body, expected) in cases {
            TurnChangesStubURLProtocol.reset(host)
            TurnChangesStubURLProtocol.route(host, path, status: 404, body: body)
            #expect(await model.loadTurnChanges("run-1", locationID: remote) == expected)
            #expect(TurnChangesStubURLProtocol.paths(host) == [path])
        }

        // The exact same artifact lookup answer must be a failure for a listed patch.
        row.artifactPaths.append("final/patch.diff")
        model.remoteTasks[remote] = [row]
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, path, status: 404, body: cases[0].0)
        #expect(await model.loadTurnChanges("run-1", locationID: remote)
            == .failed("final/patch.diff was listed but could not be found. Retry to load it."))
        #expect(TurnChangesStubURLProtocol.paths(host) == [path])
    }

    @Test func listOnlyRunDisappearingDuringDetailReadDoesNotLookLikeNoChanges() async {
        let host = "deleted-detail.invalid"
        let model = model(host: host)
        model.liveTasks = [run("run-1")]
        let path = "/v2/runs/run-1"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, path, status: 404,
            body: #"{"code":"http_404","message":"no such run","retryable":false,"context":{"storeId":"test-store"}}"#)
        #expect(await model.loadTurnChanges("run-1", locationID: .local) == .failed(AppModel.changesRunNotFound))
        #expect(TurnChangesStubURLProtocol.paths(host) == [path])
    }

    @Test func settledPreviewSurvivesHydrationButNotANewReadIdentity() {
        let client = UUID()
        func key(patch: Bool, revision: Int = 0, gateway: UUID?,
                 runId: String = "run-1", location: ExecutionLocationID = .local) -> TurnChangesLoadKey {
            TurnChangesLoadKey(identity: .init(locationID: location, runId: runId, revision: revision, client: gateway),
                              phase: patch ? .succeeded : nil, readiness: patch ? "ready" : nil,
                              patch: patch, noChanges: patch ? false : nil, historyNoChanges: false)
        }
        let cold = key(patch: false, gateway: client), hydrated = key(patch: true, gateway: client)
        let loaded = TurnChangesOutcome.loaded(TurnChangesPreview(files: AppModel.parseUnifiedDiff(Self.iconsA)))
        #expect(cold != hydrated)
        #expect(hydrated.retains(loaded, readWith: cold))
        #expect(hydrated.retains(.noChanges, readWith: cold))
        #expect(hydrated.retains(.notRenderable("too large"), readWith: cold))
        for outcome in [TurnChangesOutcome.pending, .noPatch, .failed("offline"), .cancelled] {
            #expect(!hydrated.retains(outcome, readWith: cold))
        }
        for replaced in [key(patch: true, revision: 1, gateway: client), key(patch: true, gateway: UUID()),
                         key(patch: true, gateway: nil), key(patch: true, gateway: client, runId: "run-2"),
                         key(patch: true, gateway: client, location: .remote(UUID()))] {
            #expect(!replaced.retains(loaded, readWith: cold))
        }
    }

    // MARK: one quote-aware grammar (mirrors packages/core/src/diff.ts)

    @Test func parserDecodesQuotedSpacedRenamedAndDeletedPaths() {
        let quoted = "diff --git \"a/\\303\\251.txt\" \"b/\\303\\251.txt\"\n--- \"a/\\303\\251.txt\"\n+++ \"b/\\303\\251.txt\"\n@@ -1 +1 @@\n-old\n+new\n"
        #expect(AppModel.parseUnifiedDiff(quoted).first?.path == "é.txt")
        let spaced = "diff --git a/my file.txt b/my file.txt\n--- a/my file.txt\n+++ b/my file.txt\n@@ -1 +1 @@\n-a\n+b\n"
        #expect(AppModel.parseUnifiedDiff(spaced).first?.path == "my file.txt")
        let rename = "diff --git \"a/old \\303\\251.txt\" \"b/new \\303\\251.txt\"\nsimilarity index 90%\nrename from \"old \\303\\251.txt\"\nrename to \"new \\303\\251.txt\"\n"
        #expect(AppModel.parseUnifiedDiff(rename).first?.path == "new é.txt")
        let deleted = "diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\n--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n"
        #expect(AppModel.parseUnifiedDiff(deleted).first?.path == "gone.txt")
    }

    @Test func parserReadsPlainGnuTriplesAndKeepsContentAsContent() {
        let plain = "diff -ruN /tmp/base/a.js /repo/a.js\n--- /tmp/base/a.js\t2026-07-08 10:00:00 +0300\n+++ /repo/a.js\t2026-07-08 10:05:00 +0300\n@@ -1,2 +1,2 @@\n const a = 1;\n-b\n+c\ndiff -ruN /tmp/base/d.js /repo/d.js\n--- /tmp/base/d.js\t2026-07-08 10:00:00 +0300\n+++ /repo/d.js\t2026-07-08 10:05:00 +0300\n@@ -1 +1,2 @@\n x\n+y\n"
        let files = AppModel.parseUnifiedDiff(plain)
        #expect(files.map(\.path) == ["/repo/a.js", "/repo/d.js"])
        #expect(files.reduce(0) { $0 + $1.added } == 2)
        // SQL-comment content that looks like a header stays content (one file).
        let sql = "diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1,3 +1,2 @@\n select 1;\n--- /var/lib note is REMOVED CONTENT\n+++ another content line\n"
        let sqlFiles = AppModel.parseUnifiedDiff(sql)
        #expect(sqlFiles.count == 1 && sqlFiles[0].path == "q.sql")
        #expect(sqlFiles[0].removed == 1 && sqlFiles[0].added == 1)
        // A forged mid-hunk plain triple (no tab witness) never opens a file.
        let forged = "--- /tmp/base/q.sql\t2026-07-08 10:00:00 +0300\n+++ /repo/q.sql\t2026-07-08 10:05:00 +0300\n@@ -1,4 +1,4 @@\n select 1;\n--- removed sql comment\n+++ added odd line\n@@ -9,1 +9,1 @@\n-a\n+b\n"
        #expect(AppModel.parseUnifiedDiff(forged).count == 1)
    }

    // MARK: typed wire absences (nested context is the real daemon shape)

    @Test func unrenderedPatchMessageReadsNestedContextAndLegacyTopLevel() {
        let nested = #"{"code":"patch_view_unavailable","message":"too large","retryable":false,"context":{"reason":"exceeds_view_limit","estimatedBytes":1441795100,"inventory":{"changedFiles":3}}}"#
        let message = ArtifactFetchError.unrenderedPatchMessage(body: nested)
        #expect(message?.contains("3 changed files") == true)
        #expect(message?.contains("too large") == true)
        let rendered = #"{"code":"patch_view_unavailable","context":{"reason":"render_failed","inventory":{"changedFiles":1}}}"#
        #expect(ArtifactFetchError.unrenderedPatchMessage(body: rendered)?.contains("could not be rendered") == true)
        // The recorded legacy top-level fixture still decodes (compatibility).
        let legacy = #"{"error":"too large","code":"patch_view_unavailable","reason":"exceeds_view_limit","inventory":{"changedFiles":3}}"#
        #expect(ArtifactFetchError.unrenderedPatchMessage(body: legacy)?.contains("3 changed files") == true)
        #expect(ArtifactFetchError.unrenderedPatchMessage(body: #"{"code":"http_413","bytes":9}"#) == nil)
    }

    @Test func generic413IsPermanentAbsenceWithoutHostPathOrRetry() async {
        let host = "cap-413.invalid"
        TurnChangesStubURLProtocol.reset(host)
        var row = run("run-1"); row.artifactPaths = ["final/patch.diff"]
        let model = model(host: host); model.liveTasks = [row]
        TurnChangesStubURLProtocol.route(host, "/v2/runs/run-1/artifacts/final/patch.diff", status: 413,
            body: #"{"error":"artifact is 9999999 bytes (limit 4194304); read it from disk at /Users/secret/run/final/patch.diff","bytes":9999999}"#)
        guard case .notRenderable(let message) = await model.loadTurnChanges("run-1", locationID: .local) else {
            Issue.record("a text-cap 413 must be a permanent notRenderable absence, not a retryable failure"); return
        }
        #expect(message.contains("final/patch.diff"))
        #expect(!message.contains("/Users/secret"))
    }

    @Test func nonDiffBodyIsNotRenderableNotRetryable() async {
        let host = "nondiff.invalid"
        TurnChangesStubURLProtocol.reset(host)
        var row = run("run-1"); row.artifactPaths = ["final/patch.diff"]
        let model = model(host: host); model.liveTasks = [row]
        TurnChangesStubURLProtocol.route(host, "/v2/runs/run-1/artifacts/final/patch.diff", body: "just plain text, not a diff")
        guard case .notRenderable(let message) = await model.loadTurnChanges("run-1", locationID: .local) else {
            Issue.record("a non-diff body is a permanent shape absence, not a retryable failure"); return
        }
        #expect(message.contains("not a renderable text diff"))
    }

    @Test func omissionNoteNamesFirstThreeAndPointsToTheFullList() {
        var patch = ""
        for i in 0..<5 { patch += "diff --git a/f\(i).txt b/f\(i).txt\n@@ -0,0 +1 @@\n+line \(i)\n" }
        let slice = TurnChangesPreview(files: AppModel.parseUnifiedDiff(patch), maxRows: 4)
        #expect(slice.omittedFiles == 4)
        #expect(slice.omittedPaths.count == 3)
        let note = slice.omissionNote ?? ""
        #expect(note.contains("4 more files"))
        #expect(note.contains("first 3"))
        #expect(note.contains("complete list"))
        #expect(note.contains("Open full changes"))
    }

    // MARK: full-read seam (useHydratedMetadata, owner = workspace RunDiffSection)

    @Test func fullReadTrustsHydratedTerminalRowWithoutSecondGet() async {
        let host = "hydrated.invalid"
        TurnChangesStubURLProtocol.reset(host)
        var row = run("run-1") // terminal, no patch artifact, belongs to the client
        let model = model(host: host)
        // The owner's addressed read of this terminal phase, on this client and thread open.
        row.addressedDetail = AddressedDetailStamp(connection: model.client!.connectionIdentity,
            threadGeneration: model.threadLoadGeneration, phase: .succeeded)
        model.liveTasks = [row]
        // true: the owner already hydrated this row's detail — no second GET.
        #expect(await model.readFullRunChanges("run-1", locationID: .local, useHydratedMetadata: true) == .noPatch)
        #expect(TurnChangesStubURLProtocol.paths(host).isEmpty)
        // false (default): the prior behaviour still reads the detail itself.
        TurnChangesStubURLProtocol.route(host, "/v2/runs/run-1",
            body: #"{"summary":{"runId":"run-1","state":"succeeded"},"artifacts":[]}"#)
        #expect(await model.readFullRunChanges("run-1", locationID: .local) == .noPatch)
        #expect(TurnChangesStubURLProtocol.paths(host) == ["/v2/runs/run-1"])
    }

    @Test func cancellationCommitsNothingAndIsNotOffline() async {
        let host = "slow.invalid"
        TurnChangesStubURLProtocol.reset(host)
        let model = model(host: host)
        var row = run("run-1"); row.artifactPaths = ["final/patch.diff"]
        model.liveTasks = [row]
        let load = Task { await model.loadTurnChanges("run-1", locationID: .local) }
        guard await Self.waitForRequest(host) else { load.cancel(); return }
        load.cancel()
        #expect(await load.value == .cancelled)
        #expect(model.liveTasks[0].diff.isEmpty)
        #expect(TurnChangesStubURLProtocol.paths(host) == ["/v2/runs/run-1/artifacts/final/patch.diff"])
    }

    @Test func cancelledRemoteDetailNeverReadsLegacyAnswerOrPatch() async {
        let host = "slow-remote.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, "/v2/runs/run-1", body: Self.detailJSON("run-1"))
        let model = model(host: nil)
        let remote = ExecutionLocationID.remote(UUID())
        model.remoteClients[remote] = Self.client(host)
        model.selectedExecutionLocation = remote
        model.remoteTasks[remote] = [run("run-1")]
        let load = Task { await model.loadTurnChanges("run-1", locationID: remote) }
        guard await Self.waitForRequest(host) else { load.cancel(); return }
        load.cancel()
        #expect(await load.value == .cancelled)
        #expect(model.remoteTasks[remote]?.first?.engineError == nil)
        #expect(TurnChangesStubURLProtocol.paths(host) == ["/v2/runs/run-1"])
    }

    @Test func replacedClientCannotPublishTheOldResponse() async {
        let host = "slow-old-gateway.invalid"
        let patch = "/v2/runs/run-1/artifacts/final/patch.diff"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, patch, body: Self.iconsA)
        let model = model(host: nil)
        let remote = ExecutionLocationID.remote(UUID())
        model.selectedExecutionLocation = remote
        model.remoteClients[remote] = Self.client(host)
        var row = run("run-1"); row.artifactPaths = ["final/patch.diff"]
        model.remoteTasks[remote] = [row]
        let load = Task { await model.readFullRunChanges("run-1", locationID: remote) }
        guard await Self.waitForRequest(host) else { load.cancel(); return }
        model.remoteClients[remote] = Self.client("new-gateway.invalid")
        TurnChangesStubURLProtocol.release(host)
        #expect(await load.value == .failed(AppModel.diffConnectionChanged))
        #expect(model.task("run-1", at: remote)?.diff.isEmpty == true)
    }

    @Test func aPreviouslyCachedFullPatchDoesNotCrossClientReplacement() async {
        let first = "patch-first-client.invalid", second = "patch-next-client.invalid"
        let patch = "/v2/runs/run-1/artifacts/final/patch.diff"
        TurnChangesStubURLProtocol.reset(first)
        TurnChangesStubURLProtocol.reset(second)
        TurnChangesStubURLProtocol.route(second, patch, body: Self.iconsB)
        let model = model(host: first)
        var row = run("run-1"); row.artifactPaths = ["final/patch.diff"]
        model.liveTasks = [row]
        guard case .loaded = await model.readFullRunChanges("run-1", locationID: .local) else {
            Issue.record("expected first client's cache"); return
        }
        model.adoptClientForReconnect(Self.client(second))
        guard case .loaded(let slice) = await model.loadTurnChanges("run-1", locationID: .local) else {
            Issue.record("expected a fresh read for the second client"); return
        }
        #expect(Self.addedLines(slice) == ["Sizes: 20/40/80"])
        #expect(TurnChangesStubURLProtocol.paths(first) == [patch])
        #expect(TurnChangesStubURLProtocol.paths(second) == [patch])
    }

    @Test func coldDetailCannotMistakeMissingMetadataForANoPatchReceipt() async {
        let host = "incomplete-detail.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, "/v2/runs/run-1",
            body: #"{"summary":{"runId":"run-1","state":"succeeded"}}"#)
        let model = model(host: host)
        model.liveTasks = [run("run-1")]
        guard case .failed = await model.readFullRunChanges("run-1", locationID: .local) else {
            Issue.record("an omitted artifact list is not an empty list"); return
        }
        #expect(TurnChangesStubURLProtocol.paths(host) == ["/v2/runs/run-1"])
    }

    @Test func explicitRevealOwnsOldAndLatestTurnsUntilUserCancelsIt() {
        let state = ConversationFeedState()
        state.mountedIDs = ["old", "last"]
        state.viewportHeight = 250
        let old = state.requestChangesReveal("old")
        #expect(state.isChangesRevealPending(old))
        state.changesLaidOut(old, frame: .zero, contentY: 0)
        #expect(state.isChangesRevealPending(old))
        state.changesLaidOut(old, frame: CGRect(x: 0, y: -180, width: 420, height: 24), contentY: 220)
        #expect(!state.isChangesRevealPending(old))
        #expect(state.viewport == .reading(anchor: "old"))
        #expect(state.navigationY == 220 - Theme.Spacing.md)
        state.viewport = .followingTail
        let last = state.requestChangesReveal("last")
        state.changesLaidOut(last, frame: CGRect(x: 0, y: 280, width: 420, height: 24), contentY: 680)
        #expect(state.viewport == .reading(anchor: "last"))
        #expect(state.navigationY == 680 - Theme.Spacing.md)
        let savedRevision = state.navigationRevision
        let cancelled = state.requestChangesReveal("old")
        state.cancelChangesReveal(cancelled)
        #expect(!state.isChangesRevealPending(cancelled))
        state.changesLaidOut(cancelled, frame: CGRect(x: 0, y: -180, width: 420, height: 24), contentY: 220)
        #expect(state.navigationRevision == savedRevision)
        state.viewport = .followingTail
        let alreadyVisible = state.requestChangesReveal("last")
        state.changesLaidOut(alreadyVisible, frame: CGRect(x: 0, y: 100, width: 420, height: 24), contentY: 500)
        #expect(!state.isChangesRevealPending(alreadyVisible))
        #expect(state.follows && state.navigationRevision == savedRevision)
    }

    @Test func fullChangesRequestIsExplicitEvenOnTheSameRun() {
        let model = model(host: nil)
        model.selectedThreadId = "thread"
        model.openRun("run-1")
        #expect(model.workspaceChangesRequest == nil)
        model.openFullRunChanges("run-1", locationID: .local)
        let first = model.workspaceChangesRequest
        #expect(first?.threadID == "thread" && first?.run.runId == "run-1")
        model.openFullRunChanges("run-1", locationID: .local)
        #expect(first?.id != model.workspaceChangesRequest?.id)
        model.openRun("run-1")
        #expect(model.workspaceChangesRequest == nil)
    }

    private static func waitForRequest(_ host: String) async -> Bool {
        for _ in 0..<100 {
            if !TurnChangesStubURLProtocol.paths(host).isEmpty { return true }
            try? await Task.sleep(for: .milliseconds(5))
        }
        Issue.record("No URLProtocol request was issued for \(host)")
        return false
    }

    // MARK: cold rows through the selected thread's real projection

    /// The ordinary cold local row: `refreshRuns` lists it without artifact
    /// metadata. Nothing else is read before the gesture; then exactly that
    /// run's detail and its patch.
    @Test func listOnlyLocalRowReadsDetailThenPatchOnlyOnTheGesture() async throws {
        let host = "cold-local.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, "/v2/runs",
            body: #"{"runs":[{"runId":"mock-run-0","state":"succeeded","mode":"agent"}]}"#)
        TurnChangesStubURLProtocol.route(host, "/v2/runs/mock-run-0", body: Self.detailJSON("mock-run-0"))
        TurnChangesStubURLProtocol.route(host, "/v2/runs/mock-run-0/artifacts/final/patch.diff", body: Self.iconsA)
        let source = try HistoryTestSource(count: 1)
        let model = model(host: host)
        model.selectedThreadId = source.detail.thread.id
        model.selectedHistory = try source.store(loaded: true)

        await model.refreshRuns()
        let listed = try #require(model.task("mock-run-0", at: .local))
        #expect(!listed.hasPatchArtifact && listed.diff.isEmpty)
        #expect(!model.hydratedRunDetails.contains("mock-run-0"))
        #expect(TurnChangesStubURLProtocol.paths(host) == ["/v2/runs"])

        guard case .loaded(let files) = await model.loadTurnChanges("mock-run-0", locationID: .local) else {
            Issue.record("the gesture should read the run's detail, then its patch"); return
        }
        #expect(TurnChangesStubURLProtocol.paths(host) == [
            "/v2/runs", "/v2/runs/mock-run-0", "/v2/runs/mock-run-0/artifacts/final/patch.diff"])
        #expect(Self.addedLines(files) == ["Sizes: 16/32"])
        #expect(model.task("mock-run-0", at: .local)?.diff.isEmpty == true)
    }

    /// The cold remote row: absent from the location's tasks until the gesture,
    /// admitted only because the selected thread's history lists it.
    @Test func coldRemoteRunReadsDetailThenPatchThroughTheSelectedThread() async throws {
        let host = "cold-remote.invalid"
        TurnChangesStubURLProtocol.reset(host)
        TurnChangesStubURLProtocol.route(host, "/v2/runs/mock-run-0", body: Self.detailJSON("mock-run-0"))
        TurnChangesStubURLProtocol.route(host, "/v2/runs/mock-run-0/artifacts/final/patch.diff", body: Self.iconsB)
        let source = try HistoryTestSource(count: 1)
        let model = model(host: nil)
        let remote = ExecutionLocationID.remote(UUID())
        model.remoteClients[remote] = Self.client(host)
        model.selectedExecutionLocation = remote
        model.selectedThreadId = source.detail.thread.id
        model.selectedHistory = try source.store(location: remote, loaded: true)
        #expect(model.task("mock-run-0", at: remote) == nil)
        #expect(model.selectedThreadAuthorizesColdRun("mock-run-0"))

        guard case .loaded(let files) = await model.loadTurnChanges("mock-run-0", locationID: remote) else {
            Issue.record("the gesture should read the cold run's detail, then its patch"); return
        }
        #expect(TurnChangesStubURLProtocol.paths(host) == [
            "/v2/runs/mock-run-0", "/v2/runs/mock-run-0/artifacts/final/patch.diff"])
        #expect(Self.addedLines(files) == ["Sizes: 20/40/80"])
        #expect(model.task("mock-run-0", at: remote) == nil)
        #expect(model.liveTasks.isEmpty)
    }

    @Test func offerIsLimitedToFinishedWritingRuns() {
        #expect(run("a").offersTurnChanges)
        #expect(!run("b", phase: .running).offersTurnChanges)
        #expect(!run("c", mode: .ask).offersTurnChanges)
        var plan = run("d", mode: .plan); plan.artifactPaths = ["final/patch.diff"]
        #expect(plan.offersTurnChanges)
    }
}

/// A deterministic stub: ordinary responses are synchronous; a slow fixture
/// stays held under the same lock as its request journal until release or Stop.
final class TurnChangesStubURLProtocol: URLProtocol {
    private struct Response {
        let url: URL
        let status: Int
        let body: String
    }

    nonisolated(unsafe) private static var recorded: [String: [String]] = [:]
    nonisolated(unsafe) private static var queries: [String: [String?]] = [:]
    nonisolated(unsafe) private static var routes: [String: [String: (status: Int, body: String)]] = [:]
    nonisolated(unsafe) private static var heldPaths: [String: String] = [:]
    nonisolated(unsafe) private static var held: [String: (TurnChangesStubURLProtocol, Response)] = [:]
    private static let lock = NSLock()

    static func route(_ host: String, _ path: String, status: Int = 200, body: String) {
        lock.withLock { routes[host, default: [:]][path] = (status, body) }
    }

    static func reset(_ host: String) {
        lock.withLock { recorded[host] = []; queries[host] = []; routes[host] = nil; heldPaths[host] = nil }
    }
    static func paths(_ host: String) -> [String] { lock.withLock { recorded[host] ?? [] } }
    static func requestQueries(_ host: String) -> [String?] { lock.withLock { queries[host] ?? [] } }
    static func hold(_ host: String, path: String) { lock.withLock { heldPaths[host] = path } }
    static func release(_ host: String) {
        let claimed = lock.withLock { held.removeValue(forKey: host) }
        if let (owner, response) = claimed { owner.emit(response) }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let host = url.host else { return }
        let path = url.path
        let immediate: Response? = Self.lock.withLock {
            let (status, body) = Self.routes[host]?[path] ?? Self.fallback(host, path: path)
            let response = Response(url: url, status: status, body: body)
            Self.recorded[host, default: []].append(path)
            Self.queries[host, default: []].append(url.query)
            if host.hasPrefix("slow") || Self.heldPaths[host] == path {
                Self.held[host] = (self, response)
                return nil
            }
            return response
        }
        if let immediate { emit(immediate) }
    }

    private static func fallback(_ host: String, path: String) -> (Int, String) {
        if host.hasPrefix("patch-"), path.hasSuffix("/artifacts/final/patch.diff") {
            return (200, TurnChangesPreviewTests.iconsA)
        }
        if host.hasPrefix("status-"), let status = Int(host.dropFirst(7).prefix(3)) {
            if status == 413 {
                return (413, #"{"error":"too large","code":"patch_view_unavailable","reason":"exceeds_view_limit","limitBytes":268435456,"estimatedBytes":1441795100,"inventory":{"exact":false,"changedFiles":3,"largest":[]}}"#)
            }
            return (status, #"{"error":"fixture"}"#)
        }
        return (500, #"{"error":"fixture"}"#)
    }

    private func emit(_ response: Response) {
        let contentType = response.body.hasPrefix("{") ? "application/json" : "text/plain"
        guard let http = HTTPURLResponse(url: response.url, statusCode: response.status, httpVersion: "HTTP/1.1",
                                         headerFields: ["Content-Type": contentType]) else { return }
        client?.urlProtocol(self, didReceive: http, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(response.body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {
        guard let host = request.url?.host else { return }
        Self.lock.withLock { if Self.held[host]?.0 === self { Self.held[host] = nil } }
    }
}
