import Foundation

enum ComposerAttachmentDisclosure {
    /// A preview of the current selection's harness declarations, not evidence
    /// of exact model/account admission, delivery, or a tool reading the file.
    static func preview(_ attachments: [ComposerAttachmentDescriptor], lanes: [ComposerAttachmentLane],
                        admittedIDs: [String]) -> String? {
        guard !attachments.isEmpty, !admittedIDs.isEmpty else { return nil }
        let forms = admittedIDs.compactMap { id -> String? in
            guard let lane = lanes.first(where: { !$0.manualOnly && $0.id == id }) else { return nil }
            let forms = Set(attachments.flatMap { attachment in
                ComposerAttachmentAdmission.matchingInputs(lane, attachment).filter { input in
                    attachment.sizeBytes <= input.maxBytes && ComposerAttachmentAdmission.fitsCount(input, attachments)
                        && ComposerAttachmentAdmission.aggregateRefusal(input, attachments) == nil
                }.map { input in
                    switch input.transport {
                    case "file_path" where lane.id == HarnessFamily.agy.rawValue: "offered through the read_file tool"
                    case "file_path": attachment.kind == "image" ? "local image path" : "file reference"
                    case "text_inline": "inline text"
                    default: "inline attachment"
                    }
                }
            }).sorted()
            return forms.isEmpty ? nil : "\(id): \(forms.joined(separator: ", "))"
        }
        guard !forms.isEmpty else { return nil }
        return "Attachment routes: \(forms.joined(separator: "; ")). The engine resolves the actual recipient when you send."
    }
}
