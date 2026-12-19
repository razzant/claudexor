import Testing
@testable import ClaudexorApp

/// Presentation-level contract for the shared row component (UI cut 3 §1). The
/// owner-round-3 bug was a detail line WRAPPING into fragments that interleaved
/// the trailing control columns — so the load-bearing, testable rule is the
/// single-line derivation the identity block applies to every detail.
@Suite struct AlignedListRowTests {
    @Test func detailRendersItsSingleLineFormButKeepsFullTextForHelp() {
        for (text, line) in [
            ("line one\nline two", "line one line two"),
            ("63% used · resets Jul 25", "63% used · resets Jul 25"),
            ("63% used\n· resets\nJul 25", "63% used · resets Jul 25"),
            ("a\t\tb   c\r\nd", "a b c d"),
            ("  leading and trailing  ", "leading and trailing"),
            ("", ""),
        ] {
            let detail = AlignedRowDetail(0, text, emphasis: .warning)
            #expect(detail.singleLine == line)
            #expect(detail.text == text)
            #expect(detail.emphasis == .warning)
        }
    }

    @Test func aDetailStaysOnOneLineUnlessItsCallSiteBoundsAWrap() {
        #expect(AlignedRowDetail(0, "quota").lineLimit == 1)
        let bounded = AlignedRowDetail(100, "one\ntwo", lineLimit: 3)
        #expect(bounded.lineLimit == 3)
        // A bounded wrap still collapses forced line breaks: only the width wraps it.
        #expect(bounded.singleLine == "one two")
    }

    @Test func badgesCarryOptionalHelpAsTypedPresentationData() {
        let badge = AlignedRowBadge("claude", help: "Harness family badge")
        #expect(badge.help == "Harness family badge")
        #expect(AlignedRowBadge("claude").help == nil)
    }
}
