import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Artifact + produced-output access (Phase 3 gallery). Split out of the
/// GatewayClient core (complexity ratchet) so the strict-decode / honest-empty
/// fixes live with their own small, testable owner.
extension GatewayClient {
    /// Narrow consumer of the existing run-detail route. Missing artifact
    /// metadata is not an explicit empty list. Do not decode or retain inline
    /// answers, timeline entries or unrelated evidence for a Changes read.
    public struct RunChangesDetail: Decodable, Sendable {
        public let summary: RunSummary
        public let artifacts: [ArtifactInfo]
        /// Narrow retention projection ONLY: the exact diagnostic tombstone the
        /// control API emits once retention reclaims a run
        /// (`primaryOutput {kind:"diagnostic", path:"tombstone.yaml"}`). It never
        /// decodes or retains the tombstone's raw text or any other primary output.
        private let primaryOutput: PrimaryOutput?
        private struct PrimaryOutput: Decodable, Sendable {
            let kind: String
            let path: String
        }
        /// True only for that exact diagnostic tombstone — retention removed this
        /// run's artifacts, so a saved-image listing is a permanent absence, not a
        /// transient failure. Any other/absent primary output reads false.
        public var artifactsExpiredByRetention: Bool {
            primaryOutput?.kind == "diagnostic" && primaryOutput?.path == "tombstone.yaml"
        }
    }

    public func runChangesDetail(runId: String) async throws -> RunChangesDetail {
        try Self.decoder.decode(RunChangesDetail.self,
            from: await runDetailData(runId: runId, patchReferenceOnly: true))
    }

    public func artifactText(runId: String, path: String) async throws -> String {
        try await readArtifactText(runId: runId, path: path, bypassCache: false)
    }

    /// Used by explicit Changes reads; keep raw patch bytes out of URLCache
    /// while still letting the full tab retain its parsed diff model.
    public func uncachedArtifactText(runId: String, path: String) async throws -> String {
        try await readArtifactText(runId: runId, path: path, bypassCache: true)
    }

    private func readArtifactText(runId: String, path: String, bypassCache: Bool) async throws -> String {
        // Pass the path RAW: `request` appends it via `appendingPathComponent`,
        // which performs the ONE percent-encoding. Pre-encoding here was encoded
        // a second time (`%20` → `%2520`), so a space-named file resolved to the
        // wrong name and a literal `%20` in a name was double-escaped.
        let req = request("runs/\(runId)/artifacts/\(path)", method: "GET")
        let (data, resp) = try await session.data(for: bypassCache ? uncachedEvidenceRequest(req) : req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            let status = (resp as? HTTPURLResponse)?.statusCode ?? -1
            throw GatewayError.http(status: status, body: String(decoding: data, as: UTF8.self))
        }
        // STRICT decode (X114 class): `String(decoding:as:UTF8.self)` silently
        // REPLACES malformed bytes with U+FFFD and paints corruption as if it were
        // real text — the same asymmetry `producedTextOutcome` already closes on the
        // raw-bytes path. Refuse a non-UTF-8 body (the outcome layer maps it to a
        // path-named `.notRenderable`) so both text surfaces are honest.
        guard let text = String(data: data, encoding: .utf8) else {
            throw GatewayError.decoding("\(path) is not valid UTF-8 text")
        }
        return text
    }

    public func listRunArtifacts(runId: String) async throws -> [ArtifactInfo] {
        let req = request("runs/\(runId)/artifacts", method: "GET")
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            let status = (resp as? HTTPURLResponse)?.statusCode ?? -1
            throw GatewayError.http(status: status, body: String(decoding: data, as: UTF8.self))
        }
        struct Resp: Decodable { let artifacts: [ArtifactInfo] }
        // INV-021: a malformed 200 must NOT project as an honest EMPTY gallery —
        // `try?` here would swallow the decode failure and paint "no artifacts"
        // over a real error. Propagate `.decoding` so the load reads as FAILED and
        // the gallery renders its error + Retry instead of a false empty state.
        do { return try Self.decoder.decode(Resp.self, from: data).artifacts }
        catch { throw GatewayError.decoding("\(error)") }
    }

    public func artifactData(runId: String, path: String) async throws -> Data {
        // Raw path; `request`/`appendingPathComponent` does the single encoding
        // (see readArtifactText). Same mechanism for direct and SSH gateways.
        let req = request("runs/\(runId)/artifacts/\(path)", method: "GET")
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            let status = (resp as? HTTPURLResponse)?.statusCode ?? -1
            throw GatewayError.http(status: status, body: String(decoding: data, as: UTF8.self))
        }
        return data
    }

    /// List a run's PRODUCED outputs — the project's `artifacts/` dir, not the run
    /// orchestration tree. Same shape/serving as `GET /runs/:id/artifacts`.
    public func listProducedFiles(runId: String) async throws -> [ArtifactInfo] {
        let req = request("runs/\(runId)/produced", method: "GET")
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            let status = (resp as? HTTPURLResponse)?.statusCode ?? -1
            throw GatewayError.http(status: status, body: String(decoding: data, as: UTF8.self))
        }
        struct Resp: Decodable { let artifacts: [ArtifactInfo] }
        // INV-021: same honest-empty trap as listRunArtifacts — a malformed 200
        // propagates as `.decoding` (load FAILED), never a false "no outputs".
        do { return try Self.decoder.decode(Resp.self, from: data).artifacts }
        catch { throw GatewayError.decoding("\(error)") }
    }

    public func producedData(runId: String, path: String) async throws -> Data {
        // Raw path; `request`/`appendingPathComponent` does the single encoding
        // (see readArtifactText). Same mechanism for direct and SSH gateways.
        let req = request("runs/\(runId)/produced/\(path)", method: "GET")
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            let status = (resp as? HTTPURLResponse)?.statusCode ?? -1
            throw GatewayError.http(status: status, body: String(decoding: data, as: UTF8.self))
        }
        return data
    }
}
