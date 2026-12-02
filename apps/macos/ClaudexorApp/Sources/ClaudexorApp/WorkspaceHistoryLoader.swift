import Foundation
import ClaudexorKit

struct WorkspaceChangesRequest: Equatable {
    let id = UUID()
    let run: RunDetailLoadKey
    let threadID: String
}

extension AppModel {
    /// Open a run in the inspector — the ONE owner of the reveal semantics
    /// (a direct assignment re-presents on same-route clicks; no counter).
    func openRun(_ id: String) {
        workspaceChangesRequest = nil
        route = .task(id)
        inspectorPresented = true
    }

    func openFullRunChanges(_ id: String, locationID: ExecutionLocationID) {
        guard selectedExecutionLocation == locationID, let selectedThreadId else { return }
        openRun(id)
        workspaceChangesRequest = WorkspaceChangesRequest(
            run: RunDetailLoadKey(locationID: locationID, runId: id), threadID: selectedThreadId)
    }

    func workspaceDidClose() {
        workspaceChangesRequest = nil
        workspaceHistoryLoader.cancel()
        selectedThreadDetail = nil
        workspaceHistoryError = nil
    }
}

/// Independent of feed replay: one visible workspace read plus one pending
/// invalidation. Membership changes during a read cannot leave its roster stale.
@MainActor final class WorkspaceHistoryLoader {
    var task: Task<Void, Never>?
    private var key: String?
    private var token = UUID()
    private var dirty = false

    func cancel() {
        task?.cancel()
        task = nil
    }

    func load(key: String, read: @escaping @MainActor () async -> Void) async {
        if self.key == key, let task {
            dirty = true
            await task.value
            return
        }
        task?.cancel()
        self.key = key
        let ticket = UUID()
        token = ticket
        let request = Task { @MainActor in
            repeat {
                guard self.token == ticket, !Task.isCancelled else { return }
                self.dirty = false
                await read()
            } while self.dirty
        }
        task = request
        await request.value
        if token == ticket { task = nil }
    }
}
