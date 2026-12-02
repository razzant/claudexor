import Foundation

// MARK: - Diff (UI-side projection rendered by the Changes surfaces)

enum DiffLineKind: Sendable { case context, add, remove, hunk }

struct DiffLine: Identifiable, Hashable, Sendable {
    let id = UUID()
    var kind: DiffLineKind
    var text: String
    var oldNo: Int?
    var newNo: Int?
    /// Git's `\ No newline at end of file` marker followed this line: the file
    /// (or, for a +/− line, that side of it) ends without a final LF. It is an
    /// annotation of this line, never a line, an addition or a removal.
    var noNewlineAtEnd = false
}

struct DiffHunk: Identifiable, Hashable, Sendable {
    let id = UUID()
    var header: String
    var lines: [DiffLine]
}

struct DiffFile: Identifiable, Hashable, Sendable {
    let id = UUID()
    var path: String
    var added: Int
    var removed: Int
    var hunks: [DiffHunk]
    var accepted: Bool = true
}
