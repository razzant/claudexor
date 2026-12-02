import ClaudexorKit
import Foundation
import SwiftUI

/// The run-tree plane, only for the completed run explicitly selected in the
/// Artifacts tab. A runDir raster is a saved file, not a claim about its diff.
struct SavedRunImagesSource {
    struct Identity: Hashable {
        let locationID: ExecutionLocationID
        let runID: String
        let connectionID: UUID?
        let threadGeneration: Int
    }

    let identity: Identity
    private let client: GatewayClient?

    @MainActor static func selected(
        _ runID: String?, runIDs: [String], at locationID: ExecutionLocationID, in model: AppModel
    ) -> Self? {
        guard let runID, runIDs == [runID], model.inspectorPresented,
              model.selectedExecutionLocation == locationID, model.route == .task(runID),
              model.task(runID, at: locationID)?.phase.isTerminal == true else { return nil }
        // Same observed signal the addressed readers key on. `remoteClients` is not
        // observed, so a replaced SSH client is otherwise invisible here and the
        // section would stay in its old state after a reconnect: read the client
        // through state the replacement touches, as `detailReadConnection` does.
        _ = model.detailReadConnection(at: locationID)
        let client = model.gateway(for: locationID)
        return Self(identity: Identity(locationID: locationID, runID: runID,
            connectionID: client?.connectionIdentity, threadGeneration: model.threadLoadGeneration),
            client: client)
    }

    @MainActor func checkCurrent(in model: AppModel) throws {
        try Task.checkCancellation()
        guard model.inspectorPresented, model.route == .task(identity.runID),
              model.selectedExecutionLocation == identity.locationID,
              model.threadLoadGeneration == identity.threadGeneration,
              model.task(identity.runID, at: identity.locationID)?.phase.isTerminal == true,
              model.gateway(for: identity.locationID)?.connectionIdentity == identity.connectionID
        else { throw CancellationError() }
    }

    @MainActor func list(in model: AppModel) async -> LoadState<[ArtifactInfo]>? {
        do {
            try checkCurrent(in: model)
            guard let client else { return .failed(.offline) }
            let listing = try await client.listRunArtifacts(runId: identity.runID)
            try checkCurrent(in: model)
            var seen = Set<String>()
            let images = listing.filter { Self.isImage($0) && seen.insert($0.path).inserted }
            return images.isEmpty ? .empty : .loaded(images)
        } catch {
            guard (try? checkCurrent(in: model)) != nil else { return nil }
            // A typed retention 410 is a PERMANENT absence of these saved files
            // (a re-read returns the same answer): name it, offer no Retry. Any
            // other failure (e.g. a transient 500) stays a retryable transport error.
            if let gateway = error as? GatewayError, case .http(let status, let body) = gateway,
               status == 410,
               let expired = ArtifactFetchError.retentionExpiredMessage(
                   body: body, path: "This run's saved image list") {
                return .failed(.notRenderable(expired))
            }
            return .failed(.transport("Could not load saved run images."))
        }
    }

    @MainActor func bytes(for image: ArtifactInfo, in model: AppModel) async throws -> Data {
        try checkCurrent(in: model)
        guard let client, Self.isImage(image) else { throw PayloadError.offline }
        let data = try await client.artifactData(runId: identity.runID, path: image.path)
        try checkCurrent(in: model)
        return data
    }

    // Technical/diff planes stay out of the saved-image grid. `artifacts/` is NOT
    // excluded: materializeWinnerOutputs copies the winner's produced rasters into
    // runDir under their relative paths (including `artifacts/chart.png`), so those
    // are saved files of THIS run, distinct from the live project plane.
    private static let serviceRoots: Set<String> = ["attempts", "context", "final", "reviews"]
    // Winner output materialization copies these raster formats into runDir.
    private static let rasters: Set<String> = ["png", "jpg", "jpeg", "webp", "gif"]

    private static func isImage(_ file: ArtifactInfo) -> Bool {
        guard file.kind == "file", !file.path.contains("\\"),
              file.path.rangeOfCharacter(from: .controlCharacters) == nil,
              rasters.contains((file.path as NSString).pathExtension.lowercased()) else { return false }
        let parts = file.path.split(separator: "/", omittingEmptySubsequences: false)
        guard let first = parts.first, !serviceRoots.contains(first.lowercased()),
              !(first.count == 2 && first.last == ":") else { return false }
        return parts.allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." }
    }
}

struct ArtifactGallerySavedImages: View {
    @Environment(AppModel.self) private var model
    let source: SavedRunImagesSource
    @State private var state: LoadState<[ArtifactInfo]> = .idle
    @State private var retry = 0

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
            Label("Saved run images", systemImage: "photo.on.rectangle")
                .font(.caption.weight(.medium)).foregroundStyle(.secondary)
            switch state {
            case .idle, .loading:
                ProgressView("Loading saved run images…").controlSize(.small)
            case .failed(let error):
                Text(error.message).font(.caption).foregroundStyle(.secondary)
                // Permanent typed absence (retention) offers no Retry; a transient
                // transport/offline failure keeps it (INV-136).
                if !Self.isPermanent(error) {
                    Button("Retry saved images") { retry += 1 }
                        .buttonStyle(.bordered).controlSize(.small)
                }
            case .empty:
                Text("No saved images available here. See Evidence for other retained files.")
                    .font(.caption).foregroundStyle(.secondary)
            case .loaded(let images):
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: Theme.Spacing.md)],
                          alignment: .leading, spacing: Theme.Spacing.md) {
                    ForEach(images) { image in
                        ArtifactImageCard(locationID: source.identity.locationID,
                            runId: source.identity.runID, art: image, savedSource: source)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(Theme.Spacing.md)
        .task(id: retry) {
            state = .loading
            if let result = await source.list(in: model), !Task.isCancelled { state = result }
        }
    }

    /// A not-renderable payload is a permanent, typed absence (e.g. retention
    /// reclaimed the run): re-reading returns the same answer, so no Retry.
    private static func isPermanent(_ error: PayloadError) -> Bool {
        if case .notRenderable = error { return true }
        return false
    }
}
