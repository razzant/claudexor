import Foundation
import ClaudexorKit
import Testing
@testable import ClaudexorApp

/// The `oauth_url_input` sign-in card's pure rules. The card itself is SwiftUI
/// and has no headless test here, so every decision it makes about the vendor's
/// one-shot window lives in `AuthSheetPresentation` and is pinned below.
@Suite struct AuthSheetSignInCardTests {
    /// The card names the PRODUCT, never the binary. Antigravity ships as `agy`
    /// on disk; a user signing in has no idea what `agy` is.
    @Test func signInCardNamesTheProductNotTheBinary() {
        let card = AuthSheetPresentation.loginDisclosureCard(harness: .agy)
        #expect(card.vendor == "Antigravity")
        #expect(card.vendor != SetupHarness.agy.rawValue)
        // Only codex has a second app-server flow to switch to.
        #expect(!card.offersBrowserCallback)
        // No login card may fall back to showing a raw harness id as the vendor.
        for harness in SetupHarness.allCases {
            let vendor = AuthSheetPresentation.loginDisclosureCard(harness: harness).vendor
            #expect(vendor != harness.rawValue)
            #expect(!vendor.isEmpty)
        }
        #expect(AuthSheetPresentation.loginDisclosureCard(harness: .codex).offersBrowserCallback)
    }

    /// The deadline may only close a window that is still WAITING for a code.
    /// Once a value reached the daemon (or is on its way), the vendor owns the
    /// exchange: lapsing there would re-issue the login, cancel the job, and
    /// burn a one-time code that had already been accepted.
    @Test func deliveredCodeOutranksTheDeadline() {
        #expect(AuthSheetPresentation.deadlineMayLapse(codeDelivered: false, sending: false))
        #expect(!AuthSheetPresentation.deadlineMayLapse(codeDelivered: true, sending: false))
        #expect(!AuthSheetPresentation.deadlineMayLapse(codeDelivered: false, sending: true))
        #expect(!AuthSheetPresentation.deadlineMayLapse(codeDelivered: true, sending: true))
    }

    /// A lapsed link is dead, so every control acting on it explains that one
    /// cause (INV-134) instead of looking clickable, and VoiceOver hears both
    /// the address and its expiry — the label must never REPLACE the URL.
    @Test func lapsedLinkIsNamedDeadEverywhereItIsOffered() {
        #expect(AuthSheetPresentation.lapsedSignInLinkHelp.contains("expired"))
        let url = "https://accounts.google.com/o/oauth2/auth?client_id=x"
        let live = AuthSheetPresentation.signInLinkLabel(url: url, lapsed: false)
        let dead = AuthSheetPresentation.signInLinkLabel(url: url, lapsed: true)
        #expect(live.contains(url))
        #expect(dead.contains(url))
        #expect(live != dead)
        #expect(dead.localizedCaseInsensitiveContains("expired"))
    }

    /// One deadline, one clock. While the paste card is on screen it owns the
    /// countdown (it sits beside the field the deadline governs); the setup-job
    /// panel yields so the same fact is not ticked twice on one sheet.
    @Test func onlyOneSurfaceCountsDownTheSignInWindow() {
        #expect(!AuthSheetPresentation.jobPanelShowsDeadline(
            disclosureFlow: .oauthUrlInput, phase: .awaitingUser))
        // No card on screen (or a flow whose card draws no countdown): the
        // panel is the only owner left and keeps rendering it.
        #expect(AuthSheetPresentation.jobPanelShowsDeadline(
            disclosureFlow: nil, phase: .awaitingUser))
        #expect(AuthSheetPresentation.jobPanelShowsDeadline(
            disclosureFlow: .oauthUrl, phase: .awaitingUser))
        #expect(AuthSheetPresentation.jobPanelShowsDeadline(
            disclosureFlow: .chatgptDeviceCode, phase: .awaitingUser))
        #expect(AuthSheetPresentation.jobPanelShowsDeadline(
            disclosureFlow: .oauthUrlInput, phase: .verifying))
    }

    /// The automatic replacement is BOUNDED. Uncapped, a user who stepped away
    /// collected a fresh detached vendor login every 60 s, each one silently
    /// invalidating the code the previous link was still showing.
    @Test func automaticLinkReplacementIsBoundedAndUserPressesReArmIt() {
        var budget = AuthSheetPresentation.ReissueBudget()
        #expect(budget.armed)

        // Unattended replacements spend the budget and do not renew it.
        for _ in 0..<AuthSheetPresentation.ReissueBudget.automaticLimit {
            budget.spend(automatic: true)
        }
        #expect(!budget.armed)
        budget.spend(automatic: true)
        #expect(!budget.armed)

        // A user pressing "Get a new link" proves someone is watching.
        budget.spend(automatic: false)
        #expect(budget.armed)
    }

    /// The lapsed copy must not promise a replacement link in the branch that
    /// is not issuing one — reachable both when the card mounts on an already
    /// expired job and when the automatic budget above is spent.
    @Test func lapsedCopyPromisesAFreshLinkOnlyWhenOneIsComing() {
        let replacing = AuthSheetPresentation.lapsedWindowMessage(replacing: true)
        let dead = AuthSheetPresentation.lapsedWindowMessage(replacing: false)
        #expect(replacing != dead)
        for message in [replacing, dead] {
            #expect(message.contains("cannot be extended"))
            #expect(message.contains("dead"))
        }
        #expect(replacing.localizedCaseInsensitiveContains("issuing a fresh one"))
        #expect(!dead.localizedCaseInsensitiveContains("issuing"))
        #expect(dead.localizedCaseInsensitiveContains("get a new link"))
    }

    /// Login copy follows the presence-aware engine fact instead of promising
    /// an in-app link for a harness that requires external attach.
    @Test func loginTooltipUsesTheDeclaredTransport() {
        for family in [HarnessFamily.agy, .claude, .codex, .cursor] {
            let start = AuthSheetPresentation.nativeLoginHelp(
                family: family, verified: false, setupLogin: .inApp)
            let manage = AuthSheetPresentation.nativeLoginHelp(family: family, verified: true)
            #expect(start.contains(family.label))
            #expect(manage.contains(family.label))
            #expect(start.contains("in this sheet"))
            #expect(start != manage)
        }
        #expect(AuthSheetPresentation.nativeLoginHelp(
            family: .agy, verified: false, setupLogin: .externalTerminal)
            .contains("attached terminal"))
        #expect(AuthSheetPresentation.nativeLoginHelp(
            family: .agy, verified: false, setupLogin: .unavailable)
            .contains("no managed"))
        // #793: an account refused where it is is managed, never called verified or cured by a login.
        let refused = AuthSheetPresentation.nativeLoginHelp(
            family: .agy, verified: false, refused: true, setupLogin: .inApp)
        #expect(refused.contains("does not change where this account is available"))
        #expect(!refused.contains("verified") && !refused.contains("sign-in"))
    }

    /// #793: a refused account's login only manages it, so its button is neither the
    /// filled primary nor marked with a checkmark; every other target keeps its own.
    @Test func refusedAccountLoginIsNeverTheMarkedPrimary() {
        #expect(AuthSheetPresentation.nativeLoginButton(verified: false, refused: true)
            == .init(title: "Manage Login", symbol: "person.crop.circle", prominent: false))
        #expect(AuthSheetPresentation.nativeLoginButton(verified: false, refused: false)
            == .init(title: "Log in", symbol: "person.crop.circle.badge.checkmark", prominent: true))
        #expect(AuthSheetPresentation.nativeLoginButton(verified: true, refused: false)
            == .init(title: "Manage Login", symbol: "person.crop.circle.badge.checkmark", prominent: true))
    }

    /// #793 on a profile sheet: the refusal reads in the Accounts row's words, as the
    /// last one while Accounts readiness is stale; any other status stays raw.
    @Test func profileReadinessNamesTheRefusalAndItsAge() throws {
        let sentence = "Not available in your location. Last checked 2026-12-12T10:00:00.000Z."
        func status(_ availability: String, _ verification: String, reason: String? = nil)
            throws -> CredentialProfileEntry.Status {
            try JSONDecoder().decode(CredentialProfileEntry.Status.self, from: Data("""
                {"availability":"\(availability)","verification":"\(verification)",
                 "verification_source":"vendor","detail":"\(sentence)"
                 \(reason.map { ",\"verification_reason\":\"\($0)\"" } ?? "")}
                """.utf8))
        }
        let refused = try status("available", "failed", reason: "unsupported_location")
        let fresh = AuthSheetPresentation.profileReadiness(refused, fresh: true)
        #expect(fresh.line == "Signed in — not available in this location" && fresh.detail == sentence)
        let stale = AuthSheetPresentation.profileReadiness(refused, fresh: false)
        #expect(stale.line == "Readiness unknown — last check: signed in, not available in this location")
        #expect(stale.detail == "Last known: " + sentence)
        let others = try [status("available", "failed"), status("unknown", "not_run", reason: "unsupported_location")]
        for other in others {
            for isFresh in [true, false] {
                let readiness = AuthSheetPresentation.profileReadiness(other, fresh: isFresh)
                #expect(readiness.line == "\(other.availability) · verification \(other.verification)")
                #expect(readiness.detail == sentence)
            }
        }
    }

    /// #793: beside the account's current refusal, a job's message names the exact
    /// sentence the readiness panel shows instead of quoting it again; every other
    /// word stays, and anything short of that exact sentence is left whole.
    @Test func jobMessageNamesTheRefusalShownAbove() {
        let sentence = "Your current account is not eligible for Antigravity, because it is not "
            + "currently available in your location."
        let tail = "agy login command failed. Last output: printmode.go:298] Print mode: eligibility check failed: "
            + "Eligibility check failed: "
        #expect(AuthSheetPresentation.jobMessage(tail + sentence, refusalShown: sentence)
            == tail + "(the vendor's sentence shown above)")
        #expect(AuthSheetPresentation.jobMessage(tail + sentence, refusalShown: nil) == tail + sentence)
        #expect(AuthSheetPresentation.jobMessage(tail + sentence, refusalShown: "") == tail + sentence)
        let aged = sentence + " Last checked 2026-12-12T10:00:00.000Z."
        #expect(AuthSheetPresentation.jobMessage(tail + sentence, refusalShown: aged) == tail + sentence)
        let other = "agy login command failed. Last output: network unreachable"
        #expect(AuthSheetPresentation.jobMessage(other, refusalShown: sentence) == other)
    }

    /// #793: Retry follows the setup job's OWN account (harness and resolved profile),
    /// whichever sheet shows it. A recovered job of refused `a` offers none on its own
    /// sheet, the family sheet or account `b`'s, and its message names the sentence
    /// only beside `a`'s own current readiness. A job of `b`, or of another harness's
    /// same-named account, keeps its ordinary Retry, even beside refused `a`.
    @Test func retryFollowsTheSetupJobsOwnRefusedAccount() throws {
        let sentence = "Your current account is not eligible for Antigravity, because it is not "
            + "currently available in your location."
        func entry(_ harness: String, _ id: String, refused: Bool) -> String {
            """
            {"profile":{"profile_id":"\(id)","harness_id":"\(harness)","display_name":"\(id)",
              "credential_kind":"config_dir_login","enabled":true},
             "status":{"availability":"available","verification":"\(refused ? "failed" : "passed")",
              "verification_source":"vendor","detail":"\(refused ? sentence : "Accepted.")"
              \(refused ? ",\"verification_reason\":\"unsupported_location\"" : "")},
             "identity":null}
            """
        }
        let rows = [entry("agy", "a", refused: true), entry("agy", "b", refused: false),
                    entry("cursor", "a", refused: false)]
        let accounts = try JSONDecoder().decode(
            [CredentialProfileEntry].self, from: Data("[\(rows.joined(separator: ","))]".utf8))
        func login(_ harness: SetupHarness, _ profileId: String) -> SetupJob {
            SetupJob(jobId: "setup-\(profileId)", harness: harness, action: .login, state: .failed,
                phase: .completed, message: "agy login command failed. Last output: " + sentence,
                createdAt: "2026-12-12T10:00:00Z", profileId: profileId)
        }
        func refusal(_ job: SetupJob, sheet: String?, harness: String = "agy", fresh: Bool = true)
            -> AuthSheetPresentation.JobRefusal {
            AuthSheetPresentation.jobRefusal(job, sheetHarnessId: harness, sheetProfileId: sheet,
                accounts: accounts, readinessFresh: fresh)
        }
        let a = login(.agy, "a"), b = login(.agy, "b")
        #expect(a.canRetry && b.canRetry)
        // Its own sheet: no Retry; the sentence is named only while the panel above shows it current.
        #expect(refusal(a, sheet: "a") == .init(retryOffered: false, refusalShown: sentence))
        #expect(refusal(a, sheet: "a", fresh: false) == .init(retryOffered: false, refusalShown: nil))
        // The family sheet and another account's sheet: still no Retry, and the message stays whole.
        for sheet in [nil, "b"] as [String?] {
            let shown = refusal(a, sheet: sheet)
            #expect(shown == .init(retryOffered: false, refusalShown: nil))
            #expect(AuthSheetPresentation.jobMessage(a.message, refusalShown: shown.refusalShown) == a.message)
        }
        // An unrefused account's job keeps the ordinary Retry, whichever sheet shows it.
        for sheet in [nil, "a", "b"] as [String?] { #expect(refusal(b, sheet: sheet) == .init()) }
        // The match includes the job's harness: a same-named account elsewhere is not refused.
        #expect(refusal(login(.cursor, "a"), sheet: "a", harness: "cursor") == .init())
    }

    /// Recheck ran `refreshAuthReadinessAfterSetupLifecycle`, which returns
    /// false immediately for a family with no default credential store — so
    /// Antigravity reported "check failed … reconnect the engine" every time,
    /// including right after a successful login. A check that never ran must
    /// not be reported as a failure, nor as a probe that completed.
    @Test func recheckTellsTheTruthForAFamilyWithNoDefaultStore() {
        let agy = AuthSheetPresentation.recheckStatus(
            family: .agy, profileId: nil, job: nil, succeeded: true)
        #expect(agy.contains("Antigravity"))
        #expect(!agy.localizedCaseInsensitiveContains("failed"))
        #expect(agy.localizedCaseInsensitiveContains("no default login store"))
        #expect(agy.localizedCaseInsensitiveContains("accounts were refreshed"))

        // A REAL failure of that accounts refresh still says so, without
        // claiming a source-targeted probe was run.
        let agyFailed = AuthSheetPresentation.recheckStatus(
            family: .agy, profileId: nil, job: nil, succeeded: false)
        #expect(agyFailed.localizedCaseInsensitiveContains("could not refresh"))
        #expect(!agyFailed.contains("Exact auth-readiness check"))

        // Families that DO have a default store keep their existing wording.
        for family in [HarnessFamily.claude, .codex, .cursor] {
            #expect(AuthSheetPresentation.recheckStatus(
                family: family, profileId: nil, job: nil, succeeded: true)
                == "Exact auth-readiness check completed for \(family.label).")
            #expect(AuthSheetPresentation.recheckStatus(
                family: family, profileId: nil, job: nil, succeeded: false)
                == "Exact auth-readiness check failed for \(family.label). Reconnect the engine and try again.")
        }

        // A PROFILE sheet always has an exact store to read, agy included.
        #expect(AuthSheetPresentation.recheckStatus(
            family: .agy, profileId: "work", job: nil, succeeded: true)
            == "Account readiness refreshed for this Antigravity profile.")
    }

    /// Submit stays off for a lapsed window: retyping cannot reach a vendor
    /// that stopped listening, so the card names the cause and offers a link.
    @Test func lapsedWindowRefusesAnotherPasteAndSaysWhy() {
        let lapsed = AuthSheetPresentation.SignInCodeAvailability(
            windowLapsed: true, sending: false, codeField: "123456")
        #expect(!lapsed.enabled)
        #expect(lapsed.blockedReason == .windowLapsed)
        #expect(lapsed.help.localizedCaseInsensitiveContains("new link"))
    }
}
