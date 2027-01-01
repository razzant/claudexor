# claudexor

## 6.13.0

### Patch Changes

- 56a6453: Run and catalog clients distinguish busy, stopping and absent daemons.
  Explicit start waits for its child's address up to the startup deadline.
  When both writer PIDs are known and differ, readiness needs a fresh handshake.
  Once discovery proves the competing writer has gone, startup reports the
  child's exit and captured stderr. A malformed address keeps its path and
  repair advice through silence or a reset. Confirmed absence, a pending
  endpoint or a fresh file assessment supersedes that diagnosis.
  The CLI retains accepted IDs, flags stream loss and uses one checked detail
  snapshot per turn for apply hints and plan questions. Without `runFacts`,
  a failed detail for the same run after observed success exits 1 before either.
  On HTTP 500 `run_observation_lost`, follow the accepted job. `follow` reports
  unsent requests if discovery fails or every connection is refused.
  `follow --json` writes one event per line. A discovery error can span several lines.

  MCP checks for cancellation before submitting work. Explicit cancel and
  answer calls distinguish unsent requests from lost replies. After a partial
  Stop, check run status before acting again. Delegate's internal cancellation
  bridge retains its existing retry behavior.

- Updated dependencies [56a6453]
- Updated dependencies [0c8fbc5]
- Updated dependencies [62bce38]
- Updated dependencies [5037739]
- Updated dependencies [25ce410]
- Updated dependencies [04030b8]
  - @claudexor/cli@6.13.0

## 6.12.1

### Patch Changes

- 00a53ff: The engine now forgets expired conversations in Codex's history index as well. Codex keeps the text of every conversation a second time in `thread_history_1.sqlite` and never takes one out, so it stayed there after the conversations themselves had expired: on a busy installation 43 GB in 22 accounts, about five sixths of it for conversations that no longer exist. The retention pass now removes the rows of conversations whose files are gone and gives the space back piece by piece, also while Codex is running; on a busy machine a large backlog can take a day or more. Conversations that still exist keep their history and their place in the index. `claudexor gc` counts the returned bytes in what it freed.
- 04dd599: The working copy of an interrupted run no longer stays on disk forever when nothing was done in it. The copy is kept so that the run can be continued in it; once it is older than the run window (`retention.runs_max_age_days`, 30 days by default), the retention pass now releases it if it holds no change, no new file and no commit or stash of its own. If the project folder or its Git repository is gone, a rename, a copy or a deletion that was only staged in the copy cannot be seen and does not keep it. The copy's home folder goes with it unexamined: notes a run wrote there and, for some tools, their conversation. A copy with work in it still stays until it is continued, applied or discarded. The run itself then follows the ordinary retention rules; while it is there it can still be continued, and the next run starts from the project itself. `claudexor gc` counts the released copies and the old ones that stay, and `gc --dry-run` does so before anything goes.
- 5fdad84: Every accepted request is now stored once. The engine used to keep a second full copy of each run's request, and another one for every message sent to a running run, inside its event stream; on a busy installation those copies took about 29 GB. After an update the daemon checks the existing copies larger than 64 KiB against the original requests in the background and removes the ones that match; smaller copies stay in the database until their runs leave. Nothing else about a run changes. In `GET /v2/global/events` and `GET /v2/projects/:id/events`, a new `command.accepted` event names its request by `paramsSha256` and `paramsBytes` instead of repeating it, and an older one may take either form: an integration that copied requests out of this stream has to keep the ones it sends. A started run still states its request in its `context/task.yaml` artifact.
- d23e5f5: Old conversations of Claude Code and Antigravity no longer pile up in the engine's account folders, and fewer of Codex's do. Once a conversation has been idle for the run window (`retention.runs_max_age_days`, 30 days by default) the retention pass deletes it, unless a chat has it or a run that is unfinished or younger than the window does. A finished run past the window keeps its answer, its result and its journal; whoever continues it gets a new conversation that is told from that record. Antigravity conversations also stay for as long as their run is kept, because Antigravity cannot say that one is missing. They go through Antigravity's own command, which needs its CLI 1.5.19 or newer, together with the working folder that command leaves behind; an older CLI keeps everything and the receipt says so. Logins, settings and memory stay, and so do conversations in the person's own Claude Code and Antigravity folders, which the engine never touches.
- Updated dependencies [d20be77]
- Updated dependencies [d879e42]
- Updated dependencies [8e6c610]
- Updated dependencies [a71e400]
  - @claudexor/cli@6.12.1

## 6.12.0

### Patch Changes

- Updated dependencies [4acf867]
- Updated dependencies [4edfe5c]
- Updated dependencies [12d51e6]
- Updated dependencies [64e21cd]
- Updated dependencies [0dd3e00]
- Updated dependencies [cef6452]
- Updated dependencies [146fe7a]
- Updated dependencies [4acf867]
- Updated dependencies [c784ed5]
- Updated dependencies [404af49]
- Updated dependencies [b0edac1]
- Updated dependencies [2054366]
- Updated dependencies [11c2346]
- Updated dependencies [b6f2de3]
  - @claudexor/cli@6.12.0

## 6.11.0

### Patch Changes

- 56ca759: The macOS app has a new icon, the pixel eclipse of claudexor.ai, as a layered macOS 26 icon with its own Light, Dark, Clear and Tinted looks. A signed app build now needs `actool` from full Xcode; a local build without it uses the flat icon.
- Updated dependencies [dc54405]
- Updated dependencies [e9b86b2]
- Updated dependencies
- Updated dependencies
- Updated dependencies [dc54405]
- Updated dependencies [7e983eb]
- Updated dependencies [d1d9134]
- Updated dependencies [dc54405]
- Updated dependencies [dc54405]
  - @claudexor/cli@6.11.0

## 6.10.0

### Patch Changes

- Updated dependencies [d014b6c]
- Updated dependencies [5514062]
- Updated dependencies [fc34d50]
  - @claudexor/cli@6.10.0

## 6.9.0

### Patch Changes

- Updated dependencies
- Updated dependencies [905cdd8]
- Updated dependencies [4b540c4]
  - @claudexor/cli@6.9.0

## 6.8.0

### Patch Changes

- Updated dependencies [44f57cf]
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
- Updated dependencies [598ec41]
- Updated dependencies [598ec41]
  - @claudexor/cli@6.8.0

## 6.7.0

### Minor Changes

- Unify account failure observations, Codex SSE retry-after parsing, and typed model failure facts (`problem.context.failure`, `AccountObservationLedger`, `includeObservations=true` with `overloads[]` and `duplicateIdentities[]`), and gate provider overloads and 5xx server failures out of `QuotaRegistry` reactive cooldowns (CONCEPT-CHANGE INV-135).

### Patch Changes

- @claudexor/cli@6.7.0

## 6.6.5

### Patch Changes

- d84819b: Releases now ship Node 24.24.0, Node's December 2026 security release, in place of 24.22.3. The macOS app packages the Node selected by `.node-version`, and the four SSH runtime bundles (`linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`) embed the same version. Their build verifies each upstream Node.js tarball against `scripts/remote-node-sha256.json`, populated from the signature-verified upstream `SHASUMS256.txt`. An engine-only update keeps the app's own Node; the new Node reaches an installed app only with an application update. npm installations run on the user's own Node: the engine still accepts 24.15.0 and later, while the December 2026 security fixes are in 24.24.0+ on 24.x and 26.15.0+ on 26.x; a later major alone does not imply them. CI and the release workflow run the pin leg on 24.24.0; the Node 20.19 refusal check is unchanged.
- Updated dependencies [230baf4]
- Updated dependencies [5d43977]
  - @claudexor/cli@6.6.5

## 6.6.4

### Patch Changes

- 9eb0dde: Cursor and Antigravity accept a `family/<key>` model that chooses the model family separately from the effort level. Every spawn, reviewer dispatch, continuity summary and continuation resolves it to the member its own account lists for the effective effort, or refuses it with `model_selection_required` before the task is sent to any model (an inventory read may already have run). A refused family does not fall back to another model or harness. Family reviewers inherit the run's effort (its scalar effort too when the reviewer's harness is outside the candidate pool); an explicit seat effort and per-harness efforts keep their priority. A `continueFrom` successor that inherits a family lane keeps that lane's frozen selector, also one Settings chose and later changed, and its effective effort unless the caller names an effort for that lane (`effort`, or that lane's `efforts` entry); an HTTP `model` or `models` replaces the whole inherited model group, and `claudexor_run_continue` takes no model. A native `models` entry for the primary harness outranks a family scalar `model`, so that native lane inherits no effort. Each account's quota judges the member that account resolves, so a cooldown on one level does not block another level and a Fast window does not block Standard. An unpinned run whose account has that member spent, or does not list the family, moves to the next account and is re-admitted there as that account (its billing verification and Ask readiness); when no account can send the member, the run refuses like any account preflight: the account's own quota code and reset, or for several accounts `credential_pool_exhausted` with the earliest reset, and an implicit multi-harness pool omits that lane instead. A pinned run refuses with the typed code. Cursor cooldowns scoped to one member are kept per member, so a High limit does not replace a Low one or block High-Fast or Standard. Reviewer seats (explicit, automatic, standalone and sealed diff review) and continuity summaries are judged the same way on the account that actually sends, with quota evidence only from an injected reader (the standalone `claudexor review` keeps its independent process boundary and reads none): an unpinned reviewer moves to another account when its list lacks the family or its member is spent; when a pinned reviewer's member, or every account's, is already known to be spent, an explicit panel is refused before any candidate work, while an automatic panel discloses and skips that family and tries the next; and a summary keeps the mechanical collapse instead of sending a spent member. Convergence (`--attempts`, `--until-clean`) stops on a family selection refusal like Ask and Plan. Native model ids keep their routing and admission. Changes they can observe are intentional: on Cursor and Antigravity a reviewer's route proof without a stream observation now records the native id that preparation submitted (the level-bearing id) as the accepted model argument, instead of the requested id; reviewer diversity compares each seat by the member it submitted, so a family seat and a native seat that sent the same member are one requested model, while distinct submitted members that streams report as one observed model are still flagged as a same-model fallback; a continuity summary on Cursor or Antigravity names the current attempt's model, native or family, and prepares its id on the summary's own account at the attempt's effort, so after a configured model fallback it never sends the member of an earlier attempt's receipt; and the quota projection (`/v2/quota?model=`, Accounts) applies a Cursor rate-limit window only to the exact id it was observed on, as admission already did. A pool refusal folds in accounts refused account-wide as well as member-scoped ones: the reset is the earliest reopening, or unknown when any refused account's reopening is unknown. A remaining account that is signed out, or whose readiness is unknown outside an Antigravity Ask under `auto`, joins that verdict as a cause, never as a reset, instead of replacing it with a catalog refusal; the run records one `route.account.pool_exhausted` event with the verdict's reset. When an Antigravity Ask under `auto` finds another account's sign-in check inconclusive, the run ends with that retryable readiness refusal (`credentialReadiness`, no reset, no pool event), its message naming each tried account's own cause, as the same pool answers a native model. A member found spent after a try already made progress stops the attempt instead of retrying the same account, and Stop during this choice records no pool verdict. A malformed `family/` selector is refused before any catalog read, also on an explicit or automatic reviewer seat (before its account, doctor or catalog read). An expired per-member Cursor cooldown is removed when fresh observations renew the snapshot, while a still-active sibling and an unknown reopening stay. A summary cancelled while its send is admitted is neither marked as a physical send nor sent, and a cancel during a Cursor catalog read (a summary's, a run's own or `models()`) ends that `--list-models` process instead of waiting for its 30 s limit. Diff review (standalone and sealed) applies the run's existing paid policy (`routing.paid_fallback` and the paid budget) to each seat's preparation and send (`processing_allow_paid`), as Agent review already did under the documented contract; no setting is added. This is not an unconditional Fast-to-Standard step: Cursor needs a listed pair, and ordinary native Codex Fast may be included on its subscription route. A diff-review seat, native or `family/<key>`, whose panel preparation fails with an ordinary error keeps its own account and waits for its own dispatch preparation: only an error that persists there makes it that seat's incomplete evidence (INSUFFICIENT_EVIDENCE), a seat that recovers answers, and another seat answers either way; a typed quota, budget or configuration refusal still refuses the panel, and Agent review still refuses before candidate work.

  Account catalogs list `modelFamilies` only when requested with `includeModelFamilies=true` on `view=accounts`. Earlier requests receive the previous strict shape from the same observation; `includeModelFamilies` (true or false) without `view=accounts` is a 400.

- Updated dependencies [2ce6d58]
- Updated dependencies [2ce6d58]
- Updated dependencies
- Updated dependencies [2ce6d58]
- Updated dependencies [2ce6d58]
- Updated dependencies
- Updated dependencies [2ce6d58]
- Updated dependencies [1345ad7]
- Updated dependencies [9eb0dde]
  - @claudexor/cli@6.6.4

## 6.6.3

### Patch Changes

- Updated dependencies [5e911e1]
  - @claudexor/cli@6.6.3

## 6.6.2

### Patch Changes

- Updated dependencies
  - @claudexor/cli@6.6.2

## 6.6.1

### Patch Changes

- Move cold SQL/blob/continuation retention inventory onto the read-only maintenance worker in bounded slices, eliminate 1-second continuation loops on holds/invalidations, exempt live `delivery.run.message` steering from holding retention, isolate single-run unreadable evidence holds, skip redundant YAML and anchor/git-store scans, set a 64 MiB main-connection SQLite page cache, coalesce model-completion prunes, lazily recover interrupted uploads without boot scans, and retire settled model receipts and model-purpose upload/resource rows 24 hours after post-settlement/ACK while keeping the 30-day unacknowledged response custody window and SQLite schema v8 (`CONCEPT-CHANGE(INV-064)`).
  - @claudexor/cli@6.6.1

## 6.6.0

### Patch Changes

- Updated dependencies [4f4a28c]
- Updated dependencies [e72f2fe]
  - @claudexor/cli@6.6.0

## 6.5.0

### Minor Changes

- 680d56c: Hermes and Pi ship an experimental default for explicit code-review requests. Their Skill asks the host model to send material the user cleared for sharing inline to one read-only `claudexor_ask` (`noProject: true`, `web: "off"`, `paidBudget` set to zero), wait, and report the result beside its own review. The host model decides whether to load and follow the Skill. The default makes no readiness or version probe and passes no `repoPath`. It keeps the user's harness and model separate from any named account and never guesses an account ID. A positive paid budget requires a separate explicit request. The Pi extension registration now lists `claudexor_ask`, `claudexor_run_wait`, `claudexor_run_status` and `claudexor_run_result` with direct tool exposure and registers the server with its own description; every other Pi tool keeps Pi's default exposure.

  Use Claudexor 6.4.0 or later for both the CLI and its daemon. The Skill skips the default when it already sees an older engine or a CLI and daemon of different versions; missing version evidence alone does not establish skew. The shorter Skill index entry highlights reviews. Explicit Ask, planning, research and delegation remain available by asking the host to use Claudexor.

  Warning: a zero paid budget limits only the cash Claudexor accounts for. Paid add-on credits that a vendor bills against a subscription account can still be spent by an automatic second opinion, and Claudexor cannot see or stop that.

  A named model selects the first Ask route within its harness. A configured same-harness `fallback_model` can still answer; the Skill discloses a different answering model when the evidence identifies it, or says when it cannot confirm the model. The Skill does not send the Ask if the user forbids using a different model.

  On earlier pre-release Skill bodies, a fresh Pi 1.5.2 session without `codemode` or write tools got a Codex answer, and clean Hermes 0.23.1 profiles got Codex answers through standard Tool Search (Ask, wait, result) and direct schemas (Ask, wait). In a later Pi trial, the host selected the default Ask but got `daemon_unavailable` before Codex accepted it, with no run ID. The bridges pinned Codex. These checks do not establish unmediated Auto routing, `codemode` behavior, or end-to-end operation on the final Skill text. Tool exposure does not make the model follow the Skill or change schema defaults. Cursor, Claude Code, Copilot and OpenClaw keep the shared Skill unchanged. Details and current validation status: `docs/INTEGRATIONS.md#default-second-opinion-in-hermes-and-pi`.

### Patch Changes

- @claudexor/cli@6.5.0

## 6.4.2

### Patch Changes

- @claudexor/cli@6.4.2

## 6.4.1

### Patch Changes

- @claudexor/cli@6.4.1

## 6.4.0

### Patch Changes

- Updated dependencies [178706b]
- Updated dependencies [178706b]
- Updated dependencies [178706b]
- Updated dependencies [dd717af]
- Updated dependencies [f536929]
- Updated dependencies [7a45ec2]
- Updated dependencies [5dc3b73]
  - @claudexor/cli@6.4.0

## 6.3.0

### Minor Changes

- e70e5d1: Connect Hermes Agent, Pi, and OpenClaw to the local Claudexor MCP server and delegation skill. Install the Hermes plugin by Git commit or load the OpenClaw bundle from a checkout.

  The shared skill uses MCP Ask's `noProject` option from [#730](https://github.com/razzant/claudexor/pull/730) for self-contained questions with no project selected. It carries a named account into the first Ask and shows the full isolated change before asking for approval to apply it.

  Pi integration by [Ouroboros](https://github.com/razzant/ouroboros). The `claudexor` npm package adds the Pi extension, MCP descriptor, skill, and `pi-package` keyword for gallery discovery. Use `pi install npm:claudexor` with a release that includes the extension. For older releases, load `packages/claudexor` from a Git checkout containing it.

### Patch Changes

- c475738: A raw model operation no longer reads the Codex model catalog from the provider every
  time it chooses an account. A successful catalog read now answers later choices of the
  same account for 90 seconds from the moment that read started
  (`CLAUDEXOR_DOCTOR_TTL_MS`, the same limit that already let a confirmed login be reused),
  as long as nothing that identifies it has changed: the account's credential generation,
  its `auth.json` and `config.toml` versions, its tokens, the installed Codex program and
  the client version the read declared. Using the remembered catalog does not extend those
  90 seconds. A failed or refused catalog read is never remembered and never counts as an
  empty catalog; it also drops what was remembered for that account, and so do a failed
  authorization of that account, a change of the installed Codex program, and a model call
  whose outcome says the account cannot serve a listed model (a refused or unknown model, a
  refused or signed-out account), on the HTTP status or in the response stream. A read
  already in flight when the catalog is dropped cannot restore it. A malformed request
  (HTTP 400), a rate limit or a server failure during generation leaves the catalog
  available. The public catalog GET and the Accounts catalog
  acquisition after Refresh read the provider even within those 90 seconds. The GET can
  reuse a confirmed login within its lifetime. Accounts Refresh checks the login again.
  An account-wide image authentication refusal also drops that account’s text catalog.
  Image quota and model-specific image entitlement leave the text catalog available.

  Starting an Agent run, and resolving a reviewer seat, now reuses a confirmed login under the
  same rule: one login readiness owner per engine store serves both raw model operations and
  run starts, so neither repeats the other's login check within those 90 seconds. Only
  harnesses that declare the versions of their own login files take part, which today is
  Codex; other harnesses still check their login at every run start, and switching to the
  next account during a run still checks it again. A pinned account's check keeps waiting
  for its own sign-in answer and never shares an unpinned one.

  On one install over 19 hours, catalog reads took 7.6 hours, 95 % of them repeating the
  same account within 90 seconds, and run-start login checks took 1.4 hours. The cost is
  that a model the provider adds to or removes from an account can show up to 90 seconds
  late; a call to a removed model is still refused by the provider. This is an owner-approved
  change of INV-135 (2026-11-18).

- 095300e: The macOS run card shows Claude's completed turn reply while the run is still active. Later replies appear in order, and the saved conversation keeps them alongside the run's final outcome.
- 57aa887: Before a model or image call is sent, the engine store waits for proof that its
  dispatch record reached disk. A waiter arriving in an idle slot can trigger
  one extra early pass. It proves the directory and WAL barriers and leaves the
  periodic pass at its original deadline for followers. Steadily spaced callers can
  each trigger an early barrier if each finds an idle slot. At most one early barrier
  runs per slot. The periodic pass serves waiters arriving after the early pass and,
  if it served waiters, the next slot also waits for the timer. Each periodic pass attempts a
  space-reclaiming checkpoint. A clean pass skips the explicit WAL barrier.

  Account reset, startup and shutdown use the same barrier. Writes with no waiter
  keep the regular schedule.

- cdcd850: `GET /v2/daemon/status` reports main-thread milliseconds, section count and the longest
  section by class in `timing.work`, since startup and in the last completed ten-second
  window. The counters cover control requests including body decoding and parsing,
  vendor frame translation and raw API completion handling by harness, synchronous
  run journal appends and their queued publication callbacks, store commits, vendor catalog parsing, child launch and Codex
  login output parsing. Each section excludes the time spent in nested sections.
  Async continuations count when they enter a measured section. The counters live
  in memory.
- 462510a: When the network is down, a raw model operation no longer reports that every account is
  used up. If the model provider could not be reached at all while reading an account's
  model list (the name did not resolve, there was no route, the connection was refused or
  timed out), that refusal now says so: `catalog_unavailable`, retryable, with
  `context.cause: "network"` and the connection's own error code such as `ENOTFOUND`. When
  every account the operation tried failed this way, the operation ends with the same
  retryable `catalog_unavailable` and `poolCause: "network"` instead of
  `credential_pool_exhausted`; accounts it did not try because of quota or sign-in keep
  those causes in `poolCauses`. The public catalog GET returns the same problem fields as the
  operation receipt, including retryability and the connection code. A socket timeout
  requires connect-phase evidence. The catalog deadline preserves a connection error
  reported as the transport aborts. A failure after the provider answered, or one without such
  a code, is reported as before.
- 7d523c3: An uploaded file is now written to disk in blocks of up to 1 MiB instead of one
  write per network chunk. A 3.8 MB model request used to take about sixty disk writes,
  each needing a turn of the daemon's main thread to continue; it now takes four, so
  uploads slow down far less when the daemon is busy. The bytes are still on the drive
  before the upload reports `uploaded` (the same write-through files), every chunk is
  still checked against the declared size before it is accepted, and the digest still
  covers every byte. An upload keeps at most one block of unwritten bytes in memory.
- Updated dependencies [c475738]
- Updated dependencies [462510a]
  - @claudexor/cli@6.3.0

## 6.2.0

### Patch Changes

- Updated dependencies [7f01267]
- Updated dependencies [d90d662]
  - @claudexor/cli@6.2.0

## 6.1.2

### Patch Changes

- 1d3b613: Two macOS app tests that failed on loaded runners get wider bounds (#671). The
  install coordinator test that restores the previous runtime gives each
  handshake wait 2 seconds instead of 0.2, since the same timeout also bounds the
  restored runtime's answers, and the remote project registration test waits up
  to 20 seconds, not 5, for its first request and releases it even when it fails
  early.
- c3a2d33: The capability catalog (`GET /v2/agent-capabilities` and the MCP
  `claudexor_capabilities` tool) no longer makes a reader wait for a full sweep of
  every harness once its 15-second window has passed. For five more minutes the
  daemon answers with its last composition, dated by `generatedAt`, and that read
  starts the one recompute that replaces it. On a large install the sweep took 11
  to 19 seconds, and a host that read the catalog after a quiet spell waited that
  long for its Accounts page. Nothing sweeps when nobody reads. The first read after
  start, after a credential change, a setup-login transition, a harness install or
  update or a changed global config, and any read more than five minutes past the
  window still wait for a new composition. A recompute that fails leaves the
  previous composition under its own `generatedAt`, and the next read tries again.
  `/v2/harnesses`, `claudexor doctor` and the MCP status tool still wait for a new
  sweep once the window has passed.

  A harness install or update through the daemon now also drops the cached status
  projections, so `/v2/harnesses` and the catalog show the new program at the next
  read instead of up to 15 seconds later, and the Accounts harness statuses, which
  had no expiry, show it too; the first Accounts read after an install or update
  waits for one harness sweep. The catalog schema's `status` and
  `enabledIntents` descriptions no longer claim a cache time or "right now": both
  hold as of `generatedAt`.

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

- acb1ec0: The daemon tests that hold libuv pool threads with FIFO writes give their
  python helper processes 20 seconds to start instead of 5. That wait is meant to
  catch a broken setup, not to time the machine: on loaded macOS release runners
  the first start of a run took close to 5 seconds, and in the 6.1.1 publish run
  it took longer, which stopped the run (#708).
- Updated dependencies [c3a2d33]
- Updated dependencies [a20bc45]
- Updated dependencies [9fbdaf3]
  - @claudexor/cli@6.1.2

## 6.1.1

### Patch Changes

- 3e0f64a: Four macOS app tests no longer depend on the speed of the machine that runs
  them: the generation-fence tests hold the old connection's response until the
  test has moved to the next generation, and the SSH cancellation and early-exit
  tests bound only a slow return. Their timing failures stopped the 6.1.0 publish run on
  a loaded release runner (#705).
  - @claudexor/cli@6.1.1

## 6.1.0

### Patch Changes

- Updated dependencies [577e275]
- Updated dependencies
- Updated dependencies [4eec413]
  - @claudexor/cli@6.1.0

## 6.0.0

### Major Changes

- 163b570: Vendor programs are installed and maintained through adapter-declared vendor
  commands under the installation HOME. Selected paths and self-reported versions
  are shared by runs, probes and maintenance. Passive reads reuse the remembered
  answer for the same file identity, including no answer; a failed ask preserves
  an earlier answer. A replacement behind an unchanged wrapper is detected when
  an inventory read, fresh read or native startup frame obtains a different
  version; passive polls and continued missing answers do not reveal it.
  Claude, Codex and Copilot supply startup versions; the other adapters use
  remembered evidence or one first version ask. Model lists identify their source
  program. Native attempts retain program evidence and exhausted credential
  pools retain the last bounded, redacted vendor diagnostic.

  Breaking: maintenance inventory and receipts use selection/newest/actions,
  tri-state update availability, command previews and before/after evidence.
  Hosts must update their consumers and use explicit exact versions instead of
  baseline/previous targets. Install --target and --release-tested hard-error;
  use harness install/update with optional --vendor-version <exact>. The host npm
  contract is removed. Product-made npm copies convert during Update only after
  a version-answering replacement that is not known older and belongs to the
  adapter's declared major, where present. Interrupted package hides recover on
  the next explicit maintenance; arbitrary wrappers remain untouched.

  The SSH app consumes the same inventory and receipt contract. Windows executes
  five vendor installation routes. Copilot's MSI folder is declared for inventory,
  probes and native runs without restarting the engine. Cursor Windows (#667), OpenCode's second line
  and unattended Windows installation (#668) remain unsupported. OpenCode stays
  on 1.x; vendor pruning and package-manager advice remain vendor responsibilities.
  Copilot Update can return GitHub's unauthenticated rate-limit refusal; the
  vendor's sentence is the result. No engine timer, update/retry chain, model-to-version table or active-run gate
  is added. Release checks fetch declared sources and report absent verb checks
  as skipped.

### Patch Changes

- Updated dependencies [f4f8caf]
- Updated dependencies [f4f8caf]
- Updated dependencies [b9e88de]
- Updated dependencies [a20492c]
- Updated dependencies [f4f8caf]
- Updated dependencies [163b570]
  - @claudexor/cli@6.0.0

## 5.1.0

### Patch Changes

- The macOS Accounts row now shows its most-used measured model-scoped text quota window when no account-wide text window is reported, with the scope named beside the percentage. A non-fresh selected scoped window is labelled "Last known". Account-wide percentages, sidebar trigger aggregation, readiness, routing, resource-status overrides and exhausted/cooling-down lines are unchanged. Unmeasured usage remains unknown.
- 5e1cc16: When the engine selected for an idle replacement does not come up, the macOS app
  restarts the exact previous build if a saved copy was verified before the stop and
  nothing can still be running beside it. Otherwise it goes Offline with the specific
  reason and an explicit Retry, also in the sidebar when remote work keeps the thread
  screen. If the restarted engine answers only in recovery mode, the notice names the
  `daemon stop` command for the app's own engine root. The app reports a restart, not
  a restore: data a newer engine already migrated stays with that engine.
- 5f4ea12: The macOS app no longer makes ordinary requests wait behind long-lived event
  streams. Each engine connection, local or remote, now keeps its run, global
  journal (including the Accounts quota observer) and setup-job streams in a
  connection pool of its own, configured like its request session, so while many
  runs stream, opening a thread, refreshing runs and run controls are no longer
  queued until a stream ends or the 60-second request timeout passes. Switching
  threads also reads the selected thread's history at once instead of after the
  global run list: the run-list reconciliation for the previous selection runs
  beside that read, and when it answers it keeps the off-page rows of the local
  thread selected at that moment; a selected remote thread no longer keeps local
  rows that share its run ids. Streams still share the platform's per-host
  connection limit among themselves (6 observed for loopback HTTP/1.1 on macOS
  26.4): a stream beyond it waits for another stream to end. No engine API,
  stream semantics or background-run status changed.
- 8fb1023: Upload bytes, model-request reads and the full trust-file list no longer run on the daemon's request thread. A scoped trust entry says whether it came from a file or from defaults, so a caller can tell a missing grant from an explicit refusal without listing every repo. The daemon sizes its libuv pool from the host when that variable is unset, and upload writes leave two of those threads free so DNS still runs while parts are being written.
- Updated dependencies [b63ceac]
- Updated dependencies [43b0491]
- Updated dependencies [0d2d858]
- Updated dependencies [7a6c782]
- Updated dependencies [d9e8247]
- Updated dependencies [860bc64]
- Updated dependencies [8de1106]
- Updated dependencies [43b0491]
- Updated dependencies [2be1a9c]
- Updated dependencies
- Updated dependencies [cd6e9fa]
- Updated dependencies [4a4d998]
- Updated dependencies [6bce7ce]
- Updated dependencies [6bce7ce]
- Updated dependencies [0db02d9]
- Updated dependencies [8fb1023]
- Updated dependencies [40b3ce8]
- Updated dependencies [1c2bd56]
- Updated dependencies [4d96ddb]
- Updated dependencies [8905c72]
- Updated dependencies [0d2d858]
  - @claudexor/cli@5.1.0

## 5.0.2

### Patch Changes

- Updated dependencies [a0f3a0e]
- Updated dependencies [d9f50f5]
- Updated dependencies [135f6de]
- Updated dependencies [51e5250]
  - @claudexor/cli@5.0.2

## 5.0.1

### Patch Changes

- Release verification no longer fails on Git 2.55 and newer when a test lists a repository's object directory right after committing to that repository itself. Since Git 2.55, maintenance that `git commit` starts in the background keeps `objects/maintenance.lock` until it finishes, so the listing could change without any write by Claudexor. The two affected test files now run their own Git commands with `maintenance.autoDetach=false`, which lets that maintenance finish before each command returns, and still compare the complete object directory. 5.0.0 was tagged but its release candidate stopped at one of those tests, so everything listed under 5.0.0 ships in 5.0.1.
  - @claudexor/cli@5.0.1

## 5.0.0

### Patch Changes

- 5cb8a13: The macOS packaging boot smoke now starts the bundled daemon in an empty environment with only a scratch `HOME` and a fixed `PATH`, watches for discovery in the root derived from that `HOME`, and stops and reaps the daemon before deleting that root. An exported `CLAUDEXOR_CONFIG_DIR`, socket or control-API override, `NODE_OPTIONS` or provider key in the builder's shell can no longer point the smoke at another root or reach the daemon.
- Updated dependencies [f428c0a]
- Updated dependencies [66d5b6a]
- Updated dependencies [8bae6ae]
- Updated dependencies [0b14e01]
- Updated dependencies [9a5ef43]
- Updated dependencies [66d5b6a]
- Updated dependencies [f428c0a]
- Updated dependencies [d9e7977]
- Updated dependencies [d807104]
- Updated dependencies [2d83b87]
- Updated dependencies [f428c0a]
- Updated dependencies [fe7e2ae]
- Updated dependencies [28dfe1a]
  - @claudexor/cli@5.0.0

## 4.8.2

### Patch Changes

- Updated dependencies [67b8833]
- Updated dependencies [f88a561]
  - @claudexor/cli@4.8.2

## 4.8.1

### Patch Changes

- Release verification no longer fails when the Windows smoke asks a just-started daemon to stop before the daemon can read its own records. The smoke now retries the graceful runtime stop while the daemon answers with a retryable refusal, until a 30-second deadline passes, and still fails on any other answer. 4.8.0 was tagged but its publication stopped at that smoke, so everything listed under 4.8.0 ships in 4.8.1.
  - @claudexor/cli@4.8.1

## 4.8.0

### Patch Changes

- Updated dependencies
- Updated dependencies [6c31c44]
- Updated dependencies [7dfbc42]
- Updated dependencies
  - @claudexor/cli@4.8.0

## 4.7.1

### Patch Changes

- Updated dependencies [30f8195]
  - @claudexor/cli@4.7.1

## 4.7.0

### Patch Changes

- Updated dependencies [74fb275]
  - @claudexor/cli@4.7.0

## 4.6.2

### Patch Changes

- c6e84d6: Ad-hoc sign and strictly verify local macOS app bundles before creating ZIP or DMG artifacts.
  - @claudexor/cli@4.6.2

## 4.6.1

### Patch Changes

- 4faf3d2: Disambiguate recent project folders with the shortest distinguishing parent suffix and add full-path hover help. The macOS project chip keeps its ordinary folder glyph; its hover and VoiceOver text say whether the selected folder is in a primary Git checkout or a linked worktree, including reftable repositories, without implying the main branch or where a thread executes. A selected thread with unloaded metadata says “Project unavailable” instead of showing the draft project, and draft help identifies the project for the new thread. Ordinary folders and remote or unavailable selections never inherit another local checkout's Git status.
- 1b02c73: Keep compatible newer daemons and alternate builds of the same version running
  when another macOS app copy connects. Add an explicit idle-only same-version
  build switch in Settings, refresh identity before replacement, and coordinate app
  lifecycle transactions across copies sharing a service root. An unusable
  lifecycle lock is named in the app instead of reported as another action.
  When another copy holds that lock, the build offer stays available for an explicit
  retry. Engine notices appear alongside Install, and the offline screen shows a
  refused lock. Install also refuses before any stop when a newer engine, or another build
  of the same version, is already serving.
- Updated dependencies [ed646a5]
  - @claudexor/cli@4.6.1

## 4.6.0

### Patch Changes

- Updated dependencies [a81897c]
- Updated dependencies [2593b90]
  - @claudexor/cli@4.6.0

## 4.5.0

### Patch Changes

- Updated dependencies [032b44b]
  - @claudexor/cli@4.5.0

## 4.4.0

### Patch Changes

- Updated dependencies
  - @claudexor/cli@4.4.0

## 4.3.1

### Patch Changes

- @claudexor/cli@4.3.1

## 4.3.0

### Patch Changes

- Updated dependencies
- Updated dependencies [23a74cb]
  - @claudexor/cli@4.3.0

## 4.2.0

### Patch Changes

- @claudexor/cli@4.2.0

## 4.1.1

### Patch Changes

- A finished run ends every OS process it left (razzant/claudexor#449).
  - @claudexor/cli@4.1.1

## 4.1.0

### Patch Changes

- Updated dependencies
  - @claudexor/cli@4.1.0

## 4.0.1

### Patch Changes

- @claudexor/cli@4.0.1

## 4.0.0

### Patch Changes

- Updated dependencies [2fbf7c9]
  - @claudexor/cli@4.0.0

## 3.25.1

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.25.1

## 3.25.0

### Minor Changes

- Expose independently dated account resources and explicit Codex and Claude resets through the control API, CLI, MCP and native Accounts. Preserve original request identity through uncertain outcomes and keep provider results separate from resource refresh.

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.25.0

## 3.24.0

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.24.0

## 3.23.2

### Patch Changes

- @claudexor/cli@3.23.2

## 3.23.1

### Patch Changes

- @claudexor/cli@3.23.1

## 3.23.0

### Minor Changes

- Add persistent delegated checking threads bound to caller-owned workspaces, durable scoped lane homes, execution-root file consumers and explicit recovery/application boundaries. Native vendor continuity, live SSH and rendered app qualification remain NOT_RUN.

### Patch Changes

- @claudexor/cli@3.23.0

## 3.22.1

### Patch Changes

- Updated dependencies [902532e]
  - @claudexor/cli@3.22.1

## 3.22.0

### Patch Changes

- Updated dependencies [51578d4]
  - @claudexor/cli@3.22.0

## 3.21.0

### Patch Changes

- Updated dependencies [7c541ba]
- Updated dependencies [f0ab916]
- Updated dependencies [9ccd45d]
- Updated dependencies [a4ff572]
  - @claudexor/cli@3.21.0

## 3.20.1

### Patch Changes

- Updated dependencies [eb506c1]
- Updated dependencies [dc30eda]
  - @claudexor/cli@3.20.1

## 3.20.0

### Minor Changes

- 78788ef: Add durable thread folders: a thread can carry one optional `folder` label (1–120 characters, `null` = none) that the daemon stores and journals, set through `POST /v2/threads` or `PATCH /v2/threads/:id` and returned on every thread projection. A PATCH that changes only the folder keeps the thread's `updatedAt`, so filing never reorders thread lists or changes the `--resume` target. The macOS sidebar groups threads by folder (the plain list while no thread has one; one section per name, then Ungrouped) with Move to Folder, New Folder…, Rename… and Remove Folder…; folder renames and removals skip threads in the trash and report partial failures, and an engine older than folders is reported as such instead of with a raw validation error.
- 808b825: Thread deletion in the macOS app is now a trash lifecycle. "Delete" moves a thread to a collapsed Trash section with one click, "Restore" brings it back for 30 days, and "Delete Now…" purges it after a confirmation that states exactly what is removed and what stays for the thread's workspace mode; it never promises to erase the conversation, whose messages stay in the local engine journal, or the saved sessions an agent keeps in its own storage. A failed or unanswered Delete Now re-reads the thread list, promises Trash only while the engine still lists the thread there, and calls the thread deleted only when that list skipped no project and had no row the app could not read. Archived threads now move into their own collapsed section; thread folders group only the active threads, and an archived or trashed thread keeps its folder for when it comes back. The purge route answers 409 `thread_busy` while any turn of the thread is queued or running, ask and plan turns included, because purge deletes the session home such a turn can run in; trash and restore stay unrestricted. The daemon's retention pass (at startup and on `claudexor gc`) now purges trash whose 30-day window has ended and finishes any purge whose directory cleanup failed after it was journaled, names those threads in the receipt (`purged_threads` and `purge_leftovers`, requested with `trash_purge_report`) and in `claudexor gc --dry-run`, and ACP `session/list` no longer lists trashed threads.

### Patch Changes

- Updated dependencies [c12828c]
  - @claudexor/cli@3.20.0

## 3.19.0

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.19.0

## 3.18.0

### Patch Changes

- Updated dependencies
- Updated dependencies [fb1fdb4]
  - @claudexor/cli@3.18.0

## 3.17.2

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.17.2

## 3.17.1

### Patch Changes

- Updated dependencies [72825b9]
  - @claudexor/cli@3.17.1

## 3.17.0

### Patch Changes

- @claudexor/cli@3.17.0

## 3.16.0

### Patch Changes

- Updated dependencies [788ddca]
  - @claudexor/cli@3.16.0

## 3.15.1

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.15.1

## 3.15.0

### Patch Changes

- Updated dependencies [3bc8af4]
  - @claudexor/cli@3.15.0

## 3.14.0

### Patch Changes

- Updated dependencies [2c024ac]
- Updated dependencies [7e615b6]
- Updated dependencies [fb42a94]
  - @claudexor/cli@3.14.0

## 3.13.0

### Minor Changes

- Make daemon regular-job and independent strategy concurrency caps configurable through user-global runtime settings, with startup-frozen effective values and honest configured-versus-effective diagnostics.

### Patch Changes

- @claudexor/cli@3.13.0

## 3.12.10

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.12.10

## 3.12.9

### Patch Changes

- @claudexor/cli@3.12.9

## 3.12.8

### Patch Changes

- @claudexor/cli@3.12.8

## 3.12.7

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.12.7

## 3.12.6

### Patch Changes

- @claudexor/cli@3.12.6

## 3.12.5

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.12.5

## 3.12.4

### Patch Changes

- Updated dependencies [67c7a71]
  - @claudexor/cli@3.12.4

## 3.12.3

### Patch Changes

- A run marked `execution.delegated` may request `access: full` without a user-level trust record. The external orchestrator that owns the workspace carries its own authority, so there is no operator at a surface to ask for the one-time grant. Runs started at a surface keep the existing typed 403 refusal and its retry remedy, and an admitted delegated run still records `full` as its effective profile.
  - @claudexor/cli@3.12.3

## 3.12.2

### Patch Changes

- @claudexor/cli@3.12.2

## 3.12.1

### Patch Changes

- @claudexor/cli@3.12.1

## 3.12.0

### Patch Changes

- Updated dependencies [217d53f]
  - @claudexor/cli@3.12.0

## 3.11.0

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.11.0

## 3.10.5

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.10.5

## 3.10.4

### Patch Changes

- @claudexor/cli@3.10.4

## 3.10.3

### Patch Changes

- @claudexor/cli@3.10.3

## 3.10.2

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.10.2

## 3.10.1

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.10.1

## 3.10.0

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.10.0

## 3.9.8

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.9.8

## 3.9.7

### Patch Changes

- Owner-authorized publication exception for 3.9.7 (owner decision 2026-09-04): the release ships without the custom Ed25519 review attestation and runtime manifests, so in-place engine update and first-time remote bootstrap are unavailable for this version; signed/notarized app artifacts, npm provenance, SBOMs, and GitHub artifact provenance are unchanged. 3.9.6 was prepared and tagged but never published.
  - @claudexor/cli@3.9.7

## 3.9.6

### Patch Changes

- Updated dependencies [7e1269c]
  - @claudexor/cli@3.9.6

## 3.9.5

### Patch Changes

- Updated dependencies [6e54444]
  - @claudexor/cli@3.9.5

## 3.9.4

### Patch Changes

- 8a7eb06: Readonly claude runs keep AskUserQuestion; workspace_write can run commands (Bash pre-approved for workspace_write/full only, honoring caller deny and Bash(...) scoping) with the asymmetry typed as the new `write_mechanism` capability; zero-gate runs stop lying in both directions (counts from configured gates, "gates n/a (none configured)" wording, ranking demotion preserved); outputSchema rides interactive lanes (the DT2.1-16 refusal is lifted, live-verified); cancellations carry typed provenance (`RunControl.reason_code`: user_cancelled | host_cancelled | owner_task_gone, validated at both boundaries and threaded into the abort token).
  - @claudexor/cli@3.9.4

## 3.9.3

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.9.3

## 3.9.2

### Patch Changes

- Updated dependencies [14e1dd3]
  - @claudexor/cli@3.9.2

## 3.9.1

### Patch Changes

- Updated dependencies [574711f]
  - @claudexor/cli@3.9.1

## 3.9.0

### Patch Changes

- Updated dependencies [69500f8]
- Updated dependencies [11a785c]
- Updated dependencies [fd623ff]
- Updated dependencies [48ae659]
- Updated dependencies [278e436]
  - @claudexor/cli@3.9.0

## 3.8.4

### Patch Changes

- @claudexor/cli@3.8.4

## 3.8.3

### Patch Changes

- @claudexor/cli@3.8.3

## 3.8.2

### Patch Changes

- Make reviewer routing agents-first: preserve optional credential-profile
  identity through reviewer surfaces, expose the read-only accounts doorway, and
  disclose unavailable reviewer families instead of silently dropping them.
- Updated dependencies [fc15ea8]
  - @claudexor/cli@3.8.2

## 3.8.1

### Patch Changes

- Updated dependencies [ce6dba1]
- Updated dependencies [2794ec7]
  - @claudexor/cli@3.8.1

## 3.8.0

### Patch Changes

- Updated dependencies [6054b7d]
  - @claudexor/cli@3.8.0

## 3.7.0

### Patch Changes

- Updated dependencies
  - @claudexor/cli@3.7.0

## 3.6.0

### Patch Changes

- Updated dependencies [895967f]
  - @claudexor/cli@3.6.0

## 3.5.0

### Patch Changes

- Updated dependencies [2316ef8]
  - @claudexor/cli@3.5.0

## 3.4.2

### Patch Changes

- e92ec81: Fix the crash that killed every mutating delegated cursor run on macOS: cursor-agent
  keeps its chat store in SQLite under the scoped HOME, SQLite canonicalizes the database
  path on open (`realpath(3)` lstat/readlinks every intermediate path component), and the
  Seatbelt profile's runtime-root read deny covered the components between the runtime
  root and the allowed scoped home — SQLITE_CANTOPEN, `RetriableError: [internal] unable
to open database file`, within seconds. This is the same class the CODEX_HOME fix
  closed for the native state root, so the metadata traversal carve-out now covers the
  union of EVERY own root's denied ancestors (scoped home, worktree, native state root):
  literal, metadata-only (`file-read-metadata`), placed after the deny it punches
  through. File data under the runtime root, sibling projects, and directory listings
  (readdir is a data read) stay denied, and the boundary probe semantics are unchanged;
  two-sided sandbox-exec tests — including a cursor-shaped SQLite open+WAL write and its
  pre-fix reproduction with the carve-out stripped — and a second real-harness battery
  phase-13 case (delegated mutating cursor under the boundary, capability-checked against
  the real repo mutation and its green test gate) pin both directions.
  - @claudexor/cli@3.4.2

## 3.4.1

### Patch Changes

- Windows native-login groundwork with honest process contracts (PR #189, with Renat/dead9111): cross-platform absolute-path schema (regex pattern survives schema generation, Swift mirror included), opt-in win32 kernel-birth-time process identity (PowerShell GetProcessTimes reader, login lane only), identity-gated `taskkill /T /F` termination with a disclosed leader-death emptiness proof, executable-image-only (`.exe`/`.com`) Windows harness binary resolution with a shim advisory, Windows environment-key forwarding matched case-insensitively, the journal partition walker separator fix (Windows daemon no longer demands recovery on second start), and a required windows-latest CI lane.
  - @claudexor/cli@3.4.1

## 3.4.0

### Minor Changes

- 530e8e3: Protect shared data roots with a persistent root-authority barrier (writer epoch + proven serving-version floor) and start the daemon in two stages: transport comes up recovery-only with product routes typed-refused, destructive recovery runs only after the read-only journal verdict and floor advance, and the handshake reports servingMode so the macOS app keeps Connecting instead of adopting a recovering daemon. Pre-fix runtimes can no longer seize a fixed root or reap live runs before journal readiness.

### Patch Changes

- 3798dd1: The daemon no longer crashes when a disconnected follower is written to.
- e0b2bbb: Treat web as optional for every non-off policy, keep Cursor web-off refusals explicit, and enable native Cursor web approvals for managed read-only runs without disabling its sandbox.
- f53a085: Recover automatically from Linux zombie daemon writer leases while keeping live or uncertain owners fail-closed and fencing concurrent stale takeovers by lease generation.
  - @claudexor/cli@3.4.0

## 3.3.16

### Patch Changes

- 7ccbdb3: App packaging now removes the pre-3.3.13 assembled bundle after successful compilation. Garbage-collection reporting recognizes the real default `v2` archive while keeping `v1` and all generation-named children under explicit roots unrecognized and advisory. The Cursor adapter now accepts the current prompt-echo and token-usage stream without inventing a dollar cost.
- ff2147a: Preserve the built-in OpenRouter instance's finite non-negative `usage.cost`,
  including zero, as an exact USD account charge receipt while keeping generic
  raw-api cost unknown. Treat explicit terminal provider-error completions as
  failures with safe typed error, usage, and completion evidence, never as
  deliverable messages or patches; ordinary stop and length completions remain
  successful.
  - @claudexor/cli@3.3.16

## 3.3.15

### Patch Changes

- 873ae20: Fix the crash that killed every mutating delegated codex run on macOS: codex
  canonicalizes its CODEX_HOME at startup (`realpath(3)` lstat/readlinks every
  intermediate path component), and the Seatbelt profile's runtime-root read deny
  covered the components between the runtime root and the allowed native state
  root — EPERM, `failed to canonicalize CODEX_HOME`, `route.transient.exhausted:
process_crash` within seconds. The profile now carries a literal, metadata-only
  (`file-read-metadata`) allowance for exactly that ancestor chain, placed after
  the deny it punches through. File data under the runtime root and directory
  listings (readdir is a data read) stay denied, and the boundary probe semantics
  are unchanged; two-sided sandbox-exec tests and a real-harness battery phase
  (13: delegated mutating codex under the boundary) pin both directions.
  - @claudexor/cli@3.3.15

## 3.3.14

### Patch Changes

- 318b774: Make Accounts usable at scale: keep the header fixed above a bounded scroller,
  show Cursor email identities, separate cached account hydration from explicit
  provider refresh, retain last-known quota with honest stale/error state, and
  render server-owned model-scoped availability without promoting a scoped limit
  to account-wide exhaustion. Stabilize daemon quota demand and pacing, recover
  large compacted journals without unbounded argument spreads, pin inline-secret
  ingress coverage, and confine browser artifacts to marker-owned run subtrees.
  Fence in-flight provider results across account deletion and login changes,
  and recover the exact in-place artifact owner after a crash so startup cleanup
  removes only that run's child while preserving shared-root siblings.
  - @claudexor/cli@3.3.14

## 3.3.13

### Patch Changes

- 29c871a: The `claudexor gc` receipt now discloses non-engine top-level entries in the Claudexor data root (advisory only — the full sorted list, never deleted; opt-in via the `data_root_report` request flag, which the CLI sends only to a lockstep same-version daemon, so the field is absent under any version skew, when the scan fails, or when the daemon predates it), and the packaged macOS app bundle plus the dmg-stage move under `apps/macos/dist/bundle.noindex/` so Spotlight never indexes dev-built bundles as launchable apps — DMG/ZIP artifacts and checksums stay in `apps/macos/dist/`.
  - @claudexor/cli@3.3.13

## 3.3.12

### Patch Changes

- 3609aab: An eight-issue fix batch. The run loop attaches the bounded, redacted `stderr_tail` to the terminal completed payload on every exit path — zero exit and abort included (#120). Artifact listings and the review-findings projection tolerate vanish races as partial point-in-time snapshots, never a 500, and `.git` entries are never enumerated in listings (#128). The harness inactivity watchdog default rises from 20 to 60 minutes for configs without an explicit value; an existing persisted `1200000` is never migrated — adopt the new value by editing `runtime.harness_inactivity_timeout_ms` in `~/.claudexor/v3/config.yaml` or setting `CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS` (#129). A daemon that refuses the control-protocol handshake surfaces the typed `incompatible_protocol_major` problem with the `claudexor daemon stop` remedy on the terminal and in the machine envelope; read-only lookups no longer report a live incompatible daemon as "not running"; `claudexor follow` reports typed daemon problems through the canonical failure envelope; a corrupt `control-api.json` pointer is loud with its path; and observed same-major skew rides every typed daemon failure as `context.engineSkew` (#93). Write-mode Git auto-initialization refuses the user home directory, filesystem roots, and unclassifiable roots with the typed `git_boundary_root_refused` error before any mutation, each refusal carrying its own cause-specific required actions; a healthy home repository is respected untouched (#130). Route classification consumes the frozen admission route first and the resolved per-harness auth preference after it, making the documented config-level `auth_preference: api_key` workaround reliable (#121, part 1). macOS: storing an OpenRouter key works end-to-end, the Store-key control for every key family visibly disables with a cause-specific hover, and the post-store state honestly reports degraded — key present but route unproven — with a Retry check footer (#132). The agent convergence-preflight remediation names real configuration: "Configure reviewers from a second provider family and check `claudexor doctor` for reviewer readiness" (#133, part c).
  - @claudexor/cli@3.3.12

## 3.3.0

### Minor Changes

- Preconditions for an external orchestrator driving Claudexor runs. `RunScope.ephemeral` declares a one-shot project root: it anchors a single run, never enters the durable project registry, and its commands and run events live in the global no-project partition, so a host that hands Claudexor a disposable worktree per subagent stops filling the registry with entries that are dead on arrival. `RunExecution.delegated` marks a run driven by a machine orchestrator rather than an operator at a surface, and confines every attempt to a scoped harness HOME even under `isolation: "live"` — refusing rather than degrading when that home is absent, and recording the applied isolation on the attempt so the caller verifies confinement instead of trusting it. Credential-profile readiness now discloses `verification_source`, separating "this profile's material is present locally" from "the vendor answered a request made with this profile's credential", and a vendor 401/403 on a subject's own token becomes the typed quota absence `auth_revoked` instead of an undiagnosed refresh failure. A spent subscription window is refused typed end to end: `subscription_window_exhausted` with a structural `RunFailure.resetsAt`, carried out of a candidate attempt's catch and onto the run terminal only when every candidate died of the same refusal. `worktreePrune` no longer deregisters worktrees Claudexor does not own.

### Patch Changes

- @claudexor/cli@3.3.0

## 3.2.1

### Patch Changes

- c54b36e: Repair the macOS plan and routing flows: preserve model, effort, and auth choices for card-started turns; disclose the Agent write scope before plan implementation; accept prose plan answers; show incomplete-question state; persist submitted-answer receipts; make answer text selectable; expose copyable full run ids and inspect commands; and run the app test target in CI.
  - @claudexor/cli@3.2.1

## 3.2.0

### Minor Changes

- d6f4cd5: Add portable Agent Skill and GitHub Copilot plugin artifacts, official MCP Registry distribution metadata, experimental ACP Terminal Auth for Codex, and repository-configured protected path gates.
- faee66a: Add the canonical immutable RunFacts terminal receipt (GH #29): one invariant-validated object built from canonical artifacts, embedded in the terminal journal event, persisted as final/run_facts.yaml, and served verbatim by the control API, terminal CLI JSON/NDJSON, and inspect through one shared validation owner. Present-but-invalid receipts and corrupted canonical artifacts fail loudly on every surface; zero-gate delivery refusals stay blocked and non-eligible; the reviewer NEEDS_HUMAN gate is winner-only and fail-closed; zero-byte deliverables are never present.
- 5a5907d: Add remote SSH execution: a thread can bind to a concrete `~/.ssh/config` host, where the app installs a signed remote runtime (Ed25519 manifest binding four platform archives with pinned Node digests, atomic activate/rollback, no sudo) and drives the complete engine through a loopback SSH forward. Authentication stays with the system `/usr/bin/ssh`; interactive auth runs in an ephemeral PTY and nothing is persisted. Remote browsing lists only visible home-contained directories, remote image links serve magic-byte-validated raster images scoped to a registered project, and both endpoints are served only by the remote runtime (a local daemon leaves them unwired and answers 501). The release pipeline builds, attests, and publishes the remote-runtime archives, manifest, and SBOM as first-class release assets.

### Patch Changes

- @claudexor/cli@3.2.0

## 3.1.2

### Patch Changes

- Restore Delegate in packaged installs through the exact daemon self-entry; enforce required MCP startup, bounded shared parent/child budget and cancellation authority, typed lineage and degradation receipts, and durable CLI/macOS projections across reload and reconnect.
- Updated dependencies
  - @claudexor/cli@3.1.2

## 3.1.1

### Patch Changes

- Maintenance: CI publishes the required `build-test` check context from the
  matrix job, the fast-uri floor is pinned at 3.1.4 (GHSA-v2hh-gcrm-f6hx), major
  dependency bumps stay out of the dependabot groups, and routine dependency and
  GitHub Actions updates landed (knip 6.29.0, prettier 3.9.6, turbo 2.10.6,
  @agentclientprotocol/sdk 1.3.0, attest/pages/artifact actions).
- Updated dependencies
  - @claudexor/cli@3.1.1

## 3.1.0

### Patch Changes

- 3b01d90: Treat one explicitly selected harness as the effective primary when no
  `--primary-harness` is supplied, so configured routing defaults cannot override
  an explicit singleton pool.
- 8df552b: Record truthful planner deliverable outcomes, report the actual council member
  count, and preserve independent check and review facts when a terminal decision
  is blocked.
- 756b40d: Lead npm search metadata and the package README with quota-aware rotation across multiple Claude Code and Codex subscriptions, multi-harness workflows, and the product landing page.
- Updated dependencies [c3b7ece]
  - @claudexor/cli@3.1.0

## 3.0.3

### Patch Changes

- Incident-hardening patch: typed config_invalid errors, retired-key completeness (+gate), root-scoped config sweep with backups, plugin artifact skew hard-refusal with root provenance, logins survive daemon restarts, codex device-auth default login, quota logged-out precheck with absence backoff, no real ~/.codex transcript fallback, macOS settings-400/onboarding-scroll fixes, build-app.sh libnode guard, and the agent Install And Login guide.
  - @claudexor/cli@3.0.3

## 3.0.0

### Major Changes

- v3.0.0 — the chat-first control plane, rebuilt on honest server truth.

  Modes collapse to ask | plan | agent (orchestrate dies; delegation is
  `agent --delegate` with a scoped six-tool MCP belt). Plan absorbs Spec:
  native vendor plan modes, typed open questions, answer turns,
  freeze-on-implement, and the Council strategy. Continuity is the
  flagship: durable per-lane native sessions, lane checkpoints, bounded
  continuation packets with cached LLM summaries, and visible typed
  disclosure. Status is independent axes (lifecycle / checks / review /
  noChanges / reason) with a server-owned outcome banner that model prose
  can never outrank. Accounts are fully symmetric (an Enabled toggle plus a
  computed next-up account; a thread pins the account it first ran on;
  native CLI login is just a row). Fresh v3 data root; protocol major 3;
  runtime-closure updater + zero-telemetry install counter; the immune
  system (staged-field v3, INV→verify link gate, concept gate, reviewer
  liveness, findings ledger) guards all of it.

### Patch Changes

- @claudexor/cli@3.0.0

## 2.1.3

### Patch Changes

- Unify multi-account management, add safe profile deletion, harden native auth,
  bound high-volume macOS run rendering, preserve produced screenshots, and fix
  multi-harness cost, synthesis, review, and candidate evidence semantics.
  - @claudexor/cli@2.1.3

## 2.1.2

### Patch Changes

- Release-infra: publish retries survive non-reproducible builds and npm's
  attestation-endpoint lag. The already-published skip path now anchors on
  npm's signed SLSA provenance (same repo/workflow/tag/candidate commit,
  subject digest of the published bytes) instead of impossible local
  byte-identity; the provenance fetch polls 404s within the same bounded
  10-minute window as the version listing. The partially-published 2.1.1
  set is orphaned the same way 2.1.0 was; nothing user-visible shipped as
  either.
  - @claudexor/cli@2.1.2

## 2.1.1

### Patch Changes

- Release-infra postmortem of the burned v2.1.0 publish: npm's post-publish
  indexing lagged past the script's 10-second verification window, so each
  publish run failed after landing one package and three internal packages
  reached the registry at 2.1.0 from the now-retracted tag (a version npm
  forbids ever re-publishing). The publisher now waits up to 10 minutes for
  npm to expose each package, the one CI-flaky app test polls with a bounded
  deadline instead of a fixed sleep, and CONTRIBUTING's review-authority
  paragraph is aligned with the owner-review protocol (Bible INV-125). Also
  in this release line: account deletion end-to-end
  (`DELETE /v2/credential-profiles/:harness/:id`, `claudexor profiles remove`,
  delete on account rows) and the ONE shared accounts surface reused by the
  bottom-left popover and the Settings Harness Doctor's Manage sheet.
  - @claudexor/cli@2.1.1

## 2.1.0

### Minor Changes

- Claudexor 2.1.0: credential profiles (INV-135). Multiple subscriptions per
  harness with isolated vendor config dirs and namespaced secret slots; strict
  per-turn / thread-sticky selection with profile-isolated native-session
  resume; per-profile doctor probes and proactive per-profile subscription
  quota from the vendor oauth/usage endpoint; one typed profile policy per
  harness with provenance-recorded rotation on typed vendor-limit evidence
  only. Includes the unpublished 2.0.1 honest-engine and 2.0.2 simple-UI
  passes.

### Patch Changes

- 0fc050b: Credential profiles (INV-135): durable non-secret `credential_profiles`
  registry in the global config; the orchestrator resolves an explicit per-run
  profile id ONCE and stamps the typed profile on every HarnessRunSpec; adapters
  consume exactly the profile's transport (claude config-dir login / non-bare
  token / key; codex scoped CODEX_HOME / scoped auth.json; cursor, opencode,
  raw-api secret-ref keys) or refuse typed — never a fallback to default
  credentials. Namespaced secret slots (`claude_oauth:<profile>`), per-profile
  doctor probes (`GET /credential-profiles`, `claudexor profiles`), interactive
  `claudexor profiles login`, profile-stamped route evidence, and
  profile-isolated native-session resume.
  - @claudexor/cli@2.1.0

## 2.0.2

### Patch Changes

- 5f2dddf: F4 "Simple UI": the chat card, transcript, inspector, and Doctor stop being
  clever and start being simple, self-explanatory, and honest.

  - The turn card is a messenger: user bubble, ONE status line (identity +
    quiet state word with retry folded in on the left; time + cash-$ and the
    explicit ⧉ inspector affordance on the right), ONE labeled Activity strip
    («Thinking 40s · 9 tools · 3 files», card click toggles it), the answer
    bubble, quiet outcome rows, and a fixed action footer. The permanent
    status pill is dissolved — attention states raise a single loud chip only
    when they exist.
  - The chat transcript is a flat log: one line per tool, a failed tool
    carries its error line, runs of >3 same-name OK tools collapse into one
    group row, thinking is a single timer line, zero inline chevrons — raw
    output lives in the inspector.
  - Money is an engine fact: the budget ledger discloses cumulative CASH at
    every settle (subscription work settles to $0), the app renders it
    verbatim through one formatter — the "≈$" route-guessing essay is gone.
  - Run Detail's header is a primary row of material facts with everything
    else behind Details, composed from one facts owner (RunFacts) — the same
    apply-state vocabulary as the chat's outcome line, by construction.
  - The inspector opens only on explicit action (⧉/toolbar) and a manual
    close stays closed — no auto-reveal machinery.
  - Harness readiness is ONE card across Settings, Onboarding, and the
    AuthSheet, rendering daemon-normalized typed check rows (no string
    parsing anywhere), with per-surface actions as slots and "Copy raw" for
    evidence. The AuthSheet drives from state: one primary CTA by cause, one
    merged job status line, "Extend login wait (15 min)" only during a live
    login.
  - The presentation discipline is now Bible law (INV-134): one
    presentational owner per fact, disabled controls explain why, new
    chips/badges only through DESIGN_SYSTEM, fixed grids that never drift
    with text length.
  - @claudexor/cli@2.0.2

## 2.0.1

### Patch Changes

- cbf0540: CLI live printer: the codex answer prints once, not twice (F2.5 sol #4
  follow-up).

  Codex narrates its answer mid-run and then repeats the same text as its
  typed final message; `claudexor ask`/`agent`/`follow` printed both. The
  live formatter now dedups on the typed `final` flag per lane — a final
  whose rendered line is already on screen is suppressed, while a final
  carrying new text (claude/cursor results, which never repeat narration)
  still prints. The dedup keys on the rendered 160-char line (what the
  terminal actually shows), state is bounded per lane and survives SSE
  reconnects, and `--json`/NDJSON machine surfaces stay verbatim.

  Reviewed by gpt-5.6-sol (initial pass: 1 major + 2 minor, all fixed;
  confirmation pass on the fixes: 1 minor, fixed).

- 319a1a9: Phase 1 (2.0.1) — deletions + embedder engine contracts with CLI consumers.

  Removes demo mode entirely and models all five access profiles honestly (W1/W3);
  accepts hard-linked vendor binaries in native login via a single
  `inspectExecutable` (W2); makes native/OAuth-first the disclosed doctrine on
  every surface (INV-061, W4). Adds a per-run embedder contract carried end to
  end: system-level `instructions` on every task-producing lane (W5), a
  `maxSeconds` wall-clock deadline (W6), `denyPaths` no-touch globs enforced by
  the post-diff policy gate (W7), a mandatory `outputSchema` validated once by the
  engine into `final/output.json` with a typed conformance receipt (W8), token
  `usage` totals (W9), an auth route receipt (W10), route-aware model governance
  with a typed model-mismatch (W11), a server-side `routableIntents` availability
  projection (W_readiness), and headless CLI parity — stdin/file prompts,
  `--thread`/`--resume`, `--max-turns`, and `--json-stream` NDJSON (W13). Every
  new run control has a CLI consumer and honest MCP/ACP parity exemptions.

- 01c151f: Phase 2 (2.0.2) — UI truth: the macOS app projects engine truth instead of
  deriving its own.

  Sidebar liveness: every thread mutation from any surface pings the global
  journal (`thread.head.updated`, content-free) and the app refetches — CLI
  threads, renames, turn counts and terminals arrive without a manual refresh
  (W12+W16). Availability, onboarding, quota, routes and models all read
  server projections: doctor-gated `routableIntents` (W14), derived onboarding
  with no sticky completion flag (W15), a grouped quota footer with cooldown
  overlay badges and a 24h server prune that keeps still-live windows (W17),
  route-scoped model enumeration with an observed≠requested mismatch badge
  (W20), and per-turn Auth-route + Effort controls with the route actually
  taken disclosed on the finished run (W18). The composer gains a first-class
  Access chip with an up-front one-time-grant CTA (W19); pre-start refusals
  land on the turn as typed client-actionable statuses born at the throw
  (trust 403 / requirements 400 / recovery 503; bare errno stays 500 — W19e/
  W24). Turn outcomes reconcile execution, delivery and review into one honest
  line ("Applied · review blocked" is never a green success — W21); the final
  answer renders the agent's actual message as markdown with collapse/expand,
  never the arbitration summary (W22); live transcripts, buffers and caches
  are hard-bounded with disclosed truncation, closing the 30GB main-thread
  layout hang class (W23).

- c5d20d9: Phase 2.5 (2.0.2) — Chat-V2: the conversation reads as a conversation, and
  agent output actually reaches the user.

  Answer finality is typed end to end: adapters carry the vendors' own final
  marker (claude/cursor `result`, codex's finalized last agent message) as
  `final` on the message event, and only for SUCCESS results — a failed
  result's partial text never wins as the answer. The orchestrator's
  AnswerAssembly takes a typed final verbatim across all three task-producing
  lanes; the app renders it as the loudest element (its own bubble) and never
  duplicates it in the transcript. claude's `api_retry` becomes a typed
  `status` event (documented category enum, redacted+bounded prose) that lands
  in the activity feed and a live «Retrying 2/10 · overloaded · in 2s» status
  line — never reasoning junk. Reasoning merges into segments with observed
  durations; mid-run narration is dimmed; tool rows lead with a kind icon and
  a humane short title with the raw command one disclosure away. Opt-in live
  text deltas stream on single-candidate claude/cursor lanes (bounded by a
  per-attempt budget with a disclosed cutoff); the reducer grows one streaming
  block and the complete message replaces it, sealing on final.

  Agent images render inline, path-scoped to the thread's repoRoot / run dir
  (canonical symlink-resolved checks, off-main bounded decode, size+mtime
  cache, disclosed refusal outside the scope); file links open through the
  same gate and ONLY for safe document/image types (an executable inside the
  repo is refused, not launched); the Canvas surfaces every image the run's
  diff touched. Markdown is hard-bounded before layout on every path
  (collapsed, expanded, Run Detail, prompt) — closing the reopened W23 hang
  class. The daemon gains a disclosed SIGTERM escalation ladder (stop deadline

  - post-stop drain sweep, exit code read at fire time, timers cancelled on
    finalize) so a hung or leaked-handle shutdown can no longer leave immortal
    claudexords behind. DESIGN_SYSTEM §5 rewritten to the Chat-V2 vocabulary.

- f8eec3e: F3 "Honest engine": the engine stops lying about readiness, stops leaving
  daemons and disk behind, and pins the stream semantics it kept re-breaking.

  - Auth capability smoke: the verifier consumed EVERY message event and
    concatenated them, so the real claude/cursor shape (narration + a typed
    final repeating the same text) scored "expected+expected" and false-failed
    every compliant probe. It now consumes the engine's typed finality through
    one owner (AnswerAssembly moved to core), and its fixture pins the real
    two-event emission.
  - Read-only routing resolves the run's effective context ONCE and probes
    readiness inside it. Readiness gathered in the host env while the run spawns
    in a scoped throwaway HOME is not evidence — a route whose auth truth dies
    in the run's own env is no longer admitted.
  - Security (G1 class): the protected_paths gate now matches the full touched
    set, so creating a file under a protected glob — or renaming one out of it —
    is tamper exactly like editing it. The risk classifier matches the same
    union while counting files separately (a rename touches two paths but
    changes one file).
  - Daemon shutdown is one state machine: every trigger (signal, socket RPC,
    test dispose) enters through beginShutdown(reason) and gets the same bounded
    force-exit deadline, and stop waits for confirmed death of the exact process
    identity. No more orphaned daemons.
  - Disk retention: a daemon-owned GC service with a typed control-op,
    `claudexor gc` as a thin client, and a bounded pass scheduled after the
    daemon is ready. Only terminal, unreferenced, non-actionable run trees age
    out (30d runs / 14d reviews, newest N per project always kept), each leaving
    a tombstone so an old thread fails honestly instead of 404ing. It fails
    closed on a quarantined partition and never follows a symlink out of a repo.
  - The artifact gallery decodes through the same bounded thumbnail path as
    inline previews, so a gallery of full-resolution screenshots no longer
    decodes unbounded.
  - docs/INTEGRATIONS.md now carries the per-harness stream truth (wire command,
    event vocabulary, finality, deltas, retry) with a Known-traps section, and
    every fixture declares machine-checked stream expectations that conformance
    asserts.
  - @claudexor/cli@2.0.1

## 2.0.0

### Major Changes

- db7b795: Begin the Claudexor 2.0 breaking reset: observe Codex, Claude Code, and Cursor
  native-login processes end to end, require fresh subscription-only capability
  verification, expose durable typed auth/setup state across every surface, and
  bundle the supervised login helper with release artifacts.

### Patch Changes

- @claudexor/cli@2.0.0
