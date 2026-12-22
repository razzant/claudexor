import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

extension GatewayClient {
    func receiptRequest(_ path: String, queryItems: [URLQueryItem] = []) async -> URLRequest {
        var req = request(path, method: "GET", queryItems: queryItems)
        req.setValue(await accountResourceCapabilityCache.failureCodesVersion,
                     forHTTPHeaderField: "X-Claudexor-Failure-Codes")
        return req
    }

    public func runDetail(runId: String, includeEarlierAssistantOutput: Bool = false,
                          includeCreditAdmissions: Bool = false) async throws -> RunDetail {
        var req = await receiptRequest("runs/\(runId)", queryItems: includeEarlierAssistantOutput ? [
            URLQueryItem(name: "includeEarlierAssistantOutput", value: "true")
        ] : [])
        // Negotiate on the addressed read itself. Older engines ignore this
        // header and omit the receipts. No extra request or authority edge.
        if includeCreditAdmissions {
            req.setValue("1", forHTTPHeaderField: "X-Claudexor-Account-Credits")
        }
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            let status = (resp as? HTTPURLResponse)?.statusCode ?? -1
            throw GatewayError.http(status: status, body: String(decoding: data, as: UTF8.self))
        }
        return try Self.decoder.decode(RunDetail.self, from: data)
    }
}
