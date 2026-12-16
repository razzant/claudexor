import Foundation
import Testing
@testable import ClaudexorKit

@Suite struct RemoteModelsTests {
    @Test func locationIDsKeepDaemonIDsScoped() throws {
        let connection = UUID()
        let remote = ExecutionLocationID.remote(connection)
        #expect(remote.remoteConnectionID == connection)
        #expect(ExecutionLocationID.local.rawValue == "local")
        #expect(ExecutionLocationID(rawValue: "ssh:not-a-uuid") == nil)
        #expect(remote.rawValue.hasPrefix("ssh:"))
        let thread = try JSONDecoder().decode(ThreadSummary.self, from: Data(
            #"{"id":"th-1","runIds":[],"needsHuman":false,"createdAt":"t","updatedAt":"t"}"#.utf8))
        let locations = [remote, ExecutionLocationID.remote(UUID())]
        let rows = locations.map { LocatedThread(locationID: $0, thread: thread).id }
        let cached = locations.map { RemoteThreadCacheEntry(locationID: $0, thread: thread, syncedAt: Date()).id }
        #expect(rows[0] != rows[1])
        #expect(cached[0] != cached[1])
    }

    @Test func directoryListingDecodesBoundedDisclosureAndCompatibleOlderRows() throws {
        let current = try JSONDecoder().decode(
            RemoteDirectoryListing.self,
            from: Data(
                #"{"path":"/home/me","home":"/home/me","parent":null,"entries":[],"truncated":true}"#
                    .utf8))
        #expect(current.truncated)

        let older = try JSONDecoder().decode(
            RemoteDirectoryListing.self,
            from: Data(
                #"{"path":"/home/me","home":"/home/me","parent":null,"entries":[]}"#
                    .utf8))
        #expect(!older.truncated)
    }
}
