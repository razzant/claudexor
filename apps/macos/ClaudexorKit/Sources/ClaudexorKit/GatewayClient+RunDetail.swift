import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

extension GatewayClient {
    /// One addressed read of the run-detail route. Each option adds its query
    /// item only when true; omission keeps the original public shape.
    public func runDetail(
        runId: String,
        includeEarlierAssistantOutput: Bool = false,
        patchReferenceOnly: Bool = false
    ) async throws -> RunDetail {
        try Self.decoder.decode(RunDetail.self, from: await runDetailData(
            runId: runId,
            includeEarlierAssistantOutput: includeEarlierAssistantOutput,
            patchReferenceOnly: patchReferenceOnly))
    }

    func runDetailData(
        runId: String,
        includeEarlierAssistantOutput: Bool = false,
        patchReferenceOnly: Bool
    ) async throws -> Data {
        // Older v2 engines ignore both queries and send their original detail
        // (a bounded inline patch, no earlier view); app consumers accept either.
        var query: [URLQueryItem] = []
        if includeEarlierAssistantOutput {
            query.append(URLQueryItem(name: "includeEarlierAssistantOutput", value: "true"))
        }
        if patchReferenceOnly { query.append(URLQueryItem(name: "patchReferenceOnly", value: "true")) }
        let req = request("runs/\(runId)", method: "GET", queryItems: query)
        // Older engines may return an inline patch even on a reference-only read.
        let (data, resp) = try await session.data(for: patchReferenceOnly ? uncachedEvidenceRequest(req) : req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            let status = (resp as? HTTPURLResponse)?.statusCode ?? -1
            throw GatewayError.http(status: status, body: String(decoding: data, as: UTF8.self))
        }
        return data
    }

    /// Opt in for reads that may carry raw patch bytes without server cache hints.
    /// Skip any prior entry and do not retain a new copy in Foundation's URLCache.
    func uncachedEvidenceRequest(_ request: URLRequest) -> URLRequest {
        var request = request
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        return request
    }
}
