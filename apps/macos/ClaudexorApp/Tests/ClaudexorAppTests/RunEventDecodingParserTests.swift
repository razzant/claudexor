import Testing
@testable import ClaudexorApp

/// Byte-exact parser boundaries from the 28.11 review (rl-20261128T121834):
/// a combining scalar must not hide a hunk line behind the ASCII marker, and a
/// name's trailing space must survive byte-for-byte instead of collapsing two
/// different files into one displayed path.
@Suite struct RunEventDecodingParserTests {

    // MARK: defect 1 — the hunk marker is one ASCII byte

    @Test func combiningScalarAfterPlusMarkerIsCountedAndKeptByteExact() throws {
        // A source line starting with U+0301 clusters with '+' into ONE
        // Character; byte-level matching must count it and keep its bytes.
        let patch = "diff --git a/g.txt b/g.txt\n--- a/g.txt\n+++ b/g.txt\n"
            + "@@ -1,2 +1,3 @@\n context\n-old\n+\u{301}acute\n+plain\n"
        let files = AppModel.parseUnifiedDiff(patch)
        try #require(files.count == 1)
        #expect(files[0].added == 2 && files[0].removed == 1)
        let hunk = try #require(files[0].hunks.first)
        #expect(hunk.lines.map(\.kind) == [.context, .remove, .add, .add])
        #expect(hunk.lines.map { Array($0.text.utf8) } == ["context", "old", "\u{301}acute", "plain"].map { Array($0.utf8) })
    }

    @Test func combiningScalarAfterRemoveAndContextMarkersStaysContent() throws {
        let patch = "diff --git a/g.txt b/g.txt\n--- a/g.txt\n+++ b/g.txt\n"
            + "@@ -1,2 +1,2 @@\n \u{301}ctx\n-\u{301}gone\n+\u{301}here\n"
        let files = AppModel.parseUnifiedDiff(patch)
        let file = try #require(files.first)
        #expect(file.added == 1 && file.removed == 1)
        let hunk = try #require(file.hunks.first)
        #expect(hunk.lines.map(\.kind) == [.context, .remove, .add])
        #expect(hunk.lines.map { Array($0.text.utf8) } == ["\u{301}ctx", "\u{301}gone", "\u{301}here"].map { Array($0.utf8) })
    }

    // MARK: defect 2 — a trailing space in a name is a different file

    @Test func trailingSpaceInNamesStaysByteExactAndNeverConflates() {
        // One patch touching BOTH "label " (0x6c6162656c20) and "label":
        // two entries, two distinct byte-exact paths.
        let patch = "diff --git a/label\u{20} b/label\u{20}\n--- a/label\u{20}\t\n+++ b/label\u{20}\t\n"
            + "@@ -0,0 +1 @@\n+one\n"
            + "diff --git a/label b/label\n--- a/label\n+++ b/label\n"
            + "@@ -0,0 +1 @@\n+two\n"
        let files = AppModel.parseUnifiedDiff(patch)
        #expect(files.map(\.path) == ["label\u{20}", "label"])

        // No ---/+++ rows for a mode change: the diff anchor supplies the path.
        let modeOnly = "diff --git a/label\u{20} b/label\u{20}\nold mode 100644\nnew mode 100755\n"
        #expect(AppModel.parseUnifiedDiff(modeOnly).map(\.path) == ["label\u{20}"])
    }

    @Test func headerTimestampTabIsCutSeparatelyFromTheName() {
        // GNU-style tab timestamp: the tab is a separator, never part of the
        // name; the name's own trailing space stays byte-for-byte.
        let patch = "diff --git a/note\u{20} b/note\u{20}\n"
            + "--- a/note\u{20}\t2026-11-28 10:00:00 +0000\n"
            + "+++ b/note\u{20}\t2026-11-28 10:00:00 +0000\n@@ -1 +1 @@\n-a\n+b\n"
        #expect(AppModel.parseUnifiedDiff(patch).map(\.path) == ["note\u{20}"])
    }

    @Test func renameToTrailingSpaceNameIsPreserved() {
        let patch = "diff --git a/x b/x\nrename from x\nrename to label\u{20}\n"
        #expect(AppModel.parseUnifiedDiff(patch).map(\.path) == ["label\u{20}"])
    }

    // MARK: 4th review — entries modeled on real `git diff --binary` output
    // (git 2.53; the retained blocks are changes-fidelity-git-evidence.json,
    // fictional names). Some lines were shortened and file names changed, so
    // byte-exactness holds for the header/marker structures under test, not
    // for every byte Git printed. Assertions compare UTF-8 bytes, never a
    // Unicode-normalised String.

    private func bytes(_ s: String) -> [UInt8] { Array(s.utf8) }
    private let acute = "\u{301}"

    @Test func singlePathHeadersWithBSlashInTheNameKeepTheWholeName() {
        // Mode-only (both directions) and binary entries have no ---/+++ rows:
        // the repeated `a/X b/X` header is the only source of the path. The
        // first " b/" is inside the name, so it is not the boundary.
        let patch = "diff --git a/docs b/bin.dat b/docs b/bin.dat\n"
            + "index bac52ff4cb8c2886e35bd838a2cba00b9467adf5..12816dad602978b807292f189c434e0a83a66397 100644\n"
            + "GIT binary patch\nliteral 5\nMcmYew%wuo@00kcbd;kCd\n\nliteral 5\nMcmYew%wuo_00kZadjJ3c\n\n"
            + "diff --git a/docs b/down b/docs b/down\nold mode 100755\nnew mode 100644\n"
            + "diff --git a/docs b/edit.txt b/docs b/edit.txt\nindex 5626abf..f719efd 100644\n"
            + "--- a/docs b/edit.txt\t\n+++ b/docs b/edit.txt\t\n@@ -1 +1 @@\n-one\n+two\n"
            + "diff --git a/docs b/tool b/docs b/tool\nold mode 100644\nnew mode 100755\n"
        let files = AppModel.parseUnifiedDiff(patch)
        #expect(files.map { bytes($0.path) } == ["docs b/bin.dat", "docs b/down", "docs b/edit.txt", "docs b/tool"].map(bytes))
        #expect(files.map(\.added) == [0, 0, 1, 0] && files.map(\.removed) == [0, 0, 1, 0])
    }

    @Test func nameStartingWithCombiningScalarLosesExactlyTwoPrefixBytes() {
        // core.quotePath=false: `/` + U+0301 is ONE Character, so the "a/"/"b/"
        // strip and the " b/" boundary must work on bytes.
        let name = bytes(acute + "x")
        let edit = "diff --git a/\(acute)x b/\(acute)x\nindex b77b4eb..206b378 100644\n"
            + "--- a/\(acute)x\n+++ b/\(acute)x\n@@ -1,2 +1,2 @@\n x\n-y\n+z\n"
        #expect(AppModel.parseUnifiedDiff(edit).map { bytes($0.path) } == [name])
        // No ---/+++ rows (mode-only): only the equal-halves header names it.
        let mode = "diff --git a/\(acute)mode b/\(acute)mode\nold mode 100644\nnew mode 100755\n"
        #expect(AppModel.parseUnifiedDiff(mode).map { bytes($0.path) } == [bytes(acute + "mode")])
        // Rename: the delimiter before the name is a space, not a slash.
        let rename = "diff --git a/\(acute)old b/\(acute)new\nsimilarity index 100%\n"
            + "rename from \(acute)old\nrename to \(acute)new\n"
        #expect(AppModel.parseUnifiedDiff(rename).map { bytes($0.path) } == [bytes(acute + "new")])
        // Default quotePath: Git C-quotes it, and the decoded path has the same bytes.
        let quoted = "diff --git \"a/\\314\\201mode\" \"b/\\314\\201mode\"\nold mode 100644\nnew mode 100755\n"
        #expect(AppModel.parseUnifiedDiff(quoted).map { bytes($0.path) } == [bytes(acute + "mode")])
    }

    @Test func cQuotedTabBeforeCombiningScalarKeepsTheTabByte() {
        // core.quotePath=false: a name holding TAB + U+0301 is still C-quoted
        // (the TAB forces quoting) while its non-ASCII bytes stay raw. In
        // String terms `\t` + U+0301 is ONE Character, so only a byte-wise
        // unquote keeps the TAB and the combining scalar.
        let expected = [UInt8](arrayLiteral: 0x09, 0xCC, 0x81)
        let rawQuoted = "diff --git \"a/\\t\u{301}\" \"b/\\t\u{301}\"\nold mode 100644\nnew mode 100755\n"
        #expect(AppModel.parseUnifiedDiff(rawQuoted).map { bytes($0.path) } == [expected])
        // The escaped form Git prints with the default quotePath decodes to the
        // same bytes: octal escapes are unchanged by this fix.
        let octalQuoted = "diff --git \"a/\\t\\314\\201\" \"b/\\t\\314\\201\"\nold mode 100644\nnew mode 100755\n"
        #expect(AppModel.parseUnifiedDiff(octalQuoted).map { bytes($0.path) } == [expected])
        // The same quoted name in a `---`/`+++` header: the timestamp delimiter
        // is a raw TAB byte, never the escaped one inside the name.
        let header = "diff --git \"a/\\t\u{301}\" \"b/\\t\u{301}\"\n"
            + "--- \"a/\\t\u{301}\"\t2026-11-28 10:00:00 +0000\n"
            + "+++ \"b/\\t\u{301}\"\t2026-11-28 10:00:00 +0000\n@@ -1 +1 @@\n-a\n+b\n"
        #expect(AppModel.parseUnifiedDiff(header).map { bytes($0.path) } == [expected])
    }

    @Test func renameAndCopyHeadersAreDecidedByTheirOwnRows() {
        // `a/u b/v b/u b/v` also splits into equal halves, but it is a rename:
        // the rename rows, not the header guess, name the file.
        let ambiguous = "diff --git a/u b/v b/u b/v\nsimilarity index 100%\nrename from u\nrename to v b/u b/v\n"
        #expect(AppModel.parseUnifiedDiff(ambiguous).map(\.path) == ["v b/u b/v"])
        // The same ambiguity for a copy, from the retained fixture bytes
        // (ambiguous_headers_copy). The header alone fits `a/X b/X` with
        // X = "u b/v", so the generic equal-halves fallback would name the
        // file "u b/v"; only the byte-identical `copy to` row names it
        // "v b/u b/v". A src→dst sample could not tell these parsers apart.
        let copy = "diff --git a/u b/v b/u b/v\nsimilarity index 100%\ncopy from u\ncopy to v b/u b/v\n"
        #expect(AppModel.parseUnifiedDiff(copy).map(\.path) == ["v b/u b/v"])
        let headerOnly = "diff --git a/u b/v b/u b/v\nold mode 100644\nnew mode 100755\n"
        #expect(AppModel.parseUnifiedDiff(headerOnly).map(\.path) == ["u b/v"])
    }

    @Test func noNewlineMarkerAnnotatesItsLineInEveryDirection() throws {
        // LF removed (the marker annotates the +a line), LF appended (it
        // annotates the -a line), unchanged last line without LF (context),
        // and both sides without LF.
        let patch = "diff --git a/lf.txt b/lf.txt\n--- a/lf.txt\n+++ b/lf.txt\n@@ -1 +1 @@\n-a\n+a\n\\ No newline at end of file\n"
            + "diff --git a/nolf.txt b/nolf.txt\n--- a/nolf.txt\n+++ b/nolf.txt\n@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n"
            + "diff --git a/ctx.txt b/ctx.txt\n--- a/ctx.txt\n+++ b/ctx.txt\n@@ -1,3 +1,3 @@\n-p\n+P\n q\n r\n\\ No newline at end of file\n"
            + "diff --git a/both.txt b/both.txt\n--- a/both.txt\n+++ b/both.txt\n@@ -1,2 +1,2 @@\n-m\n-n\n\\ No newline at end of file\n+M\n+N\n\\ No newline at end of file\n"
        let files = AppModel.parseUnifiedDiff(patch)
        try #require(files.count == 4)
        func marks(_ i: Int) -> [DiffLineKind: [Bool]] {
            Dictionary(grouping: files[i].hunks.flatMap(\.lines), by: \.kind).mapValues { $0.map(\.noNewlineAtEnd) }
        }
        // Counts are the real +/- lines only; the marker is never one.
        #expect(files.map(\.added) == [1, 1, 1, 2] && files.map(\.removed) == [1, 1, 1, 2])
        #expect(files.map { $0.hunks.flatMap(\.lines).count } == [2, 2, 4, 4])
        #expect(marks(0) == [.remove: [false], .add: [true]])
        #expect(marks(1) == [.remove: [true], .add: [false]])
        #expect(marks(2) == [.remove: [false], .add: [false], .context: [false, true]])
        #expect(marks(3) == [.remove: [false, true], .add: [false, true]])
    }

    @Test func noNewlineAnnotationAddsNoPreviewRowAndSurvivesShortening() throws {
        let patch = "diff --git a/both.txt b/both.txt\n--- a/both.txt\n+++ b/both.txt\n@@ -1,2 +1,2 @@\n-m\n-nnnnnnnnnnnn\n\\ No newline at end of file\n+M\n+Nnnnnnnnnnnn\n\\ No newline at end of file\n"
        let files = AppModel.parseUnifiedDiff(patch)
        let whole = TurnChangesPreview(files: files)
        // file + hunk + four lines: the marker draws no row, count or omission.
        #expect(whole.rows.count == 6 && whole.omittedLines == 0 && whole.isComplete)
        #expect(whole.rows.compactMap(\.line).map(\.noNewlineAtEnd) == [false, true, false, true])
        let clipped = TurnChangesPreview(files: files, maxLineBytes: 5)
        #expect(clipped.shortenedLines == 2)
        #expect(clipped.rows.compactMap(\.line).map(\.noNewlineAtEnd) == [false, true, false, true])
    }

    // MARK: preserved contracts (guards, not regressions)

    @Test func crlfLineEndsStillNeverEnterAName() {
        let patch = "diff --git a/f.txt b/f.txt\r\n--- a/f.txt\r\n+++ b/f.txt\r\n"
            + "@@ -1 +1 @@\r\n-a\r\n+b\r\n"
        let files = AppModel.parseUnifiedDiff(patch)
        #expect(files.map(\.path) == ["f.txt"])
        #expect(files[0].added == 1 && files[0].removed == 1)
    }

    @Test func quotedOctalPlainGnuAndDevNullContractsAreUnchanged() {
        let quoted = "diff --git \"a/\\303\\251.txt\" \"b/\\303\\251.txt\"\n"
            + "--- \"a/\\303\\251.txt\"\n+++ \"b/\\303\\251.txt\"\n@@ -1 +1 @@\n-old\n+new\n"
        #expect(AppModel.parseUnifiedDiff(quoted).first?.path == "é.txt")
        let plain = "diff -ruN /b/a.js /r/a.js\n"
            + "--- /b/a.js\u{20}\t2026-07-08 10:00:00 +0300\n+++ /r/a.js\u{20}\t2026-07-08 10:05:00 +0300\n"
            + "@@ -1,2 +1,2 @@\n const a = 1;\n-b\n+c\n"
        #expect(AppModel.parseUnifiedDiff(plain).map(\.path) == ["/r/a.js\u{20}"])
        let deleted = "diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\n"
            + "--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n"
        #expect(AppModel.parseUnifiedDiff(deleted).first?.path == "gone.txt")
    }
}
