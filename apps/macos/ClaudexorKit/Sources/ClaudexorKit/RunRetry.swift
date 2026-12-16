import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct RunRetryResponse: Codable, Sendable, Equatable {
    public let retryOf: String
    public let jobId: String
    public let runId: String?
    public let turnId: String?
    public let state: String
}

public struct RunAgainDifference: Codable, Sendable, Equatable {
    public let field: String
    public let change: String
    public let reason: String
}

public struct RunAgainAccessChoice: Codable, Sendable, Equatable {
    public let required: Bool
}

public struct RunAgainDraft: Codable, Sendable {
    public let sourceRunId: String
    /// Lossless editable request object. Keeping this schema-driven avoids a
    /// hand-maintained Swift mirror silently dropping newly added run controls.
    public let request: JSONValue
    public let accessChoice: RunAgainAccessChoice
    public let differences: [RunAgainDifference]
}

public extension GatewayClient {
    func retryRun(runId: String) async throws -> RunRetryResponse {
        var req = request("runs/\(runId)/retry", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data("{}".utf8)
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse,
              http.statusCode == 200 || http.statusCode == 202 else {
            let status = (resp as? HTTPURLResponse)?.statusCode ?? -1
            throw GatewayError.http(status: status, body: String(decoding: data, as: UTF8.self))
        }
        return try Self.decoder.decode(RunRetryResponse.self, from: data)
    }

    func runAgainDraft(runId: String) async throws -> RunAgainDraft {
        let req = request("runs/\(runId)/run-again", method: "GET")
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            let status = (resp as? HTTPURLResponse)?.statusCode ?? -1
            throw GatewayError.http(status: status, body: String(decoding: data, as: UTF8.self))
        }
        return try Self.decoder.decode(RunAgainDraft.self, from: data)
    }

    /// Submit the schema-owned editable draft without narrowing it through a
    /// hand-maintained Swift request mirror. Request-local consent is never
    /// inherited from a draft; even a new launch needs an explicit fresh value.
    func startRunAgain(
        request draft: JSONValue,
        prompt: String,
        access: String? = nil,
        creditApproval: CreditApproval? = nil
    ) async throws -> RunStartResult {
        let encoded = try Self.encoder.encode(draft)
        guard var object = try JSONSerialization.jsonObject(with: encoded) as? [String: Any] else {
            throw GatewayError.decoding("run-again draft is not an object")
        }
        object["prompt"] = prompt
        if let access { object["access"] = access }
        object.removeValue(forKey: "creditApproval")
        if let creditApproval {
            object["creditApproval"] = try JSONSerialization.jsonObject(with: Self.encoder.encode(creditApproval))
        }
        var req = request("runs", method: "POST")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: object)
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse,
              http.statusCode == 200 || http.statusCode == 202 else {
            let status = (resp as? HTTPURLResponse)?.statusCode ?? -1
            throw GatewayError.http(status: status, body: String(decoding: data, as: UTF8.self))
        }
        return http.statusCode == 202
            ? .queued(try Self.decoder.decode(QueuedRunInfo.self, from: data))
            : .started(try Self.decoder.decode(RunStartInfo.self, from: data))
    }
}
