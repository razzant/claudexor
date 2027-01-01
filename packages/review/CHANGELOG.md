# @claudexor/review

## 6.13.0

### Patch Changes

- Updated dependencies [eb55a4d]
- Updated dependencies [0c8fbc5]
- Updated dependencies [23eda09]
- Updated dependencies [1af9193]
- Updated dependencies [5037739]
- Updated dependencies [25ce410]
  - @claudexor/workspace@6.13.0
  - @claudexor/budget@6.13.0
  - @claudexor/config@6.13.0
  - @claudexor/core@6.13.0
  - @claudexor/schema@6.13.0
  - @claudexor/context@6.13.0
  - @claudexor/util@6.13.0

## 6.12.1

### Patch Changes

- Updated dependencies [d20be77]
- Updated dependencies [d879e42]
- Updated dependencies [8e6c610]
- Updated dependencies [30cd893]
- Updated dependencies [fbfa755]
  - @claudexor/util@6.12.1
  - @claudexor/context@6.12.1
  - @claudexor/core@6.12.1
  - @claudexor/workspace@6.12.1
  - @claudexor/schema@6.12.1
  - @claudexor/budget@6.12.1
  - @claudexor/config@6.12.1

## 6.12.0

### Patch Changes

- 12d51e6: Detect and withhold hidden Claude Code CLI `refusal_retry` recoveries on raw model calls (returning a settled, non-retryable `content_refusal` without penalizing accounts or leaking synthetic `StructuredOutput`), emit typed `provider_refused` (`source: "claude_stdout"`) on delegated Claude Code terminal content refusals, negotiate `X-Claudexor-Failure-Codes: 4` (including macOS `ClaudexorKit`) with v1–v3 backward-compatible projection, and veto reviewer retries and solo fallback resends on `provider_refused`. Delegated Claude Code runs now set `CLAUDE_CODE_NO_MODEL_FALLBACK=1` to prevent a silent switch inside the CLI.
- Updated dependencies [4acf867]
- Updated dependencies [4edfe5c]
- Updated dependencies [56d2e00]
- Updated dependencies [12d51e6]
- Updated dependencies [4b8a2b9]
- Updated dependencies [64e21cd]
- Updated dependencies [0dd3e00]
- Updated dependencies [cef6452]
- Updated dependencies [146fe7a]
- Updated dependencies [2cf73ea]
- Updated dependencies [c784ed5]
- Updated dependencies [404af49]
- Updated dependencies [b0edac1]
- Updated dependencies [2054366]
- Updated dependencies [11c2346]
- Updated dependencies [b6f2de3]
  - @claudexor/workspace@6.12.0
  - @claudexor/schema@6.12.0
  - @claudexor/util@6.12.0
  - @claudexor/core@6.12.0
  - @claudexor/budget@6.12.0
  - @claudexor/config@6.12.0
  - @claudexor/context@6.12.0

## 6.11.0

### Patch Changes

- f4e7031: Stop retrying a Claude account whose login was refused, and stop blaming a login that was not the cause.

  When Claude ends with HTTP 401, even after an overload in the same attempt, Agent and Ask no longer retry on that account. A pinned run ends asking you to sign in again, and an unpinned one moves to the next eligible account only if no work has started. Work that has started stops there instead of resuming on the refused login, and neither the fallback model nor another Agent repair round sends the task again. A reviewer whose login is refused ends without a retry and counts as insufficient evidence; it never changes accounts.

  For a refusal recorded by the running daemon, Accounts shows that a new sign-in is needed. While the daemon retains that refusal, new runs skip the account and a pinned run stops before starting. Signing in again, a newer authenticated usage read or expiry after at most six hours clears the refusal. A standalone `claudexor review` does not update the daemon’s account state.

  A 401 that Claude was only retrying, before it went on working or ended for another reason such as HTTP 500, keeps the usual retries, continues started work on the same account and does not hold that account. A failure on the next account no longer advises signing in to the previous one. An Agent that had changed files before the refusal now advises signing in, and an organization's denial after a rate limit no longer reads as a spent quota window. Agent and Ask retries again honor the vendor's delay up to the configured maximum, even when the process then exits with an error.

- Updated dependencies [e9b86b2]
- Updated dependencies
- Updated dependencies
- Updated dependencies [7e983eb]
- Updated dependencies [d1d9134]
  - @claudexor/schema@6.11.0
  - @claudexor/core@6.11.0
  - @claudexor/workspace@6.11.0
  - @claudexor/budget@6.11.0
  - @claudexor/config@6.11.0
  - @claudexor/context@6.11.0
  - @claudexor/util@6.11.0

## 6.10.0

### Patch Changes

- Updated dependencies [d014b6c]
- Updated dependencies [5514062]
  - @claudexor/util@6.10.0
  - @claudexor/workspace@6.10.0
  - @claudexor/budget@6.10.0
  - @claudexor/config@6.10.0
  - @claudexor/context@6.10.0
  - @claudexor/core@6.10.0
  - @claudexor/schema@6.10.0

## 6.9.0

### Patch Changes

- Updated dependencies [3dcc31c]
- Updated dependencies
- Updated dependencies [905cdd8]
- Updated dependencies [4b540c4]
  - @claudexor/core@6.9.0
  - @claudexor/schema@6.9.0
  - @claudexor/workspace@6.9.0
  - @claudexor/context@6.9.0
  - @claudexor/budget@6.9.0
  - @claudexor/config@6.9.0
  - @claudexor/util@6.9.0

## 6.8.0

### Patch Changes

- d0609aa: Let account catalog clients request Cursor context options with
  `view=accounts&includeModelContexts=true`. Use the returned `context/` selector
  with `strictModel: true` to request that window and effort together. Cursor
  checks the pair at launch. Larger windows may cost more. The selector keeps
  Max Mode changes local to the run. Short model IDs keep their behavior. The
  exact same native argument entered manually is also treated as unpriced.
- Updated dependencies [44f57cf]
- Updated dependencies [c03da54]
- Updated dependencies [3018581]
- Updated dependencies [d0609aa]
- Updated dependencies [598ec41]
- Updated dependencies [598ec41]
- Updated dependencies [04a4ad7]
- Updated dependencies
- Updated dependencies [c761f44]
- Updated dependencies [4aec497]
- Updated dependencies [598ec41]
- Updated dependencies [2922c1d]
  - @claudexor/schema@6.8.0
  - @claudexor/core@6.8.0
  - @claudexor/budget@6.8.0
  - @claudexor/config@6.8.0
  - @claudexor/workspace@6.8.0
  - @claudexor/context@6.8.0
  - @claudexor/util@6.8.0

## 6.7.0

### Patch Changes

- @claudexor/budget@6.7.0
- @claudexor/config@6.7.0
- @claudexor/context@6.7.0
- @claudexor/core@6.7.0
- @claudexor/schema@6.7.0
- @claudexor/util@6.7.0
- @claudexor/workspace@6.7.0

## 6.6.5

### Patch Changes

- 230baf4: Recognize Antigravity's `Third-party quota reached` and `Individual quota reached` as usage limits (#819). A third-party refusal applies to Claude/GPT; it does not make Gemini unavailable on that profile. A native `Resets in …` supplies a reset time measured from the live stderr or stream observation, carried onto the event timestamp for registry ordering. Without a duration the reopening time stays unknown (`availability.resets_at: null`, keeping engine rechecks separate on `cooldown_until`). Neither phrase identifies a five-hour or weekly window by itself.

  A run follows its configured limit policy across Agent, Ask (including single-native-try admission after readiness timeout), strict pins, and unpinned solo AGY Plan instead of resending a failed request to an exhausted profile. Failure reporting preserves explicit non-quota results over older stderr quota lines, lets later non-quota error steps supersede earlier quota steps while `SUCCESS` clears both, and suppresses actionable cooldowns on interrupted provisional steps. A review retry considers the model actually used and whether its observed limit is still active.

  The quota registry keeps overlapping refusals separate. An explicit AGY binding change (`!keepsBinding`) durably retires prior reactive cooldowns via a journaled supersession cutoff. Because AGY's CLI and `/quota` probes expose no account identity, a started, verified managed AGY login confirms completed sign-in rather than an account change: it leaves prior reactive cooldowns intact until their stated term unless a triggered fresh `/quota` measurement establishes availability across all AGY groups (permit issuance and refused, failed, cancelled or not-started logins keep refusals without refreshing). An ordinary empty `/quota` read no longer discards a late independent third-party refusal, so one set of observations gives one answer in any delivery order. A stderr quota line older than a later non-quota step is not the try's cause. `claudexor profiles login agy` now runs through the daemon setup job (as Cursor and Grok Build do), so the daemon observes login completion; Claude keeps its direct login. Cooldowns are preserved across metadata-only edits and unrelated logins. Binding epochs stay scoped to logins that can mutate the profile's store. Unix epoch and Go zero-time reset markers mean no scheduled reset; existing journaled ISO markers are normalized on read.

  Current CLI and macOS clients request the new `agy_rate_limit` source. Older clients keep a decodable `claude_api_retry` projection with the same scope. After rolling the engine itself back, a legacy fallback journal record can temporarily cool Gemini too.

- d85defd: Fix Antigravity reporting partial text as a successful answer when an approval request ends a headless turn (#818). Claudexor can resume the same confirmed conversation up to twice, with the original access and a note to finish the permitted work and identify what was refused. If the conversation or its policy cannot be confirmed, the caller receives a typed refusal and the partial text. A tool refusal returned to the model during a turn that genuinely finishes does not invalidate its answer.

  Each continuation checks cancellation, its policy, the profile's sign-in since the call's first dispatch, and the quota of the model the conversation reported (or the selected one) right before sending. An unfinished review draft stays in the transcript but cannot stand in for a verdict. On a confirmed resume, usage for earlier turns is not billed again; where only a cumulative total is known it is recorded as such.

- Updated dependencies [230baf4]
- Updated dependencies [d85defd]
  - @claudexor/schema@6.6.5
  - @claudexor/core@6.6.5
  - @claudexor/budget@6.6.5
  - @claudexor/config@6.6.5
  - @claudexor/context@6.6.5
  - @claudexor/workspace@6.6.5
  - @claudexor/util@6.6.5

## 6.6.4

### Patch Changes

- 2ce6d58: Keep each valid raw API usage counter when another counter is malformed. Report the observed outcome of a failed Git step before review, keeping its step and output rather than guessing an exit status.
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
  - @claudexor/budget@6.6.4
  - @claudexor/core@6.6.4
  - @claudexor/schema@6.6.4
  - @claudexor/workspace@6.6.4
  - @claudexor/context@6.6.4
  - @claudexor/config@6.6.4
  - @claudexor/util@6.6.4

## 6.6.3

### Patch Changes

- Updated dependencies [5e911e1]
  - @claudexor/workspace@6.6.3
  - @claudexor/budget@6.6.3
  - @claudexor/config@6.6.3
  - @claudexor/context@6.6.3
  - @claudexor/core@6.6.3
  - @claudexor/schema@6.6.3
  - @claudexor/util@6.6.3

## 6.6.2

### Patch Changes

- @claudexor/budget@6.6.2
- @claudexor/config@6.6.2
- @claudexor/context@6.6.2
- @claudexor/core@6.6.2
- @claudexor/schema@6.6.2
- @claudexor/util@6.6.2
- @claudexor/workspace@6.6.2

## 6.6.1

### Patch Changes

- @claudexor/budget@6.6.1
- @claudexor/config@6.6.1
- @claudexor/context@6.6.1
- @claudexor/core@6.6.1
- @claudexor/schema@6.6.1
- @claudexor/util@6.6.1
- @claudexor/workspace@6.6.1

## 6.6.0

### Patch Changes

- e72f2fe: Directory runs keep a large sparse file (a VM disk image, for example) sparse when the source reports its holes and the destination filesystem keeps them, and store its bytes once per run where hard links are available (#783).

  - A copy of a sparse source skips its all-zero 4 KiB blocks; an allocated file is written in full. Only engine-owned immutable blobs are cloned, where the runtime can (a Linux reflink); macOS has no clone in Node, APFS fills gaps up to about 16 MiB, and on Windows/NTFS the copy is not marked sparse.
  - Within one run each digest is stored once and linked into every attempt, the run's final files and review evidence. Writable copies (attempt and review trees, verification and Apply targets) still write the bytes, and without hard links each stored name is its own copy.
  - From 1 MiB a copy starts only when free space at that moment covers the file's full length plus 64 MiB; this is an observation, not a reservation, so concurrent copies can still run out of room (typed, partial file removed). Unknown free space refuses copies of 64 MiB or more. Lack of room is `capture_space_insufficient` with the system's code (`ENOSPC`, `EDQUOT`), except in the reviewer workspace's Git baseline, which fails as a Git error.
  - Retiring run and review trees counts allocated bytes as reclaimable where the block count is evidence (POSIX; on Windows a zero count for a non-empty file counts its length); anchors and object-store files keep their logical length.
  - A files result whose final verification copy lacked room still blocks like failed checks (its cause is not kept on the decision): the advice is now to free the room first, then accept the risk and apply, which rebuilds and rechecks the copy, or to re-run; failed checks of a files result with no distinguishable cause also offer a re-run; with the risk accepted the run's view reads `verify_pending`. Git results keep their advice. A refused publication beside a review, check or budget block states that block first and offers the kept files instead of an apply.
  - Apply answers lack of room with `refusal.code: space_insufficient`, the path it stopped at, `appliedPaths` (completed writes) and `treeMutated`; `apply/check` writes nothing and answers only the typed refusal of its verification copy. A verification copy without room is unproven (`applied_cleanly: null`), never a conflict, and an accepted risk does not authorize it. `accept_clean_patch`, `claudexor apply` and the macOS app state Apply's facts in prose (the typed receipt is Apply's); `claudexor apply --dry-run` states the check's refusal or the cause the daemon gave.
  - Apply journals its receipt before the delivery state and audit, so a failure to record the state (`delivery_state_unavailable`, which still states the delivery's writes, refusal and detail) no longer replaces the receipt; a same-key replay answers it and records the state without writing a file or auditing again. The state counts an earlier automatic delivery of the same manifest and paths the target already holds, so completing a partial delivery reads applied; a refusal that wrote nothing marks nothing. A run whose result could not be published reads applied only when its saved automatic receipt covers the whole manifest. An accepted risk on a files result is shown by every run view.
  - A refused publication fails only a clean success; another cause (executor, review, verification, a report that needs input or is incomplete) keeps leading the failure record and the returned summary, with the refusal and the kept copy after it. When only the journal after a written ready event fails, the files it names stay.
  - One verification check reads each blob once for integrity and again to build its copy; an in-process review links its evidence through the run's index, while a standalone review verifies every blob.

- Updated dependencies [4f4a28c]
- Updated dependencies [e72f2fe]
  - @claudexor/schema@6.6.0
  - @claudexor/workspace@6.6.0
  - @claudexor/budget@6.6.0
  - @claudexor/config@6.6.0
  - @claudexor/context@6.6.0
  - @claudexor/core@6.6.0
  - @claudexor/util@6.6.0

## 6.5.0

### Patch Changes

- Updated dependencies [69e2a62]
  - @claudexor/core@6.5.0
  - @claudexor/context@6.5.0
  - @claudexor/workspace@6.5.0
  - @claudexor/budget@6.5.0
  - @claudexor/config@6.5.0
  - @claudexor/schema@6.5.0
  - @claudexor/util@6.5.0

## 6.4.2

### Patch Changes

- @claudexor/budget@6.4.2
- @claudexor/config@6.4.2
- @claudexor/context@6.4.2
- @claudexor/core@6.4.2
- @claudexor/schema@6.4.2
- @claudexor/util@6.4.2
- @claudexor/workspace@6.4.2

## 6.4.1

### Patch Changes

- @claudexor/budget@6.4.1
- @claudexor/config@6.4.1
- @claudexor/context@6.4.1
- @claudexor/core@6.4.1
- @claudexor/schema@6.4.1
- @claudexor/util@6.4.1
- @claudexor/workspace@6.4.1

## 6.4.0

### Patch Changes

- Updated dependencies [178706b]
- Updated dependencies [9e4b854]
- Updated dependencies [f536929]
- Updated dependencies [7a45ec2]
- Updated dependencies [5dc3b73]
  - @claudexor/schema@6.4.0
  - @claudexor/workspace@6.4.0
  - @claudexor/context@6.4.0
  - @claudexor/core@6.4.0
  - @claudexor/budget@6.4.0
  - @claudexor/config@6.4.0
  - @claudexor/util@6.4.0

## 6.3.0

### Patch Changes

- Updated dependencies [c475738]
- Updated dependencies [095300e]
- Updated dependencies [cdcd850]
  - @claudexor/core@6.3.0
  - @claudexor/schema@6.3.0
  - @claudexor/util@6.3.0
  - @claudexor/context@6.3.0
  - @claudexor/workspace@6.3.0
  - @claudexor/budget@6.3.0
  - @claudexor/config@6.3.0

## 6.2.0

### Patch Changes

- Updated dependencies [42d1eb7]
- Updated dependencies [7f01267]
- Updated dependencies [d90d662]
- Updated dependencies [101e1a1]
  - @claudexor/schema@6.2.0
  - @claudexor/budget@6.2.0
  - @claudexor/core@6.2.0
  - @claudexor/workspace@6.2.0
  - @claudexor/config@6.2.0
  - @claudexor/context@6.2.0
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

- Updated dependencies [e4cd2e5]
- Updated dependencies [c3a2d33]
- Updated dependencies [a20bc45]
  - @claudexor/core@6.1.2
  - @claudexor/schema@6.1.2
  - @claudexor/util@6.1.2
  - @claudexor/workspace@6.1.2
  - @claudexor/budget@6.1.2
  - @claudexor/context@6.1.2
  - @claudexor/config@6.1.2

## 6.1.1

### Patch Changes

- @claudexor/budget@6.1.1
- @claudexor/config@6.1.1
- @claudexor/context@6.1.1
- @claudexor/core@6.1.1
- @claudexor/schema@6.1.1
- @claudexor/util@6.1.1
- @claudexor/workspace@6.1.1

## 6.1.0

### Patch Changes

- Updated dependencies [b789380]
- Updated dependencies [577e275]
- Updated dependencies
  - @claudexor/schema@6.1.0
  - @claudexor/core@6.1.0
  - @claudexor/util@6.1.0
  - @claudexor/workspace@6.1.0
  - @claudexor/budget@6.1.0
  - @claudexor/config@6.1.0
  - @claudexor/context@6.1.0

## 6.0.0

### Patch Changes

- Updated dependencies [80ca9ee]
- Updated dependencies [f4f8caf]
- Updated dependencies [f4f8caf]
- Updated dependencies [b9e88de]
- Updated dependencies [7be23bd]
- Updated dependencies [a20492c]
- Updated dependencies [163b570]
  - @claudexor/schema@6.0.0
  - @claudexor/core@6.0.0
  - @claudexor/util@6.0.0
  - @claudexor/workspace@6.0.0
  - @claudexor/budget@6.0.0
  - @claudexor/config@6.0.0
  - @claudexor/context@6.0.0

## 5.1.0

### Patch Changes

- b1320a9: Antigravity (`agy`) text that streams before a failed turn is now kept exactly and pointed to, while the run still fails. Each `text_delta` frame is a non-final stream fragment, so the retained output, the in-run continuation packet and reviewer transcripts join fragments byte for byte, keeping whitespace-only and repeated frames, instead of one trimmed section per fragment. A reviewer's complete message (its final or a failed result's response) still starts its own line after the fragments. One shared rule now decides when a complete message exactly repeats unkeyed streamed text from the start of a run of fragments, including text split by tool calls or thoughts, so the findings parser reads it once and the retained output no longer shows a failed response that repeats its fragments a second time; carrying that final answer leaves out the streamed blocks it repeats. A suffix that begins inside one uninterrupted run is not a repetition, text a speech key identifies keeps its own identity (#568), and a typed final ends its turn, so an equal later message stays. Fragments of a reviewer speech the harness states abandoned (Claude's text before an API retry) leave the findings parser input while the transcript keeps them, so their unfinished JSON can no longer hide the retried response's findings or clean answer. A `[]` draft glued to its answer on one line (`[][...]`) no longer reads as a clean review: adjacent payloads separated only by spaces or tabs are read, and an unreadable adjacent payload leaves the reviewer unhealthy. Without a parseable fence, one structural pass over every line-start `[` and `{` runs before any candidate bound, so a line start nested in an earlier multiline payload of either bracket is no longer read as the newest answer. A review is malformed (its reviewer unhealthy, never clean, with any findings it read kept) when, after the first payload read, the text holds another value that opens like JSON and is not an exact copy of one read: another answer, JSON of the wrong schema, an object or an empty answer beside findings, a closed fence that does not parse, a value that closes on the wrong bracket or never closes, or more such values than the parser examines; one-line payloads nested in a span the reader could not read count too. A closed fence or value before the first payload read is an example or a draft and is not counted, on the fenced path as on the bare one. Bracketed prose such as `[x]` or `[1]` and exact copies of the answer pass. An example finding in prose after `[]` therefore reads as malformed rather than clean; the newest-line choice and the preference for array lines over object lines are unchanged. A non-`SUCCESS` result is never an answer: its response stays retained evidence, and the result's own status and error words reach the failed try's account row and the run's failure record as opaque vendor evidence, including on a zero exit. A stream that ends without its terminal result is now an honest failure instead of an Ask answer made from narration. A failed run that retained text names `final/retained-output.md` in its failure record (`logRefs`) and, right after the failure's first line (its cause) and before the account attempts, says that text is not an accepted final answer, so a reader that shortens the record still sees it unless the cause line and the notice together exceed the reader's bound. The record is replaced atomically: a failed replacement keeps the announced output and the original record and is reported on its own, and a later terminal-facts failure record names the file too. An attempt that errored without an accepted final no longer reports `footer_missing` (or a work-report contract failure) from text that never became an answer. A packet continuation keeps the complete retained text beside its evidence index and references it; native continuations still rely on the vendor's history. Continuation notices no longer say the previous process "died", and decision evidence no longer says an errored attempt "produced no work". In Agent candidates, Antigravity fragments now count toward the existing live preview cap of 4,000 fragments per attempt: past it live observers stop receiving them, while the journal, replay and retained output stay complete. The macOS transcript now groups stream fragments as sent by the engine, per physical try: one try's final no longer hides a later try's text, a Claude live message that runs as the next turn of the same session streams again, and concurrent candidates' text never joins. The text of a Claude response the CLI abandoned before retrying it stays beside the retried response, whose complete text replaces only its own block.
- d9e8247: A Codex usage refusal is no longer treated as a network blip (#558), and the vendor's own failure record reaches the run's diagnostics without an OS exit code (#414).

  Codex's typed `usage_limit_exceeded` (a spent plan window or a workspace out of credits) now becomes a typed limit with no known reopening time (`rate_limit.reopening: "unknown"`), read from the rollout record or the app-server frame and never from the message words. The run never resumes or replays the same account for it, and neither does an ordinary reviewer when the refusal's words also read as a broken stream; a broken stream with no typed refusal is still retried on the same account as before. A pinned account ends at once with `code: null`, `category: harness_unavailable`, `resetsAt: null` and the vendor's cause, because `subscription_window_exhausted` tells every reader that waiting cures it, which nobody knows here. An unpinned run follows its `limit_action` (the default moves to the next ready account), and with no other account it ends with an undated `credential_pool_exhausted`. The daemon keeps the refusal for its existing bounded cooldown under the identity `cooldown:reopening_unknown`, with no invented usage or reset, so the next pinned run is refused before spawn with the same honest record and the pool ranks the account last and stays undated, even when another of the account's windows has a date. The same record is kept when a pinned Ask's `fallback_model` meets the refusal during attempt setup, and the Accounts `next_up` text no longer says unpinned runs wait for a reset when a member was refused this way. A newer recognized quota read retires the refusal under the same rules as a generic refusal. Vendor-dated windows, retry delays and vendor reset days with no such refusal beside them keep their code and reset. The `vendorFailure` of a failed try is recorded whether or not the try ended with an exit code, on that try's `poolAttempts` row and on the failure record for the attempt's last try only. A candidate that changed files before such a typed refusal now keeps the refusal's code, reset and remedy on its failure record instead of a generic harness error.

- 35a2462: A usage event that reports `cost_usd: 0` now counts as a reported amount instead of looking like no data (#171). In Agent, Ask, Plan, Deep Scan and review panels, the zero keeps its cash, valuation or unknown meaning and its exact or estimated status: it gets a `budget.observation` spend row and a settlement labelled as usage rather than usage missing, an estimated zero sets the attempt record's `cost_estimated`, and CLI follow output prints the row as `spend +$0.0000`. A zero valuation now reaches `budget.cash`, the decision record and the run budget as a known `$0` valuation instead of unknown. Each lane's spend row names its amount's meaning in a new `amount_kind` field; a review panel's aggregate row, written after its settlement, carries separate cash, valuation and unknown totals instead. Before the first settlement the run budget reads as it did before: spend is an estimate and a zero row adds no total, certainty or valuation, so an exact `$0` appears only once the ledger settles, and a paid try of the same attempt that reported nothing, before or after the zero, leaves it unknown there. A clean attempt's routing cost average takes a zero sample only from a reported cash receipt whose total is known, so one free API-key attempt moves the average toward zero instead of erasing it. An absent amount stays unobserved. Included work with known controllable cash, a zero valuation, a generic Raw API instance that declares no USD unit and an earlier unpriced paid interval still clear the average as unpriced and never become a free sample. Positive amounts, finite-cap behaviour, unobserved allowance debits and the reading of existing records are unchanged.
- 6bce7ce: A Raw API route reads no project files, so it no longer plans a project or reviews a change (#137). Change review is admitted only for a harness that declares it reads files itself, whatever it declares about review. An explicit project Plan, Council or reviewer panel on such a route refuses before any request is sent, and automatic selection skips the route with its reason, whether or not it has a saved account. Reviewers a library caller injects through `OrchestratorDeps.reviewers` or passes to `reviewCandidate` are held to the same test: one that does not declare `read_files: true`, or whose discovery fails, refuses the whole list before any reviewer or candidate runs. Ask without a project and Agent implementation stay supported, and a Council merge that cannot read its drafts is refused before it is paid for instead of after.
- Updated dependencies [b63ceac]
- Updated dependencies [b1320a9]
- Updated dependencies [b1320a9]
- Updated dependencies [0d2d858]
- Updated dependencies [d9e8247]
- Updated dependencies [b9f57d9]
- Updated dependencies [b63ceac]
- Updated dependencies [8de1106]
- Updated dependencies [2be1a9c]
- Updated dependencies [35a2462]
- Updated dependencies [780ec76]
- Updated dependencies [6bce7ce]
- Updated dependencies [6bce7ce]
- Updated dependencies [8fb1023]
- Updated dependencies [40b3ce8]
- Updated dependencies [780ec76]
- Updated dependencies [8905c72]
- Updated dependencies [2e8b440]
- Updated dependencies [2e8b440]
- Updated dependencies [0d2d858]
  - @claudexor/schema@5.1.0
  - @claudexor/util@5.1.0
  - @claudexor/workspace@5.1.0
  - @claudexor/budget@5.1.0
  - @claudexor/core@5.1.0
  - @claudexor/context@5.1.0
  - @claudexor/config@5.1.0

## 5.0.2

### Patch Changes

- Updated dependencies [d9f50f5]
- Updated dependencies [6ba9b91]
  - @claudexor/schema@5.0.2
  - @claudexor/workspace@5.0.2
  - @claudexor/util@5.0.2
  - @claudexor/budget@5.0.2
  - @claudexor/config@5.0.2
  - @claudexor/context@5.0.2
  - @claudexor/core@5.0.2

## 5.0.1

### Patch Changes

- @claudexor/budget@5.0.1
- @claudexor/config@5.0.1
- @claudexor/context@5.0.1
- @claudexor/core@5.0.1
- @claudexor/schema@5.0.1
- @claudexor/util@5.0.1
- @claudexor/workspace@5.0.1

## 5.0.0

### Patch Changes

- 8bae6ae: Credential-shaped text in your own work is no longer refused or masked (#555, INV-146 retires INV-062). A review brief, prompt, instruction, output schema, test command, live or deferred message, interaction answer or attachment that contains a bearer header, an `sk-`/`ghp_`/`AKIA` key, a JWT or a PEM block now reaches the selected harness exactly; the typed `inline_secret_rejected` error is gone from the CLI, `POST /v2/runs`, thread turns, MCP and ACP. The task contract, command journal, served job params, thread history, events, SSE frames, answers, plans, reports, retained output, saved `patch.diff` copies, reviewer packets, reviewer workspaces, context packs and served artifacts keep the exact bytes, so Exact Retry, Run Again, continuation and later turns read back what was sent, and reviewers judge the same patch apply uses. Files named `.env`, `credentials.json`, `*.pem`, `*.key`, `secrets/…`, `.ssh/…` or `.claude/…` inside the project are ordinary project files for context, review, directory results, uploads and served outputs; Codex approval requests for them are offered instead of declined, and `review --diff` no longer refuses a diff. Claude `AskUserQuestion` text is shown exactly and answered by its native question text. Tool calls keep unmasked targets (command, path, query, URL) within each adapter's existing bounds, and tool results keep unmasked summaries of their output (`content_summary`, and a failed tool's own `error_summary`, within each adapter's existing bound and whitespace normalization) for every adapter, a Cursor shell command whose end is unconfirmed keeps its complete native result (`native_result`) exactly, a failed raw-API completion keeps the model's bounded partial output (`partial_output`) exact in its error event while it stays a failure, never becomes the answer and the provider's error report stays masked, a Copilot ACP answer keeps credential-shaped text exact (only the managed token Claudexor injected is removed), a work report's required inputs stay exact in telemetry and run facts, a planner's own `plans/<harness>.md` copy is its exact text, and the gate argv disclosed to a candidate is the argv the gate runner executes. Images are no longer withheld from `produced/` or from served outputs for their bytes; an image Claudexor did not save (over the per-image or total size cap, unreadable, a link, not a regular file or an unsafe path) is listed in the attempt's `produced_omitted` with its size and reason, and the run summary names it. Credentials Claudexor itself owns stay in their stores, outside every worktree, behind daemon authentication, grants, read-only and trust policy, root and symlink containment and digest checks; engine diagnostics (errors, stderr tails, probe output, vendor failure reports, also inside the run, attempt and reviewer event journals, which all pass through one masking step) are still masked. Claudexor never places its engine credentials into prompts, events or artifacts; a harness process can read the credential the engine hands it, and whatever the harness prints is ordinary output kept exactly in local run records, as in the vendor's own transcript. Importing an arbitrary host file still refuses credential-store paths, and review risk still rates credential-named paths critical. The historical release-attestation sealer no longer refuses a reviewer report or metadata file for credential-shaped text: it still requires strict UTF-8, the digest and exact-key bindings and its other checks, and the attestation carries digests and validated fields, never report text. A real key you put in working content is ordinary task material: it reaches the selected model and stays in local run records. Runs written by earlier versions keep their masked copies; their `persisted_patch: redacted` patches still apply only from the private exact object (`patch_exact_bytes_unavailable` when it is missing), and the MCP read tools still project their `secretLike` disclosure, which is `null` for new runs.

  **Breaking:** `pr` delivery now needs the pinned open-source scanner Betterleaks 1.9.0 and checks what would leave the machine with it instead of Claudexor's own patterns; an npm-installed CLI bundles no scanner, so its `pr` refuses with `publication_scan_unavailable` until one is provided (below). Before any branch, index or ref changes, the exact outgoing commit, every earlier commit that a URL `git push origin` sends to (its push URL when one is set) does not already advertise, read with `git ls-remote` (a secret added and later deleted included, and a commit only the fetch URL or another remote holds still counts), what each merge in that range itself changed (Git's remerge view, Git 2.36 or newer: a conflict resolution or an "evil" merge, never content its parents already carried; an octopus merge has no such view and is scanned for what it adds over its first parent, which can re-flag content a non-first parent already published), the commit messages of that range, the branch name and the PR title and body are scanned with live validation off; the PR body `gh` reads is the scanned copy, and the push sends exactly the scanned commit object. A finding refuses typed (`publication_scan_findings`, rule and place only, never the matched text; a file name or label the scanner itself flags is shown as `withheld location (sha256 …)`, and every place is withheld when that check cannot run); a missing or unpinned scanner (`publication_scan_unavailable`) and a scan that fails, times out, writes no valid report or reads a Git history that Git's own trace2 record does not prove complete (every `git log` it ran exited 0 without a signal; a `git log` killed mid-stream otherwise looks clean) (`publication_scan_failed`) also refuse, and local apply, branch and commit stay available. The outgoing repository's own `.gitleaksignore`/`.betterleaksignore`, inline allow comments and scanner environment variables cannot suppress a finding. The macOS app and its update closure now bundle the darwin-arm64 and darwin-x64 builds and each SSH runtime archive bundles its own target's build, with the MIT license and provenance (the SBOMs list them). npm installs, and hosts on other platforms embedding the closure, bundle none for their platform: point `CLAUDEXOR_BETTERLEAKS_PATH` at the pinned build or provision it with `node scripts/provision-betterleaks.mjs`. Delivery never downloads it. Betterleaks skips some binary, archive and lockfile content by design, so a clean scan is not proof that nothing sensitive is present. Repository CI and release use the same adapter in place of the old `git grep` step, over the range's commits, merges and messages and the tracked tree; a release being published also scans its annotated tag's message.

- 66d5b6a: Large results are now kept exactly, without a size ceiling (#535). Before, a result whose exact patch exceeded 256 MiB failed its capture. Every Git capture's canonical result is now Git objects identified by a typed digest (`git_objects/v1`), kept in a private per-project object store that is never an alternate of your repository; objects are imported into your repository only before an operation needs them. Results of every size are verified in a fresh private clone, applied onto the current state of your project (your unrelated changes are kept; paths changed on both sides follow `git apply` rules, except that an identical change on both sides is accepted outside rename and copy endpoints), committed or branched, and reverted on the actual delivery pair, keeping later edits outside it (a file the delivery added that your ignore rules now hide, or that sits inside a nested Git repository, is removed too, or the revert refuses if you changed it or cannot read it); a rendered result's `pr` passes the same publication scan as any `pr`, on the exact commit it pushes. Operator decisions and the apply gate bind the result's digest instead of the patch text. The patch becomes a view: when an estimate computed from the changed files' blob sizes exceeds the 256 MiB view limit, or the render itself overflows it, `final/patch.diff` is absent with a typed reason and a bounded inventory (never an empty file), `claudexor inspect`, the run summary, MCP results and the macOS Changes tab say so, and `pr` of such a result refuses typed (`pr_unrendered_result`) before any scan; scanning such a result for `pr` is a follow-up. Because that estimate is computed before rendering, a small edit of a very large file (one changed line in a 110 MiB file) also gets no patch view and `pr` refuses it; the result itself stays exact, deliverable and revertable. A delivery refused for a typed reason (`result_objects_missing`, `pr_unrendered_result`, a publication scan refusal, a conflict, a changed target, a store fault) answers that reason as the HTTP 409 problem code on `POST /v2/runs/:id/apply` and `accept_clean_patch` (a refusal with no typed reason answers `delivery_refused` on both), a replay with the same `Idempotency-Key` answers the same, and `apply/check` returns it as `refusal`, a store, Git or filesystem fault included; a run whose result record is there but cannot be read answers 503 `artifact_read_failed` on apply, apply/check and the decisions instead of "no patch artifact". For a Git result, a `commit`, `branch` or `pr` delivery that fails after writing now answers that HTTP 409 problem, where the last release answered such a failure with HTTP 200 `applied:false` (a legacy patch's delivery still does). A delivery that fails after writing is taken back on its retained pair, keeping later edits outside it (restored as Git holds it: a file whose checkout conversion does not round-trip, an LF file under `core.autocrlf` for one, can come back with converted bytes, which the receipt says); only a write that cannot be taken back stays, reported as `treeMutated` with the action that recovers it and recorded `applied_review_blocked` with a revert anchor instead of `not_applied`. A `pr` whose push fails returns the working tree to where HEAD was and keeps the commit on the local branch; when that checkout fails, the receipt says where HEAD stayed and how to return. A delivery never writes over what Git does not track: a file or directory at a path the result adds that your ignore rules hide refuses `delivery_path_occupied`, naming it, with nothing written, and `apply/check` answers the same (a new file in a directory that already exists still delivers, and so does a rename that only changes case; a hard link of a removed file is never taken for one). In a sparse checkout (cone or non-cone), a result that adds, changes or removes a path outside the sparse-checkout patterns refuses `delivery_outside_sparse_checkout`, naming those paths, with nothing written, and `apply/check` answers the same; the last release's `git apply` wrote such an added file, after which every later snapshot of that checkout failed. A revert that must change such a path, because you narrowed the patterns after the apply, refuses the same way. Widen the sparse checkout (`git sparse-checkout add`) to deliver or revert there. Every path a delivery, take-back or revert does not address keeps its bytes, including a clean file outside the patterns that has no skip-worktree mark (Git's own checkout would delete it), and its index mark, except that in a sparse checkout Git itself clears the skip-worktree mark of a file that is present, which sticks once a `branch`, `commit` or `pr` delivery writes the index; such a write also drops the assume-unchanged mark of a path it changes. This check uses `git sparse-checkout check-rules` (Git 2.41 or newer); with an older Git, a sparse checkout's deliveries, `apply/check` and reverts refuse `git_failed` before writing, naming the Git they need. A file you marked skip-worktree and then deleted counts as deleted, not as unchanged (except a file the sparse patterns leave out), so a revert brings back what a delivery deleted, refuses rather than undo your later deletion, and a delivery does not silently recreate it. A `branch`, `commit` or `pr` delivery commits the result onto HEAD and leaves what your assume-unchanged or skip-worktree marks hide (a local edit, a deleted file) on disk and out of the commit, their marks with them (but for the sparse-checkout case above); a result that changes such a file refuses `delivery_conflict`. A checkout that cannot fit refuses `space_insufficient` before its first write, and a store fault on the way there (the import, the snapshot, the composition) answers the same typed 409 instead of HTTP 400 or 500. A path the result changes whose name is not valid UTF-8 refuses `result_path_encoding` with nothing written, and so does its revert; a name only your project changed is never addressed, so it does not stop an unrelated result. Written paths are proven the way `git status` compares them, and every private proof, snapshot and checkout reads the bytes whatever your configuration or index marks say (`core.ignoreStat`, a filesystem monitor, an assume-unchanged mark); apply, its check and revert also read the paths they decide on by content rather than from the index's stat cache, so a file that kept its size and mtime is neither already applied nor called reverted (`branch`, `commit` and `pr` keep that cache for what they write, as `git checkout` does). A committed CRLF blob under `text=auto` or `core.autocrlf` applies and reverts, and a directory that becomes a file or symlink composes and a file that became a directory reverts on an unchanged target. When a patch render fails for a reason other than its size, the capture keeps the result with `patch_view.reason: render_failed`. Review and synthesis of a result with no patch view read a copy of its saved candidate tree, converted only as that tree's own attributes define with Git's defaults, in a private Git directory, never the workspace, so a configured check that rewrites an output, an attribute rule (tracked or in `.git/info/attributes`) or the repository's filter configuration cannot make review read different bytes than apply consumes (a filter driver is configuration the result does not carry, so a filtered file is read as its stored blob, as in the patch view: a Git LFS pointer or an encrypted blob is reviewed as stored, which says nothing about the content it stands for, and no smudged copy is kept); a changed file that copy cannot hold, a disk too full for it included, is named with its typed cause (`space_insufficient` for a full disk) to reviewers and synthesis, and the review cannot pass clean. A copy that fails holds none of the files: reviewers and synthesis get those causes and nothing to read, never what the failed copy left in its directory or a directory that is gone, and a copy that cannot be removed afterwards stays instead of ending the run, with a best-effort `<copy>.cleanup-error.json` saying why (on a disk too full to write that record whole, the leftover stays with its cleanup unconfirmed). After an earlier apply and revert, a later delivery that strands HEAD on its branch clears the old revert anchor, so `revert_run` refuses instead of answering a false success. A `revert_run` refused for anything but a later edit of what the run changed (the sparse patterns, a file it cannot read, a full disk, a Git fault) now answers `reverse_apply_failed` with its typed cause as `context.refusalCode`, instead of saying the revert is no longer available. Runs recorded by earlier releases keep their patch for apply and revert.
- f428c0a: Raw API and OpenRouter requests judge an explicitly chosen model by what the catalog actually answered and send the material the project requires within that model's limits.

  - A model catalog that could not be read is no longer reported as proof that an explicit model does not exist. The read is typed (no credential, a rejected key on 401/403, another HTTP status, network, timeout, a malformed or partial answer, including a `total_count` that does not match the rows) and uses the same key as the run. When the catalog is only unavailable or unusable, the explicitly chosen model is sent unchanged on that same key and every place that admits it says once that it could not be verified: the settings read-back notes, the doctor's readiness detail, the run's status event and the reviewer panel's preflight event. A missing or rejected key still refuses with code `model_catalog_unavailable` (category `auth`): nothing is sent, the run records that typed failure rather than a crashed harness, and the settings write answers HTTP 409 with `cause` and `httpStatus`. A catalog that answered without the model still refuses it. A failed read in the middle of a run does not discard what that run already read with the same credentials, meaning the same account and the same key (a key replaced during the run counts as another credential): the earlier read still decides the model and sizes the request to its known window, and the run says so. `claudexor models`, `claudexor capabilities` and `GET /v2/harnesses/:id/models` report the failure instead of an empty list or a count of zero.
  - OpenRouter's routing variants `:nitro`, `:floor` and `:exacto` of a listed model are accepted in any order OpenRouter documents (`m:free:nitro` and `m:nitro:free` need `m:free` listed) and sent unchanged, with a note that `:nitro` and `:floor` may bill a service-tier rate. Undeclared suffixes still need the exact id listed, and `:online`, which would make OpenRouter search the web, is refused whether or not the catalog can be read. The models listing now carries the declared variants, so the app can find the listed row of a variant id.
  - Model rows now carry the catalog's input modalities and completion limit. An image attached for a model whose catalog lists no image input is still sent, with one note that the provider decides.
  - Raw API patch requests include the project's `context.mandatory_files` complete and honour `include`/`exclude`. Each request is sized from the catalog read that admits its model, made with the key that request uses, and the image note reuses that read; a key replaced while the request is being prepared is used from the next request on. A raw API reviewer, named in the reviewer panel or chosen by the automatic one, likewise sends the key its panel's catalog read checked. An Agent run with `attempts` or `untilClean` now sends a raw API route the same packet, mandatory files and patch protocol as a single attempt, instead of a bare prompt that could never return a patch. The whole request is sized to the selected model's known context window minus instructions, prompt, protocol, attachments and an answer allowance (approximate characters/4 estimates), optional files are omitted deterministically and disclosed, and mandatory content that cannot fit refuses before the request is sent. When the window is unknown the previous 200 000-token selection ceiling still applies and is labelled as an assumption. A patch cut at the provider's output limit is reported as truncated. The sizes are typed for every surface: the run summary's `rawContext` gives the estimate of the request the final attempt last prepared (recorded just before its POST) and the budget its packet honoured, and an over-window refusal's failure record carries `rawContextShortfall` with the window, the request's parts and every mandatory file's estimate, plus next actions. The macOS app shows the estimate and the omitted optional files as run facts, and the refusal with its largest mandatory files.

- fe7e2ae: **Breaking:** `claudexor review --delta-scope` is retired (#257). The flag belongs to the stable CLI surface that `claudexor help --json` declares, where it now stays listed only to be refused. It let the Cursor reviewer lane of a sealed release packet review only a sealed delta, a release ceremony the current review protocol no longer uses. A sealed packet review now covers the complete packet on every lane, Cursor included, and a packet that still carries delta evidence remains valid context. An invocation that still passes the flag, with or without a value, stops before any review work with exit code 2 and names both replacements: drop the flag to review the complete packet, or review a chosen delta as an ordinary diff with `git diff <base>..<candidate> > delta.patch` and `claudexor review --diff delta.patch`. Reviewer metadata no longer carries the `review_scope`, `delta_base_sha` and `delta_sha256` fields that only distinguished that lane. Archived signed review attestations are verified as before.
- 338729e: The baseline commit Claudexor makes in a reviewer's workspace no longer reads your global Git configuration or attributes file: a filter or monitor you configured (git-lfs's among them) no longer runs there, and a required filter that cannot run or a line-ending setting of yours no longer keeps review from starting.
- Updated dependencies [f428c0a]
- Updated dependencies [66d5b6a]
- Updated dependencies [30caf39]
- Updated dependencies [d16170f]
- Updated dependencies [f428c0a]
- Updated dependencies [8bae6ae]
- Updated dependencies [66d5b6a]
- Updated dependencies [f428c0a]
- Updated dependencies [d9e7977]
- Updated dependencies [2d83b87]
- Updated dependencies [f428c0a]
- Updated dependencies [28dfe1a]
  - @claudexor/schema@5.0.0
  - @claudexor/workspace@5.0.0
  - @claudexor/core@5.0.0
  - @claudexor/util@5.0.0
  - @claudexor/context@5.0.0
  - @claudexor/budget@5.0.0
  - @claudexor/config@5.0.0

## 4.8.2

### Patch Changes

- Updated dependencies [97e2f17]
- Updated dependencies [67b8833]
- Updated dependencies [f88a561]
  - @claudexor/schema@4.8.2
  - @claudexor/util@4.8.2
  - @claudexor/workspace@4.8.2
  - @claudexor/budget@4.8.2
  - @claudexor/config@4.8.2
  - @claudexor/context@4.8.2
  - @claudexor/core@4.8.2

## 4.8.1

### Patch Changes

- @claudexor/budget@4.8.1
- @claudexor/config@4.8.1
- @claudexor/context@4.8.1
- @claudexor/core@4.8.1
- @claudexor/schema@4.8.1
- @claudexor/util@4.8.1
- @claudexor/workspace@4.8.1

## 4.8.0

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies [6c31c44]
- Updated dependencies [7dfbc42]
- Updated dependencies
  - @claudexor/schema@4.8.0
  - @claudexor/core@4.8.0
  - @claudexor/util@4.8.0
  - @claudexor/budget@4.8.0
  - @claudexor/config@4.8.0
  - @claudexor/context@4.8.0
  - @claudexor/workspace@4.8.0

## 4.7.1

### Patch Changes

- Updated dependencies [880081d]
- Updated dependencies [30f8195]
- Updated dependencies [8a9c2f6]
  - @claudexor/schema@4.7.1
  - @claudexor/core@4.7.1
  - @claudexor/budget@4.7.1
  - @claudexor/config@4.7.1
  - @claudexor/context@4.7.1
  - @claudexor/workspace@4.7.1
  - @claudexor/util@4.7.1

## 4.7.0

### Patch Changes

- Updated dependencies [74fb275]
  - @claudexor/schema@4.7.0
  - @claudexor/core@4.7.0
  - @claudexor/workspace@4.7.0
  - @claudexor/budget@4.7.0
  - @claudexor/config@4.7.0
  - @claudexor/context@4.7.0
  - @claudexor/util@4.7.0

## 4.6.2

### Patch Changes

- @claudexor/budget@4.6.2
- @claudexor/config@4.6.2
- @claudexor/context@4.6.2
- @claudexor/core@4.6.2
- @claudexor/schema@4.6.2
- @claudexor/util@4.6.2
- @claudexor/workspace@4.6.2

## 4.6.1

### Patch Changes

- @claudexor/budget@4.6.1
- @claudexor/config@4.6.1
- @claudexor/context@4.6.1
- @claudexor/core@4.6.1
- @claudexor/schema@4.6.1
- @claudexor/util@4.6.1
- @claudexor/workspace@4.6.1

## 4.6.0

### Minor Changes

- a81897c: Choose the native prompt-cache lifetime of Claude Code sessions per run: `POST /v2/runs` and `POST /v2/threads/:id/turns` accept `promptCacheTtl: "5m" | "1h"` (CLI `--prompt-cache-ttl`, including plan answers the same command submits inline), and omission keeps native defaults, profile settings and the inherited environment. Adapters declare the values they translate in `capability_profile.prompt_cache_ttls`; `GET /v2/agent-capabilities` projects them as `harnesses[].promptCacheTtls` and lists the key in `runControlKeys`. The value is frozen into the task contract, inherited by a bare `continueFrom` (a successor cannot go back to Default; that takes a new run), re-injected by Exact Retry, and forwarded to task lanes, the continuity summary, reviewers and delegation-belt children on declaring harnesses. Elsewhere it is an `ignored_settings` disclosure, except in best-of synthesis, which emits no `harness.started`: an undeclared synthesis harness runs without the lifetime and without a disclosure. The deep-scan reducer's `harness.started` now discloses every route knob its harness ignores, including `max_turns` and tool lists. The Claude adapter sets `CLAUDE_CODE_PROMPT_CACHE_TTL` and `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`, keeps forcing and disabling controls, and discloses the ones known to govern instead (and a known older CLI). Each Claude attempt records `prompt_cache_ttl` in `final/telemetry.yaml` with the lifetime routed to its sessions (`requested`), the configured value and the observed split of the reported five-minute and one-hour cache-write tokens; an unreported split stays unknown.

### Patch Changes

- 2593b90: On Windows, background harness runs and captures start the vendor with an invisible
  console instead of none, so the shells, `git`, MCP servers and other console programs
  a run starts inherit it instead of opening windows of their own. Agy keeps the
  console-less start because its print mode treats an openable console input as
  interactive, and Claudexor's own `git` calls keep the console-less start they always
  had.
  Cancellation still stops the whole tree with `taskkill /T`, and a background child
  now also ends when the daemon process dies. The no-Terminal sign-in
  children (URL disclosure and the device-code app-server) open no console window, and
  Codex quota and model discovery, the install version proof and the `login --help`
  probe start their direct child hidden. The Node preload that defaulted `windowsHide`
  inside npm wrappers is removed: the inherited console covers those children.
- Updated dependencies [b344c39]
- Updated dependencies [a81897c]
- Updated dependencies [2593b90]
  - @claudexor/core@4.6.0
  - @claudexor/schema@4.6.0
  - @claudexor/util@4.6.0
  - @claudexor/context@4.6.0
  - @claudexor/workspace@4.6.0
  - @claudexor/budget@4.6.0
  - @claudexor/config@4.6.0

## 4.5.0

### Patch Changes

- Updated dependencies [032b44b]
- Updated dependencies [85e312d]
  - @claudexor/schema@4.5.0
  - @claudexor/workspace@4.5.0
  - @claudexor/budget@4.5.0
  - @claudexor/config@4.5.0
  - @claudexor/context@4.5.0
  - @claudexor/core@4.5.0
  - @claudexor/util@4.5.0

## 4.4.0

### Patch Changes

- Updated dependencies
  - @claudexor/util@4.4.0
  - @claudexor/schema@4.4.0
  - @claudexor/budget@4.4.0
  - @claudexor/config@4.4.0
  - @claudexor/context@4.4.0
  - @claudexor/core@4.4.0
  - @claudexor/workspace@4.4.0

## 4.3.1

### Patch Changes

- Updated dependencies [64ee7fc]
  - @claudexor/workspace@4.3.1
  - @claudexor/budget@4.3.1
  - @claudexor/config@4.3.1
  - @claudexor/context@4.3.1
  - @claudexor/core@4.3.1
  - @claudexor/schema@4.3.1
  - @claudexor/util@4.3.1

## 4.3.0

### Minor Changes

- Ordinary Codex Fast (`fast`/`priority`) on a verified ChatGPT subscription is included service under no-paid routing and every cash cap, including `finite(0)`; verified Codex subscription work now reports its cash as unknown (`spendUsd` and `budget_summary.spend_usd` null, cost basis `debit: "unobserved"`) beside the cap-governed `controllableSpendUsd` instead of exact zero, and without a preference keeps the first account's chosen speed across retries, Exact Retry, rotation and continuation (#468, thanks @IlidanNaga). Codex catalogs keep a declared `inputModalities` list only when it is wholly valid and non-empty, as metadata that gates no request (#435, thanks @josephsteuerjr). The opt-in `GET /v2/quota?view=resources_freshness` view adds a required `availability_scope` echo, Cursor accounts report dated display-only monetary resources from Cursor's internal dashboard through the existing refresh cycle, and Antigravity's native headless permission auto-denial becomes typed `permission_denial` evidence without retry or access elevation (#467).

  Codex workspace-write uses native on-request with auto_review by default and an explicit one-action retry handback; HTTP/MCP can revise the existing live soft/hard timer, and configuration can disable only inactivity timing with null (#466, thanks @IlidanNaga). This adds no session-wide grant, readonly bypass, automatic retry authorization by Claudexor, per-run idle field or installed CLI update; timers are not restored after daemon loss and native UI/vendor qualification remains limited.

### Patch Changes

- Updated dependencies
- Updated dependencies [23a74cb]
  - @claudexor/budget@4.3.0
  - @claudexor/core@4.3.0
  - @claudexor/schema@4.3.0
  - @claudexor/config@4.3.0
  - @claudexor/context@4.3.0
  - @claudexor/workspace@4.3.0
  - @claudexor/util@4.3.0

## 4.2.0

### Patch Changes

- @claudexor/budget@4.2.0
- @claudexor/config@4.2.0
- @claudexor/context@4.2.0
- @claudexor/core@4.2.0
- @claudexor/schema@4.2.0
- @claudexor/util@4.2.0
- @claudexor/workspace@4.2.0

## 4.1.1

### Patch Changes

- @claudexor/budget@4.1.1
- @claudexor/config@4.1.1
- @claudexor/context@4.1.1
- @claudexor/core@4.1.1
- @claudexor/schema@4.1.1
- @claudexor/util@4.1.1
- @claudexor/workspace@4.1.1

## 4.1.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@4.1.0
  - @claudexor/core@4.1.0
  - @claudexor/budget@4.1.0
  - @claudexor/config@4.1.0
  - @claudexor/context@4.1.0
  - @claudexor/workspace@4.1.0
  - @claudexor/util@4.1.0

## 4.0.1

### Patch Changes

- @claudexor/budget@4.0.1
- @claudexor/config@4.0.1
- @claudexor/context@4.0.1
- @claudexor/core@4.0.1
- @claudexor/schema@4.0.1
- @claudexor/util@4.0.1
- @claudexor/workspace@4.0.1

## 4.0.0

### Patch Changes

- Updated dependencies [2fbf7c9]
  - @claudexor/schema@4.0.0
  - @claudexor/util@4.0.0
  - @claudexor/config@4.0.0
  - @claudexor/budget@4.0.0
  - @claudexor/context@4.0.0
  - @claudexor/core@4.0.0
  - @claudexor/workspace@4.0.0

## 3.25.1

### Patch Changes

- @claudexor/budget@3.25.1
- @claudexor/config@3.25.1
- @claudexor/context@3.25.1
- @claudexor/core@3.25.1
- @claudexor/schema@3.25.1
- @claudexor/util@3.25.1
- @claudexor/workspace@3.25.1

## 3.25.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.25.0
  - @claudexor/budget@3.25.0
  - @claudexor/config@3.25.0
  - @claudexor/context@3.25.0
  - @claudexor/core@3.25.0
  - @claudexor/workspace@3.25.0
  - @claudexor/util@3.25.0

## 3.24.0

### Patch Changes

- Updated dependencies
  - @claudexor/core@3.24.0
  - @claudexor/schema@3.24.0
  - @claudexor/context@3.24.0
  - @claudexor/workspace@3.24.0
  - @claudexor/budget@3.24.0
  - @claudexor/config@3.24.0
  - @claudexor/util@3.24.0

## 3.23.2

### Patch Changes

- @claudexor/budget@3.23.2
- @claudexor/config@3.23.2
- @claudexor/context@3.23.2
- @claudexor/core@3.23.2
- @claudexor/schema@3.23.2
- @claudexor/util@3.23.2
- @claudexor/workspace@3.23.2

## 3.23.1

### Patch Changes

- @claudexor/budget@3.23.1
- @claudexor/config@3.23.1
- @claudexor/context@3.23.1
- @claudexor/core@3.23.1
- @claudexor/schema@3.23.1
- @claudexor/util@3.23.1
- @claudexor/workspace@3.23.1

## 3.23.0

### Patch Changes

- @claudexor/budget@3.23.0
- @claudexor/config@3.23.0
- @claudexor/context@3.23.0
- @claudexor/core@3.23.0
- @claudexor/schema@3.23.0
- @claudexor/util@3.23.0
- @claudexor/workspace@3.23.0

## 3.22.1

### Patch Changes

- Updated dependencies [902532e]
  - @claudexor/schema@3.22.1
  - @claudexor/util@3.22.1
  - @claudexor/budget@3.22.1
  - @claudexor/config@3.22.1
  - @claudexor/context@3.22.1
  - @claudexor/core@3.22.1
  - @claudexor/workspace@3.22.1

## 3.22.0

### Patch Changes

- Updated dependencies [51578d4]
- Updated dependencies [785bba7]
  - @claudexor/schema@3.22.0
  - @claudexor/workspace@3.22.0
  - @claudexor/core@3.22.0
  - @claudexor/budget@3.22.0
  - @claudexor/config@3.22.0
  - @claudexor/context@3.22.0
  - @claudexor/util@3.22.0

## 3.21.0

### Patch Changes

- 7c541ba: One effort word now works on Cursor and Antigravity too, where the level is a token of the compound model id. Given an effort preference, the adapter's preparation selects the listed level variant of the requested model's family from the inventory of the account that will run (`grok-4.7-high` + `max` runs the listed `grok-4.7-xhigh`; `gemini-3.8-flash-low` + `max` runs `gemini-3.8-flash-high`): the family is the id with exactly one shared-order level token removed, `fast` and `thinking` stay in the family key so the choice never crosses fast/standard or thinking/no-thinking, a family exists only when the account lists two or more levels, and the level is placed by the shared preference order alone. One preparation yields the final id (the processing receipt's `submittedNative`, which is the `--model` argument) and the effort receipt (`parameter: --model`, `submitted` = level token), recorded once per spawn and per reviewer dispatch; the requested id stays in the model hint and in `attempts[].requested_model`. Nothing new refuses: an unknown word, an ambiguous id, a family-less id or an empty account list keep the id unchanged with an `omitted` receipt and a note. Antigravity rewrites only from the pinned account's live `agy models` list; the static hint list never authorizes a rewrite. Settings writes accept the preference for these routes, the existing fast-pair and paid policy run after the level choice, and the final telemetry `model_mismatch` compares the observation with the id actually sent.
- Updated dependencies [7c541ba]
- Updated dependencies [f0ab916]
- Updated dependencies [83bc0da]
- Updated dependencies [9ccd45d]
- Updated dependencies [a4ff572]
  - @claudexor/core@3.21.0
  - @claudexor/schema@3.21.0
  - @claudexor/util@3.21.0
  - @claudexor/workspace@3.21.0
  - @claudexor/budget@3.21.0
  - @claudexor/context@3.21.0
  - @claudexor/config@3.21.0

## 3.20.1

### Patch Changes

- eb506c1: Keep account refusal and recovery evidence consistent across execution, account selection and Accounts, with managed credential generations protecting newer state from late results. Preserve independently measured Claude Code and Codex quota windows from running sessions without treating partial observations as a complete refresh. Retain safe native refusal and refresh diagnostics.
- Updated dependencies [eb506c1]
- Updated dependencies [dc30eda]
- Updated dependencies [705c2c1]
  - @claudexor/schema@3.20.1
  - @claudexor/core@3.20.1
  - @claudexor/budget@3.20.1
  - @claudexor/config@3.20.1
  - @claudexor/context@3.20.1
  - @claudexor/workspace@3.20.1
  - @claudexor/util@3.20.1

## 3.20.0

### Patch Changes

- Updated dependencies [c12828c]
  - @claudexor/core@3.20.0
  - @claudexor/workspace@3.20.0
  - @claudexor/util@3.20.0
  - @claudexor/context@3.20.0
  - @claudexor/budget@3.20.0
  - @claudexor/config@3.20.0
  - @claudexor/schema@3.20.0

## 3.19.0

### Patch Changes

- Updated dependencies
  - @claudexor/core@3.19.0
  - @claudexor/config@3.19.0
  - @claudexor/schema@3.19.0
  - @claudexor/context@3.19.0
  - @claudexor/workspace@3.19.0
  - @claudexor/budget@3.19.0
  - @claudexor/util@3.19.0

## 3.18.0

### Patch Changes

- Updated dependencies [b00408e]
  - @claudexor/core@3.18.0
  - @claudexor/context@3.18.0
  - @claudexor/workspace@3.18.0
  - @claudexor/budget@3.18.0
  - @claudexor/config@3.18.0
  - @claudexor/schema@3.18.0
  - @claudexor/util@3.18.0

## 3.17.2

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.17.2
  - @claudexor/budget@3.17.2
  - @claudexor/config@3.17.2
  - @claudexor/context@3.17.2
  - @claudexor/core@3.17.2
  - @claudexor/workspace@3.17.2
  - @claudexor/util@3.17.2

## 3.17.1

### Patch Changes

- Updated dependencies [72825b9]
  - @claudexor/schema@3.17.1
  - @claudexor/core@3.17.1
  - @claudexor/budget@3.17.1
  - @claudexor/config@3.17.1
  - @claudexor/context@3.17.1
  - @claudexor/workspace@3.17.1
  - @claudexor/util@3.17.1

## 3.17.0

### Patch Changes

- Updated dependencies [092ec2b]
- Updated dependencies [951489f]
  - @claudexor/core@3.17.0
  - @claudexor/schema@3.17.0
  - @claudexor/context@3.17.0
  - @claudexor/workspace@3.17.0
  - @claudexor/budget@3.17.0
  - @claudexor/config@3.17.0
  - @claudexor/util@3.17.0

## 3.16.0

### Patch Changes

- Updated dependencies [788ddca]
  - @claudexor/schema@3.16.0
  - @claudexor/budget@3.16.0
  - @claudexor/config@3.16.0
  - @claudexor/context@3.16.0
  - @claudexor/core@3.16.0
  - @claudexor/workspace@3.16.0
  - @claudexor/util@3.16.0

## 3.15.1

### Patch Changes

- @claudexor/budget@3.15.1
- @claudexor/config@3.15.1
- @claudexor/context@3.15.1
- @claudexor/core@3.15.1
- @claudexor/schema@3.15.1
- @claudexor/util@3.15.1
- @claudexor/workspace@3.15.1

## 3.15.0

### Patch Changes

- Updated dependencies [3bc8af4]
  - @claudexor/core@3.15.0
  - @claudexor/context@3.15.0
  - @claudexor/workspace@3.15.0
  - @claudexor/budget@3.15.0
  - @claudexor/config@3.15.0
  - @claudexor/schema@3.15.0
  - @claudexor/util@3.15.0

## 3.14.0

### Patch Changes

- Updated dependencies [2c024ac]
- Updated dependencies [7e615b6]
- Updated dependencies [fb42a94]
  - @claudexor/core@3.14.0
  - @claudexor/schema@3.14.0
  - @claudexor/context@3.14.0
  - @claudexor/workspace@3.14.0
  - @claudexor/budget@3.14.0
  - @claudexor/config@3.14.0
  - @claudexor/util@3.14.0

## 3.13.0

### Patch Changes

- @claudexor/budget@3.13.0
- @claudexor/config@3.13.0
- @claudexor/context@3.13.0
- @claudexor/core@3.13.0
- @claudexor/schema@3.13.0
- @claudexor/util@3.13.0
- @claudexor/workspace@3.13.0

## 3.12.10

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.10
  - @claudexor/core@3.12.10
  - @claudexor/budget@3.12.10
  - @claudexor/config@3.12.10
  - @claudexor/context@3.12.10
  - @claudexor/workspace@3.12.10
  - @claudexor/util@3.12.10

## 3.12.9

### Patch Changes

- Updated dependencies [125aea9]
  - @claudexor/schema@3.12.9
  - @claudexor/core@3.12.9
  - @claudexor/budget@3.12.9
  - @claudexor/config@3.12.9
  - @claudexor/context@3.12.9
  - @claudexor/workspace@3.12.9
  - @claudexor/util@3.12.9

## 3.12.8

### Patch Changes

- @claudexor/budget@3.12.8
- @claudexor/config@3.12.8
- @claudexor/context@3.12.8
- @claudexor/core@3.12.8
- @claudexor/schema@3.12.8
- @claudexor/util@3.12.8
- @claudexor/workspace@3.12.8

## 3.12.7

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.7
  - @claudexor/budget@3.12.7
  - @claudexor/config@3.12.7
  - @claudexor/context@3.12.7
  - @claudexor/core@3.12.7
  - @claudexor/workspace@3.12.7
  - @claudexor/util@3.12.7

## 3.12.6

### Patch Changes

- @claudexor/budget@3.12.6
- @claudexor/config@3.12.6
- @claudexor/context@3.12.6
- @claudexor/core@3.12.6
- @claudexor/schema@3.12.6
- @claudexor/util@3.12.6
- @claudexor/workspace@3.12.6

## 3.12.5

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.5
  - @claudexor/budget@3.12.5
  - @claudexor/config@3.12.5
  - @claudexor/context@3.12.5
  - @claudexor/core@3.12.5
  - @claudexor/workspace@3.12.5
  - @claudexor/util@3.12.5

## 3.12.4

### Patch Changes

- @claudexor/budget@3.12.4
- @claudexor/config@3.12.4
- @claudexor/context@3.12.4
- @claudexor/core@3.12.4
- @claudexor/schema@3.12.4
- @claudexor/util@3.12.4
- @claudexor/workspace@3.12.4

## 3.12.3

### Patch Changes

- @claudexor/budget@3.12.3
- @claudexor/config@3.12.3
- @claudexor/context@3.12.3
- @claudexor/core@3.12.3
- @claudexor/schema@3.12.3
- @claudexor/util@3.12.3
- @claudexor/workspace@3.12.3

## 3.12.2

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.2
  - @claudexor/budget@3.12.2
  - @claudexor/config@3.12.2
  - @claudexor/context@3.12.2
  - @claudexor/core@3.12.2
  - @claudexor/workspace@3.12.2
  - @claudexor/util@3.12.2

## 3.12.1

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.1
  - @claudexor/budget@3.12.1
  - @claudexor/config@3.12.1
  - @claudexor/context@3.12.1
  - @claudexor/core@3.12.1
  - @claudexor/workspace@3.12.1
  - @claudexor/util@3.12.1

## 3.12.0

### Patch Changes

- Updated dependencies [217d53f]
  - @claudexor/schema@3.12.0
  - @claudexor/budget@3.12.0
  - @claudexor/config@3.12.0
  - @claudexor/context@3.12.0
  - @claudexor/core@3.12.0
  - @claudexor/workspace@3.12.0
  - @claudexor/util@3.12.0

## 3.11.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.11.0
  - @claudexor/budget@3.11.0
  - @claudexor/config@3.11.0
  - @claudexor/context@3.11.0
  - @claudexor/core@3.11.0
  - @claudexor/workspace@3.11.0
  - @claudexor/util@3.11.0

## 3.10.5

### Patch Changes

- @claudexor/config@3.10.5
- @claudexor/context@3.10.5
- @claudexor/core@3.10.5
- @claudexor/schema@3.10.5
- @claudexor/util@3.10.5
- @claudexor/workspace@3.10.5

## 3.10.4

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.4
  - @claudexor/config@3.10.4
  - @claudexor/context@3.10.4
  - @claudexor/core@3.10.4
  - @claudexor/workspace@3.10.4
  - @claudexor/util@3.10.4

## 3.10.3

### Patch Changes

- @claudexor/config@3.10.3
- @claudexor/context@3.10.3
- @claudexor/core@3.10.3
- @claudexor/schema@3.10.3
- @claudexor/util@3.10.3
- @claudexor/workspace@3.10.3

## 3.10.2

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.2
  - @claudexor/config@3.10.2
  - @claudexor/context@3.10.2
  - @claudexor/core@3.10.2
  - @claudexor/workspace@3.10.2
  - @claudexor/util@3.10.2

## 3.10.1

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.1
  - @claudexor/config@3.10.1
  - @claudexor/context@3.10.1
  - @claudexor/core@3.10.1
  - @claudexor/workspace@3.10.1
  - @claudexor/util@3.10.1

## 3.10.0

### Patch Changes

- Updated dependencies
  - @claudexor/core@3.10.0
  - @claudexor/schema@3.10.0
  - @claudexor/context@3.10.0
  - @claudexor/workspace@3.10.0
  - @claudexor/config@3.10.0
  - @claudexor/util@3.10.0

## 3.9.8

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.9.8
  - @claudexor/config@3.9.8
  - @claudexor/context@3.9.8
  - @claudexor/core@3.9.8
  - @claudexor/workspace@3.9.8
  - @claudexor/util@3.9.8

## 3.9.7

### Patch Changes

- @claudexor/config@3.9.7
- @claudexor/context@3.9.7
- @claudexor/core@3.9.7
- @claudexor/schema@3.9.7
- @claudexor/util@3.9.7
- @claudexor/workspace@3.9.7

## 3.9.6

### Patch Changes

- Updated dependencies [dd02e0a]
  - @claudexor/workspace@3.9.6
  - @claudexor/config@3.9.6
  - @claudexor/context@3.9.6
  - @claudexor/core@3.9.6
  - @claudexor/schema@3.9.6
  - @claudexor/util@3.9.6

## 3.9.5

### Patch Changes

- @claudexor/config@3.9.5
- @claudexor/context@3.9.5
- @claudexor/core@3.9.5
- @claudexor/schema@3.9.5
- @claudexor/util@3.9.5
- @claudexor/workspace@3.9.5

## 3.9.4

### Patch Changes

- @claudexor/config@3.9.4
- @claudexor/context@3.9.4
- @claudexor/core@3.9.4
- @claudexor/schema@3.9.4
- @claudexor/util@3.9.4
- @claudexor/workspace@3.9.4

## 3.9.3

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.9.3
  - @claudexor/config@3.9.3
  - @claudexor/context@3.9.3
  - @claudexor/core@3.9.3
  - @claudexor/workspace@3.9.3
  - @claudexor/util@3.9.3

## 3.9.2

### Patch Changes

- @claudexor/config@3.9.2
- @claudexor/context@3.9.2
- @claudexor/core@3.9.2
- @claudexor/schema@3.9.2
- @claudexor/util@3.9.2
- @claudexor/workspace@3.9.2

## 3.9.1

### Patch Changes

- @claudexor/config@3.9.1
- @claudexor/context@3.9.1
- @claudexor/core@3.9.1
- @claudexor/schema@3.9.1
- @claudexor/util@3.9.1
- @claudexor/workspace@3.9.1

## 3.9.0

### Patch Changes

- Updated dependencies [d9cccac]
- Updated dependencies [69500f8]
- Updated dependencies [e39c57b]
- Updated dependencies [fd623ff]
- Updated dependencies [278e436]
  - @claudexor/schema@3.9.0
  - @claudexor/config@3.9.0
  - @claudexor/context@3.9.0
  - @claudexor/core@3.9.0
  - @claudexor/workspace@3.9.0
  - @claudexor/util@3.9.0

## 3.8.4

### Patch Changes

- @claudexor/config@3.8.4
- @claudexor/context@3.8.4
- @claudexor/core@3.8.4
- @claudexor/schema@3.8.4
- @claudexor/util@3.8.4
- @claudexor/workspace@3.8.4

## 3.8.3

### Patch Changes

- @claudexor/config@3.8.3
- @claudexor/context@3.8.3
- @claudexor/core@3.8.3
- @claudexor/schema@3.8.3
- @claudexor/util@3.8.3
- @claudexor/workspace@3.8.3

## 3.8.2

### Patch Changes

- @claudexor/config@3.8.2
- @claudexor/context@3.8.2
- @claudexor/core@3.8.2
- @claudexor/schema@3.8.2
- @claudexor/util@3.8.2
- @claudexor/workspace@3.8.2

## 3.8.1

### Patch Changes

- Updated dependencies [ce6dba1]
- Updated dependencies [2794ec7]
  - @claudexor/core@3.8.1
  - @claudexor/schema@3.8.1
  - @claudexor/util@3.8.1
  - @claudexor/context@3.8.1
  - @claudexor/config@3.8.1

## 3.8.0

### Patch Changes

- Updated dependencies [6054b7d]
  - @claudexor/schema@3.8.0
  - @claudexor/core@3.8.0
  - @claudexor/config@3.8.0
  - @claudexor/context@3.8.0
  - @claudexor/util@3.8.0

## 3.7.0

### Patch Changes

- @claudexor/config@3.7.0
- @claudexor/context@3.7.0
- @claudexor/core@3.7.0
- @claudexor/schema@3.7.0
- @claudexor/util@3.7.0

## 3.6.0

### Patch Changes

- Updated dependencies [895967f]
  - @claudexor/schema@3.6.0
  - @claudexor/config@3.6.0
  - @claudexor/context@3.6.0
  - @claudexor/core@3.6.0
  - @claudexor/util@3.6.0

## 3.5.0

### Patch Changes

- Updated dependencies [2316ef8]
  - @claudexor/util@3.5.0
  - @claudexor/config@3.5.0
  - @claudexor/context@3.5.0
  - @claudexor/core@3.5.0
  - @claudexor/schema@3.5.0

## 3.4.2

### Patch Changes

- @claudexor/config@3.4.2
- @claudexor/context@3.4.2
- @claudexor/core@3.4.2
- @claudexor/schema@3.4.2
- @claudexor/util@3.4.2

## 3.4.1

### Patch Changes

- @claudexor/config@3.4.1
- @claudexor/context@3.4.1
- @claudexor/core@3.4.1
- @claudexor/schema@3.4.1
- @claudexor/util@3.4.1

## 3.4.0

### Patch Changes

- @claudexor/config@3.4.0
- @claudexor/context@3.4.0
- @claudexor/core@3.4.0
- @claudexor/schema@3.4.0
- @claudexor/util@3.4.0

## 3.3.16

### Patch Changes

- @claudexor/config@3.3.16
- @claudexor/context@3.3.16
- @claudexor/core@3.3.16
- @claudexor/schema@3.3.16
- @claudexor/util@3.3.16

## 3.3.15

### Patch Changes

- @claudexor/config@3.3.15
- @claudexor/context@3.3.15
- @claudexor/core@3.3.15
- @claudexor/schema@3.3.15
- @claudexor/util@3.3.15

## 3.3.14

### Patch Changes

- @claudexor/config@3.3.14
- @claudexor/context@3.3.14
- @claudexor/core@3.3.14
- @claudexor/schema@3.3.14
- @claudexor/util@3.3.14

## 3.3.13

### Patch Changes

- @claudexor/config@3.3.13
- @claudexor/context@3.3.13
- @claudexor/core@3.3.13
- @claudexor/schema@3.3.13
- @claudexor/util@3.3.13

## 3.3.12

### Patch Changes

- @claudexor/config@3.3.12
- @claudexor/context@3.3.12
- @claudexor/core@3.3.12
- @claudexor/schema@3.3.12
- @claudexor/util@3.3.12

## 3.3.0

### Patch Changes

- @claudexor/config@3.3.0
- @claudexor/context@3.3.0
- @claudexor/core@3.3.0
- @claudexor/schema@3.3.0
- @claudexor/util@3.3.0

## 3.2.1

### Patch Changes

- @claudexor/config@3.2.1
- @claudexor/context@3.2.1
- @claudexor/core@3.2.1
- @claudexor/schema@3.2.1
- @claudexor/util@3.2.1

## 3.2.0

### Patch Changes

- Retire the standalone Plan-review subject so the release reviewer remains a code-review owner while Plan uses its own read-only contract.
- Build each native reviewer workspace from the Git-visible candidate inventory
  plus exact diff postimages, keeping unrelated ignored local state outside the
  separately copied evidence packet.
- Persist candidate review-runtime identity, native auth routes, ignored-setting
  evidence, and strict sealed completion envelopes so schema-v5 release sealing
  can derive both required full-context verdicts from disk instead of trusting
  caller labels.
- For frozen release review, persist the exact submitted prompt, session,
  live external-context/web policy, runtime-entry digest, normalized events,
  and deterministic transcript projection; disable internal transient retries
  so an operator retry starts a fresh evidence wave.
- Require a sealed reviewer completion to be exactly one JSON value, with no
  prose, code fence, or duplicate envelope around it.
- @claudexor/config@3.2.0
- @claudexor/context@3.2.0
- @claudexor/core@3.2.0
- @claudexor/schema@3.2.0
- @claudexor/util@3.2.0

## 3.1.2

### Patch Changes

- Updated dependencies
  - @claudexor/core@3.1.2
  - @claudexor/schema@3.1.2
  - @claudexor/context@3.1.2
  - @claudexor/config@3.1.2
  - @claudexor/util@3.1.2

## 3.1.1

### Patch Changes

- The review loop's finding contract is pinned explicitly in both loop prompts,
  and a reviewer effort the selected reviewer does not advertise is refused (the
  auto panel discloses and drops an unadvertised reviewer effort level).
- Updated dependencies
- Updated dependencies
  - @claudexor/core@3.1.1
  - @claudexor/schema@3.1.1
  - @claudexor/context@3.1.1
  - @claudexor/config@3.1.1
  - @claudexor/util@3.1.1

## 3.1.0

### Patch Changes

- Updated dependencies [c3b7ece]
- Updated dependencies [6e36993]
  - @claudexor/schema@3.1.0
  - @claudexor/core@3.1.0
  - @claudexor/config@3.1.0
  - @claudexor/context@3.1.0
  - @claudexor/util@3.1.0

## 3.0.3

### Patch Changes

- @claudexor/config@3.0.3
- @claudexor/context@3.0.3
- @claudexor/core@3.0.3
- @claudexor/schema@3.0.3
- @claudexor/util@3.0.3

## 3.0.0

### Patch Changes

- @claudexor/config@3.0.0
- @claudexor/context@3.0.0
- @claudexor/core@3.0.0
- @claudexor/schema@3.0.0
- @claudexor/util@3.0.0

## 2.1.3

### Patch Changes

- @claudexor/config@2.1.3
- @claudexor/context@2.1.3
- @claudexor/core@2.1.3
- @claudexor/schema@2.1.3
- @claudexor/util@2.1.3

## 2.1.2

### Patch Changes

- @claudexor/config@2.1.2
- @claudexor/context@2.1.2
- @claudexor/core@2.1.2
- @claudexor/schema@2.1.2
- @claudexor/util@2.1.2

## 2.1.1

### Patch Changes

- @claudexor/config@2.1.1
- @claudexor/context@2.1.1
- @claudexor/core@2.1.1
- @claudexor/schema@2.1.1
- @claudexor/util@2.1.1

## 2.1.0

### Patch Changes

- Updated dependencies
- Updated dependencies [0fc050b]
  - @claudexor/schema@2.1.0
  - @claudexor/core@2.1.0
  - @claudexor/config@2.1.0
  - @claudexor/context@2.1.0
  - @claudexor/util@2.1.0

## 2.0.2

### Patch Changes

- @claudexor/config@2.0.2
- @claudexor/context@2.0.2
- @claudexor/core@2.0.2
- @claudexor/schema@2.0.2
- @claudexor/util@2.0.2

## 2.0.1

### Patch Changes

- @claudexor/config@2.0.1
- @claudexor/context@2.0.1
- @claudexor/core@2.0.1
- @claudexor/schema@2.0.1
- @claudexor/util@2.0.1

## 2.0.0

### Patch Changes

- @claudexor/config@2.0.0
- @claudexor/context@2.0.0
- @claudexor/core@2.0.0
- @claudexor/schema@2.0.0
- @claudexor/util@2.0.0

## 0.15.0

See the root CHANGELOG.md v0.15.0 entry (stabilization program release: concept freeze, model governance, run honesty, routing/output reality, per-commit review gate, MCP/ACP surface upgrade + integration suite).

## 0.14.1

### Patch Changes

- Stabilize the checkpoint release with explicit reviewer-panel hardening, mandatory
  review evidence preflight, scoped Cursor reviewer readiness, frozen SpecPack gate
  merging, protected-path approvals, and thin control/macOS projection parity.
- Fail reviewer evidence setup before reviewer children start when a candidate
  diff contains secret-like content that would otherwise be persisted as raw
  `DIFF.patch`.
- Updated dependencies
  - @claudexor/core@0.14.1
  - @claudexor/context@0.14.1
  - @claudexor/schema@0.14.1
  - @claudexor/util@0.14.1

## 0.14.0

### Patch Changes

- @claudexor/core@0.14.0
- @claudexor/schema@0.14.0
- @claudexor/util@0.14.0

## 0.13.3

### Patch Changes

- @claudexor/core@0.13.3
- @claudexor/schema@0.13.3
- @claudexor/util@0.13.3

## 0.12.1

### Patch Changes

- @claudexor/core@0.12.1
- @claudexor/schema@0.12.1
- @claudexor/util@0.12.1
