import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public extension GatewayClient {
    func accountCredits(client: String) async throws -> ControlAccountCreditsResponse {
        var req = request("account-credits", method: "GET", queryItems: [
            URLQueryItem(name: "client", value: client)
        ])
        req.cachePolicy = .reloadIgnoringLocalCacheData
        return try await accountCreditResponse(req, client: client)
    }

    func updateAccountCredits(
        _ body: ControlAccountCreditsUpdateRequest
    ) async throws -> ControlAccountCreditsResponse {
        var req = request("account-credits", method: "PATCH")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try Self.encoder.encode(body)
        let response = try await accountCreditResponse(req, client: body.client)
        let matching = response.accounts.filter {
            $0.harnessId == body.harnessId && $0.profileId == body.profileId
        }
        guard matching.count == 1, let row = matching.first,
              row.mode == .nativeCredits, row.enabled == body.enabled,
              confirmsRevision(row, for: body) else {
            throw GatewayError.decoding("Account credits response does not confirm the requested change")
        }
        return response
    }

    private func confirmsRevision(_ row: ControlAccountCredit, for body: ControlAccountCreditsUpdateRequest) -> Bool {
        // Revoking the old grant may reveal a different current payer, no
        // confirmed payer at all, or on Claude an unsupported subscription.
        // None of these can confirm an enable on this binding.
        if row.payerId == nil {
            guard !body.enabled, !row.enabled, row.revision == nil else { return false }
            if row.reason == "payer_unconfirmed" { return true }
            return body.harnessId == "claude" && row.harnessId == "claude"
                && row.mode == .nativeCredits && !row.eligible
                && row.reason == "subscription_unconfirmed"
        }
        return (!body.enabled || row.payerId == body.payerId)
            && row.revision?.isEmpty == false && row.revision != body.revision
    }

    private func accountCreditResponse(
        _ request: URLRequest, client: String
    ) async throws -> ControlAccountCreditsResponse {
        let (data, reply) = try await session.data(for: request)
        guard let http = reply as? HTTPURLResponse, http.statusCode == 200 else {
            throw GatewayError.http(status: (reply as? HTTPURLResponse)?.statusCode ?? -1,
                                    body: String(decoding: data, as: UTF8.self))
        }
        let response = try Self.decoder.decode(ControlAccountCreditsResponse.self, from: data)
        guard response.client == client else {
            throw GatewayError.decoding("Account credits response belongs to a different client scope")
        }
        return response
    }
}
