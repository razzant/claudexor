import ClaudexorKit
import Foundation

struct PendingAttachment: Identifiable, Equatable, Sendable {
    let id = UUID()
    let kind: String
    let mime: String
    let name: String
    let data: Data
}

extension AppModel {
    nonisolated static func attachmentInputs(manifest: JSONValue?) -> [HarnessAttachmentInput] {
        guard case .array(let inputs) = manifest?["capability_profile"]?["attachment_inputs"] else {
            return []
        }
        func positiveInt(_ value: JSONValue?) -> Int? {
            guard let number = value?.doubleValue, let integer = Int(exactly: number), integer > 0 else {
                return nil
            }
            return integer
        }
        return inputs.compactMap { input in
            guard let kind = input["kind"]?.stringValue,
                  kind == "image" || kind == "file",
                  let maxBytes = positiveInt(input["max_bytes"]),
                  let maxCount = positiveInt(input["max_count"]),
                  let transport = input["transport"]?.stringValue,
                  ["file_path", "base64_stream", "base64_inline", "text_inline"].contains(transport),
                  case .array(let mimeTypes) = input["mime_types"] else {
                return nil
            }
            let mimes = mimeTypes.compactMap(\.stringValue).filter { !$0.isEmpty }
            let total = input["max_total_bytes"], turn = input["max_turn_bytes"]
            let maxTotalBytes = positiveInt(total), maxTurnBytes = positiveInt(turn)
            guard !mimes.isEmpty, mimes.count == mimeTypes.count,
                  total == nil || maxTotalBytes != nil,
                  turn == nil || maxTurnBytes != nil else { return nil }
            return HarnessAttachmentInput(
                kind: kind,
                mimeTypes: mimes,
                maxBytes: maxBytes,
                maxCount: maxCount,
                transport: transport,
                maxTotalBytes: maxTotalBytes,
                maxTurnBytes: maxTurnBytes
            )
        }
    }

    func uploadAttachments(
        _ attachments: [PendingAttachment],
        client: GatewayClient,
        locationID: ExecutionLocationID
    ) async throws -> [ResourceAttachmentRef] {
        var references: [ResourceAttachmentRef] = []
        for attachment in attachments {
            references.append(try await client.uploadResource(
                kind: attachment.kind,
                mime: attachment.mime,
                name: attachment.name,
                data: attachment.data
            ))
            guard isCurrentGateway(client, at: locationID) else { break }
        }
        return references
    }
}
