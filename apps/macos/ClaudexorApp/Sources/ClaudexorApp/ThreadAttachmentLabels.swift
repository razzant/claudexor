import SwiftUI
import ClaudexorKit

struct ThreadAttachmentLabels: View {
    let attachments: [ThreadAttachmentInfo]
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.xxs) {
            ForEach(0..<(expanded ? attachments.count : min(3, attachments.count)), id: \.self) { index in
                let item = attachments[index]
                Label(item.name.isEmpty ? "Unnamed attachment" : item.name,
                      systemImage: item.kind == "image" ? "photo" : "paperclip")
                    .lineLimit(1).truncationMode(.middle)
                    .help("Attached to this turn · \(item.mime) · \(item.sizeBytes) bytes")
            }
            if attachments.count > 3 {
                Button(expanded ? "Show fewer attachments" : "Show all \(attachments.count) attachments") {
                    expanded.toggle()
                }.buttonStyle(.borderless)
            }
        }
        .font(.caption).foregroundStyle(.secondary)
    }
}
