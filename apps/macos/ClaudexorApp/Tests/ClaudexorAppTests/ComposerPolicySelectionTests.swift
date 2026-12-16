import Testing
@testable import ClaudexorApp

@Suite struct ComposerPolicySelectionTests {
    @Test func browserKeepsAccessAndWebOffWithoutReplacingSelections() {
        var policy = ComposerBrowserPolicy(
            selectedAccess: .workspaceWrite,
            selectedWebPolicy: "off",
            browserArmed: true
        )
        #expect(ComposerBrowserPolicy.browserArmed(true, afterAvailability: true))
        #expect(policy.effectiveBrowserArmed)
        #expect(policy.selectedAccess == .workspaceWrite)
        #expect(policy.selectedWebPolicy == "off")
        #expect(policy.effectiveAccess == .workspaceWrite)
        #expect(policy.effectiveWebPolicy == "off")
        #expect(policy.requestProjection == .init(access: nil, web: "off", browser: true))

        policy.browserArmed = false
        #expect(policy.effectiveAccess == .workspaceWrite)
        #expect(policy.effectiveWebPolicy == "off")
        #expect(policy.requestProjection == .init(access: nil, web: "off", browser: false))
    }

    @Test func explicitlySelectedFullSurvivesBrowserReversal() {
        var policy = ComposerBrowserPolicy(
            selectedAccess: .full,
            selectedWebPolicy: "live",
            browserArmed: true
        )
        #expect(policy.requestProjection == .init(access: "full", web: "live", browser: true))
        policy.browserArmed = false
        #expect(policy.effectiveAccess == .full)
        #expect(policy.effectiveWebPolicy == "live")
        #expect(policy.requestProjection == .init(access: "full", web: "live", browser: false))
    }

    @Test func readOnlyIntentDisarmsBrowser() {
        #expect(!ComposerBrowserPolicy.browserArmed(true, afterSelecting: .ask))
        #expect(!ComposerBrowserPolicy.browserArmed(true, afterSelecting: .plan))
        #expect(ComposerBrowserPolicy.browserArmed(true, afterSelecting: .agent))
    }

    @Test func unavailableBrowserRestoresSelectedAccessAndWebBeforeViewStateCatchesUp() {
        let policy = ComposerBrowserPolicy(
            selectedAccess: .workspaceWrite,
            selectedWebPolicy: "off",
            browserArmed: true,
            browserAvailable: false
        )

        #expect(!policy.effectiveBrowserArmed)
        #expect(policy.effectiveAccess == .workspaceWrite)
        #expect(policy.effectiveWebPolicy == "off")
        #expect(!ComposerBrowserPolicy.browserArmed(true, afterAvailability: false))
    }
}
