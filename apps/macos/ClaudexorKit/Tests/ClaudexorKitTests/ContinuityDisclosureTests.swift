import Foundation
import Testing
@testable import ClaudexorKit

/// Continuity disclosure one-liner (INV-137/D21): the Swift port of the
/// engine's `continuityLabel` must read the SAME sentence as the CLI. A `packet`,
/// a moved session and a failed delivery disclose; an ordinary start or resume does not.
@Suite struct ContinuityDisclosureTests {
    private func c(_ kind: String, turns: Int = 0, summarized: Bool = false,
                   from: LaneSwitchedFrom? = nil, degraded: Bool? = nil) -> ThreadTurnContinuity {
        ThreadTurnContinuity(kind: kind, packetTurns: turns, summarized: summarized, laneSwitchedFrom: from,
                             degraded: degraded)
    }

    @Test func failedDeliveryDisclosesWhateverTheKind() {
        let line = "earlier messages could not be passed to the model"
        #expect(c("fresh", degraded: true).disclosure == line)
        for kind in ["fresh", "packet", "native_resume"] {
            #expect(c(kind, from: .init(harness: "claude", profileId: "a"), degraded: true).disclosure
                == line + " · switched from claude (a)")
        }
    }

    /// A turn from an engine that does not send the key decodes and stays as quiet as before.
    @Test func degradedIsOptionalOnTheWire() throws {
        let turn = { (extra: String) in
            try JSONDecoder().decode(ThreadTurnContinuity.self, from: Data(
                #"{"kind":"fresh","packetTurns":0,"summarized":false,"laneSwitchedFrom":null\#(extra)}"#.utf8))
        }
        #expect(try turn("").disclosure == nil)
        #expect(try turn(#","degraded":true"#).disclosure
            == "earlier messages could not be passed to the model")
    }

    @Test func nativeResumeAndFreshDiscloseNothing() {
        #expect(c("native_resume", turns: 3).disclosure == nil)
        #expect(c("fresh").disclosure == nil)
    }

    @Test func packetDisclosesTurnCount() {
        #expect(c("packet", turns: 1).disclosure == "continued with thread context · 1 turn")
        #expect(c("packet", turns: 4).disclosure == "continued with thread context · 4 turns")
    }

    @Test func movedSessionDisclosesNativeResumeOnAnotherLane() {
        #expect(c("native_resume", from: .init(harness: "claude", profileId: "proton14")).disclosure
            == "continued natively on another account · session moved from proton14")
        #expect(c("native_resume", from: .init(harness: "claude", profileId: nil)).disclosure
            == "continued natively on another account · session moved from claude")
    }

    @Test func packetAppendsCondensedAndLaneSwitch() {
        #expect(c("packet", turns: 2, from: .init(harness: "codex", profileId: "a")).disclosure
            == "continued with thread context · 2 turns · switched from codex (a)")
        let note = c("packet", turns: 6, summarized: true,
                     from: .init(harness: "codex", profileId: nil)).disclosure
        #expect(note == "continued with thread context · 6 turns (older turns condensed) · switched from codex")
    }
}
