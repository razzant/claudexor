import AppKit
import ClaudexorKit
import Foundation
import SwiftUI
import Testing
@testable import ClaudexorApp

extension HistoryGatewayTests {
@MainActor @Suite(.serialized)
struct HistoryWorkspaceRegressionTests {
    /// Exercise the real inspector content mounted while closed, even on a
    /// SwiftUI host that does not keep a native `.inspector` mounted offscreen.
    @Test(arguments: HistoryInteractionTests.locations)
    func mountedClosedWorkspaceDoesNotReadPatchesUntilTheScopedOpen(location: ExecutionLocationID) async throws {
        let integration = ThreadHistoryIntegrationTests()
        let source = try HistoryTestSource(count: 2)
        let other = try distinctHistorySource(thread: "another-thread", runPrefix: "other-run", count: 1)
        let (model, _) = integration.makeModel(location)
        let thread = source.detail.thread.id, otherThread = other.detail.thread.id
        let a = source.runs[0].id, b = source.runs[1].id, c = other.runs[0].id
        let aPatch = "/v2/runs/\(a)/artifacts/final/patch.diff"
        let bPatch = "/v2/runs/\(b)/artifacts/final/patch.diff"
        let aEnd = "LAST LINE A", bEnd = "LAST LINE B"
        var requests: [String] = []
        HistoryURLProtocol.handler = { request in
            let path = request.url!.path
            requests.append(path)
            switch path {
            case "/v2/runs":
                let rows = [a, b, c].map { #"{"runId":"\#($0)","state":"succeeded","mode":"agent"}"# }
                return (200, Data(#"{"runs":[\#(rows.joined(separator: ","))]}"#.utf8))
            case "/v2/threads/\(thread)/history": return (200, try JSONEncoder().encode(source.page(nil)))
            case "/v2/threads/\(otherThread)/history": return (200, try JSONEncoder().encode(other.page(nil)))
            case "/v2/threads/\(thread)": return (200, try JSONEncoder().encode(source.detail))
            case "/v2/threads/\(otherThread)": return (200, try JSONEncoder().encode(other.detail))
            case "/v2/runs/\(a)", "/v2/runs/\(b)", "/v2/runs/\(c)":
                // Match the incident: only detail carries the final patch path.
                let id = path.split(separator: "/").last!
                return (200, Data(#"{"summary":{"runId":"\#(id)","state":"succeeded","mode":"agent"},"primaryOutput":{"kind":"answer","path":"final/answer.md","text":"Ready","truncated":false},"artifacts":[{"path":"final/patch.diff","kind":"file","bytes":512}],"lastSeq":2}"#.utf8))
            case aPatch, bPatch:
                let end = path == aPatch ? aEnd : bEnd
                let tail = "\ndiff --git a/tail.txt b/tail.txt\n--- a/tail.txt\n+++ b/tail.txt\n@@ -1 +1 @@\n-old\n+\(end)\n"
                return (200, Data((TurnChangesPreviewTests.iconsA + "\n" + tail).utf8))
            default: return (404, Data())
            }
        }

        // Keep the test window offscreen; mount the production panel, not a
        // duplicate harness that sets the loader's eligibility flag itself.
        _ = NSApplication.shared
        let host = NSHostingView(rootView: ThreadWorkspacePanel().environment(model))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 460, height: 700),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        host.frame = window.frame
        defer { model.inspectorPresented = false; window.close(); HistoryURLProtocol.handler = nil }
        func settle() async throws {
            for _ in 0..<10 {
                host.layoutSubtreeIfNeeded()
                try await Task.sleep(for: .milliseconds(30))
            }
        }
        func lastLine(_ runId: String) -> String? {
            model.task(runId, at: location)?.diff.last?.hunks.last?.lines.last?.text
        }

        if location == .local { await model.refreshRuns() }
        await model.openThread(locationID: location, id: otherThread)
        try await settle()
        await model.openThread(locationID: location, id: thread)
        await model.refreshOpenThread(locationID: location, id: thread)
        try await settle()
        if location == .local { #expect(requests.contains("/v2/runs")) }
        #expect(requests.contains("/v2/threads/\(otherThread)/history"))
        #expect(requests.filter { $0 == "/v2/threads/\(thread)/history" }.count >= 2)
        #expect(!requests.contains { $0.hasPrefix("/v2/runs/") })
        #expect(!requests.contains("/v2/threads/\(thread)") && !requests.contains("/v2/threads/\(otherThread)"))
        #expect(model.selectedThreadDetail == nil)

        model.openFullRunChanges(b, locationID: location)
        try await integration.until { lastLine(b) == bEnd }
        try await settle()
        #expect(model.route == .task(b))
        #expect(requests.contains("/v2/threads/\(thread)"))
        #expect(requests.filter { $0 == bPatch }.count == 1 && !requests.contains(aPatch))
        #expect(requests.filter { $0 == "/v2/runs/\(b)" }.count == 1)
        #expect(lastLine(a) == nil)

        // Clearing the receipt filter or choosing another thread with the
        // inspector still open must not convert the selected tab into a read.
        let beforeSwitch = requests.count
        model.route = .threads
        try await settle()
        await model.openThread(locationID: location, id: otherThread)
        try await settle()
        await model.openThread(locationID: location, id: thread)
        #expect(!requests.dropFirst(beforeSwitch).contains { $0.hasPrefix("/v2/runs/") })
        // Opening a receipt is the explicit action: one reference-only detail
        // read of that run, never a patch body or the tab's other runs.
        let beforeOpen = requests.count
        model.openRun(a)
        try await integration.until {
            host.layoutSubtreeIfNeeded()
            return requests.dropFirst(beforeOpen).contains("/v2/runs/\(a)")
        }
        try await settle()
        let afterOpen = requests.dropFirst(beforeOpen)
        #expect(afterOpen.filter { $0.hasPrefix("/v2/runs/") } == ["/v2/runs/\(a)"])
        #expect(!afterOpen.contains { $0.hasSuffix("/final/patch.diff") })
        // A→B→A on the same client cleared b's hydration: reopening b is a new
        // proof, read again rather than taken from the earlier success.
        let beforeReturn = requests.count
        model.openRun(b)
        try await integration.until {
            host.layoutSubtreeIfNeeded()
            return requests.dropFirst(beforeReturn).contains("/v2/runs/\(b)")
        }
        try await settle()
        #expect(requests.dropFirst(beforeReturn).filter { $0 == "/v2/runs/\(b)" }.count == 1)
        #expect(!requests.dropFirst(beforeReturn).contains { $0.hasSuffix("/final/patch.diff") })
        #expect(model.task(b, at: location)?.answerText == "Ready")
        model.openRun(a)
        try await settle()

        model.inspectorPresented = false
        let closedAt = requests.count
        await model.openThread(locationID: location, id: otherThread)
        await model.openThread(locationID: location, id: thread)
        await model.refreshOpenThread(locationID: location, id: thread)
        try await settle()
        let whileClosed = requests.dropFirst(closedAt)
        #expect(!whileClosed.contains { $0.hasPrefix("/v2/runs/") })
        #expect(!whileClosed.contains("/v2/threads/\(thread)") && !whileClosed.contains("/v2/threads/\(otherThread)"))
        #expect(model.selectedThreadDetail == nil && model.workspaceHistoryError == nil)

        model.openFullRunChanges(a, locationID: location)
        try await integration.until { lastLine(a) == aEnd }
        #expect(model.route == .task(a) && requests.contains(aPatch))
    }

    @Test func coldRemoteFailedReceiptOpensScopedEvidenceWithoutAnExplicitTabClick() async throws {
        let integration = ThreadHistoryIntegrationTests()
        let location = ExecutionLocationID.remote(UUID())
        let (model, _) = integration.makeModel(location)
        let source = try HistoryTestSource(count: 2)
        let failed = source.runs[0].id
        let other = source.runs[1].id
        source.runs[0].phase = .failed
        source.runs[0].answerText = nil
        model.selectedThreadId = source.detail.thread.id
        model.selectedHistory = try source.store(location: location, loaded: true)
        let detailPath = "/v2/runs/\(failed)"
        let listing = detailPath + "/artifacts"
        var requests: [(path: String, query: String?)] = []
        HistoryURLProtocol.handler = { request in
            let path = request.url!.path
            requests.append((path, request.url?.query))
            switch path {
            case "/v2/threads/\(source.detail.thread.id)":
                return (200, try JSONEncoder().encode(source.detail))
            case detailPath:
                return (200, Data(#"{"summary":{"runId":"\#(failed)","state":"failed","mode":"agent","outputReadyState":"diagnostic"},"primaryOutput":{"kind":"diagnostic","path":"final/failure.yaml","text":"Confirmed scoped failure"},"artifacts":[],"lastSeq":2}"#.utf8))
            case listing:
                return (200, Data(#"{"artifacts":[]}"#.utf8))
            default:
                return (404, Data())
            }
        }
        _ = NSApplication.shared
        let host = NSHostingView(rootView: ThreadWorkspacePanel().environment(model))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 490, height: 700),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        host.frame = window.frame
        defer { model.inspectorPresented = false; window.close(); HistoryURLProtocol.handler = nil }

        #expect(model.task(failed, at: location) == nil)
        #expect(WorkspaceTabPolicy.defaultTab(model.workspaceTabInputs(for: failed)) == .evidence)
        model.openRun(failed)
        try await integration.until {
            host.layoutSubtreeIfNeeded()
            return requests.contains { $0.path == listing }
        }
        #expect(model.task(failed, at: location)?.diagnosticText?.contains("Confirmed scoped failure") == true)
        #expect(requests.filter { $0.path == detailPath }.count == 1)
        #expect(requests.first { $0.path == detailPath }?.query == "includeEarlierAssistantOutput=true&patchReferenceOnly=true")
        #expect(!requests.contains { $0.path.hasPrefix("/v2/runs/\(other)") })
        #expect(!requests.contains { $0.path.hasSuffix("/final/patch.diff") })
    }

    /// #787 through the production route: a cold old Cursor Ask opened from
    /// its receipt restores both the early and the final answer with ONE
    /// detail read that asks for earlier text and a patch reference only. The
    /// default Changes tab, the strip and Evidence never race it or read a body.
    @Test(arguments: HistoryInteractionTests.locations)
    func coldCursorAskOpenedFromItsReceiptRestoresBothAnswersWithOneRead(location: ExecutionLocationID) async throws {
        let integration = ThreadHistoryIntegrationTests()
        let (model, _) = integration.makeModel(location)
        let source = try HistoryTestSource(count: 2)
        let ask = source.runs[0].id, other = source.runs[1].id
        model.selectedThreadId = source.detail.thread.id
        model.selectedHistory = try source.store(location: location, loaded: true)
        let detailPath = "/v2/runs/\(ask)"
        var requests: [(path: String, query: String?)] = []
        HistoryURLProtocol.handler = { request in
            let path = request.url!.path
            requests.append((path, request.url?.query))
            switch path {
            case "/v2/threads/\(source.detail.thread.id)":
                return (200, try JSONEncoder().encode(source.detail))
            case detailPath:
                return (200, Data(###"{"summary":{"runId":"\###(ask)","state":"succeeded","mode":"ask","outputReadyState":"ready"},"primaryOutput":{"kind":"answer","path":"final/answer.md","text":"Final swatch answer.","truncated":false,"earlierAssistantOutput":{"path":"final/earlier-assistant-output.md","text":"Initial swatch report.","bytes":22,"truncated":false}},"artifacts":[{"path":"final/answer.md","kind":"file","bytes":20}],"lastSeq":4}"###.utf8))
            default:
                return (404, Data())
            }
        }
        _ = NSApplication.shared
        let host = NSHostingView(rootView: ThreadWorkspacePanel().environment(model))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 490, height: 700),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        host.frame = window.frame
        defer { model.inspectorPresented = false; window.close(); HistoryURLProtocol.handler = nil }

        #expect(model.task(ask, at: location) == nil)
        model.openRun(ask)
        try await integration.until {
            host.layoutSubtreeIfNeeded()
            return model.task(ask, at: location)?.earlierAnswerText != nil
        }
        for _ in 0..<10 {
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(30))
        }
        let row = try #require(model.task(ask, at: location))
        #expect(row.earlierAnswerText == "Initial swatch report.")
        #expect(row.answerText?.contains("Final swatch answer.") == true)
        let detailReads = requests.filter { $0.path == detailPath }
        #expect(detailReads.count == 1)
        let flags = Set((detailReads.first?.query ?? "").split(separator: "&").map(String.init))
        #expect(flags == ["includeEarlierAssistantOutput=true", "patchReferenceOnly=true"])
        #expect(!requests.contains { $0.path.hasPrefix("/v2/runs/\(other)") })
        // No body: neither the patch, its listing nor a legacy answer file.
        #expect(!requests.contains { $0.path.hasPrefix("\(detailPath)/artifacts") })
    }

    @Test func addressedWorkspaceFailureRetriesEvenAfterPlainHydration() async throws {
        let (model, _) = ThreadHistoryIntegrationTests().makeModel(.local)
        let source = try HistoryTestSource(count: 2)
        let ask = source.runs[0].id
        model.selectedThreadId = source.detail.thread.id
        model.selectedHistory = try source.store(location: .local, loaded: true)
        model.liveTasks = [source.runs[0]]
        let reads = WorkspaceRunDetailReads()
        let detailPath = "/v2/runs/\(ask)"
        let plainFlags: Set<String> = ["patchReferenceOnly=true"]
        let addressedFlags = plainFlags.union(["includeEarlierAssistantOutput=true"])
        var detailRequests: [Set<String>] = []
        var otherRequests: [String] = []
        HistoryURLProtocol.handler = { request in
            let path = request.url!.path
            guard path == detailPath else {
                otherRequests.append(path)
                return (404, Data())
            }
            let flags = Set((request.url?.query ?? "").split(separator: "&").map(String.init))
            detailRequests.append(flags)
            switch detailRequests.count {
            case 1:
                return (200, Data(#"{"summary":{"runId":"\#(ask)","state":"succeeded","mode":"ask","outputReadyState":"ready"},"primaryOutput":{"kind":"answer","path":"final/answer.md","text":"Plain answer."},"lastSeq":3}"#.utf8))
            case 2:
                return (500, Data())
            case 3:
                return (200, Data(#"{"summary":{"runId":"\#(ask)","state":"succeeded","mode":"ask","outputReadyState":"ready"},"primaryOutput":{"kind":"answer","path":"final/answer.md","text":"Final swatch answer.","earlierAssistantOutput":{"path":"final/earlier-assistant-output.md","text":"Initial swatch report.","bytes":22,"truncated":false}},"artifacts":[{"path":"final/patch.diff","kind":"file","bytes":512}],"lastSeq":4}"#.utf8))
            default:
                return (500, Data())
            }
        }
        defer { HistoryURLProtocol.handler = nil }

        await model.ensureRunDetail(ask)
        try #require(model.hydratedRunDetails.contains(ask))
        #expect(model.task(ask, at: .local)?.answerText == "Plain answer.")
        try #require(detailRequests == [plainFlags])

        model.openRun(ask)
        // ThreadWorkspacePanel branches on this same owner's result: false
        // shows Retry, true shows the details. Exercise the retry without an
        // offscreen SwiftUI accessibility action (not exposed reliably there).
        let first = await reads.ensure(ask, locationID: .local, in: model)
        try #require(!first)
        #expect(model.hydratedRunDetails.contains(ask))
        #expect(model.addressedRunDetails[ask] == false)
        #expect(!reads.holds(ask, locationID: .local, in: model))
        // Every surface (strip, Evidence, Changes) renders this one failure.
        #expect(reads.phase(ask, locationID: .local, in: model) == .failed)
        #expect(model.task(ask, at: .local)?.earlierAnswerText == nil)
        try #require(detailRequests == [plainFlags, addressedFlags])

        let retried = await reads.ensure(ask, locationID: .local, in: model)
        try #require(retried)
        #expect(reads.holds(ask, locationID: .local, in: model))
        #expect(reads.phase(ask, locationID: .local, in: model) == .loaded)
        let row = try #require(model.task(ask, at: .local))
        #expect(row.id == ask)
        #expect(row.earlierAnswerText == "Initial swatch report.")
        #expect(row.answerText == "Final swatch answer.")
        #expect(detailRequests == [plainFlags, addressedFlags, addressedFlags])
        #expect(otherRequests.isEmpty) // Neither patch bytes, artifact listing nor another run.
    }

    /// Two separate mounts, not a thread switch or click: the whole-thread
    /// view of a one-run thread renders a collapsed disclosure and reads
    /// nothing; the receipt-scoped view of the same cold run restores it with
    /// one detail read and no patch read.
    @Test(arguments: HistoryInteractionTests.locations)
    func evidenceExpandsOnlyForAnOpenedRun(location: ExecutionLocationID) async throws {
        let integration = ThreadHistoryIntegrationTests()
        let (model, _) = integration.makeModel(location)
        let source = try HistoryTestSource(count: 1)
        let run = source.runs[0].id
        model.selectedThreadId = source.detail.thread.id
        model.selectedHistory = try source.store(location: location, loaded: true)
        let detailPath = "/v2/runs/\(run)"
        var requests: [String] = []
        HistoryURLProtocol.handler = { request in
            let path = request.url!.path
            requests.append(path)
            switch path {
            case detailPath:
                return (200, Data(#"{"summary":{"runId":"\#(run)","state":"succeeded","mode":"agent"},"primaryOutput":{"kind":"answer","path":"final/answer.md","text":"Ready","truncated":false},"artifacts":[{"path":"final/patch.diff","kind":"file","bytes":512}],"lastSeq":2}"#.utf8))
            case detailPath + "/artifacts":
                return (200, Data(#"{"artifacts":[]}"#.utf8))
            default:
                return (404, Data())
            }
        }
        _ = NSApplication.shared
        func mount(_ scoped: Bool) -> (NSWindow, NSHostingView<AnyView>) {
            let host = NSHostingView(rootView: AnyView(WorkspaceEvidenceView(
                locationID: location, runIds: [run], scopedRun: scoped).environment(model)))
            host.sizingOptions = []
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 490, height: 500),
                styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            host.frame = window.frame
            return (window, host)
        }
        defer { HistoryURLProtocol.handler = nil }

        let (wholeWindow, whole) = mount(false)
        for _ in 0..<10 {
            whole.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(30))
        }
        wholeWindow.close()
        #expect(!requests.contains { $0.hasPrefix("/v2/runs/") })

        let (scopedWindow, scoped) = mount(true)
        defer { scopedWindow.close() }
        try await integration.until {
            scoped.layoutSubtreeIfNeeded()
            return model.task(run, at: location) != nil
        }
        #expect(requests.filter { $0 == detailPath }.count == 1)
        #expect(!requests.contains { $0.hasSuffix("/final/patch.diff") })
    }

    // The pending branch's Retry inherits this style; the initial spinner has
    // no button. This witnesses the SwiftUI branch without offscreen AX.
    private struct PendingRetryProbe: ButtonStyle {
        let appeared: () -> Void
        func makeBody(configuration: Configuration) -> some View {
            configuration.label.onAppear(perform: appeared)
        }
    }

    /// Keep the real section mounted across completion and one failed detail
    /// read. Verify the explicit read separately from the native Retry gesture.
    @Test func mountedPendingChangesDoesNotSpendTheTerminalRetry() async throws {
        let integration = ThreadHistoryIntegrationTests()
        let source = try HistoryTestSource(count: 1)
        let (model, _) = integration.makeModel(.local)
        source.runs[0].phase = .running
        let run = source.runs[0].id, thread = source.detail.thread.id
        model.liveTasks = source.runs
        model.selectedThreadId = thread
        model.selectedHistory = try source.store(loaded: true)
        model.route = .task(run)
        model.inspectorPresented = true
        try #require(model.workspaceRunIDs.contains(run))
        let detailPath = "/v2/runs/\(run)", patchPath = detailPath + "/artifacts/final/patch.diff"
        let detailGET = "GET \(detailPath)?includeEarlierAssistantOutput=true&patchReferenceOnly=true"
        let patchGET = "GET \(patchPath)"
        var requests: [String] = []
        var milestone: CheckedContinuation<Void, Never>?
        var terminalReads = 0
        var explicitRetry = false
        HistoryURLProtocol.handler = { request in
            let query = (request.url?.query).map { "?\($0)" } ?? ""
            requests.append("\(request.httpMethod ?? "?") \(request.url?.path ?? "?")\(query)")
            switch request.url?.path {
            case detailPath:
                if model.task(run, at: .local)?.phase == .running {
                    return (200, Data(#"{"summary":{"runId":"\#(run)","state":"running","mode":"agent"},"primaryOutput":{"kind":"answer","path":"final/answer.md","text":"Working…"},"artifacts":[],"lastSeq":4}"#.utf8))
                }
                terminalReads += 1
                if terminalReads == 1 {
                    await withCheckedContinuation { milestone = $0 }
                }
                // An accidental second GET must not consume the fixture's
                // successful reply or make a failed state vanish before we see it.
                guard explicitRetry else {
                    return (500, Data(#"{"error":"temporary"}"#.utf8))
                }
                return (200, Data(#"{"summary":{"runId":"\#(run)","state":"succeeded","mode":"agent"},"primaryOutput":{"kind":"answer","path":"final/answer.md","text":"Ready","truncated":false},"artifacts":[{"path":"final/patch.diff","kind":"file","bytes":512}],"lastSeq":6}"#.utf8))
            case patchPath:
                guard explicitRetry else { return (500, Data()) }
                return (200, Data(TurnChangesPreviewTests.iconsA.utf8))
            default:
                return (404, Data())
            }
        }
        _ = NSApplication.shared
        let scope = WorkspaceChangesScope(locationID: .local, threadID: thread, runID: run)
        let reads = WorkspaceRunDetailReads()
        var pendingAppeared = false
        let host = NSHostingView(rootView: RunDiffSection(scope: scope, runId: run)
            .environment(model).environment(\.workspaceRunDetailReads, reads)
            .buttonStyle(PendingRetryProbe { pendingAppeared = true }))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 490, height: 500),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        host.frame = window.frame
        defer {
            milestone?.resume()
            window.close()
            HistoryURLProtocol.handler = nil
        }

        func waitForChanges(_ stage: String, sourceLocation: SourceLocation = #_sourceLocation,
            until predicate: () -> Bool) async throws {
            do {
                try await integration.until {
                    host.layoutSubtreeIfNeeded()
                    host.displayIfNeeded()
                    return predicate()
                }
            } catch let error as URLError where error.code == .timedOut {
                let phase = model.task(run, at: .local)?.phase.rawValue ?? "missing"
                let read = reads.phase(run, locationID: .local, in: model)
                try #require(predicate(),
                    "\(stage): phase=\(phase), read=\(read), pending appeared=\(pendingAppeared), requests=\(requests)",
                    sourceLocation: sourceLocation)
            }
        }

        try await waitForChanges("running detail and mounted pending branch") {
            pendingAppeared && reads.holds(run, locationID: .local, in: model)
                && model.runDetailLoads[run] == nil
        }
        try #require(requests == [detailGET])
        model.apply(BusEnvelope(seq: 5, kind: "run", event: .object([
            "type": .string("run.completed"), "payload": .object(["lifecycle": .string("succeeded")]),
        ])), to: run)
        try await waitForChanges("terminal observer joined the held 500") {
            milestone != nil && model.task(run, at: .local)?.phase == .succeeded
                && reads.phase(run, locationID: .local, in: model) == .loading
        }
        try #require(requests == [detailGET, detailGET])
        milestone?.resume(); milestone = nil
        try await waitForChanges("terminal 500 settled before explicit retry") {
            reads.phase(run, locationID: .local, in: model) == .failed && model.runDetailLoads[run] == nil
        }
        try #require(model.currentAddressedRunDetail(run, at: .local)?.failed == true)
        try #require(requests == [detailGET, detailGET])
        // End the mount before enabling the successful fixture response, so a
        // background read cannot stand in for the explicit action below.
        window.contentView = nil
        explicitRetry = true
        let retried = await reads.ensure(run, locationID: .local, in: model)
        try #require(retried, "explicit addressed retry: \(requests)")
        try #require(requests == [detailGET, detailGET, detailGET])
        let result = await model.readFullRunChanges(run, locationID: .local, useHydratedMetadata: true)
        guard case .loaded(let files) = result else {
            Issue.record("explicit full Changes read: \(result), requests=\(requests)")
            return
        }
        #expect(files.map(\.path) == ["icons/README.md"])
        #expect(files.first?.hunks.first?.lines.map(\.text).contains("Sizes: 16/32") == true)
        #expect(model.task(run, at: .local)?.diff == files)
        #expect(requests == [detailGET, detailGET, detailGET, patchGET])
    }

    /// Keep the same Evidence mount open while simulating an evicted row.
    /// Require a fresh addressed detail GET, not just any replacement row.
    @Test(arguments: HistoryInteractionTests.locations)
    func openEvidenceRereadsAfterItsRowIsEvictedNeverSpinning(location: ExecutionLocationID) async throws {
        try await exerciseMountedEvidenceEviction(location: location, firstReadFails: false)
    }

    @Test(arguments: HistoryInteractionTests.locations)
    func openEvidenceDropsColdFailureAfterDelegateRestorationAndEviction(location: ExecutionLocationID) async throws {
        try await exerciseMountedEvidenceEviction(location: location, firstReadFails: true)
    }

    private func exerciseMountedEvidenceEviction(location: ExecutionLocationID, firstReadFails: Bool) async throws {
        let integration = ThreadHistoryIntegrationTests()
        let (model, _) = integration.makeModel(location)
        let source = try HistoryTestSource(count: 1)
        let run = source.runs[0].id
        let childID = "cold-evidence-delegate"
        if firstReadFails {
            source.transform = { json in
                var rows = json["turns"] as! [[String: Any]]
                var run = rows[0]["run"] as! [String: Any]
                run["delegatedChildRunIds"] = [childID]
                rows[0]["run"] = run
                json["turns"] = rows
            }
        }
        model.selectedThreadId = source.detail.thread.id
        let history = try source.store(location: location, loaded: true)
        model.selectedHistory = history
        try #require(model.selectedExecutionLocation == location && model.selectedThreadAuthorizesColdRun(run))
        try #require(model.task(run, at: location) == nil)
        let detailPath = "/v2/runs/\(run)"
        let listingPath = detailPath + "/artifacts"
        var requests: [URLRequest] = []
        var delegateRestoreStarted = false
        /// The very reader the mounted section uses when no panel supplies one;
        /// the diagnostic below reports its phase, not a private copy's.
        let reads = WorkspaceRunDetailReads()
        func detailRequests() -> [URLRequest] { requests.filter { $0.url?.path == detailPath } }
        HistoryURLProtocol.handler = { request in
            requests.append(request)
            switch request.url?.path {
            case detailPath:
                let read = detailRequests().count
                if firstReadFails && !delegateRestoreStarted {
                    return (500, Data(#"{"error":"temporary cold read failure"}"#.utf8))
                }
                let children = firstReadFails && read == 2
                    ? #", "children":[{"runId":"\#(childID)","state":"succeeded","mode":"ask","parentRunId":"\#(run)","delegatedFromRunId":"\#(run)"}]"#
                    : ""
                return (200, Data(#"{"summary":{"runId":"\#(run)","state":"succeeded","mode":"agent"},"primaryOutput":{"kind":"answer","path":"final/answer.md","text":"Evidence read \#(read)","truncated":false},"artifacts":[{"path":"final/patch.diff","kind":"file","bytes":512}],"lastSeq":\#(read)\#(children)}"#.utf8))
            case listingPath:
                return (200, Data(#"{"artifacts":[{"path":"final/patch.diff","kind":"file","bytes":512}]}"#.utf8))
            default:
                return (404, Data())
            }
        }
        _ = NSApplication.shared
        let host = NSHostingView(rootView: AnyView(WorkspaceEvidenceView(
            locationID: location, runIds: [run], scopedRun: true)
            .environment(model)
            .environment(\.workspaceRunDetailReads, reads)))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 490, height: 500),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        host.frame = window.frame
        defer { window.close(); HistoryURLProtocol.handler = nil }

        func waitForEvidence(_ stage: String, sourceLocation: SourceLocation = #_sourceLocation,
            until predicate: () -> Bool) async throws {
            do {
                try await integration.until {
                    host.layoutSubtreeIfNeeded()
                    host.displayIfNeeded()
                    return predicate()
                }
            } catch let error as URLError where error.code == .timedOut {
                let row = model.task(run, at: location)
                let proof = model.holdsAddressedRunDetail(run, at: location)
                let trace = requests.map { "\($0.httpMethod ?? "?") \($0.url?.path ?? "?")?\($0.url?.query ?? "")" }
                let read = reads.phase(run, locationID: location, in: model)
                try #require(predicate(),
                    "\(stage): row=\(row != nil), proof=\(proof), read=\(read), answer=\(row?.answerText ?? "none"), requests=\(trace)",
                    sourceLocation: sourceLocation)
            }
        }

        try await waitForEvidence("initial detail GET") { !detailRequests().isEmpty }
        let nextRead = firstReadFails ? 3 : 2
        var failedKey: String?
        if firstReadFails {
            try await waitForEvidence("stationary cold 500") {
                model.task(run, at: location) == nil && reads.phase(run, locationID: location, in: model) == .failed
            }
            failedKey = reads.mountKey(run, locationID: location, in: model)
            // Negative control: a second automatic request in the same absence
            // must stop at the recorded failure, with no HTTP request.
            try #require(!(await reads.ensure(run, locationID: location, in: model, retryAfterFailure: false)))
            try #require(detailRequests().count == 1 && model.task(run, at: location) == nil)
            delegateRestoreStarted = true
            await model.loadHistoryDelegates(history)
            try #require(model.task(childID, at: location)?.delegatedFromRunId == run)
            try #require(model.task(run, at: location)?.answerText == "Evidence read 2")
            try #require(detailRequests().count == 2)
            // Evict below without waiting for a view update: the projection
            // already knew the row returned, whether SwiftUI drew it or not.
        } else {
            // The gallery's own listing marks that the populated branch ran.
            try await waitForEvidence("initial addressed detail and mounted gallery") {
                model.holdsAddressedRunDetail(run, at: location)
                    && model.task(run, at: location)?.answerText == "Evidence read 1"
                    && requests.contains { $0.url?.path == listingPath }
            }
            try #require(detailRequests().count == 1)
        }
        // Inject row loss directly; the ordinary list refresh preserves this
        // selected family. The history receipt still authorizes a cold read.
        if location == .local { model.liveTasks = [] } else { model.remoteTasks[location] = [] }
        try #require(model.task(run, at: location) == nil && !model.holdsAddressedRunDetail(run, at: location))
        try #require(model.selectedThreadAuthorizesColdRun(run))
        if let failedKey {
            #expect(reads.mountKey(run, locationID: location, in: model) != failedKey,
                    "The automatic mount must invalidate even if it coalesces the occupied state.")
        }
        // Only the still-mounted Evidence can start this read. No new click,
        // fixture-side ensure, or remount between the restore and this proof.
        try await waitForEvidence("detail GET after eviction") { detailRequests().count >= nextRead }
        try await waitForEvidence("restored addressed detail after eviction") {
            model.holdsAddressedRunDetail(run, at: location)
                && model.task(run, at: location)?.answerText == "Evidence read \(nextRead)"
        }
        let addressed = detailRequests()
        #expect(addressed.count == nextRead)
        #expect(addressed.allSatisfy {
            $0.httpMethod == "GET" && $0.url?.query == "includeEarlierAssistantOutput=true&patchReferenceOnly=true"
        })
        #expect(requests.allSatisfy { $0.url?.path == detailPath || $0.url?.path == listingPath })
    }

    /// The request owner on its own, with no SwiftUI mount and no direct Retry:
    /// evicting the row and asking the shared reader again through the same
    /// automatic path as `RunEvidenceSection.loadDetail` (retryAfterFailure is
    /// false there) must issue one fresh addressed GET.
    ///
    /// What it proves: after the row is gone, `WorkspaceRunDetailReads.ensure`
    /// is not stuck in `.failed` and the owner re-reads the addressed detail
    /// once, from a cold state, without any view participating.
    /// What it does not prove: that the mounted scene restarts its `.task(id:)`,
    /// nor why the earlier mounted run issued no second GET. A pass here points
    /// the gap at the observer transition; it is not evidence that the earlier
    /// failure was only a test bug.
    @Test(arguments: HistoryInteractionTests.locations)
    func evictedRowOwnerRereadsWithoutAMount(location: ExecutionLocationID) async throws {
        let integration = ThreadHistoryIntegrationTests()
        let (model, _) = integration.makeModel(location)
        let source = try HistoryTestSource(count: 1)
        let run = source.runs[0].id
        model.selectedThreadId = source.detail.thread.id
        model.selectedHistory = try source.store(location: location, loaded: true)
        try #require(model.selectedExecutionLocation == location && model.selectedThreadAuthorizesColdRun(run))
        try #require(model.task(run, at: location) == nil)
        let detailPath = "/v2/runs/\(run)"
        var requests: [URLRequest] = []
        func detailRequests() -> [URLRequest] { requests.filter { $0.url?.path == detailPath } }
        HistoryURLProtocol.handler = { request in
            requests.append(request)
            guard request.url?.path == detailPath else { return (404, Data()) }
            let read = detailRequests().count
            return (200, Data(#"{"summary":{"runId":"\#(run)","state":"succeeded","mode":"agent"},"primaryOutput":{"kind":"answer","path":"final/answer.md","text":"Evidence read \#(read)","truncated":false},"artifacts":[],"lastSeq":\#(read)}"#.utf8))
        }
        defer { HistoryURLProtocol.handler = nil }
        let reads = WorkspaceRunDetailReads()
        try #require(await reads.ensure(run, locationID: location, in: model, retryAfterFailure: false),
            "first cold read: reads=\(detailRequests().count), phase=\(reads.phase(run, locationID: location, in: model))")
        try #require(detailRequests().count == 1)
        // Inject row loss directly; the ordinary list refresh preserves this
        // selected family. The history receipt still authorizes a cold read.
        if location == .local { model.liveTasks = [] } else { model.remoteTasks[location] = [] }
        try #require(model.task(run, at: location) == nil && !model.holdsAddressedRunDetail(run, at: location))
        try #require(model.selectedThreadAuthorizesColdRun(run))
        try #require(reads.phase(run, locationID: location, in: model) != .failed,
            "eviction left the owner failed; the automatic path would not read again")
        try #require(await reads.ensure(run, locationID: location, in: model, retryAfterFailure: false),
            "owner reread: reads=\(detailRequests().count), phase=\(reads.phase(run, locationID: location, in: model))")
        #expect(detailRequests().count == 2)
        #expect(detailRequests().allSatisfy {
            $0.httpMethod == "GET" && $0.url?.query == "includeEarlierAssistantOutput=true&patchReferenceOnly=true"
        })
        #expect(model.task(run, at: location)?.answerText == "Evidence read 2")
    }

    @Test(arguments: HistoryInteractionTests.locations)
    func projectedDelegateChildrenRestoreInlineWithOneParentRead(location: ExecutionLocationID) async throws {
        defer { HistoryURLProtocol.handler = nil }
        let source = try HistoryTestSource(count: 3)
        source.transform = { json in
            var rows = json["turns"] as! [[String: Any]]
            var run = rows[0]["run"] as! [String: Any]
            run["delegatedChildRunIds"] = ["child"]
            rows[0]["run"] = run
            json["turns"] = rows
        }
        let (model, _) = ThreadHistoryIntegrationTests().makeModel(location)
        model.selectedThreadId = source.detail.thread.id
        let history = model.makeHistoryStore(locationID: location, id: source.detail.thread.id)
        model.selectedHistory = history
        var parentReads = 0
        HistoryURLProtocol.handler = { request in
            if request.url?.path.hasSuffix("/history") == true {
                return (200, try JSONEncoder().encode(source.page(nil)))
            }
            #expect(request.url?.path == "/v2/runs/mock-run-0")
            parentReads += 1
            return (200, Data(#"{"summary":{"runId":"mock-run-0","state":"succeeded","mode":"agent","outputReadyState":"ready"},"primaryOutput":{"kind":"answer","path":"final/answer.md","text":"recorded parent answer","truncated":false},"children":[{"runId":"child","state":"succeeded","mode":"ask","parentRunId":"mock-run-0","delegatedFromRunId":"mock-run-0"}],"lastSeq":9}"#.utf8))
        }
        await history.open()
        await model.loadHistoryDelegates(history)
        if location != .local {
            var collision = try #require(model.task("child", at: location))
            collision.title = "Wrong local child"
            model.liveTasks = [collision]
        }
        #expect(!model.inspectorPresented && model.selectedThreadDetail == nil)
        #expect(model.delegatedChildren(of: "mock-run-0").map(\.id) == ["child"])
        #expect(model.delegatedChildren(of: "mock-run-0").first?.title != "Wrong local child")
        #expect(model.task("child", at: location)?.delegatedFromRunId == "mock-run-0")
        #expect(model.workspaceRunIDs.contains("child"))
        await history.refresh()
        await model.loadHistoryDelegates(history)
        #expect(parentReads == 1)
    }

    @Test func visibleWorkspaceFollowsMembershipButNotRoutineReplay() async throws {
        defer { HistoryURLProtocol.handler = nil }
        let source = try HistoryTestSource(count: 1)
        let (model, _) = ThreadHistoryIntegrationTests().makeModel(.local)
        model.selectedThreadId = source.detail.thread.id
        let history = model.makeHistoryStore(locationID: .local, id: source.detail.thread.id)
        model.selectedHistory = history
        var detailReads = 0
        let membership = HistoryTestGate()
        HistoryURLProtocol.handler = { request in
            if request.url!.path.hasSuffix("/history") {
                return (200, try JSONEncoder().encode(source.page(nil)))
            }
            detailReads += 1
            if detailReads == 2 { await membership.wait() }
            return (200, try JSONEncoder().encode(source.detail))
        }
        await history.open()
        model.inspectorPresented = true
        await model.loadWorkspaceHistory()
        #expect(detailReads == 1)
        (source.detail, source.runs) = try HistoryMockupFixtures.make(count: 2, short: true)
        model.liveTasks = source.runs
        await history.jump()
        try await membership.entered()
        #expect(model.selectedThreadDetail?.turns.count == 1)
        #expect(model.workspaceRunIDs.contains("mock-run-1"))
        model.openRun("mock-run-1")
        #expect(model.route == .task("mock-run-1"))
        membership.release()
        try await ThreadHistoryIntegrationTests().until { model.selectedThreadDetail?.turns.count == 2 }
        #expect(detailReads == 2)
        await history.refresh()
        for _ in 0..<10 { await Task.yield() }
        #expect(detailReads == 2)
        model.inspectorPresented = false
        (source.detail, source.runs) = try HistoryMockupFixtures.make(count: 3, short: true)
        await history.jump()
        for _ in 0..<10 { await Task.yield() }
        #expect(detailReads == 2)
    }

    @Test func workspaceInvalidationsCoalesceAndKeepTheNewRoster() async throws {
        defer { HistoryURLProtocol.handler = nil }
        let source = try HistoryTestSource(count: 1)
        let (model, _) = ThreadHistoryIntegrationTests().makeModel(.local)
        model.selectedThreadId = source.detail.thread.id
        model.inspectorPresented = true
        let gate = HistoryTestGate()
        var reads = 0
        HistoryURLProtocol.handler = { _ in
            reads += 1
            let data = try JSONEncoder().encode(source.detail)
            if reads == 1 { await gate.wait() }
            return (200, data)
        }
        let first = Task { await model.loadWorkspaceHistory() }
        try await gate.entered()
        (source.detail, source.runs) = try HistoryMockupFixtures.make(count: 2, short: true)
        let requests = (0..<6).map { _ in Task { await model.loadWorkspaceHistory() } }
        for _ in 0..<10 { await Task.yield() }
        gate.release()
        await first.value
        for request in requests { await request.value }
        #expect(reads == 2)
        #expect(model.selectedThreadDetail?.turns.count == 2)
    }
}

}
