import ClaudexorKit
import Foundation
import Testing
@testable import ClaudexorApp

/// Thread folders in the app: the zero-folder list stays flat, one name on two
/// engines is one section, a folder rename/remove leaves trashed threads alone,
/// and an engine that predates folders gets a plain update hint.
@Suite(.serialized) struct ThreadFolderAppTests {
    static func thread(_ id: String, folder: String?, state: String = "active") throws -> ThreadSummary {
        let folderJSON = folder.map { "\"\($0)\"" } ?? "null"
        let json = #"{"id":"\#(id)","title":"\#(id)","folder":\#(folderJSON),"repoRoot":"/p","mode":"agent","workspaceMode":"in_place","authPreference":"auto","primaryHarness":null,"eligibleHarnesses":[],"state":"\#(state)","trashedAt":null,"purgeAfter":null,"runIds":[],"headRunId":null,"needsHuman":false,"createdAt":"2026-10-01T00:00:00Z","updatedAt":"2026-10-01T00:00:00Z"}"#
        return try JSONDecoder().decode(ThreadSummary.self, from: Data(json.utf8))
    }

    static func local(_ id: String, folder: String?, state: String = "active") throws -> LocatedThread {
        LocatedThread(locationID: .local, thread: try thread(id, folder: folder, state: state))
    }

    @Test func withoutFoldersTheListHasNoSections() throws {
        let threads = [try Self.local("a", folder: nil), try Self.local("b", folder: nil)]
        #expect(ThreadFolderSection.sections(for: threads).isEmpty)
        #expect(ThreadFolderSection.sections(for: []).isEmpty)
    }

    @Test func foldersAreSortedSectionsAndOneNameOnTwoEnginesIsOneSection() throws {
        let remote = ExecutionLocationID.remote(UUID())
        let threads = [
            try Self.local("newest", folder: nil),
            try Self.local("s1", folder: "Shipping"),
            try Self.local("r1", folder: "research"),
            LocatedThread(locationID: remote, thread: try Self.thread("r2", folder: "research")),
        ]
        let sections = ThreadFolderSection.sections(for: threads)
        #expect(sections.map(\.folder) == ["research", "Shipping", nil])
        #expect(sections[0].threads.map(\.thread.id) == ["r1", "r2"])
        #expect(sections[2].threads.map(\.thread.id) == ["newest"])
        // "Ungrouped" appears only when some thread has no folder.
        let filed = Array(threads.dropFirst())
        #expect(ThreadFolderSection.sections(for: filed).map(\.folder) == ["research", "Shipping"])
    }

    @MainActor
    @Test(arguments: ["C", nil] as [String?])
    func folderOperationsRefileOnlyActiveAndArchivedMembers(destination: String?) async throws {
        let fixture = ResourceAppFixture()
        let recorder = ResourceAppRecorder()
        fixture.handler = { request in
            if request.method == "PATCH" {
                await recorder.record(request)
                let patch = try JSONDecoder().decode([String: String?].self, from: request.body)
                return (200, try JSONEncoder().encode(Self.thread(request.url.lastPathComponent, folder: patch["folder"] ?? nil)))
            }
            return (200, Data(#"{"threads":[],"problems":[]}"#.utf8))
        }
        let model = AppModel(client: fixture.gateway(), requestNotificationAuthorization: false, loadPersistedState: false)
        model.threads = [
            try Self.thread("a1", folder: "A"),
            try Self.thread("archived", folder: "A", state: "closed"),
            try Self.thread("a2", folder: "A", state: "trashed"),
            try Self.thread("b1", folder: "B"),
        ]

        model.threadStatus = "Updated 1 of 2 threads; 1 failed."
        if let destination { await model.renameThreadFolder("A", to: destination) }
        else { await model.removeThreadFolder("A") }

        let patches = await recorder.requests
        #expect(patches.map(\.url.path) == ["/v2/threads/a1", "/v2/threads/archived"])
        for request in patches {
            let body = try JSONDecoder().decode([String: String?].self, from: request.body)
            #expect(body == ["folder": destination])
        }
        #expect(model.threadStatus == nil)
    }

    @MainActor
    @Test func aPreFoldersEngineReadsAsAnUpdateHintAndOtherRefusalsKeepTheirReason() async throws {
        let fixture = ResourceAppFixture()
        fixture.handler = { _ in (400, Data(#"{"code":"invalid_request","message":"Request validation failed for 1 field.","retryable":false,"fieldErrors":{"/folder":["Unexpected field; not part of this request."]},"requiredActions":[],"evidenceRefs":[],"context":{"issueCount":1,"omittedIssueCount":0}}"#.utf8)) }
        let model = AppModel(client: fixture.gateway(), requestNotificationAuthorization: false, loadPersistedState: false)
        model.threads = [try Self.thread("t1", folder: nil)]

        await model.setThreadFolder(locationID: .local, id: "t1", folder: "Research")
        #expect(model.threadStatus == "The engine is too old for folders. Update Claudexor.")

        fixture.handler = { _ in (409, Data(#"{"code":"thread_trashed","message":"thread t1 is trashed","retryable":false}"#.utf8)) }
        await model.setThreadFolder(locationID: .local, id: "t1", folder: "Research")
        #expect(model.threadStatus == "Request failed (HTTP 409, thread_trashed): thread t1 is trashed")
    }
}
