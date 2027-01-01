# @claudexor/budget

## 6.13.0

### Minor Changes

- 0c8fbc5: Allow new Claude Code text requests to use Extra usage after every eligible subscription for that model runs out, including reserves. A pin keeps its account and still checks the pool. Permission starts off. Use `claudexor account-credits` or the account's Resources on macOS to grant or revoke it for a verified payer. Other clients need their own grant and must approve each request.

  On Team, remaining monthly member allowance permits an attempt when the shared balance is hidden. Anthropic can still refuse. Revocation leaves running sessions and provider billing settings unchanged. A run budget cannot cap provider credits, and a missing charge stays unknown.

  Claude's Opus and Sonnet weekly limits now inform routing even with Extra usage off. When the picker resolves a default or alias, Claudexor checks limits for the selected model.

  `claudexor profiles login claude <profile-id>` keeps the interactive login in your terminal. The daemon now tracks the sign-in so it can discard stale account information. To remove a managed Claude login or roll back its migration, Claudexor must be able to read the credit grant file and retire any grants first.

- 5037739: Choose how Claudexor uses individual subscriptions. The new controls are off by default.

  - `manual` requires a pin, even for a new turn in an existing thread. An eligible thread binding can stay on a `reserve` account. In the current pool order, even an ordinary account with a recent refusal ranks ahead of reserves.
  - Keep a percentage of a managed Claude Code, Codex or Antigravity login's week. The account refuses new work, pins included, when that share or less remains or the current reading is missing. Allow a margin for ongoing work and delayed readings. Claude setup tokens support roles only.
  - `prioritize_expiring_bonus` (Claude Code and Codex) orders unmarked accounts of one role by weekly bonus expiry. With `weekly_reset_first` enabled too, the earlier date wins. Redeeming a reset remains a separate action.
  - `skip_extra_usage` (Claude Code) leaves accounts known to have paid extra usage enabled to explicit pins. It does not change billing permissions.

  With or without these settings, Codex logins confirmed to share one allowance are judged together, and rotation skips the others after a usage limit. The highest weekly reserve saved on any of them applies to each, a disabled one included; roles, readings and dates come from enabled ones. Matching email addresses alone do not establish a shared allowance. A sign-in hides what polls had learned about the accounts it can change until a later poll.

  Removing the last account in `rotation_eligible` now returns 409 if it would open the pool to other enabled subscriptions. The same check applies when undoing an account migration. Change the list or disable the other eligible accounts first.

  The engine rechecks the harness's usage threshold before each new CLI launch. A retry that crosses it can move to another account or stop. When a reserve alone holds back included usage, Automatic does not switch to purchased credits, even on another account.

  `claudexor review` applies saved account rules and shared allowances from the daemon's journaled polls without starting a daemon. Details: "Rules for single accounts" in `docs/ARCHITECTURE.md`.

  Use `claudexor settings set harness.codex.account_policy '{"profileId":"work","role":"reserve","weeklyKeepPercent":20}'` or **Selection** in the macOS account row. Supply only the fields you want to change alongside `profileId`. Before downgrading to an engine without these rules, clear roles with `auto`, reserves with `0` and both switches with `false`; if it also predates account order, set that back to `default`. An engine rejects config keys it does not know.

  Send `X-Claudexor-Account-Policy: 1` for `profilePolicySupport`, `accountPolicies` and supported switches in **both GET and POST** `/v2/settings` responses. Without it, both omit those fields, even when POST saves a rule. The same header requests `accountPools[].policy` independently of the order header. The CLI and read-only MCP tool `claudexor_accounts` request both on account reads.

### Patch Changes

- Updated dependencies [0c8fbc5]
- Updated dependencies [5037739]
- Updated dependencies [25ce410]
  - @claudexor/schema@6.13.0
  - @claudexor/util@6.13.0

## 6.12.1

### Patch Changes

- Updated dependencies [d20be77]
- Updated dependencies [d879e42]
- Updated dependencies [8e6c610]
- Updated dependencies [30cd893]
  - @claudexor/util@6.12.1
  - @claudexor/schema@6.12.1

## 6.12.0

### Patch Changes

- Updated dependencies [4edfe5c]
- Updated dependencies [56d2e00]
- Updated dependencies [12d51e6]
- Updated dependencies [4b8a2b9]
- Updated dependencies [64e21cd]
- Updated dependencies [0dd3e00]
- Updated dependencies [cef6452]
- Updated dependencies [2cf73ea]
- Updated dependencies [c784ed5]
- Updated dependencies [404af49]
- Updated dependencies [b0edac1]
- Updated dependencies [b6f2de3]
  - @claudexor/schema@6.12.0
  - @claudexor/util@6.12.0

## 6.11.0

### Patch Changes

- Updated dependencies [e9b86b2]
- Updated dependencies
- Updated dependencies
- Updated dependencies [7e983eb]
  - @claudexor/schema@6.11.0
  - @claudexor/util@6.11.0

## 6.10.0

### Patch Changes

- Updated dependencies [d014b6c]
  - @claudexor/util@6.10.0
  - @claudexor/schema@6.10.0

## 6.9.0

### Patch Changes

- Updated dependencies
- Updated dependencies [905cdd8]
- Updated dependencies [4b540c4]
  - @claudexor/schema@6.9.0
  - @claudexor/util@6.9.0

## 6.8.0

### Minor Changes

- Allow eligible Codex text requests to continue on purchased credits after included usage runs out. The grant is off by default and tied to the requesting app, login profile and verified payer. It covers that app's background work until revoked. Auto tries suitable subscriptions for the same model first, then approved credits for that model, then the configured model fallback. A pinned login never rotates, and credit approval neither buys credits nor authorizes an API key. Claude Code shows where to manage extra usage without enabling it from Claudexor. A recorded credit admission does not establish how much the provider charged.

  If a raw model create response is lost, use the read-only `POST /v2/model-operations/lookup` with the original request identity to recover a retained operation without starting another generation. A missing receipt is not permission to resend.

  A run's dollar limit does not cap provider credits. If Plan or Council fails because the charge cannot be verified, its text remains readable, with no option to implement that result as a plan.

  When a run fails or is stopped, Apply now points to its diagnostics and any retained output.

### Patch Changes

- Updated dependencies [44f57cf]
- Updated dependencies [3018581]
- Updated dependencies [d0609aa]
- Updated dependencies [598ec41]
- Updated dependencies [598ec41]
- Updated dependencies [04a4ad7]
- Updated dependencies
- Updated dependencies [4aec497]
- Updated dependencies [598ec41]
  - @claudexor/schema@6.8.0
  - @claudexor/util@6.8.0

## 6.7.0

### Patch Changes

- @claudexor/schema@6.7.0
- @claudexor/util@6.7.0

## 6.6.5

### Patch Changes

- Updated dependencies [230baf4]
  - @claudexor/schema@6.6.5
  - @claudexor/util@6.6.5

## 6.6.4

### Patch Changes

- 2ce6d58: Distinguish an inconclusive Antigravity sign-in check from exhausted quota in a regular Auto Ask. Selection and routing use the same local quota state after the sign-in checks. Prefer a fresh eligible profile; if a local probe times out without a verdict, one native attempt may use that same profile's recent verification, disclosed as stale. A subsequent confirmed sign-out is aged from its own observation, without extending dispatch permission. An implicit harness pool may use a ready sibling; an explicit pool keeps the pre-dispatch refusal. Account pins and quota keep their existing rules.
- 9eb0dde: Cursor and Antigravity accept a `family/<key>` model that chooses the model family separately from the effort level. Every spawn, reviewer dispatch, continuity summary and continuation resolves it to the member its own account lists for the effective effort, or refuses it with `model_selection_required` before the task is sent to any model (an inventory read may already have run). A refused family does not fall back to another model or harness. Family reviewers inherit the run's effort (its scalar effort too when the reviewer's harness is outside the candidate pool); an explicit seat effort and per-harness efforts keep their priority. A `continueFrom` successor that inherits a family lane keeps that lane's frozen selector, also one Settings chose and later changed, and its effective effort unless the caller names an effort for that lane (`effort`, or that lane's `efforts` entry); an HTTP `model` or `models` replaces the whole inherited model group, and `claudexor_run_continue` takes no model. A native `models` entry for the primary harness outranks a family scalar `model`, so that native lane inherits no effort. Each account's quota judges the member that account resolves, so a cooldown on one level does not block another level and a Fast window does not block Standard. An unpinned run whose account has that member spent, or does not list the family, moves to the next account and is re-admitted there as that account (its billing verification and Ask readiness); when no account can send the member, the run refuses like any account preflight: the account's own quota code and reset, or for several accounts `credential_pool_exhausted` with the earliest reset, and an implicit multi-harness pool omits that lane instead. A pinned run refuses with the typed code. Cursor cooldowns scoped to one member are kept per member, so a High limit does not replace a Low one or block High-Fast or Standard. Reviewer seats (explicit, automatic, standalone and sealed diff review) and continuity summaries are judged the same way on the account that actually sends, with quota evidence only from an injected reader (the standalone `claudexor review` keeps its independent process boundary and reads none): an unpinned reviewer moves to another account when its list lacks the family or its member is spent; when a pinned reviewer's member, or every account's, is already known to be spent, an explicit panel is refused before any candidate work, while an automatic panel discloses and skips that family and tries the next; and a summary keeps the mechanical collapse instead of sending a spent member. Convergence (`--attempts`, `--until-clean`) stops on a family selection refusal like Ask and Plan. Native model ids keep their routing and admission. Changes they can observe are intentional: on Cursor and Antigravity a reviewer's route proof without a stream observation now records the native id that preparation submitted (the level-bearing id) as the accepted model argument, instead of the requested id; reviewer diversity compares each seat by the member it submitted, so a family seat and a native seat that sent the same member are one requested model, while distinct submitted members that streams report as one observed model are still flagged as a same-model fallback; a continuity summary on Cursor or Antigravity names the current attempt's model, native or family, and prepares its id on the summary's own account at the attempt's effort, so after a configured model fallback it never sends the member of an earlier attempt's receipt; and the quota projection (`/v2/quota?model=`, Accounts) applies a Cursor rate-limit window only to the exact id it was observed on, as admission already did. A pool refusal folds in accounts refused account-wide as well as member-scoped ones: the reset is the earliest reopening, or unknown when any refused account's reopening is unknown. A remaining account that is signed out, or whose readiness is unknown outside an Antigravity Ask under `auto`, joins that verdict as a cause, never as a reset, instead of replacing it with a catalog refusal; the run records one `route.account.pool_exhausted` event with the verdict's reset. When an Antigravity Ask under `auto` finds another account's sign-in check inconclusive, the run ends with that retryable readiness refusal (`credentialReadiness`, no reset, no pool event), its message naming each tried account's own cause, as the same pool answers a native model. A member found spent after a try already made progress stops the attempt instead of retrying the same account, and Stop during this choice records no pool verdict. A malformed `family/` selector is refused before any catalog read, also on an explicit or automatic reviewer seat (before its account, doctor or catalog read). An expired per-member Cursor cooldown is removed when fresh observations renew the snapshot, while a still-active sibling and an unknown reopening stay. A summary cancelled while its send is admitted is neither marked as a physical send nor sent, and a cancel during a Cursor catalog read (a summary's, a run's own or `models()`) ends that `--list-models` process instead of waiting for its 30 s limit. Diff review (standalone and sealed) applies the run's existing paid policy (`routing.paid_fallback` and the paid budget) to each seat's preparation and send (`processing_allow_paid`), as Agent review already did under the documented contract; no setting is added. This is not an unconditional Fast-to-Standard step: Cursor needs a listed pair, and ordinary native Codex Fast may be included on its subscription route. A diff-review seat, native or `family/<key>`, whose panel preparation fails with an ordinary error keeps its own account and waits for its own dispatch preparation: only an error that persists there makes it that seat's incomplete evidence (INSUFFICIENT_EVIDENCE), a seat that recovers answers, and another seat answers either way; a typed quota, budget or configuration refusal still refuses the panel, and Agent review still refuses before candidate work.

  Account catalogs list `modelFamilies` only when requested with `includeModelFamilies=true` on `view=accounts`. Earlier requests receive the previous strict shape from the same observation; `includeModelFamilies` (true or false) without `view=accounts` is a 400.

- Updated dependencies [2ce6d58]
- Updated dependencies
- Updated dependencies [2ce6d58]
- Updated dependencies
- Updated dependencies [2ce6d58]
- Updated dependencies [1345ad7]
- Updated dependencies [9eb0dde]
- Updated dependencies [37b41a7]
  - @claudexor/schema@6.6.4
  - @claudexor/util@6.6.4

## 6.6.3

### Patch Changes

- @claudexor/schema@6.6.3
- @claudexor/util@6.6.3

## 6.6.2

### Patch Changes

- @claudexor/schema@6.6.2
- @claudexor/util@6.6.2

## 6.6.1

### Patch Changes

- @claudexor/schema@6.6.1
- @claudexor/util@6.6.1

## 6.6.0

### Patch Changes

- Updated dependencies [4f4a28c]
- Updated dependencies [e72f2fe]
  - @claudexor/schema@6.6.0
  - @claudexor/util@6.6.0

## 6.5.0

### Patch Changes

- @claudexor/schema@6.5.0
- @claudexor/util@6.5.0

## 6.4.2

### Patch Changes

- @claudexor/schema@6.4.2
- @claudexor/util@6.4.2

## 6.4.1

### Patch Changes

- @claudexor/schema@6.4.1
- @claudexor/util@6.4.1

## 6.4.0

### Patch Changes

- Updated dependencies [178706b]
- Updated dependencies [f536929]
- Updated dependencies [5dc3b73]
  - @claudexor/schema@6.4.0
  - @claudexor/util@6.4.0

## 6.3.0

### Patch Changes

- Updated dependencies [095300e]
- Updated dependencies [cdcd850]
  - @claudexor/schema@6.3.0
  - @claudexor/util@6.3.0

## 6.2.0

### Patch Changes

- 7f01267: Separate Codex Ultrafast from ordinary Fast. `processingPreference` accepts `ultrafast`, and processing receipts and model capabilities report it as its own mode. Advisory Fast selects only an advertised `fast` or `priority` tier, whatever order the account lists its tiers in; before, a model that listed `ultrafast` first received Ultrafast for a Fast request. Ultrafast is submitted only where the selected model and account advertise it. Otherwise the request continues on ordinary service and the receipt keeps `requested: ultrafast` with its reason.

  When the selected model does not advertise a requested Fast, Ultrafast or Economy tier, a raw Codex HTTP request now omits `service_tier` instead of sending `default`; the Codex CLI still selects `default` explicitly so it cannot inherit a native setting. Claude reports `ultrafast_not_supported`. Cursor reports it when the model has a listed standard/`-fast` pair and selects the standard variant; a model without such a pair keeps `processing_variant_unconfirmed` with the selected model, and an explicitly selected `-fast` model remains native Fast (`native_explicit`) under the existing paid policy. Claude and Cursor now list `ultrafast` in `processing_preferences`, which names the preferences an adapter accepts and answers with a receipt, not the service a model or route provides.

  Claudexor does not establish an included allowance for Ultrafast, so its existing no-paid policy keeps ordinary service; this is not a claim about vendor billing. Observed Ultrafast is never inferred to be ordinary included work. A confirmed pre-generation refusal of a submitted Ultrafast tier may fall back to Standard like Fast; an unknown outcome is not retried. A retry keeps the Ultrafast intent of a receipt recorded before this change, which named it Fast.

  Strict readers using older schemas reject `ultrafast` in processing capability and receipt enums. The value can appear without an explicit Ultrafast request: Claude, Codex and Cursor capability rows advertise the preference, and Codex receipts can name an inherited or observed native Ultrafast tier. The existing data-root serving floor also prevents an older engine from opening a root this release has served; returning requires a complete stopped backup.

  Claudexor.app 6.0.0–6.1.2 cannot decode a run whose reviewer panel names `ultrafast`, so the runtime update floor requires Claudexor.app 6.2.0. The local updater reports `appUpdateRequired` and leaves the current engine in place; the SSH compatibility check instead prevents an older app from connecting to the host until the application is updated. This app floor does not establish embedding-host compatibility.

- Updated dependencies [42d1eb7]
- Updated dependencies [7f01267]
- Updated dependencies [d90d662]
  - @claudexor/schema@6.2.0
  - @claudexor/util@6.2.0

## 6.1.2

### Patch Changes

- a20bc45: The daemon no longer stops answering while running lanes write their event
  files. Every harness event used to be written to the run's `events.jsonl`, and
  to the attempt and reviewer journals, on the daemon's main thread, so on a slow
  or busy disk each write held every control request, event stream and other lane
  until the disk answered. These writes now go to the disk in the background, in
  order and one write at a time per file, and a lane whose harness produces events
  faster than the disk takes them slows down to the disk's pace while the rest of
  the daemon keeps serving; that wait does not count as the harness being silent
  for `runtime.harness_inactivity_timeout_ms`, and each one starts the window
  again, so a harness whose status output alone keeps filling the journal is not
  cut off by it. Creating and removing a lane's workspace, removing a read-only
  lane's scratch home, keeping an unfinished run's workspace for a later
  continuation, writing a run's final answer, patch, facts and summary (the run
  telemetry file is still written on the main thread, under its own label) and the
  Git watchdog's progress check no longer wait on the disk either, and a spawned
  process's identity is read once instead of twice. A final file being replaced is
  never seen half written.

  A run's progress lines reach `events.jsonl` and live streams a moment after the
  harness produced them, never out of order. The lines a run waits for (its
  creation, a question to you, a live message) and its final event are on disk
  before the run goes on. If a line the run wrote cannot be written by the time it
  finishes, fails or is cancelled, the run's final event still lands and names the
  failure ("Run events did not reach the journal"); a line that fails while that
  final event is already being prepared is missing and not named. A control audit,
  a live message or a run's own diagnostic line is never refused for another line's
  failure, and never hides it. If
  the daemon process crashes, the last progress lines of a run can be missing from
  its event file. The daemon status's `worstSync` list can now name six more
  sections, the work that still runs on the main thread:
  `process.identity_capture`, `run.telemetry_write`, `metrics.harness_write`,
  `file.write_text`, `file.capture_write` and `daemon.log_line`.

- Updated dependencies [c3a2d33]
- Updated dependencies [a20bc45]
  - @claudexor/schema@6.1.2
  - @claudexor/util@6.1.2

## 6.1.1

### Patch Changes

- @claudexor/schema@6.1.1
- @claudexor/util@6.1.1

## 6.1.0

### Patch Changes

- Updated dependencies [b789380]
- Updated dependencies [577e275]
- Updated dependencies
  - @claudexor/schema@6.1.0
  - @claudexor/util@6.1.0

## 6.0.0

### Patch Changes

- Updated dependencies [80ca9ee]
- Updated dependencies [f4f8caf]
- Updated dependencies [b9e88de]
- Updated dependencies [7be23bd]
- Updated dependencies [163b570]
  - @claudexor/schema@6.0.0
  - @claudexor/util@6.0.0

## 5.1.0

### Patch Changes

- 35a2462: A usage event that reports `cost_usd: 0` now counts as a reported amount instead of looking like no data (#171). In Agent, Ask, Plan, Deep Scan and review panels, the zero keeps its cash, valuation or unknown meaning and its exact or estimated status: it gets a `budget.observation` spend row and a settlement labelled as usage rather than usage missing, an estimated zero sets the attempt record's `cost_estimated`, and CLI follow output prints the row as `spend +$0.0000`. A zero valuation now reaches `budget.cash`, the decision record and the run budget as a known `$0` valuation instead of unknown. Each lane's spend row names its amount's meaning in a new `amount_kind` field; a review panel's aggregate row, written after its settlement, carries separate cash, valuation and unknown totals instead. Before the first settlement the run budget reads as it did before: spend is an estimate and a zero row adds no total, certainty or valuation, so an exact `$0` appears only once the ledger settles, and a paid try of the same attempt that reported nothing, before or after the zero, leaves it unknown there. A clean attempt's routing cost average takes a zero sample only from a reported cash receipt whose total is known, so one free API-key attempt moves the average toward zero instead of erasing it. An absent amount stays unobserved. Included work with known controllable cash, a zero valuation, a generic Raw API instance that declares no USD unit and an earlier unpriced paid interval still clear the average as unpriced and never become a free sample. Positive amounts, finite-cap behaviour, unobserved allowance debits and the reading of existing records are unchanged.
- Updated dependencies [b63ceac]
- Updated dependencies [b1320a9]
- Updated dependencies [b1320a9]
- Updated dependencies [0d2d858]
- Updated dependencies [d9e8247]
- Updated dependencies [b63ceac]
- Updated dependencies [8de1106]
- Updated dependencies [2be1a9c]
- Updated dependencies [6bce7ce]
- Updated dependencies [6bce7ce]
- Updated dependencies [8fb1023]
- Updated dependencies [40b3ce8]
- Updated dependencies [8905c72]
- Updated dependencies [2e8b440]
- Updated dependencies [0d2d858]
  - @claudexor/schema@5.1.0
  - @claudexor/util@5.1.0

## 5.0.2

### Patch Changes

- Updated dependencies [d9f50f5]
- Updated dependencies [6ba9b91]
  - @claudexor/schema@5.0.2
  - @claudexor/util@5.0.2

## 5.0.1

### Patch Changes

- @claudexor/schema@5.0.1
- @claudexor/util@5.0.1

## 5.0.0

### Patch Changes

- 2d83b87: Claude quota families now reach newly released models of that family (#394). A weekly Opus limit, whether read from the usage endpoint, reported during a run or carried by a typed Opus rejection, applies to every `claude-opus-…` id, including ones newer than the built-in model list, and no longer applies to `best`, a run that names no model, or another family. A weekly limit the vendor does not name, and an Antigravity quota group the adapter does not recognize, no longer block the whole account: each such window's id, usage and reset are written to the daemon's `quota.observation` log instead, even when the reading held no other window, while known family and account-wide limits keep blocking. A reading that held only such windows counts as a failed refresh, never as an account with no limits. Quota records written by earlier versions are read back in the new form, so an old Opus limit stops refusing `best` and is replaced by the next reading of the same window; an old reading that held only such unknown windows is read back as unknown, so it is not shown as current and the account is still polled. Other accounts, routes and windows are untouched.

  A short quota window that has reset no longer counts against an account, and no longer hides a weekly limit read at the same time (#457). Run admission judges each window separately at the moment it decides: within the five minutes a reading stays current, a weekly reserve still applies after the five-hour window resets. A reading never becomes fresher than when it was taken, and a reset window is not treated as new free quota. The next-account hint (both the ordinary Accounts read and an explicit refresh) and model operations make the same per-window decision as runs, so the hint never names an account a run would refuse. The quota display and the Accounts cards keep their existing whole-reading freshness.

  A pinned account refused by quota now says why (#318). The refusal keeps the `subscription_window_exhausted` code and adds `quotaRefusal.basis` to the run's failure record, `refusal_basis` to the problem context and `basis` to the `route.profile.headroom_exceeded` event: `owner_reserve` when usage reached your saved `headroom_threshold` while the provider still reports quota left, `provider_window` when the provider reports the window spent, and `provider_cooldown` for a provider rate-limit cooldown or a limit hit by the pinned run itself, in Agent, Ask, `--attempts` and Plan runs. A pinned Plan stopped by a provider limit now ends with the same typed code, reset time and basis instead of a generic harness error; a limit the vendor recovered from, or a Plan that ended for another reason (context exhaustion, an empty plan, an invalid work report, an outdated Claude Code CLI, a Claude API error other than HTTP 429 such as a rejected login, a crash or cancellation), keeps its own cause. A provider limit is never labelled as your reserve, whatever the threshold, including a spent window whose reset time is unknown. The window, usage and reset time reported with a refusal all come from the limit that decided it, and a run whose candidates hit different windows reports only what they share. The saved reserve still applies to a pinned account and a pin still never moves to another account; the default threshold stays 100%. When every account stopped only at its saved reserve, the next-account hint says so. Authentication and billing failures are not quota refusals and are not covered by this change.

- Updated dependencies [f428c0a]
- Updated dependencies [66d5b6a]
- Updated dependencies [d16170f]
- Updated dependencies [8bae6ae]
- Updated dependencies [66d5b6a]
- Updated dependencies [f428c0a]
- Updated dependencies [d9e7977]
- Updated dependencies [2d83b87]
- Updated dependencies [f428c0a]
- Updated dependencies [28dfe1a]
  - @claudexor/schema@5.0.0
  - @claudexor/util@5.0.0

## 4.8.2

### Patch Changes

- Updated dependencies [97e2f17]
- Updated dependencies [67b8833]
- Updated dependencies [f88a561]
  - @claudexor/schema@4.8.2
  - @claudexor/util@4.8.2

## 4.8.1

### Patch Changes

- @claudexor/schema@4.8.1
- @claudexor/util@4.8.1

## 4.8.0

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies [6c31c44]
- Updated dependencies [7dfbc42]
- Updated dependencies
  - @claudexor/schema@4.8.0
  - @claudexor/util@4.8.0

## 4.7.1

### Patch Changes

- Updated dependencies [880081d]
- Updated dependencies [30f8195]
  - @claudexor/schema@4.7.1
  - @claudexor/util@4.7.1

## 4.7.0

### Patch Changes

- Updated dependencies [74fb275]
  - @claudexor/schema@4.7.0
  - @claudexor/util@4.7.0

## 4.6.2

### Patch Changes

- @claudexor/schema@4.6.2
- @claudexor/util@4.6.2

## 4.6.1

### Patch Changes

- @claudexor/schema@4.6.1
- @claudexor/util@4.6.1

## 4.6.0

### Patch Changes

- Updated dependencies [a81897c]
  - @claudexor/schema@4.6.0
  - @claudexor/util@4.6.0

## 4.5.0

### Patch Changes

- Updated dependencies [032b44b]
  - @claudexor/schema@4.5.0
  - @claudexor/util@4.5.0

## 4.4.0

### Patch Changes

- Updated dependencies
  - @claudexor/util@4.4.0
  - @claudexor/schema@4.4.0

## 4.3.1

### Patch Changes

- @claudexor/schema@4.3.1
- @claudexor/util@4.3.1

## 4.3.0

### Minor Changes

- Ordinary Codex Fast (`fast`/`priority`) on a verified ChatGPT subscription is included service under no-paid routing and every cash cap, including `finite(0)`; verified Codex subscription work now reports its cash as unknown (`spendUsd` and `budget_summary.spend_usd` null, cost basis `debit: "unobserved"`) beside the cap-governed `controllableSpendUsd` instead of exact zero, and without a preference keeps the first account's chosen speed across retries, Exact Retry, rotation and continuation (#468, thanks @IlidanNaga). Codex catalogs keep a declared `inputModalities` list only when it is wholly valid and non-empty, as metadata that gates no request (#435, thanks @josephsteuerjr). The opt-in `GET /v2/quota?view=resources_freshness` view adds a required `availability_scope` echo, Cursor accounts report dated display-only monetary resources from Cursor's internal dashboard through the existing refresh cycle, and Antigravity's native headless permission auto-denial becomes typed `permission_denial` evidence without retry or access elevation (#467).

  Codex workspace-write uses native on-request with auto_review by default and an explicit one-action retry handback; HTTP/MCP can revise the existing live soft/hard timer, and configuration can disable only inactivity timing with null (#466, thanks @IlidanNaga). This adds no session-wide grant, readonly bypass, automatic retry authorization by Claudexor, per-run idle field or installed CLI update; timers are not restored after daemon loss and native UI/vendor qualification remains limited.

### Patch Changes

- Updated dependencies
- Updated dependencies [23a74cb]
  - @claudexor/schema@4.3.0
  - @claudexor/util@4.3.0

## 4.2.0

### Patch Changes

- @claudexor/schema@4.2.0
- @claudexor/util@4.2.0

## 4.1.1

### Patch Changes

- @claudexor/schema@4.1.1
- @claudexor/util@4.1.1

## 4.1.0

### Minor Changes

- Generate and edit images through subscription-backed Codex accounts as a payload kind of the existing caller-owned model operations. Upload an `ImageCallRequest` with `purpose: "model"` and create it with `POST /v2/model-operations?requestKind=image` (omission stays text): the same idempotency key, queue, SQL flush barrier before the provider request, cancellation, private result with 30-day unacknowledged retention and whole-result digest ACK serve both kinds, with no second scheduler and no subscription-to-API fallback. A failed barrier or a cancellation before the request reports that nothing was sent. `ImageCallResult` keeps the requested model apart from the provider-observed route model, the applied options, reported usage, unknown cash and every usable image with its verified MIME, size and digest; rejected siblings are named in the problem context instead of discarding the good ones. `GET /v2/model-sources?view=accounts` declares the source's structural `imageGeneration` facet, whose model ids are presence hints, not an entitlement. Quota constraints may declare `applies_to_request_kinds` (absent applies to both kinds): Codex `codex`/`default` windows are text and `image_gen` is image, an image 429 with an observed reset enters the registry as image-only evidence, and `GET /v2/quota` (including its resources and constraint-freshness views) and `POST /v2/quota` accept optional `requestKind` and `model`. Image windows stay visible in Accounts, labelled, but no longer drive text availability, the compact text percentage, the cooldown badge or a run's quota-pressure disclosure; legacy unscoped windows keep applying to both kinds until a newer measured scoped read replaces them. Unrecognised Codex full-read and rollout buckets are no longer recorded as quota constraints; notification payloads retain diagnostic evidence without guessed applicability. Request-kind availability selection is HTTP-only; CLI/MCP remain text-default. Live proof covers one generation and one edit through the real adapter on one managed account before the SQL store; SQL custody is covered by real-store tests over a synthetic endpoint, and other accounts' entitlement, image quota headers and the released live chain remain unverified. Thanks to @josephsteuerjr for the original image-operations contribution (#428).

### Patch Changes

- Updated dependencies
  - @claudexor/schema@4.1.0
  - @claudexor/util@4.1.0

## 4.0.1

### Patch Changes

- @claudexor/schema@4.0.1
- @claudexor/util@4.0.1

## 4.0.0

### Patch Changes

- Updated dependencies [2fbf7c9]
  - @claudexor/schema@4.0.0
  - @claudexor/util@4.0.0

## 3.25.1

### Patch Changes

- @claudexor/schema@3.25.1
- @claudexor/util@3.25.1

## 3.25.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.25.0
  - @claudexor/util@3.25.0

## 3.24.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.24.0
  - @claudexor/util@3.24.0

## 3.23.2

### Patch Changes

- @claudexor/schema@3.23.2
- @claudexor/util@3.23.2

## 3.23.1

### Patch Changes

- @claudexor/schema@3.23.1
- @claudexor/util@3.23.1

## 3.23.0

### Patch Changes

- @claudexor/schema@3.23.0
- @claudexor/util@3.23.0

## 3.22.1

### Patch Changes

- Updated dependencies [902532e]
  - @claudexor/schema@3.22.1
  - @claudexor/util@3.22.1

## 3.22.0

### Patch Changes

- Updated dependencies [51578d4]
- Updated dependencies [785bba7]
  - @claudexor/schema@3.22.0
  - @claudexor/util@3.22.0

## 3.21.0

### Patch Changes

- a4ff572: Reconcile older quota refusals with newer account observations, preserve genuine credential rejections without duplicating poller state, and pace quota reads per affected account. Ordinary Accounts and account-catalog reads retain their first observation instead of repeatedly probing vendors. Discover Antigravity models for the selected account, forward explicitly requested unlisted models with disclosure, and preserve known quota-family applicability for new model IDs.
- Updated dependencies [7c541ba]
- Updated dependencies [f0ab916]
- Updated dependencies [83bc0da]
- Updated dependencies [9ccd45d]
- Updated dependencies [a4ff572]
  - @claudexor/schema@3.21.0
  - @claudexor/util@3.21.0

## 3.20.1

### Patch Changes

- eb506c1: Keep account refusal and recovery evidence consistent across execution, account selection and Accounts, with managed credential generations protecting newer state from late results. Preserve independently measured Claude Code and Codex quota windows from running sessions without treating partial observations as a complete refresh. Retain safe native refusal and refresh diagnostics.
- Updated dependencies [eb506c1]
- Updated dependencies [dc30eda]
  - @claudexor/schema@3.20.1
  - @claudexor/util@3.20.1

## 3.20.0

### Patch Changes

- Updated dependencies [c12828c]
  - @claudexor/util@3.20.0
  - @claudexor/schema@3.20.0

## 3.19.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.19.0
  - @claudexor/util@3.19.0

## 3.18.0

### Patch Changes

- @claudexor/schema@3.18.0
- @claudexor/util@3.18.0

## 3.17.2

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.17.2
  - @claudexor/util@3.17.2

## 3.17.1

### Patch Changes

- Updated dependencies [72825b9]
  - @claudexor/schema@3.17.1
  - @claudexor/util@3.17.1

## 3.17.0

### Patch Changes

- Updated dependencies [951489f]
  - @claudexor/schema@3.17.0
  - @claudexor/util@3.17.0

## 3.16.0

### Patch Changes

- Updated dependencies [788ddca]
  - @claudexor/schema@3.16.0
  - @claudexor/util@3.16.0

## 3.15.1

### Patch Changes

- @claudexor/schema@3.15.1
- @claudexor/util@3.15.1

## 3.15.0

### Patch Changes

- @claudexor/schema@3.15.0
- @claudexor/util@3.15.0

## 3.14.0

### Patch Changes

- Updated dependencies [2c024ac]
- Updated dependencies [7e615b6]
- Updated dependencies [fb42a94]
  - @claudexor/schema@3.14.0
  - @claudexor/util@3.14.0

## 3.13.0

### Patch Changes

- @claudexor/schema@3.13.0
- @claudexor/util@3.13.0

## 3.12.10

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.10
  - @claudexor/util@3.12.10

## 3.12.9

### Patch Changes

- Updated dependencies [125aea9]
  - @claudexor/schema@3.12.9
  - @claudexor/util@3.12.9

## 3.12.8

### Patch Changes

- @claudexor/schema@3.12.8
- @claudexor/util@3.12.8

## 3.12.7

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.7
  - @claudexor/util@3.12.7

## 3.12.6

### Patch Changes

- @claudexor/schema@3.12.6
- @claudexor/util@3.12.6

## 3.12.5

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.5
  - @claudexor/util@3.12.5

## 3.12.4

### Patch Changes

- @claudexor/schema@3.12.4
- @claudexor/util@3.12.4

## 3.12.3

### Patch Changes

- @claudexor/schema@3.12.3
- @claudexor/util@3.12.3

## 3.12.2

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.2
  - @claudexor/util@3.12.2

## 3.12.1

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.1
  - @claudexor/util@3.12.1

## 3.12.0

### Patch Changes

- Updated dependencies [217d53f]
  - @claudexor/schema@3.12.0
  - @claudexor/util@3.12.0

## 3.11.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.11.0
  - @claudexor/util@3.11.0

## 3.10.5

### Patch Changes

- @claudexor/schema@3.10.5
- @claudexor/util@3.10.5

## 3.10.4

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.4
  - @claudexor/util@3.10.4

## 3.10.3

### Patch Changes

- @claudexor/schema@3.10.3
- @claudexor/util@3.10.3

## 3.10.2

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.2
  - @claudexor/util@3.10.2

## 3.10.1

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.1
  - @claudexor/util@3.10.1

## 3.10.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.0
  - @claudexor/util@3.10.0

## 3.9.8

### Patch Changes

- Support GPT-6 Astra through Ultra, pin Codex CLI 0.153.3, and refresh native stream recordings including nonterminal SSE timeout retries. Keep unpriced token usage unknown and retire incompatible saved cost averages instead of using generic fallback tariffs.
- Updated dependencies
  - @claudexor/schema@3.9.8
  - @claudexor/util@3.9.8

## 3.9.7

### Patch Changes

- @claudexor/schema@3.9.7
- @claudexor/util@3.9.7

## 3.9.6

### Patch Changes

- @claudexor/schema@3.9.6
- @claudexor/util@3.9.6

## 3.9.5

### Patch Changes

- @claudexor/schema@3.9.5
- @claudexor/util@3.9.5

## 3.9.4

### Patch Changes

- @claudexor/schema@3.9.4
- @claudexor/util@3.9.4

## 3.9.3

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.9.3
  - @claudexor/util@3.9.3

## 3.9.2

### Patch Changes

- @claudexor/schema@3.9.2
- @claudexor/util@3.9.2

## 3.9.1

### Patch Changes

- @claudexor/schema@3.9.1
- @claudexor/util@3.9.1

## 3.9.0

### Patch Changes

- Updated dependencies [d9cccac]
- Updated dependencies [69500f8]
- Updated dependencies [e39c57b]
- Updated dependencies [fd623ff]
- Updated dependencies [278e436]
  - @claudexor/schema@3.9.0
  - @claudexor/util@3.9.0

## 3.8.4

### Patch Changes

- @claudexor/schema@3.8.4
- @claudexor/util@3.8.4

## 3.8.3

### Patch Changes

- @claudexor/schema@3.8.3
- @claudexor/util@3.8.3

## 3.8.2

### Patch Changes

- @claudexor/schema@3.8.2
- @claudexor/util@3.8.2

## 3.8.1

### Patch Changes

- Updated dependencies [ce6dba1]
- Updated dependencies [2794ec7]
  - @claudexor/schema@3.8.1
  - @claudexor/util@3.8.1

## 3.8.0

### Patch Changes

- Updated dependencies [6054b7d]
  - @claudexor/schema@3.8.0
  - @claudexor/util@3.8.0

## 3.7.0

### Patch Changes

- @claudexor/schema@3.7.0
- @claudexor/util@3.7.0

## 3.6.0

### Patch Changes

- Updated dependencies [895967f]
  - @claudexor/schema@3.6.0
  - @claudexor/util@3.6.0

## 3.5.0

### Patch Changes

- Updated dependencies [2316ef8]
  - @claudexor/util@3.5.0
  - @claudexor/schema@3.5.0

## 3.4.2

### Patch Changes

- @claudexor/schema@3.4.2
- @claudexor/util@3.4.2

## 3.4.1

### Patch Changes

- @claudexor/schema@3.4.1
- @claudexor/util@3.4.1

## 3.4.0

### Patch Changes

- @claudexor/schema@3.4.0
- @claudexor/util@3.4.0

## 3.3.16

### Patch Changes

- @claudexor/schema@3.3.16
- @claudexor/util@3.3.16

## 3.3.15

### Patch Changes

- @claudexor/schema@3.3.15
- @claudexor/util@3.3.15

## 3.3.14

### Patch Changes

- @claudexor/schema@3.3.14
- @claudexor/util@3.3.14

## 3.3.13

### Patch Changes

- @claudexor/schema@3.3.13
- @claudexor/util@3.3.13

## 3.3.12

### Patch Changes

- @claudexor/schema@3.3.12
- @claudexor/util@3.3.12

## 3.3.0

### Patch Changes

- @claudexor/schema@3.3.0
- @claudexor/util@3.3.0

## 3.2.1

### Patch Changes

- Apply model-scoped quota windows and live rejections only to matching routing and pacing candidates; an intentional vendor-native default remains eligible until the vendor discloses its actual model.
- @claudexor/schema@3.2.1
- @claudexor/util@3.2.1

## 3.2.0

### Patch Changes

- @claudexor/schema@3.2.0
- @claudexor/util@3.2.0

## 3.1.2

### Patch Changes

- Restore Delegate in packaged installs through the exact daemon self-entry; enforce required MCP startup, bounded shared parent/child budget and cancellation authority, typed lineage and degradation receipts, and durable CLI/macOS projections across reload and reconnect.
- Updated dependencies
  - @claudexor/schema@3.1.2
  - @claudexor/util@3.1.2

## 3.1.1

### Patch Changes

- Engine honesty fixes: a delivered plan now survives an unrecovered tool error
  instead of being escalated to a harness error before finalization, an empty
  thrown message can no longer terminalize a failed harness run as a clean
  success, and the automatic economy-ranking pass reads one pinned clock for all
  candidates instead of a fresh timestamp per comparison.
- Updated dependencies
  - @claudexor/schema@3.1.1
  - @claudexor/util@3.1.1

## 3.1.0

### Patch Changes

- Updated dependencies [c3b7ece]
  - @claudexor/schema@3.1.0
  - @claudexor/util@3.1.0

## 3.0.3

### Patch Changes

- @claudexor/schema@3.0.3
- @claudexor/util@3.0.3

## 3.0.0

### Patch Changes

- @claudexor/schema@3.0.0
- @claudexor/util@3.0.0

## 2.1.3

### Patch Changes

- @claudexor/schema@2.1.3
- @claudexor/util@2.1.3

## 2.1.2

### Patch Changes

- @claudexor/schema@2.1.2
- @claudexor/util@2.1.2

## 2.1.1

### Patch Changes

- @claudexor/schema@2.1.1
- @claudexor/util@2.1.1

## 2.1.0

### Patch Changes

- Updated dependencies
- Updated dependencies [0fc050b]
  - @claudexor/schema@2.1.0
  - @claudexor/util@2.1.0

## 2.0.2

### Patch Changes

- @claudexor/schema@2.0.2
- @claudexor/util@2.0.2

## 2.0.1

### Patch Changes

- @claudexor/schema@2.0.1
- @claudexor/util@2.0.1

## 2.0.0

### Patch Changes

- @claudexor/schema@2.0.0
- @claudexor/util@2.0.0

## 0.15.0

See the root CHANGELOG.md v0.15.0 entry (stabilization program release: concept freeze, model governance, run honesty, routing/output reality, per-commit review gate, MCP/ACP surface upgrade + integration suite).

## 0.14.1

### Patch Changes

- Updated dependencies
  - @claudexor/schema@0.14.1
  - @claudexor/util@0.14.1

## 0.14.0

### Patch Changes

- @claudexor/schema@0.14.0
- @claudexor/util@0.14.0

## 0.13.3

### Patch Changes

- @claudexor/schema@0.13.3
- @claudexor/util@0.13.3

## 0.12.1

### Patch Changes

- @claudexor/schema@0.12.1
- @claudexor/util@0.12.1
