import SwiftUI

/// Git-scoped diff. Code sits on solid `surface/code` for maximum legibility — glass
/// NEVER goes behind diff text (Apple Liquid Glass guidance + our design system).
struct DiffView: View {
    let files: [DiffFile]

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.md) {
            SectionLabel("Diff", systemImage: "plusminus.circle",
                         accessory: AnyView(diffSummary))
            if files.isEmpty {
                Panel { Text("No file changes in this run yet.").foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading) }
            } else {
                ForEach(files) { FileDiff(file: $0) }
            }
        }
    }

    private var diffSummary: some View {
        HStack(spacing: Theme.Spacing.sm) {
            Text("\(files.count) files").font(.caption).foregroundStyle(.secondary)
            Text("+\(files.reduce(0) { $0 + $1.added })").font(.caption.weight(.medium)).foregroundStyle(Theme.status(.positive))
            Text("−\(files.reduce(0) { $0 + $1.removed })").font(.caption.weight(.medium)).foregroundStyle(Theme.status(.negative))
        }
    }
}

private struct FileDiff: View {
    let file: DiffFile
    @State private var expanded = true

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // The whole file header toggles the hunks (DisclosureRow) — the old
            // chevron-only 12px button was the same dead-label defect class as
            // the platform DisclosureGroup.
            DisclosureRow(
                accessibilityName: "Diff of \(file.path)",
                isExpanded: $expanded,
                headerBackground: Theme.surfaceRaised
            ) {
                header
            } content: {
                ForEach(file.hunks) { hunk in
                    hunkHeader(hunk.header)
                    ForEach(hunk.lines) { line in DiffLineRow(line: line) }
                }
            }
        }
        .background(Theme.surfaceCode, in: RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous).stroke(Theme.separator, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous))
    }

    private var header: some View {
        HStack(spacing: Theme.Spacing.md) {
            Image(systemName: "doc.text").foregroundStyle(.secondary)
            Text(file.path).font(.system(.callout, design: .monospaced)).lineLimit(1).truncationMode(.middle)
            Spacer()
            Text("+\(file.added)").font(.caption.weight(.medium)).foregroundStyle(Theme.status(.positive))
            Text("−\(file.removed)").font(.caption.weight(.medium)).foregroundStyle(Theme.status(.negative))
            Image(systemName: "lock.doc")
                .imageScale(.small)
                .foregroundStyle(.secondary)
                .help("Apply uses the server patch artifact. Per-file apply is not exposed yet.")
        }
    }

    private func hunkHeader(_ text: String) -> some View {
        Text(text)
            .font(.system(.caption, design: .monospaced))
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Theme.Spacing.md)
            .padding(.vertical, Theme.Spacing.xs)
            .background(Theme.surfaceRaisedHi.opacity(0.5))
    }
}

/// One diff line on the code surface; shared by the workspace diff and the turn
/// changes preview so both draw the same row.
struct DiffLineRow: View {
    let line: DiffLine
    var maxTextLines: Int? = nil

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            gutter(line.oldNo)
            gutter(line.newNo)
            Text(marker)
                .font(.system(.caption, design: .monospaced))
                .foregroundStyle(markerColor)
                .frame(width: 16)
            VStack(alignment: .leading, spacing: 0) {
                Text(line.text.isEmpty ? " " : line.text)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(textColor)
                    // The annotation takes one of the row's visual lines, so a
                    // clamped row never exceeds its limit and never hides it.
                    .lineLimit(maxTextLines.map { line.noNewlineAtEnd ? max(1, $0 - 1) : $0 })
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
                if line.noNewlineAtEnd {
                    Text("No newline at end of file")
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 1)
        .background(rowBackground)
    }

    private func gutter(_ n: Int?) -> some View {
        Text(n.map(String.init) ?? "")
            .font(.system(.caption2, design: .monospaced))
            .foregroundStyle(.tertiary)
            .frame(width: 38, alignment: .trailing)
            .padding(.trailing, Theme.Spacing.xs)
    }

    private var marker: String { line.kind == .add ? "+" : (line.kind == .remove ? "−" : " ") }
    private var markerColor: Color { line.kind == .add ? Theme.status(.positive) : (line.kind == .remove ? Theme.status(.negative) : .clear) }
    private var textColor: Color { line.kind == .context ? .secondary : .primary }
    private var rowBackground: Color {
        switch line.kind {
        case .add: return Theme.status(.positive).opacity(0.10)
        case .remove: return Theme.status(.negative).opacity(0.10)
        default: return .clear
        }
    }
}
