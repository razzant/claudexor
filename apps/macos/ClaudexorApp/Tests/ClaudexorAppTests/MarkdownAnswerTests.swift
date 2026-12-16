import Foundation
import SwiftUI
import Testing
@testable import ClaudexorApp

/// W22 acceptance fixtures: the final-answer markdown honestly supports
/// headings / lists / fenced code / links, and — since #24 — GFM pipe tables.
/// Everything else still degrades to readable paragraphs.
@MainActor
@Suite struct MarkdownAnswerTests {
    @Test func headingsSplitIntoTypedBlocks() {
        let blocks = MarkdownOutputView.parse("# Title\n\nBody text")
        #expect(blocks.map(\.kind) == [.heading(1), .paragraph])
        #expect(blocks.first?.text == "Title")
    }

    @Test func listsKeepOneRowPerItemIncludingOrdered() {
        let blocks = MarkdownOutputView.parse("- alpha\n- beta\n\n1. one\n2. two")
        #expect(blocks.map(\.kind) == [.list, .list])
        #expect(blocks[0].text == "• alpha\n• beta")
        #expect(blocks[1].text == "• one\n• two")
    }

    @Test func fencedCodePreservesNewlinesAndNeverParsesInline() throws {
        let source = "let a = 1\nlet b = 2\n// **literal** [link](https://example.com/spec)"
        let markdown = "```\n\(source)\n```"
        let blocks = MarkdownOutputView.parse(markdown)
        #expect(blocks.map(\.kind) == [.code])
        #expect(blocks.first?.text == source)
        guard case .prose(let doc) = ProseBuilder.segments(markdown, style: .init()).first?.content else {
            Issue.record("Missing code block")
            return
        }
        let range = (doc.text.string as NSString).range(of: source)
        try #require(range.location != NSNotFound)
        doc.text.enumerateAttribute(.link, in: range) { link, _, _ in #expect(link == nil) }
    }

    @Test func unsupportedScopedFilesRevealWhileOutOfScopeFilesStayRefused() throws {
        let base = NSTemporaryDirectory() + "markdown-link-" + UUID().uuidString
        try FileManager.default.createDirectory(atPath: base, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: base) }
        let executable = base + "/tool.command"
        try Data("#!/bin/sh".utf8).write(to: URL(fileURLWithPath: executable))

        #expect(MarkdownOutputView.localFileAction(executable, roots: [base]) == .reveal(path: executable))
        if case .refuse = MarkdownOutputView.localFileAction("/etc/hosts", roots: [base]) {} else {
            Issue.record("out-of-scope files must not be revealed")
        }
    }

    // MARK: - #24 GFM tables

    /// Pulls the single `.table` payload out of a block list, or nil.
    private func onlyTable(_ blocks: [MarkdownOutputView.MarkdownBlock]) -> MarkdownOutputView.MarkdownTable? {
        let tables = blocks.compactMap { block -> MarkdownOutputView.MarkdownTable? in
            if case .table(let t) = block.kind { return t }
            return nil
        }
        return tables.count == 1 ? tables.first : nil
    }

    @Test func simpleTableParsesHeaderAndRows() {
        let md = """
        | Mode | What it does |
        | --- | --- |
        | ask | Read-only answer |
        | plan | Read-only plan |
        """
        let blocks = MarkdownOutputView.parse(md)
        #expect(blocks.map(\.kind) == [.table(MarkdownOutputView.MarkdownTable(
            header: ["Mode", "What it does"],
            alignments: [.leading, .leading],
            rows: [["ask", "Read-only answer"], ["plan", "Read-only plan"]],
            truncatedRows: 0, truncatedColumns: 0))])
    }

    @Test func optionalOuterPipesAreEquivalent() {
        let withPipes = onlyTable(MarkdownOutputView.parse("| a | b |\n| --- | --- |\n| 1 | 2 |"))
        let without = onlyTable(MarkdownOutputView.parse("a | b\n--- | ---\n1 | 2"))
        #expect(withPipes != nil)
        #expect(withPipes == without)
    }

    @Test func alignmentVariantsFromDelimiterRow() {
        let md = "| l | c | r |\n| :--- | :---: | ---: |\n| 1 | 2 | 3 |"
        let table = onlyTable(MarkdownOutputView.parse(md))
        #expect(table?.alignments == [.leading, .center, .trailing])
    }

    @Test func escapedPipeAndInlineCodePipeStayInsideOneCell() {
        // First body cell has an escaped pipe; second has a pipe inside code.
        let md = "| a | b |\n| --- | --- |\n| x \\| y | `p|q` |"
        let table = onlyTable(MarkdownOutputView.parse(md))
        #expect(table?.rows == [["x | y", "`p|q`"]])
    }

    @Test func inlineFormattingIsPreservedInCellText() {
        let md = "| col |\n| --- |\n| see [doc](https://example.com) **bold** |"
        let table = onlyTable(MarkdownOutputView.parse(md))
        #expect(table?.rows.first?.first == "see [doc](https://example.com) **bold**")
        // The cell text still yields a real link through the shared inline path.
        let parsed = MarkdownOutputView.inlineAttributed(table?.rows.first?.first ?? "")
        #expect(parsed.runs.contains { $0.link != nil })
    }

    @Test func invalidTableDelimiterPreservesTheParagraph() {
        for lines in [["| a | b |", "| just some prose here |"], ["| a | b |", "| --- |", "| 1 | 2 |"]] {
            let blocks = MarkdownOutputView.parse(lines.joined(separator: "\n"))
            #expect(blocks.map(\.kind) == [.paragraph])
            #expect(blocks.first?.text == lines.joined(separator: " "))
        }
    }

    @Test func bodyStopsAtFirstNonRowLine() {
        let md = """
        | a | b |
        | --- | --- |
        | 1 | 2 |
        | 3 | 4 |

        Trailing paragraph.
        """
        let blocks = MarkdownOutputView.parse(md)
        let table = onlyTable(blocks)
        #expect(table?.rows == [["1", "2"], ["3", "4"]])
        // The prose after the blank line is its own paragraph, not a table row.
        #expect(blocks.last.map { $0.kind == .paragraph && $0.text == "Trailing paragraph." } == true)
    }

    @Test func tableInsideSurroundingProseStaysSeparate() {
        let md = """
        Intro paragraph.

        | a | b |
        | --- | --- |
        | 1 | 2 |

        Outro paragraph.
        """
        let blocks = MarkdownOutputView.parse(md)
        #expect(blocks.map(\.kind) == [.paragraph, .table(MarkdownOutputView.MarkdownTable(
            header: ["a", "b"], alignments: [.leading, .leading],
            rows: [["1", "2"]], truncatedRows: 0, truncatedColumns: 0)), .paragraph])
        #expect(blocks.first?.text == "Intro paragraph.")
        #expect(blocks.last?.text == "Outro paragraph.")
    }

    @Test func tableShapedTextInsideFenceStaysCode() {
        let md = "```\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```"
        let blocks = MarkdownOutputView.parse(md)
        #expect(blocks.map(\.kind) == [.code])
        #expect(blocks.first?.text == "| a | b |\n| --- | --- |\n| 1 | 2 |")
    }

    @Test func midStreamHeaderStaysParagraphUntilDelimiterArrives() {
        // Header alone (delimiter not yet streamed) is not a table.
        let partial = MarkdownOutputView.parse("| a | b |")
        #expect(partial.map(\.kind) == [.paragraph])
        #expect(partial.first?.text == "| a | b |")
        // Once the complete delimiter row arrives, it becomes a table.
        let complete = MarkdownOutputView.parse("| a | b |\n| --- | --- |")
        #expect(onlyTable(complete)?.header == ["a", "b"])
    }

    @Test func rowColumnAndCellCapsBoundTheTable() {
        // Columns beyond the cap are clipped and disclosed.
        let wideCols = (0..<15).map { "c\($0)" }
        let headerLine = "| " + wideCols.joined(separator: " | ") + " |"
        let delimLine = "| " + wideCols.map { _ in "---" }.joined(separator: " | ") + " |"
        // Rows beyond the cap are clipped and disclosed.
        let bodyLines = (0..<105).map { r in
            "| " + wideCols.map { _ in "\(r)" }.joined(separator: " | ") + " |"
        }
        // One oversized cell exceeds the per-cell character cap.
        let bigCellRow = "| " + wideCols.enumerated().map { i, _ in
            i == 0 ? String(repeating: "x", count: 550) : "y"
        }.joined(separator: " | ") + " |"

        let md = ([headerLine, delimLine, bigCellRow] + bodyLines).joined(separator: "\n")
        let table = onlyTable(MarkdownOutputView.parse(md))
        #expect(table?.header.count == 12)
        #expect(table?.truncatedColumns == 3)
        #expect(table?.rows.count == 100)
        #expect(table?.truncatedRows == 6) // (maxRows + 5 body) + 1 bigCell row - maxRows
        // The oversized cell is bounded with an ellipsis.
        #expect(table?.rows.first?.first == String(repeating: "x", count: 500) + "…")
    }

    /// #24 (owner dogfood) regression: a row whose cell is far wider than the
    /// 320pt column clamp WRAPS to multiple lines, and the row used to OVERLAP
    /// the next row because the Grid's plain `.fixedSize()` locked its height to
    /// the single-line ideal. Row height can't be asserted headlessly (no window
    /// server under `swift test`), so this pins the two things that ARE testable:
    /// the parsed model retains the full multi-line-worthy cell (it is under the
    /// per-cell cap, so nothing is dropped), and the fixed view still builds.
    /// MANUAL CHECK: render this table in the app and confirm the tall wrapped
    /// row no longer collides with the row beneath it, in both themes.
    @Test func wrappingCellKeepsFullTextAndViewBuilds() throws {
        // A long single cell that will wrap well past 320pt but stays under the
        // 500-char per-cell cap, so the model must retain it verbatim.
        let longCell = Array(repeating: "wrapping cell text", count: 12).joined(separator: " ") // 227 chars, no edge space
        #expect(longCell.count < MarkdownOutputView.maxTableCellChars)
        let md = "| left | right |\n| --- | --- |\n| \(longCell) | short |\n| a | b |"
        let table = try #require(onlyTable(MarkdownOutputView.parse(md)))
        #expect(table.rows == [[longCell, "short"], ["a", "b"]])
        #expect(table.truncatedRows == 0)
        _ = MarkdownTableView(table: table, bodyFont: .body).body

        let clipped = MarkdownOutputView.MarkdownTable(
            header: ["a", "b"], alignments: [.leading, .trailing],
            rows: [["1", "2"]], truncatedRows: 2, truncatedColumns: 1)
        _ = MarkdownTableView(table: clipped, bodyFont: .callout).body
        let hint = try #require(MarkdownTableView.disclosure(for: clipped, overflowHint: "open the artifact"))
        #expect(hint.contains("2 more rows") && hint.contains("1 more column") && hint.contains("open the artifact"))
        _ = MarkdownOutputView(markdown: "| a | b |\n| --- | --- |\n| 1 | 2 |").body
    }
}
