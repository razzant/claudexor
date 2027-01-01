# @claudexor/control-api

## 6.13.0

### Minor Changes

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

- 25ce410: On Windows, Claudexor now runs commands inside native Job objects and refuses to launch them if Job setup fails. When leftover background processes are force-stopped after a command exits during a run or workspace preparation, timelines, CLI text output, and text `claudexor inspect` warn that files may be partial (not projected in `--json`, MCP, or ACP while wire schemas stay unchanged). Pending cleanup in one project no longer blocks provably disjoint projects or continuing a provably disjoint project's saved edits on the same boot, and daemon startup automatically archives proven previous-boot tickets. This does not make interrupted file writes atomic or provide a full process census.
- Updated dependencies [eb55a4d]
- Updated dependencies [0c8fbc5]
- Updated dependencies [23eda09]
- Updated dependencies [1af9193]
- Updated dependencies [5037739]
- Updated dependencies [25ce410]
  - @claudexor/workspace@6.13.0
  - @claudexor/schema@6.13.0
  - @claudexor/delivery@6.13.0
  - @claudexor/event-log@6.13.0
  - @claudexor/secrets@6.13.0
  - @claudexor/util@6.13.0

## 6.12.1

### Patch Changes

- d879e42: When the daemon's event loop is delayed, its log now shows how much CPU time the main thread used and which measured SQLite, file and process calls took the most time. Command cleanup is broken down by phase. The new labels contain no file paths, command arguments or SQL text.
- 8e6c610: Long directory copies report progress and cleanup in the run timeline and CLI `follow`. Preparation skips flushing temporary working files. Saved inputs and results keep their existing flushes. Stop takes precedence if a write fails at the same time. When a journal batch contains only best-effort messages and all bytes were written, a close error goes to active barriers only.
- Updated dependencies [d20be77]
- Updated dependencies [d879e42]
- Updated dependencies [8e6c610]
- Updated dependencies [30cd893]
  - @claudexor/util@6.12.1
  - @claudexor/workspace@6.12.1
  - @claudexor/event-log@6.12.1
  - @claudexor/delivery@6.12.1
  - @claudexor/schema@6.12.1
  - @claudexor/secrets@6.12.1

## 6.12.0

### Minor Changes

- 12d51e6: Detect and withhold hidden Claude Code CLI `refusal_retry` recoveries on raw model calls (returning a settled, non-retryable `content_refusal` without penalizing accounts or leaking synthetic `StructuredOutput`), emit typed `provider_refused` (`source: "claude_stdout"`) on delegated Claude Code terminal content refusals, negotiate `X-Claudexor-Failure-Codes: 4` (including macOS `ClaudexorKit`) with v1–v3 backward-compatible projection, and veto reviewer retries and solo fallback resends on `provider_refused`. Delegated Claude Code runs now set `CLAUDE_CODE_NO_MODEL_FALLBACK=1` to prevent a silent switch inside the CLI.
- cef6452: Carry native media on the selected route. Caller-owned Codex model operations preserve the order of audio, text and images in user messages and tool results. Use WAV, MP3, M4A, WebM audio or Ogg. A recording or image the Codex source cannot take, such as a 24-bit WAV, is refused before anything is sent as `unsupported_input`; its context names the message and part, a `reason` and `modelInput`, so a caller can ask again without it. The opt-in Claude Code model source carries inline PDFs on CLI 2.1.353 and later, and refuses a PDF or image it cannot take in the same form; a damaged image or one in a message role that takes none was `invalid_request` before. Discover inline input classes with `includeInputClasses=true` on the model sources account view. A caller can require fresh catalog proof before generation using `inputRequirements`; the Claude picker cannot supply it. The provider still decides whether it can serve the input.

  Codex app-server supports native audio from 0.145.0 on models that declare it and requests original image detail from 0.155.0. With audio, Auto authentication never switches the run's own sends to API-key billing, including its long-thread summary and Deep Scan synthesis; built-in review is a separate request without the recording and follows `paid_fallback` and the paid budget. A run on the ready ChatGPT login is admitted at a $0 paid budget whatever paid for the previous one. Claude Code 2.1.353 and later receives PDFs inline alongside images. Antigravity print 1.6.1 and later offers verified PNG, PDF and MP4 copies through the model's file tools and reports observed reads. The official OpenAI Chat Completions endpoint takes inline WAV, MP3 and PDF separately from OpenRouter's video, audio and PDF support.

  The CLI preserves the order of `--attach`, `--image` and `--attach-resource`. A single existing file takes precedence over a comma-separated list. Use `.weba` for WebM audio. The Mac app adds the official OpenAI route to the manual choices. ACP carries audio and embedded resources through daemon-owned uploads. Thread readers can request attachment labels on reopen. The CLI, the Mac app, ACP editors (live and when a session is reopened) and MCP run results warn when Antigravity was offered a file without observed read output; `--json` and run detail carry the count as `agyUnconfirmedAttachmentReadCount`. A live ACP turn shows that warning once, also when its event stream breaks or ends late. The warning can be absent from `inspect` and standalone Mac run detail. To check aggregate input limits, use `claudexor capabilities --json`; MCP and `doctor` can omit them. A prompt that points a program to the thread's earlier turns says that their files are not attached again.

  Clients can request aggregate limits with `X-Claudexor-Attachment-Input-Limits: 1`. The handshake advertises `X-Claudexor-Failure-Codes: 4`, which includes the native input refusals and delivery details available with `3`. An uncertain delivery stops automatic replay, including a Plan's next harness, and keeps the vendor's own not-retryable refusal beside it. A Claude PDF turn refused before any model output, for example on a spent usage limit, still moves to the next account. It stays when the model had begun, by thinking alone too, when the CLI had begun to compact the conversation, when input tokens were counted beside the refusal, or when the CLI's output was cut short or partly unreadable. A PDF turn that finished without final text counts as delivered. The system prompt of the opt-in Claude model source stays the same when PDFs come and go.

- b6f2de3: Let Claude Code, Codex and Antigravity use the account whose weekly quota resets soonest first.

  By default Claudexor picks the account with the most quota left, so quota that is about to renew can go unused unless you disable the other accounts by hand. Turn on the new order for one harness (`claude`, `codex` or `agy`) with `claudexor settings set harness.<id>.profile_order weekly_reset_first`, or with **Account order** in that harness's row in the macOS app's Settings. Automatic choices, and the switch to another account at a limit, then prefer the account whose current seven-day window resets soonest. Accounts whose week has not started or has no known reset follow in the usual order.

  A pinned account stays pinned, and a thread keeps its account while that account is ready. A spent account, a refused login, a saved reserve, credits and budgets work as before. An account that recently refused the model waits behind the others, also when a run moves on at a limit. Without the setting accounts are chosen as before.

  `claudexor accounts`, `claudexor profiles` and the app's next-up row name this order beside the account it picked. In the `--json` output of these commands and in the MCP `claudexor_accounts` result every `accountPools` entry now has an `order`. API clients get it only if they send `X-Claudexor-Account-Order: 1`; without the header the entries stay as they were. Under this order the `route.account.pool_selected` event of an ordinary pick also carries `weekly_resets_at`.

  `GET` and `POST /v2/settings` now answer with `profileOrders` and a `profileOrder` for each harness, even when no order is set. The Zod DTOs of 6.11 and earlier drop these fields, but the JSON Schemas of those releases refuse them. If you validate the answers with these JSON Schemas, update them together with the engine.

  An older engine refuses a config with this setting. Set the order back to `default`, which removes it, before you install one.

### Patch Changes

- 4edfe5c: Keep replies to clarifying questions when another session continues the conversation.

  Previously only the session that asked knew what you answered. A new session now gets the question and your reply when you change accounts or harnesses, continue a stopped run, or let another attempt take over. A resumed session also gets replies it may have missed. Permission decisions stay with the original action.

  The CLI and Mac history show when Claudexor accepted an answer and warn if it discarded the reply. The answer endpoint's `delivered` confirms acceptance by Claudexor. A separate native receipt confirms delivery to the agent. The handover distinguishes an explicit decline or Stop from an unknown reply, and names other attempts that asked questions even when the winning attempt asked none. Long exchanges point to the full run log. Earlier versions saved only answer counts.

  A `native_resume` with `packetTurns: 0` can include missed replies without adding a turn. A question already included in a replacement attempt's prompt may appear again on its next resume.

  For API clients, `interaction.requested` marks ordinary questions with `clarification`. Their `interaction.answered` and `interaction.answer_discarded` events include `answers` in the run log. A failed journal write can produce a discard with reason `journal_failed`. An explicit empty answer set or Stop closes the question with `interaction.withdrawn` and reason `declined` or `run_cancelled` respectively.

- 56d2e00: Keep the files a run saves through the Browser after its workspace is cleaned up: PDFs, screenshots and finished downloads, in Git and directory runs, including runs that work directly in the project folder and runs that change nothing else. They are copied before the run's checks, which could rewrite or delete them. The delivered attempt's files, with those that earlier attempts saved in the same workspace, are in the run's own file list, `GET /v2/runs/:id/artifacts` (in the macOS app, Artifacts in the Evidence tab), and `GET /v2/runs/:id/artifacts/<path>` returns each of them whole as a download. A run that continues another one lists the files it saved or changed itself; the earlier ones stay with the run that saved them. Page snapshots and console logs that the Browser writes by itself are left out.

  The limits stay at 16 MiB per file and 32 MiB per attempt. The run summary reports the files that the delivered attempt did not save, or, when no attempt is delivered, those of every attempt. When a file could not be copied, Claudexor keeps the original, and the summary says where it is, whether cleanup after a crash could still remove it and whether the file has changed since. Kept in the project folder, it stays there until you remove it, and reverting the run does not touch it.

  A directory run no longer lists the empty `.claudexor-artifacts` folder made by Claudexor as a change. In a Git project that ignores that folder, capturing the changes of a run with the Browser no longer fails. On Windows, in a project that is a subfolder of its repository, and where that folder already existed under another letter case, a run's Browser files no longer end up in its patch or directory result.

- 2cf73ea: Fix Cursor silently losing the conversation after Continue, a retry inside a run or a change of thread mode (#409). cursor-agent keeps a chat under the folder and account it ran with and answers a missing one with an empty chat under the same id, so Claudexor reported a full native resume of a conversation that was gone. It now resumes a chat only when the next run would read the history file that the chat's last turn left. The memory of such a resume is reported as `unknown`, because only the file's place and times are checked. Otherwise a new chat starts from the recorded work, its memory is marked as partial and the run says why. The run status lists a native resume only when Continue can use it.

  On any harness, a retry inside a thread turn that has to go on from the recorded work in a new session is now told the whole thread, when only the session it left held it. Before, it was given only the current message, the turns that session had missed and the interrupted work. When such a retry stays on the same account, the turn's record now keeps the account or harness it had switched from.

  A thread on a Cursor account login now goes on in one chat when it changes between Agent, Ask and Plan. The chat is kept in the thread's own folder and is deleted when the thread is purged. An Agent turn still runs with its account's login, settings, permissions and MCP servers, but what cursor-agent writes to those settings during the turn, such as the model it was started with, is no longer saved to the account. If those settings cannot be copied, the turn ends with that reason and is neither repeated nor run on another account. On an API key, an ordinary thread's Agent chats stay in the host's Cursor folder, so a change between them and Ask or Plan still starts a new chat from the recorded work. Every Cursor run in a scoped HOME uses one config folder, whether or not it carries MCP servers. A chat saved by an earlier version continues from the recorded work once.

  An answer that Antigravity attributes to another conversation after the resumed one had already worked is recorded as `mismatch_after_possible_effects`, no longer as a mismatch before any effect.

- c784ed5: Before another agent gets a folder, look for processes an earlier run left in it. After a crash the next daemon ends the processes of the interrupted runs, but on a busy machine it may run out of time. Such a run could then be continued, its thread could get the next message, or separate work could start in the same folder while the old agent was still changing files there.

  Claudexor now checks the folder again first and ends what is left. If it finds a process of the earlier run and cannot confirm that it stopped, it starts nothing and names the process and the run (`workspace_still_in_use`); Retry checks again, and work with a deadline can be sent again. If the check proves nothing, or cannot tell in time whether an earlier run worked in this folder, work starts. Observers see the warning in the new run's timeline and events, in `claudexor follow` and on the macOS turn card when its events are loaded. A terminal result alone can omit it. The executor gets no prompt about it. A start can wait for the check for at most five seconds, and only while a run from before the restart is still on record. If the project's default access changes between read-only and writing while a start is being prepared, that start is refused as well and can be repeated (`access_default_changed`): the agent could get another folder than the one that was checked.

  This works on macOS and Linux. On Windows the daemon cannot look through processes, so nothing changes there. On Linux, a process that ended with all its threads and was never collected by its parent no longer counts as a running one, neither here nor when a run's leftovers are ended.

  Settling what an earlier daemon's runs left also got more careful, at the daemon's start and in this check. Claudexor records on disk each process it finds there before it signals it, so one that answers by changing its environment or its process group is still known to the next attempt, also after another crash. While that write fails, such a process gets no signal and stays unresolved. Where `ps` is missing or tells no start times, a confirmed member can be signalled by kernel identity without a recorded table birth. Runs of the current daemon are ended as before, whether or not that file can be written. And for every run, `ps` failing with an error no longer passes for the end of a process.

- 404af49: Stop showing a subscription run's list price as money spent when the run is interrupted before its first settlement.

  Such a run has only the amounts its harness reported, and all of them were added up as spend. Each amount is now read as what it was reported to be, or by the login its attempt declared at its start: an API key's amount is paid, and a subscription login's is of unknown meaning unless its origin is stated. If every amount is a paid charge, their sum is shown as estimated spend. If any amount is a list-price valuation or of unknown meaning, the run's spend, controllable spend and remaining budget are unknown instead of a number. Valuations are shown only as valuation, and their total is unknown too when an amount beside them has no known meaning. An amount written to the log just before the interruption now counts too, and none counts twice.

  Thread history reads only the end of a long event log. When that end holds no settlement and no decision record states the run's total, known or unknown, its spend is now unknown and its `evidence` is `incomplete`, instead of the sum of whatever amounts the end happened to contain.

  Run details now list what each attempt of such a run reported, in the existing `attemptExecution`: paid cash, list-price valuation and amounts of unknown meaning, side by side. An attempt that reported nothing has no amounts instead of a zero. Until now this list came only from the telemetry file. It is now built from the run's events when that file does not exist, as after an interruption before it was written.

  A decision record that states an unknown total now gives `cashKnowledge: "unknown"`, with the decision as its source, even when the events do not, or carry an older exact figure.

  Live progress in the CLI calls an amount `spend` only when it is a paid charge. A list-price valuation, an amount of unknown meaning and the parts of a review panel's total are each named, and a row from an older engine is a `reported cost`.

  API clients get `cashKnowledge` as `estimated` or `unknown` for a run that has not settled anything, live or interrupted, once an amount states its meaning. A Delegate parent keeps the full amount reserved only for a child whose spend and controllable spend are both unknown. Once anything has settled, a run keeps reading its last settlement as before, so work cut after that settlement is still not in its figures. Settled runs and decisions with a known total are read as before. So are complete older logs that recorded neither the origin of an amount nor its login; one that recorded a subscription login without an origin now reads as unknown.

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
- Updated dependencies [b6f2de3]
  - @claudexor/workspace@6.12.0
  - @claudexor/schema@6.12.0
  - @claudexor/util@6.12.0
  - @claudexor/event-log@6.12.0
  - @claudexor/delivery@6.12.0
  - @claudexor/secrets@6.12.0

## 6.11.0

### Minor Changes

- Three repairs to the opt-in Claude Code model source.

  A conversation that Claude Code itself refuses as too long (`blocking_limit`) now returns `context_overflow`, as the provider's own refusal does, so a caller knows to shorten it. Before, it came back as an unknown outcome. The result says that nothing was generated only when Claude Code's own account of the launch counts no use at all.

  A step no longer checks the sign-in of every connected Claude account before it starts. Auto ranks accounts by what is already known and stops at the first one that is signed in and lists the model, and a signed-out account is still never launched. Send a name that the account's model list shows: for one it does not show, such as `opus` where Claude Code lists `opus[1m]`, every account is still checked and read on each step, because another one may list exactly that name. An account that is signed out, or whose sign-in check gives no answer, is then asked once in that search rather than again after every other account.

  Clients can now learn the context window and output limit that Claude Code states for the model that answered. Create the operation with `includeModelLimits=true` to receive `modelLimits` in its result, and add the same flag to a catalog read to see the numbers the account's last result stated, marked with `limitsObservation`, until its sign-in or the Claude program changes or the daemon restarts. Before the first answer they stay unknown. A result can also carry `modelLimits.firstInputTokens`: the input the provider counted for the first response, cache included, so a client can check its own size estimate even when Claude Code corrected a reply inside the same launch and its usage total grew. It is left out whenever the launch does not prove it. Without the flag results and catalogs keep their earlier shape.

### Patch Changes

- ec76218: Keep a thread's conversation when another account takes over a message before any work has started.

  When an Agent or Ask message ended on a refused login, a spent usage window or an early failure and the next account took it over, that account opened a new session without the earlier messages. Nothing showed this, and the messages after it went on without them too. On a switch within the same attempt, the new session now gets the earlier conversation before it answers. The turn shows the switch when Claudexor can identify the previous turn’s account and it differs from the new one. This adds no model call. In long threads the inline history uses a saved summary or short entries and can omit the oldest entries.

  After that switch within one attempt, the original account keeps its place. Returning to it brings back the missed exchange. In 6.11.0 other switches, such as after a limit during work or an Ask retry with `fallback_model`, can still leave the first account unaware of the exchange. If the account that took over later needs a packet to go on after an interruption, that packet carries the prompt it was given, with the thread in it.

  If a message cannot be given the earlier ones, on the same account or on another, it is still answered, and the CLI and the app now say that earlier messages could not be passed to the model. The run log keeps the reason, and the next message is told them again: the thread does not go on as if that session had them. An API client gets this as `continuity.degraded` on the turn when it sends `X-Claudexor-Continuity-Degraded: 1`; without that header the turn looks as it did before, whatever other headers the client sends.

  Runs outside a thread send the next account the same prompt as before.

- Updated dependencies [e9b86b2]
- Updated dependencies
- Updated dependencies
- Updated dependencies [7e983eb]
- Updated dependencies [d1d9134]
  - @claudexor/schema@6.11.0
  - @claudexor/workspace@6.11.0
  - @claudexor/delivery@6.11.0
  - @claudexor/event-log@6.11.0
  - @claudexor/secrets@6.11.0
  - @claudexor/util@6.11.0

## 6.10.0

### Patch Changes

- d014b6c: A delayed event-loop window now names its own three longest labeled sections and the time of its largest classes of work. The lifetime list of the 32 longest sections had stopped taking one-second sections after the first bad hour, so most long holds were logged without a cause. The sweeps of a retention pass that had no label are now counted as `retention.inventory`.
- 5514062: The hourly retention pass reads the files of kept runs on the store's maintenance worker instead of the request thread. On an install with 41,000 kept runs a recorded pass took 19 minutes and held that thread for most of them, to delete tens of runs. The request thread still decides, and it still reads a run again, completely, in the turn that deletes it.
- Updated dependencies [d014b6c]
- Updated dependencies [5514062]
  - @claudexor/util@6.10.0
  - @claudexor/workspace@6.10.0
  - @claudexor/delivery@6.10.0
  - @claudexor/event-log@6.10.0
  - @claudexor/schema@6.10.0
  - @claudexor/secrets@6.10.0

## 6.9.0

### Minor Changes

- Add an opt-in Claude Code source for local applications that manage their own conversation and tools. Check Anthropic's terms for your use before setting `CLAUDEXOR_CLAUDE_MODEL_SOURCE=on` on your private daemon. All authenticated clients of that daemon can then use the source. It requires your own managed claude.ai sign-in.

  A model step launches the user's own Claude Code once. That CLI may retry, resume or correct an answer inside the launch, and doing so can use extra quota. Usage is the CLI's total for the launch, and Claudexor reports the repeats the CLI discloses. A text reply that was cut and resumed returns `incomplete` without a message, and structured replies come only from the CLI's native structured-output carrier. Inline images are supported; PDFs, other files and remote URLs are refused. Plan for resending the whole history at every step. Subscription usage and cache hits have not been measured.

  The source's catalog is a physical read of the CLI's model picker with its observed time, quota refusals carry the window's reset and model scope, and `captureFailureEvidence` returns the launch's output. Route and schema descriptions now name the Claude Code launch as the one exception to a single provider generation.

### Patch Changes

- Updated dependencies
- Updated dependencies [905cdd8]
- Updated dependencies [4b540c4]
  - @claudexor/schema@6.9.0
  - @claudexor/workspace@6.9.0
  - @claudexor/delivery@6.9.0
  - @claudexor/event-log@6.9.0
  - @claudexor/secrets@6.9.0
  - @claudexor/util@6.9.0

## 6.8.0

### Minor Changes

- Allow eligible Codex text requests to continue on purchased credits after included usage runs out. The grant is off by default and tied to the requesting app, login profile and verified payer. It covers that app's background work until revoked. Auto tries suitable subscriptions for the same model first, then approved credits for that model, then the configured model fallback. A pinned login never rotates, and credit approval neither buys credits nor authorizes an API key. Claude Code shows where to manage extra usage without enabling it from Claudexor. A recorded credit admission does not establish how much the provider charged.

  If a raw model create response is lost, use the read-only `POST /v2/model-operations/lookup` with the original request identity to recover a retained operation without starting another generation. A missing receipt is not permission to resend.

  A run's dollar limit does not cap provider credits. If Plan or Council fails because the charge cannot be verified, its text remains readable, with no option to implement that result as a plan.

  When a run fails or is stopped, Apply now points to its diagnostics and any retained output.

### Patch Changes

- 44f57cf: Report Google's refusal of a signed-in Antigravity account in its current location (#793) when the profile's own `/model` check, or an Accounts quota read of that profile, states it in a recognized form: the profile shows `available` with a failed vendor verification and Google's refusal sentence as its only detail instead of an unknown status, and Claudexor neither asks for nor automatically starts a sign-in as a cure. A later sign-in rejection from an Accounts quota read of that profile replaces the refusal on its card. HTTP readers get the typed `verification_reason: "unsupported_location"` only with the `x-claudexor-profile-reasons: 1` header. A refusal written only to agy's log file still shows as unknown. The Antigravity entry in `docs/INTEGRATIONS.md` covers the recognized forms, earlier clients and deployment order.
- 3018581: A strict Codex run can ask for Codex's native Persistent mode exactly: `POST /v2/runs` accepts `reasoningMode: "persistent"` with `strictModel: true`, one explicit harness and a concrete model, and without `effort` or `efforts`. `runControlKeys` lists it, and the agent-capabilities catalog shows the harnesses that declare it (`reasoningModes`, Codex only). The mode is never ranked, clamped or dropped, and only the app-server serving the run admits it: before a thread starts or resumes, on the resolved subscription route, its complete `model/list` must hold exactly one entry whose served `model` slug is the requested model, with the mode listed, and its thread reply must echo both before `turn/start`. Otherwise the attempt fails before any task is sent, with `codex_reasoning_mode_unconfirmed` and a `rejected` effort receipt that submitted nothing, also when process cleanup then fails; a method that app-server lacks before `turn/start` keeps its `codex_capability_unsupported` report beside that receipt, and the exec transport refuses the mode. The started turn's receipt reports `requested` and `submitted` as `persistent` (`exact`). Its `observed` value describes the run's newest own root turn (the one the `turn/start` reply named, on a fresh thread the first, then each later root turn). It comes only from that turn's rollout `turn_context`, the agent's local record (`observedSource: codex.turn_context.effort`), and resets to unknown on a newer turn until its own record appears. Exact Retry replays the mode; a `continueFrom` successor must restate it, and thread turns and deferred messages cannot carry it. Raw model operations refuse `persistent`, listed or not, and catalogs no longer publish it as a raw effort or default. On native runs, ordinary efforts, including the legacy `persistent` effort word, resolve as before.

  A typed native sleep of an exact-mode run (a Codex root `sleep` item, 1 ms to 12 h) delays only the inactivity window, by the pause it proves: from its start until its completion or declared expiry, whichever comes first. It is not progress; repeated, foreign or unmatched waits, and a start claimed after its completion, change nothing; Stop, run deadlines and every other limit are unchanged. Such a sleep counts only for the own root turn running where it arrived (a late repeated start of a turn changes nothing) and ends with its item, its turn's completion or a newer own turn, reported with the length its start declared; steering reaches only that turn. Ordinary Codex runs report no native sleep.

- d0609aa: Let account catalog clients request Cursor context options with
  `view=accounts&includeModelContexts=true`. Use the returned `context/` selector
  with `strictModel: true` to request that window and effort together. Cursor
  checks the pair at launch. Larger windows may cost more. The selector keeps
  Max Mode changes local to the run. Short model IDs keep their behavior. The
  exact same native argument entered manually is also treated as unpriced.
- 04a4ad7: Explain why Grok Build cannot start a request when its additive rules or serialized output schema alone exceeds a known OS command-line limit. The failure names the argument and its measured size, keeps the original instructions in the run record, and does not retry on another Grok account. Rules that fit are still passed unchanged, separately from the task prompt. Default HTTP and MCP run views keep the explanation and recovery steps without the new failure code or structured refusal. When using `claudexor inspect` on local artifacts, use the CLI version matching the engine that recorded the run.

  Clarify that `--instructions-file` keeps the instruction text off Claudexor's command line. Grok still receives the text via `--rules`.

- 4aec497: Send video, audio and PDF attachments natively to an explicitly chosen OpenRouter connection. An MP4 (also MPEG, WebM, MOV) travels as a `video_url` base64 data URL with its sound untouched; WAV, MP3, Ogg (including Opus voice notes), FLAC, AAC, AIFF and M4A travel as `input_audio`; a PDF travels as a `file` part, and the request asks OpenRouter's `file-parser` for its `native` engine, the model's own reading of the pages, instead of naming a text parser or OCR. Bytes are the digest-checked immutable resource, never transcribed, framed or decoded. Each class is finite (20 MiB per file; 2 videos, 4 audio files, 4 PDFs).

  The generic raw-api connection keeps images and the text types (`text/plain`, `text/markdown`, `application/json`, read as UTF-8) only, and now refuses any other file before sending instead of decoding its bytes as text. A catalog that lists no matching input modality is disclosed, never a refusal. One status before the POST says which media the request was prepared with (payload `native_media_prepared`) and that their provider-priced tokens are left out of the chars/4 estimate; it never claims the provider received them. The CLI names `.mp4`, `.mpeg`/`.mpg`, `.webm`, `.mov`, `.wav`, `.mp3`, `.ogg`/`.oga`/`.opus`, `.flac`, `.aac`, `.aif`/`.aiff` and `.m4a` by their media type.

  The media POST does not follow redirects or repeat a 421. If the provider may have billed an attempted upload and no usable answer comes back, Claudexor does not re-send it automatically. Stop and run deadlines still cancel the run and warn to check billing before retrying if the POST was attempted; cancellation before dispatch sends nothing. Connection refusal, HTTP 429 and text-only retry rules stay the same. A provider's explicit refusal of a patch request ends that attempt as `provider_refused` with its words and usage kept, without another round, retry or account; an Ask keeps the refusal as its answer. HTTP readers may opt into the `delivery_unknown` and `provider_refused` failure codes; MCP and older HTTP readers keep the compatible failure shape with the billing warning and next actions. Providers' text parts are decoded in order, and unparseable replies retain reported usage when available. Raw-API thread turns get a bounded inline copy of earlier conversation text before the new question, with no earlier attachments. `context/THREAD.md` keeps the mechanical turn list complete when no summary is available.

  `claudexor ask --no-project` asks without a project, the scope MCP `claudexor_ask` names with `noProject: true`, so a lane that reads no project files (raw API, OpenRouter) can answer about an attachment from the CLI. Without the flag the invoking directory stays the project and such a lane still refuses before any request; the flag is refused outside Ask and beside `--thread`/`--resume`. An Ask stays one-shot unless it passes `--new-thread`, which starts an Ask conversation in its own scope (`--no-project` included), keeps the explicit harness pool and account, and prints the continuation command with any chosen model. Continue from any folder. A task group cannot start a thread. A `--thread` or `--resume` turn keeps its thread's scope and no longer registers the invoking directory as a project first.

  In the macOS composer, a file no selected lane accepts names the lane that would, a manual one such as OpenRouter included, with the step that makes it usable (choose it as the pool and pick its model), and the skipped file is picked again after that. An OpenRouter lane in an explicit pool with no model chosen or saved is named before Send. A failed media turn whose delivery is unknown says it may have been billed and keeps the engine's next actions.

- 598ec41: `GET /v2/projects/:id/registration` accepts the explicit opt-in `folderState=include`. A present registration then also answers `rootFolder`, and `candidateFolder` when a candidate is named: `directory`, `missing`, `not_directory` or `unknown`. `missing` needs affirmative evidence (the path is absent and its nearest existing parent resolves to a directory); a dangling or looping link, a permission or I/O error is `unknown`, also when the path spells its separators twice: each parent is read without its final separators, so a link is never followed through one. `missing` is not proof of deletion: a folder on a volume or mount that is absent now reads `missing` while the remaining parent is a directory. The facts describe the disk now: they never change `candidateMatch`, never answer an unbound or absent request and are never read by release. Requests without the parameter keep their exact answer and service call. The route now checks every service answer against its request and refuses a mismatch as `500 invalid_service_response`. Older runtimes reject the parameter with `400`; `GET /v2/operations` lists it where it is supported.
- 2922c1d: Keep anchors only in the namespace whose registration changed or whose delivery
  is unsettled, so the other namespaces' unnamed due anchors retire in the same
  pass; claim a reused Git-pair anchor before its I/O, and publish it again once its
  objects are kept if a prune removed it meanwhile; and let running work whose run directory is not bound yet stop vetoing
  native-home cleanup; an unrecognized command state still holds it.
- Updated dependencies [44f57cf]
- Updated dependencies [3018581]
- Updated dependencies [d0609aa]
- Updated dependencies [598ec41]
- Updated dependencies [598ec41]
- Updated dependencies [04a4ad7]
- Updated dependencies
- Updated dependencies [4aec497]
- Updated dependencies [598ec41]
- Updated dependencies [2922c1d]
  - @claudexor/schema@6.8.0
  - @claudexor/delivery@6.8.0
  - @claudexor/workspace@6.8.0
  - @claudexor/event-log@6.8.0
  - @claudexor/secrets@6.8.0
  - @claudexor/util@6.8.0

## 6.7.0

### Patch Changes

- @claudexor/delivery@6.7.0
- @claudexor/event-log@6.7.0
- @claudexor/schema@6.7.0
- @claudexor/secrets@6.7.0
- @claudexor/util@6.7.0
- @claudexor/workspace@6.7.0

## 6.6.5

### Patch Changes

- 230baf4: Recognize Antigravity's `Third-party quota reached` and `Individual quota reached` as usage limits (#819). A third-party refusal applies to Claude/GPT; it does not make Gemini unavailable on that profile. A native `Resets in …` supplies a reset time measured from the live stderr or stream observation, carried onto the event timestamp for registry ordering. Without a duration the reopening time stays unknown (`availability.resets_at: null`, keeping engine rechecks separate on `cooldown_until`). Neither phrase identifies a five-hour or weekly window by itself.

  A run follows its configured limit policy across Agent, Ask (including single-native-try admission after readiness timeout), strict pins, and unpinned solo AGY Plan instead of resending a failed request to an exhausted profile. Failure reporting preserves explicit non-quota results over older stderr quota lines, lets later non-quota error steps supersede earlier quota steps while `SUCCESS` clears both, and suppresses actionable cooldowns on interrupted provisional steps. A review retry considers the model actually used and whether its observed limit is still active.

  The quota registry keeps overlapping refusals separate. An explicit AGY binding change (`!keepsBinding`) durably retires prior reactive cooldowns via a journaled supersession cutoff. Because AGY's CLI and `/quota` probes expose no account identity, a started, verified managed AGY login confirms completed sign-in rather than an account change: it leaves prior reactive cooldowns intact until their stated term unless a triggered fresh `/quota` measurement establishes availability across all AGY groups (permit issuance and refused, failed, cancelled or not-started logins keep refusals without refreshing). An ordinary empty `/quota` read no longer discards a late independent third-party refusal, so one set of observations gives one answer in any delivery order. A stderr quota line older than a later non-quota step is not the try's cause. `claudexor profiles login agy` now runs through the daemon setup job (as Cursor and Grok Build do), so the daemon observes login completion; Claude keeps its direct login. Cooldowns are preserved across metadata-only edits and unrelated logins. Binding epochs stay scoped to logins that can mutate the profile's store. Unix epoch and Go zero-time reset markers mean no scheduled reset; existing journaled ISO markers are normalized on read.

  Current CLI and macOS clients request the new `agy_rate_limit` source. Older clients keep a decodable `claude_api_retry` projection with the same scope. After rolling the engine itself back, a legacy fallback journal record can temporarily cool Gemini too.

- 26c4ab7: Reuse a bounded index for repeated downloads from the same directory result. The control API still checks the current manifest on each lookup and verifies the file before sending it.
- Updated dependencies [230baf4]
- Updated dependencies [5d43977]
  - @claudexor/schema@6.6.5
  - @claudexor/delivery@6.6.5
  - @claudexor/event-log@6.6.5
  - @claudexor/workspace@6.6.5
  - @claudexor/secrets@6.6.5
  - @claudexor/util@6.6.5

## 6.6.4

### Patch Changes

- 2ce6d58: Let Control API callers request strict model routing on a run or thread turn. The run receipt separates the original choice, the deciding adapter handoff and its reported model; ordinary fallback remains available and names what it replaced, even without an explicit primary, apart from a race winner and from a vendor-reported mismatch. A model override the catalog cannot prove different stays unproven but visible. Inspect retains recorded fallback even offline. Ordinary and fallback runs show the receipt in macOS Details; older daemon responses do not credit an earlier model for the final answer. Restricted-access labels describe the recorded mechanism without claiming operating-system enforcement.

  Enriched HTTP route receipts require `X-Claudexor-Route-Receipt: 1`; MCP run results and thread history use `includeRouteReceipt: true` (CLI history: `--include-route-receipt`). The default responses retain their released shapes. Runs recorded before this release name the reported model only when the record proves which try answered; otherwise it is unknown. Continue pins an older run’s model only when its records tie that report to the last try; otherwise it keeps the inherited request or default. History turns from older daemons keep their request and final harness. macOS shows the submitted and reported labels without treating a spelling difference as a model substitution.

- A failure record names an attempt only when that attempt is the failure's
  author, marked by `attemptIsAuthor: true`. A race in which several candidates
  failed, or a scan in which several scouts failed, names none; the first
  candidate's attempt record stays linked for diagnostics, and a lone scout now
  names itself. A convergence run stopped by its budget, a cancel or a needed
  decision names no attempt or harness (a budget refusal of one lane names that
  lane). Older records bind their attempt to the run's route only when it
  was the run's sole attempt. Route health finds the scout that produced a scan's
  report. An Ask attempt whose session handoff failed to settle ends as that
  attempt's failure with its recorded route, instead of a run error without one.
  The new field appears only with `X-Claudexor-Route-Receipt: 1` or
  `includeRouteReceipt: true`.
- 9eb0dde: Cursor and Antigravity accept a `family/<key>` model that chooses the model family separately from the effort level. Every spawn, reviewer dispatch, continuity summary and continuation resolves it to the member its own account lists for the effective effort, or refuses it with `model_selection_required` before the task is sent to any model (an inventory read may already have run). A refused family does not fall back to another model or harness. Family reviewers inherit the run's effort (its scalar effort too when the reviewer's harness is outside the candidate pool); an explicit seat effort and per-harness efforts keep their priority. A `continueFrom` successor that inherits a family lane keeps that lane's frozen selector, also one Settings chose and later changed, and its effective effort unless the caller names an effort for that lane (`effort`, or that lane's `efforts` entry); an HTTP `model` or `models` replaces the whole inherited model group, and `claudexor_run_continue` takes no model. A native `models` entry for the primary harness outranks a family scalar `model`, so that native lane inherits no effort. Each account's quota judges the member that account resolves, so a cooldown on one level does not block another level and a Fast window does not block Standard. An unpinned run whose account has that member spent, or does not list the family, moves to the next account and is re-admitted there as that account (its billing verification and Ask readiness); when no account can send the member, the run refuses like any account preflight: the account's own quota code and reset, or for several accounts `credential_pool_exhausted` with the earliest reset, and an implicit multi-harness pool omits that lane instead. A pinned run refuses with the typed code. Cursor cooldowns scoped to one member are kept per member, so a High limit does not replace a Low one or block High-Fast or Standard. Reviewer seats (explicit, automatic, standalone and sealed diff review) and continuity summaries are judged the same way on the account that actually sends, with quota evidence only from an injected reader (the standalone `claudexor review` keeps its independent process boundary and reads none): an unpinned reviewer moves to another account when its list lacks the family or its member is spent; when a pinned reviewer's member, or every account's, is already known to be spent, an explicit panel is refused before any candidate work, while an automatic panel discloses and skips that family and tries the next; and a summary keeps the mechanical collapse instead of sending a spent member. Convergence (`--attempts`, `--until-clean`) stops on a family selection refusal like Ask and Plan. Native model ids keep their routing and admission. Changes they can observe are intentional: on Cursor and Antigravity a reviewer's route proof without a stream observation now records the native id that preparation submitted (the level-bearing id) as the accepted model argument, instead of the requested id; reviewer diversity compares each seat by the member it submitted, so a family seat and a native seat that sent the same member are one requested model, while distinct submitted members that streams report as one observed model are still flagged as a same-model fallback; a continuity summary on Cursor or Antigravity names the current attempt's model, native or family, and prepares its id on the summary's own account at the attempt's effort, so after a configured model fallback it never sends the member of an earlier attempt's receipt; and the quota projection (`/v2/quota?model=`, Accounts) applies a Cursor rate-limit window only to the exact id it was observed on, as admission already did. A pool refusal folds in accounts refused account-wide as well as member-scoped ones: the reset is the earliest reopening, or unknown when any refused account's reopening is unknown. A remaining account that is signed out, or whose readiness is unknown outside an Antigravity Ask under `auto`, joins that verdict as a cause, never as a reset, instead of replacing it with a catalog refusal; the run records one `route.account.pool_exhausted` event with the verdict's reset. When an Antigravity Ask under `auto` finds another account's sign-in check inconclusive, the run ends with that retryable readiness refusal (`credentialReadiness`, no reset, no pool event), its message naming each tried account's own cause, as the same pool answers a native model. A member found spent after a try already made progress stops the attempt instead of retrying the same account, and Stop during this choice records no pool verdict. A malformed `family/` selector is refused before any catalog read, also on an explicit or automatic reviewer seat (before its account, doctor or catalog read). An expired per-member Cursor cooldown is removed when fresh observations renew the snapshot, while a still-active sibling and an unknown reopening stay. A summary cancelled while its send is admitted is neither marked as a physical send nor sent, and a cancel during a Cursor catalog read (a summary's, a run's own or `models()`) ends that `--list-models` process instead of waiting for its 30 s limit. Diff review (standalone and sealed) applies the run's existing paid policy (`routing.paid_fallback` and the paid budget) to each seat's preparation and send (`processing_allow_paid`), as Agent review already did under the documented contract; no setting is added. This is not an unconditional Fast-to-Standard step: Cursor needs a listed pair, and ordinary native Codex Fast may be included on its subscription route. A diff-review seat, native or `family/<key>`, whose panel preparation fails with an ordinary error keeps its own account and waits for its own dispatch preparation: only an error that persists there makes it that seat's incomplete evidence (INSUFFICIENT_EVIDENCE), a seat that recovers answers, and another seat answers either way; a typed quota, budget or configuration refusal still refuses the panel, and Agent review still refuses before candidate work.

  Account catalogs list `modelFamilies` only when requested with `includeModelFamilies=true` on `view=accounts`. Earlier requests receive the previous strict shape from the same observation; `includeModelFamilies` (true or false) without `view=accounts` is a 400.

- 37b41a7: `GET /v2/runs/:id?includeTimelineFacts=true` adds the typed facts of harness timeline rows: event type, tool status and exit code, and the context signal. Each fact appears only when the journal reports it. A command shows `ok` only with an observed end: an exit code, a typed exited outcome, or Claude's typed report that a foreground Bash or PowerShell call ended (its task completed, or its synchronous result arrived). A background handoff or an older record without that evidence shows no `ok` and no exit code. Omission or `false` keeps the released row shape.

  Managed Codex app-server runs journal a completed context compaction of the run's own root turns as a typed status observation without token counts. It does not extend the inactivity window.

- Updated dependencies [2ce6d58]
- Updated dependencies
- Updated dependencies [2ce6d58]
- Updated dependencies
- Updated dependencies [2ce6d58]
- Updated dependencies [1345ad7]
- Updated dependencies [9eb0dde]
- Updated dependencies [37b41a7]
  - @claudexor/schema@6.6.4
  - @claudexor/workspace@6.6.4
  - @claudexor/delivery@6.6.4
  - @claudexor/event-log@6.6.4
  - @claudexor/secrets@6.6.4
  - @claudexor/util@6.6.4

## 6.6.3

### Patch Changes

- Updated dependencies [5e911e1]
  - @claudexor/workspace@6.6.3
  - @claudexor/delivery@6.6.3
  - @claudexor/event-log@6.6.3
  - @claudexor/schema@6.6.3
  - @claudexor/secrets@6.6.3
  - @claudexor/util@6.6.3

## 6.6.2

### Patch Changes

- Restore the `#683` pre-join age guard in `UPLOAD_BINDING_WINDOW_SQL`, time-bound `pruneHistory` to ~25 ms self-pacing slices with examined-bounded `productCursor` and yielding cold `git-store` selection, prevent unreferenced `blob` deletes from invalidating concurrent retention passes, separate `isRecoveryOnly` from `isStopping` in `TerminalPruneCoalescer`, and complete historical pre-SQL upload replay retirement.
  - @claudexor/delivery@6.6.2
  - @claudexor/event-log@6.6.2
  - @claudexor/schema@6.6.2
  - @claudexor/secrets@6.6.2
  - @claudexor/util@6.6.2
  - @claudexor/workspace@6.6.2

## 6.6.1

### Patch Changes

- @claudexor/delivery@6.6.1
- @claudexor/event-log@6.6.1
- @claudexor/schema@6.6.1
- @claudexor/secrets@6.6.1
- @claudexor/util@6.6.1
- @claudexor/workspace@6.6.1

## 6.6.0

### Patch Changes

- 4f4a28c: Show a successful Cursor Ask or Agent run's speech after its matched background handoff before the accepted final, in order, even when tool reads or notices come between them. Narration only before the handoff is not selected. `GET /v2/runs/:id?includeEarlierAssistantOutput=true` adds `primaryOutput.earlierAssistantOutput` (bounded preview and artifact path) or `earlierAssistantOutputUnavailable`; the default response, the accepted answer, WorkReport and history keep their shapes. MCP results, text inspect, ACP turns and replay, and addressed macOS run details show the earlier text, or a short note when it could not be determined or read.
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
  - @claudexor/event-log@6.6.0
  - @claudexor/workspace@6.6.0
  - @claudexor/delivery@6.6.0
  - @claudexor/secrets@6.6.0
  - @claudexor/util@6.6.0

## 6.5.0

### Patch Changes

- @claudexor/delivery@6.5.0
- @claudexor/workspace@6.5.0
- @claudexor/event-log@6.5.0
- @claudexor/schema@6.5.0
- @claudexor/secrets@6.5.0
- @claudexor/util@6.5.0

## 6.4.2

### Patch Changes

- @claudexor/delivery@6.4.2
- @claudexor/event-log@6.4.2
- @claudexor/schema@6.4.2
- @claudexor/secrets@6.4.2
- @claudexor/util@6.4.2
- @claudexor/workspace@6.4.2

## 6.4.1

### Patch Changes

- @claudexor/delivery@6.4.1
- @claudexor/event-log@6.4.1
- @claudexor/schema@6.4.1
- @claudexor/secrets@6.4.1
- @claudexor/util@6.4.1
- @claudexor/workspace@6.4.1

## 6.4.0

### Patch Changes

- run-deadline/1 answers stay readable by released clients, chosen by each request's reader. With `X-Claudexor-Capabilities: 1` (sent by the CLI, MCP, ACP and the macOS app) a run its deadline ended reports `outcomeFacts.reason` `run_deadline_expired`, and receipts and lookups carry an inherited deadline. Without it run reads answer `host_cancelled` and failure `code` null for that cause, and a receipt or lookup carries only a deadline its own request set. The `outcomeBanner`, stored records and `GET /v2/runs/:id/deadline` are unchanged.
- f536929: Recover earlier typed final messages in journal order, with attempt and
  provenance. Control GET, MCP result reads and ACP accept `includeFinalMessages`.
  CLI inspect accepts `--include-final-messages`. A recorded document transfers
  with its verified size and digest. Default reads and launches keep their original shape.

  Codex text operations advertise `typedRefusals`. A failed content refusal
  ends the request without retrying or penalizing the account. Public Codex
  failure details omit or mask unrecognized provider diagnostics. A completed
  refusal remains an assistant answer with usage and any tool calls. Claude
  Code closes input on a confirmed quota refusal of its own command and still
  collects late receipts. A late queue acknowledgment is distinguishable from
  actual consumption without sending the message again.

  Mandatory-file refusals name the execution root and affected files. Context
  paths must resolve inside that root. After repair, a saved turn with a
  replayable job can be retried. A blocked Claude pin names a recorded
  verification requirement. Antigravity print probes distinguish a timeout,
  a bad response and a nonzero exit without exposing arbitrary vendor text.

- 5dc3b73: An ordinary read-only Ask with no paid budget left (a $0 limit from the request or Settings, or an inherited limit already used up) no longer sends diagnostic requests that could be billed while it checks which executors are ready, and a vendor-verified native subscription can still serve it, including a first Ask with no earlier run. In that mode each send, including a fallback model or continuity summary, can use subscription pricing only if it still runs strictly on the verified native session or uses an account with its own vendor verification. A processing receipt, preference or past run cannot establish that entitlement. Routing can drop a harness whose only proof was withheld and fails `harness_unavailable` when no route remains, while the ledger refuses an admitted send whose billing is unknown or metered (`finite_zero` at $0). Unverified keys and setup-tokens are reported as not verified, and only where a check was actually withheld does the report name the paid budget and suggest raising the limit. A Claude setup-token on its own, with no vendor verification already on record, therefore cannot serve such an Ask while that check is withheld; a native vendor sign-in is the way to use the subscription with no paid check. Family headroom is sampled once at readiness admission. When that admission takes an account from the pool, an account the vendor verified goes ahead of accounts that have only a login file or a setup-token on record, which never count as included by their kind; an explicit pin or a ready thread account is kept. Accounts `next_up` still names the first candidate in ordinary pool order for the configured default model, so such an Ask, like any run with its own pin, thread, model, mode or auth preference, can use another account; the Accounts help, docs and API descriptions now say so, and the wire is unchanged. Plan, Agent, Deep Scan, review, manual `doctor` and runs that allow paid use keep their checks and dispatch; only an Auto refusal with no route now lists each harness's own reasons.
- Updated dependencies [178706b]
- Updated dependencies [9e4b854]
- Updated dependencies [f536929]
- Updated dependencies [5dc3b73]
  - @claudexor/schema@6.4.0
  - @claudexor/workspace@6.4.0
  - @claudexor/event-log@6.4.0
  - @claudexor/delivery@6.4.0
  - @claudexor/secrets@6.4.0
  - @claudexor/util@6.4.0

## 6.3.0

### Patch Changes

- 095300e: The macOS run card shows Claude's completed turn reply while the run is still active. Later replies appear in order, and the saved conversation keeps them alongside the run's final outcome.
- cdcd850: `GET /v2/daemon/status` reports main-thread milliseconds, section count and the longest
  section by class in `timing.work`, since startup and in the last completed ten-second
  window. The counters cover control requests including body decoding and parsing,
  vendor frame translation and raw API completion handling by harness, synchronous
  run journal appends and their queued publication callbacks, store commits, vendor catalog parsing, child launch and Codex
  login output parsing. Each section excludes the time spent in nested sections.
  Async continuations count when they enter a measured section. The counters live
  in memory.
- Updated dependencies [095300e]
- Updated dependencies [cdcd850]
  - @claudexor/schema@6.3.0
  - @claudexor/util@6.3.0
  - @claudexor/event-log@6.3.0
  - @claudexor/delivery@6.3.0
  - @claudexor/workspace@6.3.0
  - @claudexor/secrets@6.3.0

## 6.2.0

### Patch Changes

- d90d662: A Stop accepted while a run is still preparing its workspace, before any model
  dispatch, now reaches that preparation (#694). The Git, raw-record seeding and
  directory steps that build the envelope or an isolated thread's worktree take
  the stop; their child processes belong to the run's process scope, or to a
  short scope a thread turn opens before its first Git step when its worktree must
  be made, so background hook and filter processes end with it (also after a
  successful preparation). Such a Git step never starts the user's fsmonitor
  daemon. The attempt's reserved budget lease is released without inventing an
  unknown cost and it completes as cancelled. When the end of a stopped Git step
  cannot be proven (a process it started may still run), the attempt's completion
  and the run's cancelled terminal disclose `termination_unconfirmed`, in the
  shape a harness's completion already uses, and the worktree, base or object
  staging it was making is kept rather than removed or reused until a later read
  shows that nothing of it runs (on macOS and Linux; Windows below): Retry, the
  next turn, purge, Apply, read-only runs and file reads refuse such a thread
  worktree with what is held, as a retryable 409 that an idempotent Apply replay
  repeats; the next turn that changes files, or a purge, releases it. The store's
  ordinary prune reads a held staging's scope with the daemon's recorded members. A
  thread's preparation is recorded before its first Git step, so a stop during
  the project's initialization or the base snapshot is held the same way, and
  what existed before it is never removed. An initialization step that Git's
  60-second bound cut with its end unproven is reported as partial
  initialization with that termination, as a stopped one is. A completed thread worktree whose
  preparation left a process alive is held the same way and then handed over as
  made; a ready worktree the thread does not name yet (its hand-over was cut by a
  stop or a crash) is recorded by the next turn that gets it. An isolated thread
  worktree is made only once its preparation scope is durably recorded: when
  `run-scopes.json` cannot be written, that turn is refused before any process
  starts (ordinary runs still degrade to in-process custody). On macOS and Linux
  an isolated candidate base whose preparation failed or was stopped inside a run
  is removed after the run's scope settled, by the same read, so never from under
  a filter's process that left its Git's group; one still held when its run ends
  is released by the next daemon start; an envelope whose owner record cannot be
  read is kept, not collected. When everything a preparation started has provably ended
  but its record or files cannot be removed, the turn, and then Apply, read-only
  runs and file reads of that worktree, are refused as
  `preparation_cleanup_failed` (retryable once the fault is cleared) instead of
  `termination_unconfirmed`. `harness.started` marks entry into the execution path.

  Raw-record seeding for candidates and synthesis stays inside preparation, before
  handover, so an unconfirmed transfer keeps its base under the same release owner.
  A watchdog failure without caller Stop remains failed, with the existing
  unknown-cost settlement; it does not become an uncharged cancellation. Its
  completion keeps the step's facts; the existing preparation carrier supplies
  the terminal's unconfirmed termination and paths still present. CLI and timeline
  warnings keep each event's held paths as historical observations, preserve the
  outcome reason and point to current inspection and release. An empty terminal
  held list does not erase earlier unconfirmed termination or prove that a base
  is still retained.

  Thread cleanup records the original repository before mutation and follows its
  repaired worktree pointer after a move. It preserves that authority for retries
  and purge before removing the pointer; missing or replaced authority refuses
  cleanup rather than deleting a replacement repository's branch. A branch that
  moved from the preparation's recorded tip stays. A late observed direct exit
  updates its PID or POSIX group hold; a hold's timestamp never substitutes for
  that exit, and other membership uncertainty still blocks release.

  Failed Git status refuses envelope preparation instead of treating empty stdout
  as clean. Apply and Revert retain their structured result and cleanup when
  diagnostic before/after status is unavailable; that observation remains unknown.
  A continuation packet keeps unread HEAD and dirty-file counts unknown,
  without dropping the packet or calling the tree unborn. Natural pipe close
  clears the capture drain timer; delayed group settlement cannot invent truncation,
  and an already truncated capture stays truncated.

  The schema package exports `ControlHeldPreparations`,
  `ControlPreparationReleaseRequest` and `ControlPreparationReleaseReceipt` for
  `GET /v2/maintenance/preparations` and
  `POST /v2/maintenance/preparations/release`. Release requires an
  `Idempotency-Key`, the inspected record's digest and
  `confirm_processes_ended: true`.

  Windows keeps its existing tree-only limit. Stop during the baseline probe
  starts no Git child; a user-lock step already running finishes before Stop. No
  `taskkill` names the direct child's pid once its exit was seen. There is no process-group probe
  and no process census. A direct exit with naturally closed pipes remains a
  confirmed stop with `not_provable` tree-only proof and releases under that limit. A genuinely unconfirmed
  stop (`output_held` or `direct_child_alive`), or a crash, leaves its resources held (`release_requires: operator_confirmation`), never released by
  age, Retry, purge or a restart without a release basis. Ordinary cleanup and
  successful handover persist their generation-bound basis before removal, so a
  filesystem fault can be retried under the same platform limit. A new hold or
  live child overrides it; `complete` alone or absent `held` is not permission.
  A platform-limit cleanup fault stays held without claiming machine proof;
  failed handover-record removal is `preparation_cleanup_failed`.
  `claudexor gc preparations` lists what is held under the daemon's
  known roots (a purged thread's leftover record included) with a fresh read, and
  `claudexor gc release-preparation <selector> --digest <sha256> --confirm-ended`
  releases one selected resource after fresh checks. Inspection and receipts name
  `saved_cleanup` when this generation may continue its recorded ordinary cleanup
  or handover. Neither that basis nor operator confirmation is machine proof.
  New confirmation is recorded only when proof and a saved basis cannot already
  permit release; `confirmed_at` retains an earlier confirmation when present. The release
  runs as one durable daemon operation whose receipt (the record's generation, its stop, the
  outcome) stays; repeating its `--idempotency-key` reads that receipt back. A
  measured scope member, a queued or running turn of the thread, a live
  creator, a current child awaiting its actual exit, an unreadable recorded writer
  identity, a writer pid born during preparation and a link below the runtime root
  still refuse. If a legacy PID-only writer is the sole hold, an unknown birth read
  may still allow operator confirmation, including after Restart; it never proves
  that the writer ended. Root-discovery failures disclose missing inspection coverage.
  A thread record is read as its release reads it: one that names another tree,
  such as one written while the config root was spelled differently (through a
  link or in another letter case), is listed as unreadable and refused; start the
  daemon with the original spelling to release it. The run's stop stays `termination_unconfirmed`;
  its costs and dispatch facts are unchanged.

- Updated dependencies [42d1eb7]
- Updated dependencies [7f01267]
- Updated dependencies [d90d662]
  - @claudexor/schema@6.2.0
  - @claudexor/workspace@6.2.0
  - @claudexor/delivery@6.2.0
  - @claudexor/event-log@6.2.0
  - @claudexor/secrets@6.2.0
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
  - @claudexor/event-log@6.1.2
  - @claudexor/workspace@6.1.2
  - @claudexor/delivery@6.1.2
  - @claudexor/secrets@6.1.2

## 6.1.1

### Patch Changes

- @claudexor/delivery@6.1.1
- @claudexor/event-log@6.1.1
- @claudexor/schema@6.1.1
- @claudexor/secrets@6.1.1
- @claudexor/util@6.1.1
- @claudexor/workspace@6.1.1

## 6.1.0

### Patch Changes

- b789380: A caller whose `POST /v2/runs` or `POST /v2/threads/:id/turns` answer was lost can
  now learn what that request did without starting anything. `POST /v2/runs/lookup`
  and `POST /v2/threads/:id/turns/lookup` take the same body and `Idempotency-Key`,
  canonicalize them exactly as create replay does and read the existing command and
  turn bindings. They never apply current admission, preflight, enqueue, record a
  turn, wait for a run or write, and a miss never falls back to creating.

  The answer is HTTP 200 `ControlStartLookupResponse` and always names the store it
  read. `found` returns the job handle as it stands: `runId` is null before a run, and
  a refusal or failure the job recorded is returned as `problem` instead of an HTTP
  failure. `turn_only` is a retained turn whose command was never accepted or was
  removed by retention, with the turn's exact `runId` (or null) and `enqueueError`,
  also for a turn that is no longer the conversation tail. `not_found` only says this
  store's partition retains no binding for the request. Key conflicts, malformed
  input, an unregistered project root, an unknown thread and an unreadable index keep
  their typed problems, and a store without identity refuses the read. A continuation
  whose predecessor retention removed cannot be rebuilt as its create recorded it: it
  answers `410 continuation_predecessor_not_retained`, never a guess. Both lookups
  are listed in the operation catalog as keyed read-only operations; an engine
  without them answers a bare 404.

- 577e275: Reuse verified recent login readiness and share identical in-flight model discovery reads. Cancel abandoned catalog work, bound the Codex catalog transport, recheck the waited-for account's live routing evidence after each wait, and expose optional preparation timings. Every selection still reads a fresh vendor catalog.
- Updated dependencies [b789380]
- Updated dependencies [577e275]
- Updated dependencies
  - @claudexor/schema@6.1.0
  - @claudexor/util@6.1.0
  - @claudexor/workspace@6.1.0
  - @claudexor/delivery@6.1.0
  - @claudexor/event-log@6.1.0
  - @claudexor/secrets@6.1.0

## 6.0.0

### Patch Changes

- f4f8caf: Questions now say whether the agent waits for the answer (#628). Each pending
  question carries `delivery`: `blocking` (every question so far, and the
  meaning of a stored question without the field) or `async`, a question the
  agent asks while it keeps working. An async question is still attention: it
  sets `waitingOnUser`, wakes `claudexor_run_wait`, and can be answered through
  the same routes. It does not pause the inactivity watchdog or refuse live
  messages, and the new run-summary flag `asyncQuestionsOnly` is true only while
  every pending question is async, so a blocking question is never hidden behind
  one. `claudexor follow`, ACP and the macOS app no longer call such a run paused
  or waiting: they keep it working, say that silence or expiry sends nothing,
  and a blocking question is asked before an open async prompt. ACP and MCP
  answer prompts for an async question no longer hold the run's terminal; they
  close when the question is answered elsewhere or the run ends. In the macOS app a
  run that has ended no longer shows a question card, a Send button or a question
  state while its last snapshot still lists the question; a late answer the engine
  refuses reads as a sentence saying it was not sent, instead of a raw HTTP error;
  the deadline label keeps counting down; and an async question between the last
  message and the final answer no longer leaves a copy of that answer in Activity.

  A failed answer surface is no longer reported as the user's decline. When the
  engine cannot register or keep a question, the run's interaction channel now
  rejects with the cause instead of returning "no answer"; a question that was
  never registered is not announced. A Codex approval or access request whose
  answer channel failed stays declined and records `interaction_answer_unavailable`
  instead of failing the run. A failed read of a run's pending questions is no
  longer reported as having none: `GET /v2/runs/:id` for a live run answers with
  the typed problem, so an open prompt stays open and a kept answer is retried,
  while a finished run's detail, a run list and a child card still render.

  A Codex app-server run now raises Codex's `request_user_input_async` as such a
  question: one async interaction per native item, with Codex's own question ids
  and options. Its text stays visible as an agent message but is never taken as
  the run's answer, even when the turn produced no other text. A committed answer
  goes to the turn that asked, once, as Codex's reply envelope (`turn/steer` with
  client message id `interaction-answer:<id>`), and each send leaves an
  `interaction_answer_steer` receipt. The end of that turn,
  Stop and the run's end withdraw an open question and send nothing. A sub-agent's
  question cannot be answered, and a question Claudexor cannot read, a run without
  an answer channel and a failing channel are recorded as
  `interaction_answer_unavailable`. This follows the Codex 0.162.1 source; it was
  not checked against a live Codex run.

- Updated dependencies [80ca9ee]
- Updated dependencies [f4f8caf]
- Updated dependencies [b9e88de]
- Updated dependencies [7be23bd]
- Updated dependencies [a20492c]
- Updated dependencies [163b570]
  - @claudexor/schema@6.0.0
  - @claudexor/util@6.0.0
  - @claudexor/workspace@6.0.0
  - @claudexor/delivery@6.0.0
  - @claudexor/event-log@6.0.0
  - @claudexor/secrets@6.0.0

## 5.1.0

### Minor Changes

- Add the typed, idempotent `taken` decision for terminal patch results captured by a caller, preserving result bytes and their ordinary retention window.

### Patch Changes

- Report anchor holds and schedule a fresh retention pass when deferred namespaces were absent from the opening inventory.
- Keep GC completion history and failed/held streaks durable, while exposing removed-lane counts only through the existing opt-in retention report.
- Record `capturedNoGitChange` for complete Git captures whose base and candidate trees are equal, so they follow the ordinary retention window.
- Carry latched retention hold causes into GC examples and preserve intermediate registration roots, late recovery holds and deferred anchors.
- b63ceac: Accounts now shows a typed refusal of one model on an account (#200). `GET /v2/accounts/routing-evidence?includeCredentialUnusable=true` adds `credentialUnusable[]`: each registered row's live model-scoped credential refusals with the model, the typed code, redacted evidence such as the vendor's error category, and when it was observed and expires. Without the query the response keeps its earlier shape, and an engine that rejects the query is read again without it. `claudexor profiles`, `claudexor accounts` and the MCP accounts tool print or carry these as dated `recent refusal` lines, and the macOS Accounts row leads its one "Recent refusal" line with "<model> (<reason>, <age>)", most recent first, wrapping that line to at most three lines so the ordinary row states it. A refusal of one model never changes the account's status, Enabled state or order; a credential-wide refusal stays in the account's status. An entry clears when the account later serves exactly that model as the vendor reports it, on a credential change, or on expiry; service the vendor reports under another id, such as a dated id for a requested alias, leaves it until expiry.
- 0d2d858: Codex now holds the first turn for an explicitly selected Browser (#215). Codex starts Browser in the background, and a server not ready about a second after `turn/start` was absent from the first model request, so the model could report Browser as unavailable while it was still starting. The adapter waits for Browser's own startup status after `thread/start` and `thread/resume` while Codex's existing 90-second startup limit runs, holding the turn at most 5 seconds longer so that a failure Codex reports at its limit (observed at about 90.06 seconds) keeps Codex's own reason; it waits only when Browser is injected: other optional servers, runs without Browser and runs with web off start as before. Stop during the wait ends as `user_cancelled` without starting a turn, which also fixes a Stop that could hang while waiting for a required server. A Browser that fails to start never fails the run: the turn continues with the remaining tools, and a `codex_browser_startup` status event records the outcome, the wait and Codex's own masked reason, so a task that needs a page stays visibly unmet. The engine also records that outcome as the attempt's `browser.startup`, the run summary projects it as each route's `browserStartup` (null for a Browser that was only handed to the route, never read as connected), `claudexor inspect` prints it as `browser_startup=` on the `web route` line, and the macOS Browser badge states it (`prepared` when nothing was reported, `ready`, `startup failed`, `startup cancelled` or `startup unconfirmed`, never a run failure), with Codex's reason in its help and in Diagnostics. This does not establish why any earlier live Browser run failed.
- 35a2462: A usage event that reports `cost_usd: 0` now counts as a reported amount instead of looking like no data (#171). In Agent, Ask, Plan, Deep Scan and review panels, the zero keeps its cash, valuation or unknown meaning and its exact or estimated status: it gets a `budget.observation` spend row and a settlement labelled as usage rather than usage missing, an estimated zero sets the attempt record's `cost_estimated`, and CLI follow output prints the row as `spend +$0.0000`. A zero valuation now reaches `budget.cash`, the decision record and the run budget as a known `$0` valuation instead of unknown. Each lane's spend row names its amount's meaning in a new `amount_kind` field; a review panel's aggregate row, written after its settlement, carries separate cash, valuation and unknown totals instead. Before the first settlement the run budget reads as it did before: spend is an estimate and a zero row adds no total, certainty or valuation, so an exact `$0` appears only once the ledger settles, and a paid try of the same attempt that reported nothing, before or after the zero, leaves it unknown there. A clean attempt's routing cost average takes a zero sample only from a reported cash receipt whose total is known, so one free API-key attempt moves the average toward zero instead of erasing it. An absent amount stays unobserved. Included work with known controllable cash, a zero valuation, a generic Raw API instance that declares no USD unit and an earlier unpriced paid interval still clear the average as unpriced and never become a free sample. Positive amounts, finite-cap behaviour, unobserved allowance debits and the reading of existing records are unchanged.
- 40b3ce8: A `no such run` answer now says which engine store answered, so one from another store cannot pass for proof of absence (#163). `GET /v2/runs/:id` adds `context.storeId` to its `http_404` problem, and `claudexor inspect` reports that store in its message and `--json` context. A client can also bind a run to its store at admission: with the request header `X-Claudexor-Store-Identity: 1`, `POST /v2/runs`, Exact Retry, the `rerun_with_feedback` decision, `POST /v2/threads/:id/turns` and its retry name the store that holds the accepted job. The CLI and MCP send that header, so `--json` and NDJSON results, MCP launch and continuation results and `claudexor_thread_turn` handles now carry `storeId`. Without the header receipts keep their shape, so shipped clients that parse them strictly keep working, and an admission whose store has no identity is still accepted and claims nothing. A different or missing store means unknown. The same store means only that it retains no such record, never that the run did not start. After a bound launch receipt has returned, a `--json` or `--json-stream` run whose subsequent detail read fails keeps that receipt's `jobId` and `storeId` (or task group) beside `runId` in the failure envelope. This does not cover an error while still awaiting the admission outcome. A thread-turn refusal no longer passes a producer's `storeId` through as if the server had said it. Other run-scoped 404 routes still name no store.
- 8905c72: Add exact thread export (`claudexor thread export`, `GET /v2/threads/:id/export`) and conditional retirement against that export (`claudexor thread-retire`, `POST /v2/threads/:id/retire`), with `POST /v2/threads/:id/retire/abandon` to settle an unanswered operation and `GET /v2/threads/:id/retirement` (`claudexor thread retirement`) to read its outcome. A partial export names each gap and cannot retire. Retirement reaches only what a recorded real session proved, currently Claude 2.1.316 transcripts and spilled tool output on Darwin; any other host platform or session material is a named gap, exported byte-exact only where its harness declares its layout. A name the bundle's volume cannot hold is kept by item id, with the complete name in the manifest and the place in the receipt. `thread-retire` re-hashes and syncs every byte its bundle received, and the directories above it, before it sends a new operation, keeps that request in the bundle until an answer settles it, and names it in every unknown answer, so repeating the command repeats that operation. A purged thread admits no new work: a turn's create or retry, Exact Retry and decision rerun answer 409 `thread_purged`, while a command the thread accepted still answers its replay and a run's retained result can still be applied, discarded or reverted. Stop ends an export's journal or transcript read at its next chunk, and a restart's replay of an open retirement cleanup between lane entries. An export observes the thread's closure in the store maintenance worker's read-only snapshot, off the request thread, and an export read cancelled by Stop answers 503 `daemon_stopping` (retryable); the retirement decision still rereads the closure synchronously inside its transaction, at a cost that grows with the closure.
- 0d2d858: Run receipts now say what Web Off and an access profile actually did on each route, without changing either (#118, #413). Just before dispatching an adapter, the per-spawn gate records a `route_controls` receipt of what was prepared: the route's own web switch (`native`, `tools`, `uncontrolled` or `none`), the access profile, the vendor access arguments the adapter passes (for example Cursor `--force --sandbox enabled --trust --mode ask`, Codex `sandbox=read-only approvalPolicy=never approvalsReviewer=auto_review`) and the access mechanism, where only `fs_sandbox`, the vendor's own sandbox, declares an OS file boundary and `native_settings` (`inherit_native`) leaves it unknown. `native_session_started` reports whether the attempt's native session was reported started, so a pre-spawn refusal or a stop stays distinct from a launch; `false` never proves that no process ran. The gate checks Stop again after recording the receipt, so a stop that lands at the receipt keeps it and never dispatches the adapter. Agent attempts also carry their applied HOME fact, where `false` means the engine did not replace HOME; Ask and Plan record none, so none is claimed. The web evidence states its scope (`observation`: typed web tool calls and engine Browser calls; network traffic not measured), so `attempted: false` no longer reads as "no network". The run summary projects the distinct routes as `routeControls` together with `webEvidence.verification` and `webEvidence.observation`, and `claudexor inspect` prints `access route`, `web route`, `web retrieval` and `web scope` lines. Retrieval strength now says what came back. A verified result carries `verified_content`: Claude's WebFetch and a Browser navigation or snapshot of a loaded http(s) page are a `page`, while Claude's WebSearch is `search_results`, which is not a fetched page; its strength and the required-web gate are unchanged. A Browser page read that got an HTTP error status is `dispatched`, and a Browser call that read no web page (closing, clicking, listing tabs, an `about:blank` or `data:` page) carries no retrieval stamp: it still counts as completed web activity for the unchanged required-web gate, but the strength stays `none`. The Browser rule is checked against recorded replies of the pinned Browser MCP, and a denied or cancelled Claude web call is no longer stamped as a verified retrieval. The macOS run facts show "Web verified" for a verified page, "Web searched" for verified search results, "Web reached" for a web call without a typed result and "Web tools used" when completed web tools retrieved nothing or the engine sent no strength; for Web Off they show "Web tools off" only when a route reported a native session under the off switch, otherwise "Web Off requested"; and they describe access by its native setting and declared boundary instead of "enforced".
- Updated dependencies [b63ceac]
- Updated dependencies [b1320a9]
- Updated dependencies [b1320a9]
- Updated dependencies [0d2d858]
- Updated dependencies [d9e8247]
- Updated dependencies [b9f57d9]
- Updated dependencies [b63ceac]
- Updated dependencies [8de1106]
- Updated dependencies [2be1a9c]
- Updated dependencies [780ec76]
- Updated dependencies [6bce7ce]
- Updated dependencies [6bce7ce]
- Updated dependencies [8fb1023]
- Updated dependencies [40b3ce8]
- Updated dependencies [1c2bd56]
- Updated dependencies [780ec76]
- Updated dependencies [8905c72]
- Updated dependencies [2e8b440]
- Updated dependencies [2e8b440]
- Updated dependencies [0d2d858]
  - @claudexor/schema@5.1.0
  - @claudexor/event-log@5.1.0
  - @claudexor/util@5.1.0
  - @claudexor/workspace@5.1.0
  - @claudexor/delivery@5.1.0
  - @claudexor/secrets@5.1.0

## 5.0.2

### Patch Changes

- d9f50f5: An isolated copy of an ordinary folder (directory mode without `--in-place`) is no longer deleted when the run's final capture refuses, for example on an unreadable file or a FIFO in the copy (#563). The copy with the files the executor wrote is kept for inspection under the same per-attempt custody as a refused isolated Git source: the failure names its path, the next actions say to inspect it and decide yourself, and no exact result, apply or revert is offered. Crash recovery, file GC and command pruning keep it until the run's `discard` decision releases it. If retention setup fails, the failure says which part: the custody record was written but the run's address to it was not (setup incomplete until crash recovery restores the address), or the custody record itself was not written (held by the running process only). A per-try capture that a later capture replaces keeps nothing, and in-place runs are unchanged. In a best-of run, a candidate whose copy could not be retained durably is excluded rather than failing the run: a healthy sibling still wins and can be applied, and the run summary and timeline name the excluded candidate's exact capture cause, kept copy and failed retention stage; the CLI follow line previews that receipt. A one-shot continuation after context exhaustion runs in the same copy: if its final capture refuses, the copy is kept and the run stays interrupted, and the failure message, summary, next actions and the continuation's completion event name its attempt, capture cause and kept copy. When a best-of run holds both such a kept copy and a winner's pending files, `discard` now gives up both instead of leaving the winner applicable. Before the executor starts, a new `workspace.prepared` run event, shown on the run timeline (and in the macOS turn transcript of local and remote SSH runs, live and restored) and in the CLI follow output, and a matching line in the executor's prompt state which folder the copy was prepared from, which paths were selected, how many files, directories and symbolic links were copied, and which selected paths were not found there, naming every path. It is a warning when nothing was copied or a selected path was not found; a selected path that does not exist yet is reported as possible new output, not refused.
- 153b02d: A quiet run event stream (`GET /v2/runs/:id/events`) no longer queues a history-read job on the shared bulk worker or rehydrates the full job record every 250 ms. It reads the run's `events.jsonl` only while the run's live writer holds events the client does not have (or when no live writer owns the log, a batch is still owed, or a terminal is in view), and it re-reads the job's state body-free, from the same observation `POST /v2/runs/wait-many` uses, only after a committed change of that job (every pass on a host without change notices, and while a terminal waits for its files). A stream opened while the job is queued re-reads the job after a change instead of on every tick. A lifecycle read that fails is retried on the next tick. A stream whose run log is missing (reclaimed by retention or removed) no longer re-reads it every 250 ms, with or without a live writer: it reads it again only after the writer appends or a change for that run is published, so a log restored while the run is live is delivered then. Once its job is terminal it ends with `event: error`, because its terminal event cannot be delivered: `run_event_not_found` (retryable, reconnect), or `run_expired_by_retention`, marked not retryable with no required action because reconnecting cannot bring a reclaimed log back. Run detail, summary, cursor and artifact reads no longer wait behind those no-op replays. Push delivery, the heartbeat, resume cursors, backpressure and the terminal end rule are unchanged, and the wire contract is the same.
- Updated dependencies [d9f50f5]
- Updated dependencies [6ba9b91]
- Updated dependencies [51e5250]
  - @claudexor/schema@5.0.2
  - @claudexor/workspace@5.0.2
  - @claudexor/util@5.0.2
  - @claudexor/event-log@5.0.2
  - @claudexor/delivery@5.0.2
  - @claudexor/secrets@5.0.2

## 5.0.1

### Patch Changes

- @claudexor/delivery@5.0.1
- @claudexor/event-log@5.0.1
- @claudexor/schema@5.0.1
- @claudexor/secrets@5.0.1
- @claudexor/util@5.0.1
- @claudexor/workspace@5.0.1

## 5.0.0

### Minor Changes

- d9e7977: `claudexor project remove <project-id> --purge-trashed-threads` (`DELETE /v2/projects/:id?trashedThreads=purge`) removes a project together with the threads already in its trash, in one action (#333). Without the option, removal is unchanged and still refuses while any non-purged thread remains. The option purges only threads that are in the trash: an active or closed thread must be trashed first. The whole removal is refused, with nothing changed, while any thread is outside the trash (`project_has_threads`) or while any of the project's work is queued or running, including a thread Apply or a run started under a former root (`project_has_active_run`). The purges and the project's retirement are one store transaction. Each purged thread then loses what a thread purge deletes: its isolated worktree and `claudexor/thread-*` branch with any changes never applied, and its lane homes. The project folder, a delegated thread's caller-owned workspace and run artifacts are never deleted; the conversation rows stay in the engine store, while the threads leave every listing and can no longer be restored or resumed. The receipt's new `purgedThreads` lists each purged thread with `cleanup: "completed"`, or `"pending"` with the error; a pending cleanup is retried when the daemon next starts. A repeated or inexact `trashedThreads` value is refused with 400 before anything changes. Other query parameters stay ignored as before, so a misspelled parameter name gets the default removal, which still refuses while any non-purged thread remains.

  Every thread purge (Delete Now, expired trash, the retention retry, daemon startup and this removal) now reports a cleanup as completed only once the thread's worktree with its Git registration and branch and its lane homes are gone. When Git refuses, for example for a worktree locked with `git worktree lock` or a ref lock held by another Git process, the cleanup stays pending with Git's error, nothing Git still records is deleted, and a later attempt finishes it once the cause is gone. Git is asked in the repository that registered the worktree, which the worktree's own `.git` file names; a branch, registration or directory already gone there counts as removed. Without that file, the project folder's repository is asked. Because Git deletes the file with the worktree and a project folder can be replaced, the cleanup records the repository it asks before Git's first change there, so a later attempt or the next daemon start finishes in that same repository, and syncs its Git directories to disk, also when the project folder is gone or another repository is at the project path by then. Git drops a worktree's registration even when it fails to delete the worktree directory, for example a read-only one; the cleanup stays pending with Git's error, and once the directory can be deleted, a later attempt finishes it in that recorded repository. A repository moved without relinking the project, or deleted (the two look the same), keeps the cleanup pending too; after a move, `git worktree repair` in the moved repository lets the next daemon start finish it, and a recorded repository that moves away or is replaced at its path afterwards keeps it pending until it is back. Thread purge, the account lane cleanup and the orphan-lane sweep no longer follow a link inside Claudexor's runtime directory: a link above what they delete is refused with an error and its target is left untouched, and a link in place of what they delete is only unlinked. Before, such a link made the deletion follow it into the linked folder, and a Git refusal was reported as completed and never retried.

### Patch Changes

- d16170f: A Cursor shell command that is still running is no longer reported as a finished success. When Cursor moves a command to a background shell (for example after its 30-second shell timeout) or its timeout elapses, the tool result keeps its ordinary tool status but now carries typed `command_outcome` facts (`backgrounded` with the shell handle, process id and reason, `timed_out`, an observed `exited` with its exit code and signal, or `unknown` for an unrecognized shape), and the complete native result is kept in the durable `harness.event` payload. Such a result never recovers an earlier failure of the same command and never discards a delivered answer; the run timeline shows it as a warning, ACP closes it as `failed` with the state as text instead of `completed`, and the macOS transcript shows a caution row that never joins a group of finished calls. A shell spawn error is now an error instead of ok. The timeout and background shapes follow the `agent.v1` shell protocol of cursor-agent 2026.08.11; no such frame has been recorded live yet. Motivation: two reviewer runs reported a 30-second `find` as a successful command while it was still running, and the journal could not tell a timeout from a background handoff (razzant/claudexor#450).
- 8bae6ae: Credential-shaped text in your own work is no longer refused or masked (#555, INV-146 retires INV-062). A review brief, prompt, instruction, output schema, test command, live or deferred message, interaction answer or attachment that contains a bearer header, an `sk-`/`ghp_`/`AKIA` key, a JWT or a PEM block now reaches the selected harness exactly; the typed `inline_secret_rejected` error is gone from the CLI, `POST /v2/runs`, thread turns, MCP and ACP. The task contract, command journal, served job params, thread history, events, SSE frames, answers, plans, reports, retained output, saved `patch.diff` copies, reviewer packets, reviewer workspaces, context packs and served artifacts keep the exact bytes, so Exact Retry, Run Again, continuation and later turns read back what was sent, and reviewers judge the same patch apply uses. Files named `.env`, `credentials.json`, `*.pem`, `*.key`, `secrets/…`, `.ssh/…` or `.claude/…` inside the project are ordinary project files for context, review, directory results, uploads and served outputs; Codex approval requests for them are offered instead of declined, and `review --diff` no longer refuses a diff. Claude `AskUserQuestion` text is shown exactly and answered by its native question text. Tool calls keep unmasked targets (command, path, query, URL) within each adapter's existing bounds, and tool results keep unmasked summaries of their output (`content_summary`, and a failed tool's own `error_summary`, within each adapter's existing bound and whitespace normalization) for every adapter, a Cursor shell command whose end is unconfirmed keeps its complete native result (`native_result`) exactly, a failed raw-API completion keeps the model's bounded partial output (`partial_output`) exact in its error event while it stays a failure, never becomes the answer and the provider's error report stays masked, a Copilot ACP answer keeps credential-shaped text exact (only the managed token Claudexor injected is removed), a work report's required inputs stay exact in telemetry and run facts, a planner's own `plans/<harness>.md` copy is its exact text, and the gate argv disclosed to a candidate is the argv the gate runner executes. Images are no longer withheld from `produced/` or from served outputs for their bytes; an image Claudexor did not save (over the per-image or total size cap, unreadable, a link, not a regular file or an unsafe path) is listed in the attempt's `produced_omitted` with its size and reason, and the run summary names it. Credentials Claudexor itself owns stay in their stores, outside every worktree, behind daemon authentication, grants, read-only and trust policy, root and symlink containment and digest checks; engine diagnostics (errors, stderr tails, probe output, vendor failure reports, also inside the run, attempt and reviewer event journals, which all pass through one masking step) are still masked. Claudexor never places its engine credentials into prompts, events or artifacts; a harness process can read the credential the engine hands it, and whatever the harness prints is ordinary output kept exactly in local run records, as in the vendor's own transcript. Importing an arbitrary host file still refuses credential-store paths, and review risk still rates credential-named paths critical. The historical release-attestation sealer no longer refuses a reviewer report or metadata file for credential-shaped text: it still requires strict UTF-8, the digest and exact-key bindings and its other checks, and the attestation carries digests and validated fields, never report text. A real key you put in working content is ordinary task material: it reaches the selected model and stays in local run records. Runs written by earlier versions keep their masked copies; their `persisted_patch: redacted` patches still apply only from the private exact object (`patch_exact_bytes_unavailable` when it is missing), and the MCP read tools still project their `secretLike` disclosure, which is `null` for new runs.

  **Breaking:** `pr` delivery now needs the pinned open-source scanner Betterleaks 1.9.0 and checks what would leave the machine with it instead of Claudexor's own patterns; an npm-installed CLI bundles no scanner, so its `pr` refuses with `publication_scan_unavailable` until one is provided (below). Before any branch, index or ref changes, the exact outgoing commit, every earlier commit that a URL `git push origin` sends to (its push URL when one is set) does not already advertise, read with `git ls-remote` (a secret added and later deleted included, and a commit only the fetch URL or another remote holds still counts), what each merge in that range itself changed (Git's remerge view, Git 2.36 or newer: a conflict resolution or an "evil" merge, never content its parents already carried; an octopus merge has no such view and is scanned for what it adds over its first parent, which can re-flag content a non-first parent already published), the commit messages of that range, the branch name and the PR title and body are scanned with live validation off; the PR body `gh` reads is the scanned copy, and the push sends exactly the scanned commit object. A finding refuses typed (`publication_scan_findings`, rule and place only, never the matched text; a file name or label the scanner itself flags is shown as `withheld location (sha256 …)`, and every place is withheld when that check cannot run); a missing or unpinned scanner (`publication_scan_unavailable`) and a scan that fails, times out, writes no valid report or reads a Git history that Git's own trace2 record does not prove complete (every `git log` it ran exited 0 without a signal; a `git log` killed mid-stream otherwise looks clean) (`publication_scan_failed`) also refuse, and local apply, branch and commit stay available. The outgoing repository's own `.gitleaksignore`/`.betterleaksignore`, inline allow comments and scanner environment variables cannot suppress a finding. The macOS app and its update closure now bundle the darwin-arm64 and darwin-x64 builds and each SSH runtime archive bundles its own target's build, with the MIT license and provenance (the SBOMs list them). npm installs, and hosts on other platforms embedding the closure, bundle none for their platform: point `CLAUDEXOR_BETTERLEAKS_PATH` at the pinned build or provision it with `node scripts/provision-betterleaks.mjs`. Delivery never downloads it. Betterleaks skips some binary, archive and lockfile content by design, so a clean scan is not proof that nothing sensitive is present. Repository CI and release use the same adapter in place of the old `git grep` step, over the range's commits, merges and messages and the tracked tree; a release being published also scans its annotated tag's message.

- 9a5ef43: `GET /v2/global/events` and `GET /v2/projects/:id/events` now replay and tail the retained journal in bounded pages (at most 256 events and 1 MiB of stored payload each) instead of reading, validating and writing the whole retained history before the first event. Replay stays complete and ordered with the same cursors and the same 409 `resnapshot` refusals; an event larger than a page is sent whole on its own. The daemon waits for a slow reader to drain before writing more, keeps one page read in flight per connection, and stops reading when the client leaves or the daemon stops. A stream whose partition generation is replaced now closes instead of continuing in the new epoch, including a stream that had not received an event yet. Motivation: issue #312, where back-to-back full snapshots of a dense root raised daemon RSS to 4.1 GB.
- 66d5b6a: Large results are now kept exactly, without a size ceiling (#535). Before, a result whose exact patch exceeded 256 MiB failed its capture. Every Git capture's canonical result is now Git objects identified by a typed digest (`git_objects/v1`), kept in a private per-project object store that is never an alternate of your repository; objects are imported into your repository only before an operation needs them. Results of every size are verified in a fresh private clone, applied onto the current state of your project (your unrelated changes are kept; paths changed on both sides follow `git apply` rules, except that an identical change on both sides is accepted outside rename and copy endpoints), committed or branched, and reverted on the actual delivery pair, keeping later edits outside it (a file the delivery added that your ignore rules now hide, or that sits inside a nested Git repository, is removed too, or the revert refuses if you changed it or cannot read it); a rendered result's `pr` passes the same publication scan as any `pr`, on the exact commit it pushes. Operator decisions and the apply gate bind the result's digest instead of the patch text. The patch becomes a view: when an estimate computed from the changed files' blob sizes exceeds the 256 MiB view limit, or the render itself overflows it, `final/patch.diff` is absent with a typed reason and a bounded inventory (never an empty file), `claudexor inspect`, the run summary, MCP results and the macOS Changes tab say so, and `pr` of such a result refuses typed (`pr_unrendered_result`) before any scan; scanning such a result for `pr` is a follow-up. Because that estimate is computed before rendering, a small edit of a very large file (one changed line in a 110 MiB file) also gets no patch view and `pr` refuses it; the result itself stays exact, deliverable and revertable. A delivery refused for a typed reason (`result_objects_missing`, `pr_unrendered_result`, a publication scan refusal, a conflict, a changed target, a store fault) answers that reason as the HTTP 409 problem code on `POST /v2/runs/:id/apply` and `accept_clean_patch` (a refusal with no typed reason answers `delivery_refused` on both), a replay with the same `Idempotency-Key` answers the same, and `apply/check` returns it as `refusal`, a store, Git or filesystem fault included; a run whose result record is there but cannot be read answers 503 `artifact_read_failed` on apply, apply/check and the decisions instead of "no patch artifact". For a Git result, a `commit`, `branch` or `pr` delivery that fails after writing now answers that HTTP 409 problem, where the last release answered such a failure with HTTP 200 `applied:false` (a legacy patch's delivery still does). A delivery that fails after writing is taken back on its retained pair, keeping later edits outside it (restored as Git holds it: a file whose checkout conversion does not round-trip, an LF file under `core.autocrlf` for one, can come back with converted bytes, which the receipt says); only a write that cannot be taken back stays, reported as `treeMutated` with the action that recovers it and recorded `applied_review_blocked` with a revert anchor instead of `not_applied`. A `pr` whose push fails returns the working tree to where HEAD was and keeps the commit on the local branch; when that checkout fails, the receipt says where HEAD stayed and how to return. A delivery never writes over what Git does not track: a file or directory at a path the result adds that your ignore rules hide refuses `delivery_path_occupied`, naming it, with nothing written, and `apply/check` answers the same (a new file in a directory that already exists still delivers, and so does a rename that only changes case; a hard link of a removed file is never taken for one). In a sparse checkout (cone or non-cone), a result that adds, changes or removes a path outside the sparse-checkout patterns refuses `delivery_outside_sparse_checkout`, naming those paths, with nothing written, and `apply/check` answers the same; the last release's `git apply` wrote such an added file, after which every later snapshot of that checkout failed. A revert that must change such a path, because you narrowed the patterns after the apply, refuses the same way. Widen the sparse checkout (`git sparse-checkout add`) to deliver or revert there. Every path a delivery, take-back or revert does not address keeps its bytes, including a clean file outside the patterns that has no skip-worktree mark (Git's own checkout would delete it), and its index mark, except that in a sparse checkout Git itself clears the skip-worktree mark of a file that is present, which sticks once a `branch`, `commit` or `pr` delivery writes the index; such a write also drops the assume-unchanged mark of a path it changes. This check uses `git sparse-checkout check-rules` (Git 2.41 or newer); with an older Git, a sparse checkout's deliveries, `apply/check` and reverts refuse `git_failed` before writing, naming the Git they need. A file you marked skip-worktree and then deleted counts as deleted, not as unchanged (except a file the sparse patterns leave out), so a revert brings back what a delivery deleted, refuses rather than undo your later deletion, and a delivery does not silently recreate it. A `branch`, `commit` or `pr` delivery commits the result onto HEAD and leaves what your assume-unchanged or skip-worktree marks hide (a local edit, a deleted file) on disk and out of the commit, their marks with them (but for the sparse-checkout case above); a result that changes such a file refuses `delivery_conflict`. A checkout that cannot fit refuses `space_insufficient` before its first write, and a store fault on the way there (the import, the snapshot, the composition) answers the same typed 409 instead of HTTP 400 or 500. A path the result changes whose name is not valid UTF-8 refuses `result_path_encoding` with nothing written, and so does its revert; a name only your project changed is never addressed, so it does not stop an unrelated result. Written paths are proven the way `git status` compares them, and every private proof, snapshot and checkout reads the bytes whatever your configuration or index marks say (`core.ignoreStat`, a filesystem monitor, an assume-unchanged mark); apply, its check and revert also read the paths they decide on by content rather than from the index's stat cache, so a file that kept its size and mtime is neither already applied nor called reverted (`branch`, `commit` and `pr` keep that cache for what they write, as `git checkout` does). A committed CRLF blob under `text=auto` or `core.autocrlf` applies and reverts, and a directory that becomes a file or symlink composes and a file that became a directory reverts on an unchanged target. When a patch render fails for a reason other than its size, the capture keeps the result with `patch_view.reason: render_failed`. Review and synthesis of a result with no patch view read a copy of its saved candidate tree, converted only as that tree's own attributes define with Git's defaults, in a private Git directory, never the workspace, so a configured check that rewrites an output, an attribute rule (tracked or in `.git/info/attributes`) or the repository's filter configuration cannot make review read different bytes than apply consumes (a filter driver is configuration the result does not carry, so a filtered file is read as its stored blob, as in the patch view: a Git LFS pointer or an encrypted blob is reviewed as stored, which says nothing about the content it stands for, and no smudged copy is kept); a changed file that copy cannot hold, a disk too full for it included, is named with its typed cause (`space_insufficient` for a full disk) to reviewers and synthesis, and the review cannot pass clean. A copy that fails holds none of the files: reviewers and synthesis get those causes and nothing to read, never what the failed copy left in its directory or a directory that is gone, and a copy that cannot be removed afterwards stays instead of ending the run, with a best-effort `<copy>.cleanup-error.json` saying why (on a disk too full to write that record whole, the leftover stays with its cleanup unconfirmed). After an earlier apply and revert, a later delivery that strands HEAD on its branch clears the old revert anchor, so `revert_run` refuses instead of answering a false success. A `revert_run` refused for anything but a later edit of what the run changed (the sparse patterns, a file it cannot read, a full disk, a Git fault) now answers `reverse_apply_failed` with its typed cause as `context.refusalCode`, instead of saying the revert is no longer available. Runs recorded by earlier releases keep their patch for apply and revert.
- f428c0a: Account resources can now show an OpenRouter key's own spending limit, for the key requests actually use, including the default one (#138). The engine reads OpenRouter's `GET /api/v1/key` (no generation, no account balance) for the default key and each enabled registered OpenRouter API-key account, on an explicit full or exact refresh only. Clients that send `includeApiKeys=true` with a resources view of `GET`/`POST /v2/quota` or the Accounts snapshot receive one row per key: the default key as `target.profile_id: null` (the API-key route, not an account) and each registered key, all bound to a non-secret `credential_fingerprint`. A replaced key never shows the previous key's figures and a removed key has no row. The spending row keeps the provider's decimal `limit` and `remaining`, `capped: false` for a key without a per-key limit (never zero or unlimited money), spend for its UTC `window`, and a reset instant only when OpenRouter reports one. Failed reads keep the last figures as stale with the cause. These rows never affect routing, quota admission or polling; clients that do not ask keep the previous response. `claudexor quota --resources` and the MCP `claudexor_account_resources` tool include them, and the macOS OpenRouter Auth sheet shows them in a Key allowance panel with a Refresh that reads only those keys.
- f428c0a: Raw API and OpenRouter requests judge an explicitly chosen model by what the catalog actually answered and send the material the project requires within that model's limits.

  - A model catalog that could not be read is no longer reported as proof that an explicit model does not exist. The read is typed (no credential, a rejected key on 401/403, another HTTP status, network, timeout, a malformed or partial answer, including a `total_count` that does not match the rows) and uses the same key as the run. When the catalog is only unavailable or unusable, the explicitly chosen model is sent unchanged on that same key and every place that admits it says once that it could not be verified: the settings read-back notes, the doctor's readiness detail, the run's status event and the reviewer panel's preflight event. A missing or rejected key still refuses with code `model_catalog_unavailable` (category `auth`): nothing is sent, the run records that typed failure rather than a crashed harness, and the settings write answers HTTP 409 with `cause` and `httpStatus`. A catalog that answered without the model still refuses it. A failed read in the middle of a run does not discard what that run already read with the same credentials, meaning the same account and the same key (a key replaced during the run counts as another credential): the earlier read still decides the model and sizes the request to its known window, and the run says so. `claudexor models`, `claudexor capabilities` and `GET /v2/harnesses/:id/models` report the failure instead of an empty list or a count of zero.
  - OpenRouter's routing variants `:nitro`, `:floor` and `:exacto` of a listed model are accepted in any order OpenRouter documents (`m:free:nitro` and `m:nitro:free` need `m:free` listed) and sent unchanged, with a note that `:nitro` and `:floor` may bill a service-tier rate. Undeclared suffixes still need the exact id listed, and `:online`, which would make OpenRouter search the web, is refused whether or not the catalog can be read. The models listing now carries the declared variants, so the app can find the listed row of a variant id.
  - Model rows now carry the catalog's input modalities and completion limit. An image attached for a model whose catalog lists no image input is still sent, with one note that the provider decides.
  - Raw API patch requests include the project's `context.mandatory_files` complete and honour `include`/`exclude`. Each request is sized from the catalog read that admits its model, made with the key that request uses, and the image note reuses that read; a key replaced while the request is being prepared is used from the next request on. A raw API reviewer, named in the reviewer panel or chosen by the automatic one, likewise sends the key its panel's catalog read checked. An Agent run with `attempts` or `untilClean` now sends a raw API route the same packet, mandatory files and patch protocol as a single attempt, instead of a bare prompt that could never return a patch. The whole request is sized to the selected model's known context window minus instructions, prompt, protocol, attachments and an answer allowance (approximate characters/4 estimates), optional files are omitted deterministically and disclosed, and mandatory content that cannot fit refuses before the request is sent. When the window is unknown the previous 200 000-token selection ceiling still applies and is labelled as an assumption. A patch cut at the provider's output limit is reported as truncated. The sizes are typed for every surface: the run summary's `rawContext` gives the estimate of the request the final attempt last prepared (recorded just before its POST) and the budget its packet honoured, and an over-window refusal's failure record carries `rawContextShortfall` with the window, the request's parts and every mandatory file's estimate, plus next actions. The macOS app shows the estimate and the omitted optional files as run facts, and the refusal with its largest mandatory files.

- 28dfe1a: `claudexor doctor` now ends with the daemon's route health for the terminal runs created in the last seven days: a summary line, then each route (one harness crossed with one effective access profile) that had failures with its failure share and most frequent failure, as facts without thresholds or alarms. The full answer, every route's succeeded, failed, cancelled and other counts with up to three failure groups, is `GET /v2/daemon/route-health` in the control API (listed in the operation catalog; an older engine answers 404, which doctor prints as unavailable) and `route_health` in `doctor --json`. It is computed on demand from the retained run records by a bounded newest-first scan that says when it stopped early (`complete`, `incompleteReason`), and each run contributes only a few small artifacts read once in the shared worker, never its event journal. Motivation: on one install about half of the readonly Antigravity runs failed for two months while claude and codex readonly runs almost never did, and no surface showed failure shares per route.
- 3ba851e: Repeated run detail reads (`GET /v2/runs/:id`, also used by MCP status/wait snapshots) can reuse the bulk worker's folded event prefix and parse only appended lines. Reuse assumes the existing append-only writer: identity changes, shortening below the retained offset or changed start/end guard bytes trigger a full fold. An arbitrary middle-only in-place rewrite can go undetected. A last record without its newline is evaluated without being consumed. Decision, telemetry, answer, reviews, task contract, artifacts and live fields remain fresh per request. Retention is limited to 32 runs and a 64 MiB accounting budget, 8 MiB per run, not an exact JavaScript heap cap; evicted or oversized folds and separate recovery/ancestry readers can still read the whole log. On paired synthetic macOS logs of 8 MiB and 200 MiB, unchanged repeated detail read 8 KiB instead of the whole file, taking about 9 ms and 10 ms rather than 48 ms and 890 ms, with byte-identical responses in the tested supported cases. MCP-shaped polling on the synthetic 200 MiB run reduced SSE delivery p99 from about 1 s to under 10 ms. These measurements are not production or cross-platform guarantees.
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
  - @claudexor/workspace@5.0.0
  - @claudexor/util@5.0.0
  - @claudexor/delivery@5.0.0
  - @claudexor/event-log@5.0.0
  - @claudexor/secrets@5.0.0

## 4.8.2

### Patch Changes

- 97e2f17: Keep retained run observation off the control event loop: share request-local reads, preserve complete history for event folds, and use one lazy bulk worker for detail, summaries, artifact reads and finite event replay. Inbox attention stays independent of the bulk queue; disconnected turn-card readers stop scheduling summaries, and unreadable runs retain per-row diagnostics. Resume sequenced streams from the tail while preserving legacy cursors, redaction and terminal delivery. Expose route outcomes and separate worker queue/projection timing.
- 67b8833: Release old unreferenced artifacts and native sessions after archived project bindings are cleared. Reclaim aged, unnamed revert/exact-patch objects and empty engine containers while preserving surviving runs and recovery holds. Expose a durable last cleanup outcome, counted holds and errors through `claudexor gc --last` and `GET /v2/maintenance/gc`.

  Preserve complete NUL-delimited interaction IDs on Node 24.15 when pruning commands and observing retention changes, so question event groups and bodies are released and questions published during cleanup protect their runs.

  Preserve live workspace, Git checkout and harness-home directories during cleanup. Keep hold history through interrupted inventory, recover unreadable last-pass records with a passive diagnostic, and report unsupported native adapters without false holds.

  Keep foreign Codex session entries informational and preserve unobserved holds through interrupted cleanup. Reclaim empty run-retirement containers and avoid removal attempts on nonempty containers.

- f88a561: Fix multi-run waits and task-group recovery (#513, #514, #515).

  A daemon that stops while `POST /v2/runs/wait-many` (`claudexor_runs_wait`, CLI `runs-wait`) is waiting now answers a retryable `503 daemon_stopping` at once instead of holding the shutdown until a forced exit; a launch whose run has not started yet gets its `202` receipt. `waitMs` bounds the wait between reads, never a read: a read under way at the deadline finishes and its facts and attention are the answer, so a short positive `waitMs` no longer returns every target `not_observed`. A problem row's `null` token can be echoed as `seen: null` to acknowledge that problem, so the wait continues for the healthy targets instead of returning at once; output shapes are unchanged. Observation tokens never match the secret scan that guards MCP input. A request body the daemon refuses keeps its connection until the typed `413` is read, on JSON routes and upload bytes alike, and stop closes only connections still sending such a body.

  Waits wake from the store's post-commit notices for the watched jobs, runs and questions instead of a 250 ms poll that re-read every target, and they re-read only the targets a notice names. Group pages add each member once instead of re-serializing the page per member.

  Task-group membership now ignores the letter case of the group UUID: engine schema 6 stores the canonical lower-case group in a `command.task_group_id` column, backfilled for live and archived rows, and answers keep the caller's spelling. Older engines refuse the upgraded store, and group cursors issued before the upgrade restart with `stale_cursor`. A tagged launch, retry or decision rerun is refused before acceptance when the store identity is unavailable; a decision rerun keeps its group and answers `newJobId` with the group receipt. A CLI wait that fails after acceptance keeps the job receipt in the error context. CLI `--wait-ms` and `--limit` accept only plain decimal integers.

  Changes that controllers and embedders can see: earlier CLI and MCP clients check `seen` locally and refuse `null`, and an earlier daemon refuses a request that carries it, so acknowledging a problem needs both sides upgraded. A token saved from an earlier engine that the MCP secret scan refuses can be dropped from `seen` once to receive its re-derived replacement. A target hidden by pruning, archive or a generation change during a wait shows `not_found` at the deadline's read rather than at once. `GET /v2/task-groups/:id/runs` refuses a `limit` with a leading zero. The CLI's bounded observation reads report a malformed daemon answer as non-retryable `invalid_service_response` and a read timeout as `run_observation_timeout`. Embedders of `DaemonControlApiServer` can pass the new optional `runObservationChanges` feed; without it waits keep the 250 ms poll, and wait-many no longer subscribes to the `bus` option, which still drives the event streams.

- Updated dependencies [97e2f17]
- Updated dependencies [67b8833]
- Updated dependencies [f88a561]
  - @claudexor/event-log@4.8.2
  - @claudexor/schema@4.8.2
  - @claudexor/util@4.8.2
  - @claudexor/workspace@4.8.2
  - @claudexor/delivery@4.8.2
  - @claudexor/secrets@4.8.2

## 4.8.1

### Patch Changes

- @claudexor/delivery@4.8.1
- @claudexor/event-log@4.8.1
- @claudexor/schema@4.8.1
- @claudexor/secrets@4.8.1
- @claudexor/util@4.8.1
- @claudexor/workspace@4.8.1

## 4.8.0

### Minor Changes

- 7dfbc42: Add document ingress over the existing upload owner. MCP gains the upload stage tools (`claudexor_upload_create`, `claudexor_upload_import_local`, `claudexor_upload_status`, `claudexor_upload_finalize`, `claudexor_upload_cancel`) with matching CLI verbs, and public runs, thread turns and continuations accept strict `attachments: [{resourceId}]` refs. Codex carries verified references for TXT, Markdown, JSON, PDF and DOCX; this is byte access with no parsing or OCR promise.

  A keyed import binds one source to one immutable resource under a saved store id and caller key: `claudexor_store_identity` and `claudexor_upload_import`, CLI `store-identity` and `upload-import`, and HTTP `POST /v2/uploads/imports`. A completed import replays its original resource before the client reads the source, even after the source changed or was deleted. Other arguments or other bytes under the same key are refused without effects, another store is refused before any effect, and verified bytes received before a lost reply or a daemon restart are published on replay. An import's interrupted or unverified transfer returns to `open` so the same key can resend it; ordinary uploads keep their single-shot cancellation. CLI runs take ready refs with `--attach-resource`.

  Existing callers see three behavior changes. CLI `--attach` now labels `.pdf` and `.docx` files `application/pdf` and `application/vnd.openxmlformats-officedocument.wordprocessingml.document` (previously `application/octet-stream`), so lane admission matches those types. Codex now declares TXT, Markdown and JSON as well as PDF and DOCX file inputs, so Auto routing keeps Codex for runs that carry them where it used to drop it, and explicit pools that include Codex now admit them; Auto and pool choices for such runs can change. The Delegate belt's run tools accept `attachments: [{resourceId}]` refs, while the belt still exposes no upload controls.

- Add bounded thread history reads. `GET /v2/threads/:id/history` returns one page of at most 20 turns with prompt and answer previews and receipt facts, chosen by a cursor or a before, after or around turn id, and `GET /v2/threads/:id/turns/:turnId/prompt` returns a bounded UTF-8 part of a turn's complete stored prompt, refused turns included, with its total size and SHA-256. CLI `thread history` and `thread prompt` and MCP `claudexor_thread_history` and `claudexor_thread_prompt` expose the same reads; they require an existing daemon and never start one. The existing thread detail read remains available.

  A page stays within 2 MiB of JSON. A stale cursor fails as `thread_history_cursor_stale` with the `resnapshot` required action, and a turn whose run record was pruned reads as `not_retained` instead of failing the page.

  Engine-store schema 5 adds only the `turn_plan_answer` index in an atomic forward-only migration; building it scans existing turns once without rewriting them, and older engines refuse an upgraded store.

### Patch Changes

- Add operator-only editable next messages for daemon-owned one-shot Agent and Ask runs: `claudexor_next_message` and `claudexor_next_message_read`, CLI `next-message` and `next-message-read`, and HTTP `/v2/runs/next-message`. One revisioned draft reserves the predecessor's single successor claim. An eligible settled success sends it once as an ordinary continuation through the existing admission and queue; failure, unknown process custody, Stop, restart or admission refusal holds it without retry. Controls and Settings execution preferences are captured at creation and shown by origin on the bounded read, while permissions, trust, accounts and quota stay current at dispatch.

  Public Stop (`POST /v2/runs/:id/control`, `claudexor_run_cancel`) holds a waiting draft whatever the predecessor's lifecycle and reports an already accepted successor as `next_message_dispatched` without cancelling it. If the hold cannot be saved, the run is still stopped, the draft is not sent, and Stop answers 503 `next_message_hold_failed`. `claudexor_run_cancel` failures now keep the control API's typed problem: their text starts with the code (for example `http_409: run is succeeded; cancel has nothing to stop`), and the structured failure carries the code, required actions and context.

  The orchestrator exports `captureRunDefaults`, `executionRunConfig` and `resolveRunInputDefaults`, accepts captured `executionDefaults`, and adds `preflightOneShot` for dispatch validation without starting a run.

  Engine-store schema 4 adds the `deferred_message` table in an atomic forward-only migration; older engines refuse an upgraded store.

- 4a028bb: Run detail now selects the newest 500 displayable timeline rows before redacting and validating them, so a long `events.jsonl` no longer pays the per-row projection cost of rows the bounded timeline omits. For valid, canonical events the response is unchanged: the same rows in the same order, the same omitted count and evidence markers, and budget, plan progress and `lastSeq` still read the complete event snapshot. A corrupted log can now behave differently. A malformed row whose projection throws, such as a `project.git.initialized` row whose `failed_stage` is an object without a callable `toString`, used to fail every detail request for the run; it now fails a request only while it is among the displayed rows and is otherwise counted as omitted. An event whose `type` cannot be converted to a string still fails the request wherever it appears.

- Updated dependencies
- Updated dependencies
- Updated dependencies [6c31c44]
- Updated dependencies [7dfbc42]
- Updated dependencies
  - @claudexor/schema@4.8.0
  - @claudexor/util@4.8.0
  - @claudexor/delivery@4.8.0
  - @claudexor/event-log@4.8.0
  - @claudexor/workspace@4.8.0
  - @claudexor/secrets@4.8.0

## 4.7.1

### Patch Changes

- 30f8195: Preserve optional caller-generated task group membership in accepted one-shot jobs and their receipts. Tagged receipts identify the accepting store, Exact Retry retains membership, and new continuations join a group only when explicitly requested. Add atomic engine-store schema version 3 expression indexes for retained group membership.

  Recover original queued and bound job handles with the bounded `task-group-runs` CLI, `claudexor_task_group_runs` MCP tool and HTTP group page. Store/view/filter-bound cursors require explicit paging; compact member observations share the multi-run attention contract. Results cover retained rows in currently served generations, not a permanent roster. Discovery adds no launch, retry, resume, answer, permissions or budget authority.

  Document durable caller receipts, exact keyed replay, separate interaction/result reads and storage downgrade precautions. Add deterministic built CLI/MCP/HTTP qualification stories for controller loss, queued binding, replay conflicts, store mismatch, archive visibility and daemon-crash interruption without autoresume. Manual host UI and real-vendor qualification remain separate.

- Updated dependencies [880081d]
- Updated dependencies [30f8195]
  - @claudexor/schema@4.7.1
  - @claudexor/delivery@4.7.1
  - @claudexor/event-log@4.7.1
  - @claudexor/workspace@4.7.1
  - @claudexor/secrets@4.7.1
  - @claudexor/util@4.7.1

## 4.7.0

### Minor Changes

- 74fb275: Add `execution.auxiliaryWritableRoots`: exact caller-created service directories (a shared download cache, outside-Git scratch) an Agent run with effective `workspace_write` may also write. Admission records the canonical list in `TaskContract.access.auxiliary_writable_roots` and refuses unsafe, missing or conflicting grants with typed codes, including any overlap with the execution or source tree. Lanes negotiate it through `capability_profile.access_control.auxiliary_writable_roots` and the catalog's `accessControl.auxiliaryWritableRoots`: Codex applies it per turn through its native sandbox policy; a new turn with no roots drops the earlier grant, while `continueFrom` with no execution group inherits the predecessor's whole group. Other adapters refuse an explicit pool and drop from Auto. The CLI gains repeatable `--auxiliary-writable-root`; MCP run tools, `claudexor_thread_turn` and ACP carry the same member.

### Patch Changes

- Updated dependencies [74fb275]
  - @claudexor/schema@4.7.0
  - @claudexor/workspace@4.7.0
  - @claudexor/delivery@4.7.0
  - @claudexor/event-log@4.7.0
  - @claudexor/secrets@4.7.0
  - @claudexor/util@4.7.0

## 4.6.2

### Patch Changes

- @claudexor/delivery@4.6.2
- @claudexor/event-log@4.6.2
- @claudexor/schema@4.6.2
- @claudexor/secrets@4.6.2
- @claudexor/util@4.6.2
- @claudexor/workspace@4.6.2

## 4.6.1

### Patch Changes

- ed646a5: Attachment and Browser request admission now uses execution's pool projection, candidate membership and profile precedence. An explicit or inherited profile selects its harness even when the default harness home is logged out, a Settings default pool stays strict, and a missing, disabled or wrong-harness pin is refused with a typed `harness_unavailable` 400 instead of being substituted. Admission adds no selected-profile readiness gate; Auto retains host-status discovery for candidate membership. The run checks account readiness, quota and model before any provider starts. An empty Auto candidate pool now returns 400 `harness_unavailable`; static profile ambiguity returns 409 `credential_profile_ambiguous` after incompatible attachment lanes are removed. Browser-only Auto may still reject ambiguous AGY profiles on Windows that execution would have discarded as unready. A direct run that carries `threadId` is refused before admission reads that thread.
  - @claudexor/delivery@4.6.1
  - @claudexor/event-log@4.6.1
  - @claudexor/schema@4.6.1
  - @claudexor/secrets@4.6.1
  - @claudexor/util@4.6.1
  - @claudexor/workspace@4.6.1

## 4.6.0

### Minor Changes

- a81897c: Choose the native prompt-cache lifetime of Claude Code sessions per run: `POST /v2/runs` and `POST /v2/threads/:id/turns` accept `promptCacheTtl: "5m" | "1h"` (CLI `--prompt-cache-ttl`, including plan answers the same command submits inline), and omission keeps native defaults, profile settings and the inherited environment. Adapters declare the values they translate in `capability_profile.prompt_cache_ttls`; `GET /v2/agent-capabilities` projects them as `harnesses[].promptCacheTtls` and lists the key in `runControlKeys`. The value is frozen into the task contract, inherited by a bare `continueFrom` (a successor cannot go back to Default; that takes a new run), re-injected by Exact Retry, and forwarded to task lanes, the continuity summary, reviewers and delegation-belt children on declaring harnesses. Elsewhere it is an `ignored_settings` disclosure, except in best-of synthesis, which emits no `harness.started`: an undeclared synthesis harness runs without the lifetime and without a disclosure. The deep-scan reducer's `harness.started` now discloses every route knob its harness ignores, including `max_turns` and tool lists. The Claude adapter sets `CLAUDE_CODE_PROMPT_CACHE_TTL` and `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`, keeps forcing and disabling controls, and discloses the ones known to govern instead (and a known older CLI). Each Claude attempt records `prompt_cache_ttl` in `final/telemetry.yaml` with the lifetime routed to its sessions (`requested`), the configured value and the observed split of the reported five-minute and one-hour cache-write tokens; an unreported split stays unknown.

### Patch Changes

- Updated dependencies [a81897c]
- Updated dependencies [2593b90]
  - @claudexor/schema@4.6.0
  - @claudexor/util@4.6.0
  - @claudexor/delivery@4.6.0
  - @claudexor/workspace@4.6.0
  - @claudexor/event-log@4.6.0
  - @claudexor/secrets@4.6.0

## 4.5.0

### Minor Changes

- 032b44b: Demote Codex accounts for a model after a pre-generation refusal. A recognized capability refusal (`model_capability_refused`) marks the account at once; any other definite provider HTTP 4xx before generation on an auto operation (outside sign-in, timeouts, conflicts, rate and quota limits, the processing fallback, server failures and typed request faults) offers the same single correlated host retry, which becomes a confirmed mark when another account serves and marks nothing when it refuses too. Both kinds also record the shared pre-progress refusal observation, so Agent runs of that model order the account last as well, and an older in-flight refusal never undoes a newer model operation's service. Auto selection prefers accounts whose live catalog lists the model, then advisory misses, then accounts with only a soft observation (a recent refusal, or a served-model substitution of a non-preferred account), then capability-marked accounts; history bound to an unmarked, unrefused preferred account stays on that account. Refusal problems carry `modelMarks` (each live mark with the start of its episode) and `alternativeRemains` (whether another selectable account without a mark remains). Routing receipts (`captureRoutingEvidence=true` on `POST /v2/model-operations`) and capability rows (`includeCapabilities=true` on `GET /v2/accounts/routing-evidence`) are opt-in over HTTP, so strict 4.4.0 clients keep their shapes; Claudexor's own CLI and MCP readers request the rows. Behavior change: the recognized Codex refusals (an explicit `model_not_found` or `model_not_supported` code, the ChatGPT-account unsupported-model sentence, the narrow missing-model sentences) now return `model_capability_refused` instead of `invalid_request` or `model_unavailable` (an explicit vendor `model_not_found` still records the model-scoped unusable verdict), and `preferredProfileId` no longer wins over a listed account or over its own mark or recent refusal; history bound to that account keeps it first over a catalog miss only while it has neither.

### Patch Changes

- Updated dependencies [032b44b]
- Updated dependencies [85e312d]
  - @claudexor/schema@4.5.0
  - @claudexor/workspace@4.5.0
  - @claudexor/delivery@4.5.0
  - @claudexor/event-log@4.5.0
  - @claudexor/secrets@4.5.0
  - @claudexor/util@4.5.0

## 4.4.0

### Minor Changes

- Daemon status reports per-route request latency (one count of completed responses or disconnects with p50, p99 and max for the lifetime and the last loop window, keyed by HTTP method and operation-catalog template) and the 32 longest labelled synchronous sections since start (store BEGIN and COMMIT, external writes, run detail and summary projections, scope persistence), plus lifetime COMMIT p50 and p99. A request whose client has already hung up skips its pending heavy read projections; an admitted mutation still completes. `POST /v2/handshake` returns the durable engine store id as `storeId` to a client that sends `X-Claudexor-Store-Identity: 1`, and every other client keeps the earlier response shape. `scripts/daemon-load-bench.mjs` compares an exact base against the working tree in alternating trials inside temporary roots it owns. Moving checkpoints off the request thread was measured and not adopted: it lowered COMMIT tails but not the event-loop tail consistently (`docs/benchmarks/daemon-sync-20261020.md`).
- Engine retention retires unregistered and archived project histories, orphaned run trees and unreferenced native session parts in recurring bounded maintenance and never removes anything still referenced; immutable attempt, final and anchor patches share one content-addressed object per project where hard links are supported (#477).
- MCP controllers get idempotent one-shot launches and durable run supervision: `claudexor_run_wait`, `claudexor_run_message`, `claudexor_run_continue` and bounded `claudexor_run_event_read` parts. Thanks to @IlidanNaga (#478).

### Patch Changes

- Updated dependencies
  - @claudexor/util@4.4.0
  - @claudexor/schema@4.4.0
  - @claudexor/delivery@4.4.0
  - @claudexor/event-log@4.4.0
  - @claudexor/secrets@4.4.0
  - @claudexor/workspace@4.4.0

## 4.3.1

### Patch Changes

- Updated dependencies [64ee7fc]
  - @claudexor/workspace@4.3.1
  - @claudexor/delivery@4.3.1
  - @claudexor/event-log@4.3.1
  - @claudexor/schema@4.3.1
  - @claudexor/secrets@4.3.1
  - @claudexor/util@4.3.1

## 4.3.0

### Minor Changes

- Ordinary Codex Fast (`fast`/`priority`) on a verified ChatGPT subscription is included service under no-paid routing and every cash cap, including `finite(0)`; verified Codex subscription work now reports its cash as unknown (`spendUsd` and `budget_summary.spend_usd` null, cost basis `debit: "unobserved"`) beside the cap-governed `controllableSpendUsd` instead of exact zero, and without a preference keeps the first account's chosen speed across retries, Exact Retry, rotation and continuation (#468, thanks @IlidanNaga). Codex catalogs keep a declared `inputModalities` list only when it is wholly valid and non-empty, as metadata that gates no request (#435, thanks @josephsteuerjr). The opt-in `GET /v2/quota?view=resources_freshness` view adds a required `availability_scope` echo, Cursor accounts report dated display-only monetary resources from Cursor's internal dashboard through the existing refresh cycle, and Antigravity's native headless permission auto-denial becomes typed `permission_denial` evidence without retry or access elevation (#467).

  Codex workspace-write uses native on-request with auto_review by default and an explicit one-action retry handback; HTTP/MCP can revise the existing live soft/hard timer, and configuration can disable only inactivity timing with null (#466, thanks @IlidanNaga). This adds no session-wide grant, readonly bypass, automatic retry authorization by Claudexor, per-run idle field or installed CLI update; timers are not restored after daemon loss and native UI/vendor qualification remains limited.

- 23a74cb: Let any controlling MCP agent inspect and answer native worker approvals through
  the existing interaction tools. Codex workspace-write runs use native automatic
  review and can hand back one exact denied action for an explicitly authorized
  same-session retry, without changing managed policy or granting session-wide access.
  A request the worker withdraws itself emits `interaction.withdrawn`, closing the
  obsolete follow prompt or app card instead of blocking the next approval.

  A completed Codex turn's answer, including a structured WorkReport envelope,
  is kept before any handback; a denial that cannot be presented exactly is
  disclosed and stands natively instead of failing the run. A thread that settles
  in systemError never hands a denial back, authorizes it or starts another turn.

  The verified Codex pin moves from codex-cli 0.156.1 to 0.162.1. Its captured
  model snapshot makes `gpt-6.1-sol` the fallback default and a known model. An
  installed 0.156.1 no longer matches the snapshot provenance: without a live
  `model/list`, its effort snapshot is not trusted (no effort flag is sent) and
  no turn-input bound is published for it.

  Add revision-guarded live run time-limit read, set, extend and disable controls,
  soft warnings and optional inactivity-watchdog disabling. Existing explicit
  maxSeconds limits remain hard by default; omitting a limit adds no deadline, and
  `set` keeps the timer's current mode unless one is named. Inactivity windows
  longer than one Node timer delay are honored instead of firing immediately.

### Patch Changes

- Updated dependencies
- Updated dependencies [23a74cb]
  - @claudexor/schema@4.3.0
  - @claudexor/delivery@4.3.0
  - @claudexor/workspace@4.3.0
  - @claudexor/event-log@4.3.0
  - @claudexor/secrets@4.3.0
  - @claudexor/util@4.3.0

## 4.2.0

### Patch Changes

- @claudexor/delivery@4.2.0
- @claudexor/event-log@4.2.0
- @claudexor/schema@4.2.0
- @claudexor/secrets@4.2.0
- @claudexor/util@4.2.0
- @claudexor/workspace@4.2.0

## 4.1.1

### Patch Changes

- @claudexor/delivery@4.1.1
- @claudexor/event-log@4.1.1
- @claudexor/schema@4.1.1
- @claudexor/secrets@4.1.1
- @claudexor/util@4.1.1
- @claudexor/workspace@4.1.1

## 4.1.0

### Minor Changes

- Generate and edit images through subscription-backed Codex accounts as a payload kind of the existing caller-owned model operations. Upload an `ImageCallRequest` with `purpose: "model"` and create it with `POST /v2/model-operations?requestKind=image` (omission stays text): the same idempotency key, queue, SQL flush barrier before the provider request, cancellation, private result with 30-day unacknowledged retention and whole-result digest ACK serve both kinds, with no second scheduler and no subscription-to-API fallback. A failed barrier or a cancellation before the request reports that nothing was sent. `ImageCallResult` keeps the requested model apart from the provider-observed route model, the applied options, reported usage, unknown cash and every usable image with its verified MIME, size and digest; rejected siblings are named in the problem context instead of discarding the good ones. `GET /v2/model-sources?view=accounts` declares the source's structural `imageGeneration` facet, whose model ids are presence hints, not an entitlement. Quota constraints may declare `applies_to_request_kinds` (absent applies to both kinds): Codex `codex`/`default` windows are text and `image_gen` is image, an image 429 with an observed reset enters the registry as image-only evidence, and `GET /v2/quota` (including its resources and constraint-freshness views) and `POST /v2/quota` accept optional `requestKind` and `model`. Image windows stay visible in Accounts, labelled, but no longer drive text availability, the compact text percentage, the cooldown badge or a run's quota-pressure disclosure; legacy unscoped windows keep applying to both kinds until a newer measured scoped read replaces them. Unrecognised Codex full-read and rollout buckets are no longer recorded as quota constraints; notification payloads retain diagnostic evidence without guessed applicability. Request-kind availability selection is HTTP-only; CLI/MCP remain text-default. Live proof covers one generation and one edit through the real adapter on one managed account before the SQL store; SQL custody is covered by real-store tests over a synthetic endpoint, and other accounts' entitlement, image quota headers and the released live chain remain unverified. Thanks to @josephsteuerjr for the original image-operations contribution (#428).

### Patch Changes

- Updated dependencies
  - @claudexor/schema@4.1.0
  - @claudexor/delivery@4.1.0
  - @claudexor/event-log@4.1.0
  - @claudexor/workspace@4.1.0
  - @claudexor/secrets@4.1.0
  - @claudexor/util@4.1.0

## 4.0.1

### Patch Changes

- @claudexor/delivery@4.0.1
- @claudexor/event-log@4.0.1
- @claudexor/schema@4.0.1
- @claudexor/secrets@4.0.1
- @claudexor/util@4.0.1
- @claudexor/workspace@4.0.1

## 4.0.0

### Minor Changes

- 2fbf7c9: Keep the daemon responsive under load without changing any on-disk format. The control API, model operations and harness maintenance reach the daemon's dispatcher in process (`DaemonLocalClient`), so a slow event loop no longer turns their calls into ten-second `daemon_busy` failures; problem fields are unchanged and socket clients keep their transport bound. `ControlDaemonStatus.loop` reports the last ten-second event-loop window (delay p50/p99/max, busy share, GC pauses) as facts, and `claudexor daemon status` prints it. `POST /v2/projects` answers `created`, which `claudexor project register` prints. Run detail reads `lastSeq` from the live writer or the log tail, the project list computes nesting in one pass, `appendLine` takes Node's UTF-8 write without a mkdir per line, Codex rate limits are read incrementally, pid snapshots are written asynchronously on change only, per-request config reads reuse the parse until a source changes, and the control API sets explicit HTTP keep-alive, header and request timeouts.

### Patch Changes

- Updated dependencies [2fbf7c9]
  - @claudexor/schema@4.0.0
  - @claudexor/event-log@4.0.0
  - @claudexor/util@4.0.0
  - @claudexor/delivery@4.0.0
  - @claudexor/workspace@4.0.0
  - @claudexor/secrets@4.0.0

## 3.25.1

### Patch Changes

- @claudexor/delivery@3.25.1
- @claudexor/event-log@3.25.1
- @claudexor/schema@3.25.1
- @claudexor/secrets@3.25.1
- @claudexor/util@3.25.1
- @claudexor/workspace@3.25.1

## 3.25.0

### Minor Changes

- Expose independently dated account resources and explicit Codex and Claude resets through the control API, CLI, MCP and native Accounts. Preserve original request identity through uncertain outcomes and keep provider results separate from resource refresh.

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.25.0
  - @claudexor/delivery@3.25.0
  - @claudexor/event-log@3.25.0
  - @claudexor/workspace@3.25.0
  - @claudexor/secrets@3.25.0
  - @claudexor/util@3.25.0

## 3.24.0

### Minor Changes

- Add shared vendor CLI inspection and maintenance with durable update, cancellation and previous-version evidence. Preserve newer managed installations and support native Cursor and Antigravity updates. Permit explicit Codex models absent from a successful catalog without misreporting account availability as exhausted quota.

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.24.0
  - @claudexor/delivery@3.24.0
  - @claudexor/workspace@3.24.0
  - @claudexor/event-log@3.24.0
  - @claudexor/secrets@3.24.0
  - @claudexor/util@3.24.0

## 3.23.2

### Patch Changes

- Preserve typed idempotency lookup failures and safe underlying causes without losing same-key recovery. Pin canary daemons to the built candidate and retain fixture evidence when cleanup cannot prove the root inactive.
  - @claudexor/delivery@3.23.2
  - @claudexor/event-log@3.23.2
  - @claudexor/schema@3.23.2
  - @claudexor/secrets@3.23.2
  - @claudexor/util@3.23.2
  - @claudexor/workspace@3.23.2

## 3.23.1

### Patch Changes

- @claudexor/delivery@3.23.1
- @claudexor/event-log@3.23.1
- @claudexor/schema@3.23.1
- @claudexor/secrets@3.23.1
- @claudexor/util@3.23.1
- @claudexor/workspace@3.23.1

## 3.23.0

### Patch Changes

- @claudexor/delivery@3.23.0
- @claudexor/event-log@3.23.0
- @claudexor/schema@3.23.0
- @claudexor/secrets@3.23.0
- @claudexor/util@3.23.0
- @claudexor/workspace@3.23.0

## 3.22.1

### Patch Changes

- 902532e: Select retained commands by an explicit address before compact collection projection, preserving exact retry, HTTP run pages, continuation admission and uncapped cancellation. Remove the control API's whole-history self-RPC and make project activity checks synchronous with removal.

  Report daemon transport failures as retryable 503 problems while preserving typed refusal context and required actions; a thread turn whose enqueue answer was lost stays retryable and its retry reads the journal instead of enqueueing a duplicate. Untyped enqueue failures on POST /v2/runs now carry code internal_error instead of http_500. Refuse an admitted continuation whose source vanished before starting any harness work.

  Expose current and admission memory through authenticated GET /v2/daemon/status without changing the handshake. Publish engine heap launch arguments in the additive probe contract and apply them in the CLI and the macOS app launcher, honoring explicit NODE_OPTIONS. Resident journal-history growth and archive continuation remain outside this patch.

- Updated dependencies [902532e]
  - @claudexor/schema@3.22.1
  - @claudexor/util@3.22.1
  - @claudexor/delivery@3.22.1
  - @claudexor/event-log@3.22.1
  - @claudexor/workspace@3.22.1
  - @claudexor/secrets@3.22.1

## 3.22.0

### Minor Changes

- 51578d4: Continue a stopped run instead of restarting it: `POST /v2/runs {continueFrom: <runId>, continueCarrier?: "auto" | "packet"}` starts the next run of a continuation chain. Admission is one daemon-atomic rule shared by every ingress (`predecessor_unknown`, `predecessor_live`, `continue_from_with_thread`, `continue_from_unsupported`, `continuation_superseded` with the chain `head`): the accepted successor command is the durable claim, so a predecessor has exactly one accepted successor, also across restarts and concurrent requests. Omitted mode, scope, execution, harness and model come from the predecessor, and the prompt is the caller's continuation text (it may be empty). The successor's first try is planned through the in-run continuation planner from the predecessor's session capsule and terminal facts — the same account resumes the vendor session by id, another account resumes the moved session, otherwise a fresh session is briefed with the evidence index — and is disclosed by a `run.continuity` receipt naming the predecessor and whether it runs in the same root. A stopped isolated Agent run now keeps its envelope (tree and scoped home, Claudexor-seeded auth removed) under a durable custody record until a successor adopts it, its result is applied or it is discarded; the crash sweep and disk retention keep it, and a run interrupted by a daemon restart with changes is kept the same way. `GET /v2/runs/:id` projects `resumable` (derived as `host_restart` for runs the daemon found running at its restart), the per-try `continuity` receipts, `retainedEnvelope` (disk use) and `continueFrom`; `continueFrom` is advertised in `runControlKeys`.

### Patch Changes

- Updated dependencies [51578d4]
- Updated dependencies [785bba7]
  - @claudexor/schema@3.22.0
  - @claudexor/workspace@3.22.0
  - @claudexor/event-log@3.22.0
  - @claudexor/delivery@3.22.0
  - @claudexor/secrets@3.22.0
  - @claudexor/util@3.22.0

## 3.21.0

### Patch Changes

- 9ccd45d: A secret-like string in agent output no longer rolls back an in-place patch, discards an isolated candidate or drops the answer. The changed files keep the exact bytes; the saved `patch.diff` copies and reviewer packets carry `[redacted]` (a flagged binary payload is withheld), and the run discloses paths and counts in `secret_like` (attempt record, work-product meta, one `summary.md` line, `secretLike` on the MCP read tools), never a matched value. `patch_sha256` stays the digest of the exact patch: Apply, apply/check and the `accept_risk` binding read a private exact patch object and answer 409 `patch_exact_bytes_unavailable` when it is missing. `pr` delivery refuses a secret-like patch before any push while local apply, branch and commit stay allowed; served media and other binaries that match the content policy answer 409 `secret_like_content_withheld`; the raw API no longer refuses a proposal for its content. Only a capture that cannot observe the changes is still a refusal, now named `capture_refusal` in phase `workspace` (the `secret_diff_refusal` attempt field, the `secret_diff_refused` / `secret_recovery` work-product fields and the `artifact_security` phase for patch runs are gone).
- Updated dependencies [7c541ba]
- Updated dependencies [f0ab916]
- Updated dependencies [83bc0da]
- Updated dependencies [9ccd45d]
- Updated dependencies [a4ff572]
  - @claudexor/schema@3.21.0
  - @claudexor/util@3.21.0
  - @claudexor/workspace@3.21.0
  - @claudexor/delivery@3.21.0
  - @claudexor/event-log@3.21.0
  - @claudexor/secrets@3.21.0

## 3.20.1

### Patch Changes

- 705c2c1: Preserve received assistant text and cancelled Git effects without changing completion authority or starting another generation. Show retained Markdown beneath the real failure or cancellation cause, recover interrupted output from its existing event log, and bind manual Revert to the captured execution tree.
- Updated dependencies [eb506c1]
- Updated dependencies [dc30eda]
- Updated dependencies [705c2c1]
  - @claudexor/schema@3.20.1
  - @claudexor/event-log@3.20.1
  - @claudexor/delivery@3.20.1
  - @claudexor/workspace@3.20.1
  - @claudexor/secrets@3.20.1
  - @claudexor/util@3.20.1

## 3.20.0

### Patch Changes

- Updated dependencies [c12828c]
  - @claudexor/workspace@3.20.0
  - @claudexor/util@3.20.0
  - @claudexor/delivery@3.20.0
  - @claudexor/event-log@3.20.0
  - @claudexor/schema@3.20.0
  - @claudexor/secrets@3.20.0

## 3.19.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.19.0
  - @claudexor/delivery@3.19.0
  - @claudexor/workspace@3.19.0
  - @claudexor/event-log@3.19.0
  - @claudexor/secrets@3.19.0
  - @claudexor/util@3.19.0

## 3.18.0

### Patch Changes

- @claudexor/delivery@3.18.0
- @claudexor/workspace@3.18.0
- @claudexor/event-log@3.18.0
- @claudexor/schema@3.18.0
- @claudexor/secrets@3.18.0
- @claudexor/util@3.18.0

## 3.17.2

### Patch Changes

- Adapt Codex raw-model Ultra preferences to the strongest supported generation effort in the vendor order, preserve explicit effort evidence, and keep native Ultra delegation unchanged (#368).

- Updated dependencies
  - @claudexor/schema@3.17.2
  - @claudexor/delivery@3.17.2
  - @claudexor/event-log@3.17.2
  - @claudexor/workspace@3.17.2
  - @claudexor/secrets@3.17.2
  - @claudexor/util@3.17.2

## 3.17.1

### Patch Changes

- 72825b9: Resolve effort preferences at the final native route using the strongest supported level at or below a known request, with an explicitly recorded minimum or vendor-default omission when applicable. Preserve advertised future values, original preferences and model identities. Add shared typed effort evidence to model results and final attempt telemetry; keep adaptation disclosures in logs.

  Preserve strict legacy model results unless creation opts into `captureEffortEvidence=true`, binding that choice to idempotency while keeping exact stored bytes and digest acknowledgement. Keep effort verification metadata in negotiated account catalogs only. Refuse unplaceable effort without retrying another route, clean temporary Codex authorization on preparation exit, and describe prepared controls without claiming dispatch.

- Updated dependencies [72825b9]
  - @claudexor/schema@3.17.1
  - @claudexor/delivery@3.17.1
  - @claudexor/event-log@3.17.1
  - @claudexor/workspace@3.17.1
  - @claudexor/secrets@3.17.1
  - @claudexor/util@3.17.1

## 3.17.0

### Patch Changes

- 951489f: `POST /v2/runs` and Exact Retry for a project root that was never registered now answer a typed `404 project_not_registered` (not retryable, with the remedy: register the root with `POST /v2/projects` or declare `scope.ephemeral`) instead of a retryable `503 idempotency_status_unavailable`.
- Updated dependencies [951489f]
  - @claudexor/schema@3.17.0
  - @claudexor/delivery@3.17.0
  - @claudexor/workspace@3.17.0
  - @claudexor/event-log@3.17.0
  - @claudexor/secrets@3.17.0
  - @claudexor/util@3.17.0

## 3.16.0

### Minor Changes

- 788ddca: Add `POST /v2/runs/:id/messages`: a live message into a running run's active attempt with journal-first admission, typed outcomes (delivered, accepted, rejected, not_active, unsupported, delivery_unknown) plus reasons, and a key-required idempotent receipt. Each harness declares its live-input channel as `capability_profile.live_input`, projected as `liveInput` in the agent-capability catalog.

### Patch Changes

- Updated dependencies [788ddca]
  - @claudexor/schema@3.16.0
  - @claudexor/delivery@3.16.0
  - @claudexor/event-log@3.16.0
  - @claudexor/workspace@3.16.0
  - @claudexor/secrets@3.16.0
  - @claudexor/util@3.16.0

## 3.15.1

### Patch Changes

- @claudexor/delivery@3.15.1
- @claudexor/event-log@3.15.1
- @claudexor/schema@3.15.1
- @claudexor/secrets@3.15.1
- @claudexor/util@3.15.1
- @claudexor/workspace@3.15.1

## 3.15.0

### Patch Changes

- @claudexor/delivery@3.15.0
- @claudexor/workspace@3.15.0
- @claudexor/event-log@3.15.0
- @claudexor/schema@3.15.0
- @claudexor/secrets@3.15.0
- @claudexor/util@3.15.0

## 3.14.0

### Patch Changes

- Updated dependencies [2c024ac]
- Updated dependencies [7e615b6]
- Updated dependencies [fb42a94]
  - @claudexor/schema@3.14.0
  - @claudexor/delivery@3.14.0
  - @claudexor/workspace@3.14.0
  - @claudexor/event-log@3.14.0
  - @claudexor/secrets@3.14.0
  - @claudexor/util@3.14.0

## 3.13.0

### Patch Changes

- @claudexor/delivery@3.13.0
- @claudexor/event-log@3.13.0
- @claudexor/schema@3.13.0
- @claudexor/secrets@3.13.0
- @claudexor/util@3.13.0
- @claudexor/workspace@3.13.0

## 3.12.10

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.10
  - @claudexor/delivery@3.12.10
  - @claudexor/event-log@3.12.10
  - @claudexor/workspace@3.12.10
  - @claudexor/secrets@3.12.10
  - @claudexor/util@3.12.10

## 3.12.9

### Patch Changes

- Updated dependencies [125aea9]
  - @claudexor/schema@3.12.9
  - @claudexor/delivery@3.12.9
  - @claudexor/event-log@3.12.9
  - @claudexor/workspace@3.12.9
  - @claudexor/secrets@3.12.9
  - @claudexor/util@3.12.9

## 3.12.8

### Patch Changes

- @claudexor/delivery@3.12.8
- @claudexor/event-log@3.12.8
- @claudexor/schema@3.12.8
- @claudexor/secrets@3.12.8
- @claudexor/util@3.12.8
- @claudexor/workspace@3.12.8

## 3.12.7

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.7
  - @claudexor/delivery@3.12.7
  - @claudexor/event-log@3.12.7
  - @claudexor/workspace@3.12.7
  - @claudexor/secrets@3.12.7
  - @claudexor/util@3.12.7

## 3.12.6

### Patch Changes

- @claudexor/delivery@3.12.6
- @claudexor/event-log@3.12.6
- @claudexor/schema@3.12.6
- @claudexor/secrets@3.12.6
- @claudexor/util@3.12.6
- @claudexor/workspace@3.12.6

## 3.12.5

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.5
  - @claudexor/delivery@3.12.5
  - @claudexor/event-log@3.12.5
  - @claudexor/workspace@3.12.5
  - @claudexor/secrets@3.12.5
  - @claudexor/util@3.12.5

## 3.12.4

### Patch Changes

- @claudexor/delivery@3.12.4
- @claudexor/event-log@3.12.4
- @claudexor/schema@3.12.4
- @claudexor/secrets@3.12.4
- @claudexor/util@3.12.4
- @claudexor/workspace@3.12.4

## 3.12.3

### Patch Changes

- @claudexor/delivery@3.12.3
- @claudexor/event-log@3.12.3
- @claudexor/schema@3.12.3
- @claudexor/secrets@3.12.3
- @claudexor/util@3.12.3
- @claudexor/workspace@3.12.3

## 3.12.2

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.2
  - @claudexor/delivery@3.12.2
  - @claudexor/event-log@3.12.2
  - @claudexor/workspace@3.12.2
  - @claudexor/secrets@3.12.2
  - @claudexor/util@3.12.2

## 3.12.1

### Patch Changes

- Reading ONE run no longer serializes every retained run. The daemon's retained-command list RPC takes an optional query addressing a single subject (one run id, or one parent's direct Delegate children) and selects before it redacts, so `GET /v2/runs/:id` stops recursively projecting the prompts of unrelated runs; the unqualified read and the global `GET /v2/runs` page are unchanged, and an engine older than the query answers in full so callers keep applying their own selection.
- Updated dependencies
  - @claudexor/schema@3.12.1
  - @claudexor/delivery@3.12.1
  - @claudexor/event-log@3.12.1
  - @claudexor/workspace@3.12.1
  - @claudexor/secrets@3.12.1
  - @claudexor/util@3.12.1

## 3.12.0

### Patch Changes

- Updated dependencies [217d53f]
  - @claudexor/schema@3.12.0
  - @claudexor/delivery@3.12.0
  - @claudexor/event-log@3.12.0
  - @claudexor/workspace@3.12.0
  - @claudexor/secrets@3.12.0
  - @claudexor/util@3.12.0

## 3.11.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.11.0
  - @claudexor/delivery@3.11.0
  - @claudexor/event-log@3.11.0
  - @claudexor/workspace@3.11.0
  - @claudexor/secrets@3.11.0
  - @claudexor/util@3.11.0

## 3.10.5

### Patch Changes

- @claudexor/delivery@3.10.5
- @claudexor/event-log@3.10.5
- @claudexor/schema@3.10.5
- @claudexor/secrets@3.10.5
- @claudexor/util@3.10.5

## 3.10.4

### Patch Changes

- Codex model operations carry the caller's live `x-codex-turn-state` transport continuation on the existing route-bound opaque envelope (opt-in per request, first successful header captured before the body, replayed unchanged on the matching route, empty on a changed route). Attempt telemetry, run telemetry and run summaries gain an additive normalized `input_token_usage` / `inputTokenUsage` object (complete input total, cache reads, cache writes; null stays unknown) folded strictly across contributions; legacy token fields keep their harness-specific meanings.
- Updated dependencies
  - @claudexor/schema@3.10.4
  - @claudexor/delivery@3.10.4
  - @claudexor/event-log@3.10.4
  - @claudexor/secrets@3.10.4
  - @claudexor/util@3.10.4

## 3.10.3

### Patch Changes

- @claudexor/delivery@3.10.3
- @claudexor/event-log@3.10.3
- @claudexor/schema@3.10.3
- @claudexor/secrets@3.10.3
- @claudexor/util@3.10.3

## 3.10.2

### Patch Changes

- Preserve useful contradictory Council drafts as explicitly unverified merger inputs and move journal maintenance after admission, including Windows pending-tail recovery and native coverage.
- Updated dependencies
  - @claudexor/schema@3.10.2
  - @claudexor/delivery@3.10.2
  - @claudexor/event-log@3.10.2
  - @claudexor/secrets@3.10.2
  - @claudexor/util@3.10.2

## 3.10.1

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.1
  - @claudexor/delivery@3.10.1
  - @claudexor/event-log@3.10.1
  - @claudexor/secrets@3.10.1
  - @claudexor/util@3.10.1

## 3.10.0

### Minor Changes

- Add caller-owned Codex model operations through managed accounts shared with Agents, with exact model payloads, durable single-generation identity, result acknowledgement and typed outcome/cost evidence. Keep system prompts, conversation history and tool execution with the caller. Preserve unconfirmed setup termination during runtime replacement; a pre-permit failure without recorded process evidence remains unreconcilable and is disclosed rather than introducing a new journal format. Simplify contributor release review while retaining signed runtime manifests and exact candidate promotion.

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.0
  - @claudexor/delivery@3.10.0
  - @claudexor/event-log@3.10.0
  - @claudexor/secrets@3.10.0
  - @claudexor/util@3.10.0

## 3.9.8

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.9.8
  - @claudexor/delivery@3.9.8
  - @claudexor/event-log@3.9.8
  - @claudexor/secrets@3.9.8
  - @claudexor/util@3.9.8

## 3.9.7

### Patch Changes

- @claudexor/delivery@3.9.7
- @claudexor/event-log@3.9.7
- @claudexor/schema@3.9.7
- @claudexor/secrets@3.9.7
- @claudexor/util@3.9.7

## 3.9.6

### Patch Changes

- @claudexor/delivery@3.9.6
- @claudexor/event-log@3.9.6
- @claudexor/schema@3.9.6
- @claudexor/secrets@3.9.6
- @claudexor/util@3.9.6

## 3.9.5

### Patch Changes

- @claudexor/delivery@3.9.5
- @claudexor/event-log@3.9.5
- @claudexor/schema@3.9.5
- @claudexor/secrets@3.9.5
- @claudexor/util@3.9.5

## 3.9.4

### Patch Changes

- @claudexor/delivery@3.9.4
- @claudexor/event-log@3.9.4
- @claudexor/schema@3.9.4
- @claudexor/secrets@3.9.4
- @claudexor/util@3.9.4

## 3.9.3

### Patch Changes

- Preserve typed text-fragment metadata in delegated run timelines so hosts can join streamed words and whitespace without inserting event separators. Keep complete messages, tool events, final answers, and omission disclosures distinct.

  Allow release review by any two distinct approved model families on any harness, recording the actual model and harness while retaining exact-candidate evidence, independent reports, and signed attestation checks.

- Updated dependencies
  - @claudexor/schema@3.9.3
  - @claudexor/delivery@3.9.3
  - @claudexor/event-log@3.9.3
  - @claudexor/secrets@3.9.3
  - @claudexor/util@3.9.3

## 3.9.2

### Patch Changes

- @claudexor/delivery@3.9.2
- @claudexor/event-log@3.9.2
- @claudexor/schema@3.9.2
- @claudexor/secrets@3.9.2
- @claudexor/util@3.9.2

## 3.9.1

### Patch Changes

- @claudexor/delivery@3.9.1
- @claudexor/event-log@3.9.1
- @claudexor/schema@3.9.1
- @claudexor/secrets@3.9.1
- @claudexor/util@3.9.1

## 3.9.0

### Patch Changes

- Updated dependencies [d9cccac]
- Updated dependencies [69500f8]
- Updated dependencies [e39c57b]
- Updated dependencies [fd623ff]
- Updated dependencies [278e436]
  - @claudexor/schema@3.9.0
  - @claudexor/delivery@3.9.0
  - @claudexor/event-log@3.9.0
  - @claudexor/secrets@3.9.0
  - @claudexor/util@3.9.0

## 3.8.4

### Patch Changes

- @claudexor/delivery@3.8.4
- @claudexor/event-log@3.8.4
- @claudexor/schema@3.8.4
- @claudexor/secrets@3.8.4
- @claudexor/util@3.8.4

## 3.8.3

### Patch Changes

- @claudexor/delivery@3.8.3
- @claudexor/event-log@3.8.3
- @claudexor/schema@3.8.3
- @claudexor/secrets@3.8.3
- @claudexor/util@3.8.3

## 3.8.2

### Patch Changes

- @claudexor/delivery@3.8.2
- @claudexor/event-log@3.8.2
- @claudexor/schema@3.8.2
- @claudexor/secrets@3.8.2
- @claudexor/util@3.8.2

## 3.8.1

### Patch Changes

- 2794ec7: Remove the engine-owned outer Seatbelt wrapper and restore each harness's
  native access policy. Delegated mutating runs now keep stable project identity
  separate from their disposable execution workspace, active requests use
  `readonly`, `workspace_write`, or explicitly trusted `full`, and historical
  outer-confinement artifacts remain readable without enabling new retired-mode
  runs.
- Updated dependencies [ce6dba1]
- Updated dependencies [2794ec7]
  - @claudexor/schema@3.8.1
  - @claudexor/util@3.8.1
  - @claudexor/delivery@3.8.1
  - @claudexor/event-log@3.8.1
  - @claudexor/secrets@3.8.1

## 3.8.0

### Patch Changes

- Updated dependencies [6054b7d]
  - @claudexor/schema@3.8.0
  - @claudexor/delivery@3.8.0
  - @claudexor/event-log@3.8.0
  - @claudexor/secrets@3.8.0
  - @claudexor/util@3.8.0

## 3.7.0

### Patch Changes

- @claudexor/delivery@3.7.0
- @claudexor/event-log@3.7.0
- @claudexor/schema@3.7.0
- @claudexor/secrets@3.7.0
- @claudexor/util@3.7.0

## 3.6.0

### Minor Changes

- 895967f: Unified account model (INV-135 rewrite, owner-approved). Every account is a
  named registry row — the separate "default"/"CLI login" account type is gone.
  A detected legacy claude/codex default-store login auto-registers at daemon
  start as the ordinary `<harness>-default` row through a crash-recoverable
  migration (typed per-harness run refusal while incomplete; rollback command
  as the supported downgrade path). Unpinned runs route through a quota-aware
  pool of enabled+ready rows with sticky, disclosed thread bindings; explicit
  pins are strict (typed `subscription_window_exhausted` refusal, no silent
  rotation); pool exhaustion is a typed `credential_pool_exhausted` terminal
  carrying the pool's earliest known reset, and the paid API-key route serves
  it only under the explicit `api_key` preference — never silently under
  `auto` (owner Q3=A). New wire: additive `accountPools` pool
  authority plus `GET /v2/account-pools` (the feature marker) and
  `POST /v2/accounts-migration/rollback`; `harnessAccounts` stays on the wire
  as `[]` for legacy strict clients. Cursor host-Keychain logins are retired:
  every cursor account lives in an isolated vendor file-store row, and
  `auth login` becomes bootstrap sugar into the `<harness>-default` row.
  Deleting a row is provable (typed retryable error on partial cleanup) and
  retires migrated legacy aliases in the same operation.

### Patch Changes

- Updated dependencies [895967f]
  - @claudexor/schema@3.6.0
  - @claudexor/delivery@3.6.0
  - @claudexor/event-log@3.6.0
  - @claudexor/secrets@3.6.0
  - @claudexor/util@3.6.0

## 3.5.0

### Patch Changes

- Updated dependencies [2316ef8]
  - @claudexor/util@3.5.0
  - @claudexor/delivery@3.5.0
  - @claudexor/event-log@3.5.0
  - @claudexor/schema@3.5.0
  - @claudexor/secrets@3.5.0

## 3.4.2

### Patch Changes

- @claudexor/delivery@3.4.2
- @claudexor/event-log@3.4.2
- @claudexor/schema@3.4.2
- @claudexor/secrets@3.4.2
- @claudexor/util@3.4.2

## 3.4.1

### Patch Changes

- @claudexor/delivery@3.4.1
- @claudexor/event-log@3.4.1
- @claudexor/schema@3.4.1
- @claudexor/secrets@3.4.1
- @claudexor/util@3.4.1

## 3.4.0

### Patch Changes

- @claudexor/delivery@3.4.0
- @claudexor/event-log@3.4.0
- @claudexor/schema@3.4.0
- @claudexor/secrets@3.4.0
- @claudexor/util@3.4.0

## 3.3.16

### Patch Changes

- @claudexor/delivery@3.3.16
- @claudexor/event-log@3.3.16
- @claudexor/schema@3.3.16
- @claudexor/secrets@3.3.16
- @claudexor/util@3.3.16

## 3.3.15

### Patch Changes

- @claudexor/delivery@3.3.15
- @claudexor/event-log@3.3.15
- @claudexor/schema@3.3.15
- @claudexor/secrets@3.3.15
- @claudexor/util@3.3.15

## 3.3.14

### Patch Changes

- @claudexor/delivery@3.3.14
- @claudexor/event-log@3.3.14
- @claudexor/schema@3.3.14
- @claudexor/secrets@3.3.14
- @claudexor/util@3.3.14

## 3.3.13

### Patch Changes

- @claudexor/delivery@3.3.13
- @claudexor/event-log@3.3.13
- @claudexor/schema@3.3.13
- @claudexor/secrets@3.3.13
- @claudexor/util@3.3.13

## 3.3.12

### Patch Changes

- @claudexor/delivery@3.3.12
- @claudexor/event-log@3.3.12
- @claudexor/schema@3.3.12
- @claudexor/secrets@3.3.12
- @claudexor/util@3.3.12

## 3.3.0

### Patch Changes

- @claudexor/delivery@3.3.0
- @claudexor/event-log@3.3.0
- @claudexor/schema@3.3.0
- @claudexor/secrets@3.3.0
- @claudexor/util@3.3.0

## 3.2.1

### Patch Changes

- @claudexor/delivery@3.2.1
- @claudexor/event-log@3.2.1
- @claudexor/schema@3.2.1
- @claudexor/secrets@3.2.1
- @claudexor/util@3.2.1

## 3.2.0

### Patch Changes

- Preserve typed run applicability, Git capability, safe durable refusal context and exact retry remedies, and one canonical terminal presentation across control projections.
- Preserve the deciding credential profile when projecting telemetry auth-route receipts.
- Keep upload, project, and retention request, service, and response failures distinct; malformed service responses now fail closed against their public schemas.
- Fence stale runless-turn replays across ordinary turns, Exact Retry, and
  decision reruns; preserve Exact Retry plan provenance and replay recorded
  risk decisions before a later turn's idle gate.
- @claudexor/delivery@3.2.0
- @claudexor/event-log@3.2.0
- @claudexor/schema@3.2.0
- @claudexor/secrets@3.2.0
- @claudexor/util@3.2.0

## 3.1.2

### Patch Changes

- Restore Delegate in packaged installs through the exact daemon self-entry; enforce required MCP startup, bounded shared parent/child budget and cancellation authority, typed lineage and degradation receipts, and durable CLI/macOS projections across reload and reconnect.
- Updated dependencies
  - @claudexor/event-log@3.1.2
  - @claudexor/schema@3.1.2
  - @claudexor/delivery@3.1.2
  - @claudexor/secrets@3.1.2
  - @claudexor/util@3.1.2

## 3.1.1

### Patch Changes

- Exact retry on a pre-start terminal run answers with its typed refusal (a 403,
  not a 202 handle), and the CLI retry and run-again paths read the refusal's
  actual problem message instead of an `error` field the daemon never serves.
- Updated dependencies
  - @claudexor/schema@3.1.1
  - @claudexor/delivery@3.1.1
  - @claudexor/event-log@3.1.1
  - @claudexor/secrets@3.1.1
  - @claudexor/util@3.1.1

## 3.1.0

### Minor Changes

- c3b7ece: Support declared JSON Schema draft-07 and draft 2020-12 output contracts, publish the supported dialect catalog, and record the selected dialect plus stable schema hash in structured-output receipts. Local JSON Pointer references are inlined only for native provider transport while the original schema remains the validation authority.

### Patch Changes

- Updated dependencies [c3b7ece]
  - @claudexor/schema@3.1.0
  - @claudexor/delivery@3.1.0
  - @claudexor/event-log@3.1.0
  - @claudexor/secrets@3.1.0
  - @claudexor/util@3.1.0

## 3.0.3

### Patch Changes

- @claudexor/delivery@3.0.3
- @claudexor/event-log@3.0.3
- @claudexor/schema@3.0.3
- @claudexor/secrets@3.0.3
- @claudexor/util@3.0.3

## 3.0.0

### Patch Changes

- @claudexor/delivery@3.0.0
- @claudexor/event-log@3.0.0
- @claudexor/schema@3.0.0
- @claudexor/secrets@3.0.0
- @claudexor/util@3.0.0

## 2.1.3

### Patch Changes

- @claudexor/delivery@2.1.3
- @claudexor/event-log@2.1.3
- @claudexor/schema@2.1.3
- @claudexor/secrets@2.1.3
- @claudexor/util@2.1.3

## 2.1.2

### Patch Changes

- @claudexor/delivery@2.1.2
- @claudexor/event-log@2.1.2
- @claudexor/schema@2.1.2
- @claudexor/secrets@2.1.2
- @claudexor/util@2.1.2

## 2.1.1

### Patch Changes

- @claudexor/delivery@2.1.1
- @claudexor/event-log@2.1.1
- @claudexor/schema@2.1.1
- @claudexor/secrets@2.1.1
- @claudexor/util@2.1.1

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
- Updated dependencies
- Updated dependencies [0fc050b]
  - @claudexor/schema@2.1.0
  - @claudexor/secrets@2.1.0
  - @claudexor/delivery@2.1.0
  - @claudexor/event-log@2.1.0
  - @claudexor/util@2.1.0

## 2.0.2

### Patch Changes

- @claudexor/delivery@2.0.2
- @claudexor/event-log@2.0.2
- @claudexor/schema@2.0.2
- @claudexor/secrets@2.0.2
- @claudexor/util@2.0.2

## 2.0.1

### Patch Changes

- @claudexor/delivery@2.0.1
- @claudexor/event-log@2.0.1
- @claudexor/schema@2.0.1
- @claudexor/secrets@2.0.1
- @claudexor/util@2.0.1

## 2.0.0

### Patch Changes

- @claudexor/delivery@2.0.0
- @claudexor/event-log@2.0.0
- @claudexor/schema@2.0.0
- @claudexor/secrets@2.0.0
- @claudexor/util@2.0.0

## 0.15.0

See the root CHANGELOG.md v0.15.0 entry (stabilization program release: concept freeze, model governance, run honesty, routing/output reality, per-commit review gate, MCP/ACP surface upgrade + integration suite).

## 0.14.1

### Patch Changes

- Stabilize the checkpoint release with explicit reviewer-panel hardening, mandatory
  review evidence preflight, scoped Cursor reviewer readiness, frozen SpecPack gate
  merging, protected-path approvals, and thin control/macOS projection parity.
- Updated dependencies
  - @claudexor/schema@0.14.1
  - @claudexor/delivery@0.14.1
  - @claudexor/event-log@0.14.1
  - @claudexor/util@0.14.1

## 0.14.0

### Patch Changes

- @claudexor/delivery@0.14.0
- @claudexor/event-log@0.14.0
- @claudexor/schema@0.14.0
- @claudexor/util@0.14.0

## 0.13.3

### Patch Changes

- @claudexor/delivery@0.13.3
- @claudexor/event-log@0.13.3
- @claudexor/schema@0.13.3
- @claudexor/util@0.13.3

## 0.12.1

### Patch Changes

- @claudexor/delivery@0.12.1
- @claudexor/event-log@0.12.1
- @claudexor/schema@0.12.1
- @claudexor/util@0.12.1
