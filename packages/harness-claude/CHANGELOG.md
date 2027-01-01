# @claudexor/harness-claude

## 6.13.0

### Minor Changes

- 0c8fbc5: Allow new Claude Code text requests to use Extra usage after every eligible subscription for that model runs out, including reserves. A pin keeps its account and still checks the pool. Permission starts off. Use `claudexor account-credits` or the account's Resources on macOS to grant or revoke it for a verified payer. Other clients need their own grant and must approve each request.

  On Team, remaining monthly member allowance permits an attempt when the shared balance is hidden. Anthropic can still refuse. Revocation leaves running sessions and provider billing settings unchanged. A run budget cannot cap provider credits, and a missing charge stays unknown.

  Claude's Opus and Sonnet weekly limits now inform routing even with Extra usage off. When the picker resolves a default or alias, Claudexor checks limits for the selected model.

  `claudexor profiles login claude <profile-id>` keeps the interactive login in your terminal. The daemon now tracks the sign-in so it can discard stale account information. To remove a managed Claude login or roll back its migration, Claudexor must be able to read the credit grant file and retire any grants first.

### Patch Changes

- 2010be7: Claude Code model calls now distinguish a connection failure from a missing API response when the CLI reports either without an HTTP status. The result keeps any reported usage and marks the failure as `transport_unknown`. Claudexor does not retry the call.
- Updated dependencies [0c8fbc5]
- Updated dependencies [5037739]
- Updated dependencies [25ce410]
  - @claudexor/core@6.13.0
  - @claudexor/schema@6.13.0
  - @claudexor/secrets@6.13.0
  - @claudexor/util@6.13.0

## 6.12.1

### Patch Changes

- 1a86dae: Claude Code deletes a conversation that nobody continued for 30 days. A thread on a Claude login that came back to one could refuse every later message, or move to another account of the pool (#908). When Claude Code refuses the saved conversation before anything is sent and the account's store no longer holds it, Ask and Agent now go on at once in a new session on the same account with the recorded conversation. Single-try runs and a Plan with one planner leave the message unsent and clear the stale reference for the next turn; in a pool the next planner gets the Plan, now after a missing Codex chat as well. When it is not certain that the conversation is gone, because the account still stores it twice or its store is out of reach at that moment, nothing changes: the turn fails, or another account, planner or the fallback model of an Ask answers it, as before.
- d879e42: When the daemon's event loop is delayed, its log now shows how much CPU time the main thread used and which measured SQLite, file and process calls took the most time. Command cleanup is broken down by phase. The new labels contain no file paths, command arguments or SQL text.
- Updated dependencies [d20be77]
- Updated dependencies [d879e42]
- Updated dependencies [8e6c610]
- Updated dependencies [30cd893]
- Updated dependencies [fbfa755]
  - @claudexor/util@6.12.1
  - @claudexor/core@6.12.1
  - @claudexor/schema@6.12.1
  - @claudexor/secrets@6.12.1

## 6.12.0

### Minor Changes

- 12d51e6: Detect and withhold hidden Claude Code CLI `refusal_retry` recoveries on raw model calls (returning a settled, non-retryable `content_refusal` without penalizing accounts or leaking synthetic `StructuredOutput`), emit typed `provider_refused` (`source: "claude_stdout"`) on delegated Claude Code terminal content refusals, negotiate `X-Claudexor-Failure-Codes: 4` (including macOS `ClaudexorKit`) with v1–v3 backward-compatible projection, and veto reviewer retries and solo fallback resends on `provider_refused`. Delegated Claude Code runs now set `CLAUDE_CODE_NO_MODEL_FALLBACK=1` to prevent a silent switch inside the CLI.
- 4b8a2b9: A caller of the opt-in Claude Code model source can now keep its instructions cached in two parts. The new optional `options.cacheSystemMessages` says how many of the leading system and developer messages change least. The system prompt is cut after them and each part gets a cache breakpoint of its own, so a change in the later ones, or a new history, no longer costs the earlier ones. The model reads the same text with blank lines at the cut, and a request without the option is sent as before.

  Send it only if the model's `supportedOptions` lists it: that needs Claude Code 2.1.355 or later, and older engines and Codex refuse the field. Decide on it when a conversation starts: a step that adds or drops it writes the whole prompt again once. On a direct connection to Anthropic, Claude Code would mark the first part with `scope: "global"`; Claudexor turns that off for such a step with the CLI's documented `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`, so both parts are ordinary cache entries. An administrator's managed policy outranks Claudexor: where one turns this variable off, for example with `0` or an empty string, the scope comes back, so do not send the option there. This was checked with the stock CLI against a loopback provider; real cache hits and one-hour writes on a subscription have not been measured.

  Beside a `CLAUDE_CODE_EXTRA_BODY` that sets `cache_control` itself, a step is now sent without the breakpoint of `cachePrefixMessages` or the cut of `cacheSystemMessages`, because the provider would refuse a fifth breakpoint; `promptCacheTtl` still applies. On Windows, native cache controls such as `DISABLE_PROMPT_CACHING` count in any spelling of their names. If Claude Code is replaced while its version is checked for a cache option, the step stops before anything is sent.

  A Claude Code model operation that ends in an API error now has the outcome `unknown` when its result counts any tokens, or when Claude Code announced a compaction of its own, and nothing stronger shows that a reply began. It could be reported as `failed` with no generation started, and so retryable, after a reply that broke off while the model was thinking or after a summary request for that compaction. With a reply already seen the outcome stays `incomplete`. A content refusal is no such error: it stays `failed` and is not retried.

- cef6452: Carry native media on the selected route. Caller-owned Codex model operations preserve the order of audio, text and images in user messages and tool results. Use WAV, MP3, M4A, WebM audio or Ogg. A recording or image the Codex source cannot take, such as a 24-bit WAV, is refused before anything is sent as `unsupported_input`; its context names the message and part, a `reason` and `modelInput`, so a caller can ask again without it. The opt-in Claude Code model source carries inline PDFs on CLI 2.1.353 and later, and refuses a PDF or image it cannot take in the same form; a damaged image or one in a message role that takes none was `invalid_request` before. Discover inline input classes with `includeInputClasses=true` on the model sources account view. A caller can require fresh catalog proof before generation using `inputRequirements`; the Claude picker cannot supply it. The provider still decides whether it can serve the input.

  Codex app-server supports native audio from 0.145.0 on models that declare it and requests original image detail from 0.155.0. With audio, Auto authentication never switches the run's own sends to API-key billing, including its long-thread summary and Deep Scan synthesis; built-in review is a separate request without the recording and follows `paid_fallback` and the paid budget. A run on the ready ChatGPT login is admitted at a $0 paid budget whatever paid for the previous one. Claude Code 2.1.353 and later receives PDFs inline alongside images. Antigravity print 1.6.1 and later offers verified PNG, PDF and MP4 copies through the model's file tools and reports observed reads. The official OpenAI Chat Completions endpoint takes inline WAV, MP3 and PDF separately from OpenRouter's video, audio and PDF support.

  The CLI preserves the order of `--attach`, `--image` and `--attach-resource`. A single existing file takes precedence over a comma-separated list. Use `.weba` for WebM audio. The Mac app adds the official OpenAI route to the manual choices. ACP carries audio and embedded resources through daemon-owned uploads. Thread readers can request attachment labels on reopen. The CLI, the Mac app, ACP editors (live and when a session is reopened) and MCP run results warn when Antigravity was offered a file without observed read output; `--json` and run detail carry the count as `agyUnconfirmedAttachmentReadCount`. A live ACP turn shows that warning once, also when its event stream breaks or ends late. The warning can be absent from `inspect` and standalone Mac run detail. To check aggregate input limits, use `claudexor capabilities --json`; MCP and `doctor` can omit them. A prompt that points a program to the thread's earlier turns says that their files are not attached again.

  Clients can request aggregate limits with `X-Claudexor-Attachment-Input-Limits: 1`. The handshake advertises `X-Claudexor-Failure-Codes: 4`, which includes the native input refusals and delivery details available with `3`. An uncertain delivery stops automatic replay, including a Plan's next harness, and keeps the vendor's own not-retryable refusal beside it. A Claude PDF turn refused before any model output, for example on a spent usage limit, still moves to the next account. It stays when the model had begun, by thinking alone too, when the CLI had begun to compact the conversation, when input tokens were counted beside the refusal, or when the CLI's output was cut short or partly unreadable. A PDF turn that finished without final text counts as delivered. The system prompt of the opt-in Claude model source stays the same when PDFs come and go.

### Patch Changes

- 4acf867: Keep the answer when you return to a session that started a turn another session finished.

  For example, if a fallback model answers on a different account, the first account now receives that exchange when you switch back. This also covers handoffs between harnesses, repairs, Council drafts and best-of candidates. Only the session that delivered the selected result advances its checkpoint after a successful run. An Agent turn that delivers only file changes counts.

  Cancelled, interrupted and failed runs never advance the checkpoint. If the CLI opens a different session before work starts, for example in Plan, Claudexor can retire the rejected session and its checkpoint. The next fresh session receives the prior conversation in a packet.

  When an older checkpoint credits the wrong session, Claudexor includes that turn again if the saved run identifies the conflict. Missing evidence and gaps before the checkpoint can still leave older answers out.

  A new session refused before work starts no longer replaces the thread's session. Parallel candidates on one harness use separate sessions. If Claudexor cannot link a run to the thread, it stops before asking a model for an answer.

  For TypeScript callers, `onSessionObserved` now gets the session directory as argument five instead of the previous account. `onLaneLeft` was removed. Use `onSessionAnswered` to record completion. Both `RunInput` callbacks should return `void` or `boolean`. Returning `false` declines the write. If you collect session IDs in an array, use a block body such as `(_, id) => { ids.push(id) }` to avoid returning the array length.

- 4edfe5c: Keep replies to clarifying questions when another session continues the conversation.

  Previously only the session that asked knew what you answered. A new session now gets the question and your reply when you change accounts or harnesses, continue a stopped run, or let another attempt take over. A resumed session also gets replies it may have missed. Permission decisions stay with the original action.

  The CLI and Mac history show when Claudexor accepted an answer and warn if it discarded the reply. The answer endpoint's `delivered` confirms acceptance by Claudexor. A separate native receipt confirms delivery to the agent. The handover distinguishes an explicit decline or Stop from an unknown reply, and names other attempts that asked questions even when the winning attempt asked none. Long exchanges point to the full run log. Earlier versions saved only answer counts.

  A `native_resume` with `packetTurns: 0` can include missed replies without adding a turn. A question already included in a replacement attempt's prompt may appear again on its next resume.

  For API clients, `interaction.requested` marks ordinary questions with `clarification`. Their `interaction.answered` and `interaction.answer_discarded` events include `answers` in the run log. A failed journal write can produce a discard with reason `journal_failed`. An explicit empty answer set or Stop closes the question with `interaction.withdrawn` and reason `declined` or `run_cancelled` respectively.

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
- Updated dependencies [2054366]
- Updated dependencies [11c2346]
- Updated dependencies [b6f2de3]
  - @claudexor/schema@6.12.0
  - @claudexor/util@6.12.0
  - @claudexor/core@6.12.0
  - @claudexor/secrets@6.12.0

## 6.11.0

### Minor Changes

- A caller of the opt-in Claude Code model source can now let the provider reuse its conversation history. Until now only the system prompt could be read from the prompt cache and every step wrote the whole history again, because Claude Code marks the end of the request behind a section of its own and never the history. The new optional `options.cachePrefixMessages` says how many leading messages the caller will repeat unchanged, and one cache breakpoint goes where they end; what the model reads does not change. The new optional `options.promptCacheTtl` (`5m` or `1h`) sets one lifetime for every cache entry of the step, and `appliedOptions.promptCacheTtl` returns the lifetime the usage reported. Cache variables set in the daemon's environment, such as `FORCE_PROMPT_CACHING_5M` and `DISABLE_PROMPT_CACHING`, still apply. The breakpoint needs Claude Code 2.1.355 or later; with an older one the step is served without it. Requests without these options are sent as before. Check the model's `supportedOptions` before sending them: Codex refuses both.

### Patch Changes

- f4e7031: Stop retrying a Claude account whose login was refused, and stop blaming a login that was not the cause.

  When Claude ends with HTTP 401, even after an overload in the same attempt, Agent and Ask no longer retry on that account. A pinned run ends asking you to sign in again, and an unpinned one moves to the next eligible account only if no work has started. Work that has started stops there instead of resuming on the refused login, and neither the fallback model nor another Agent repair round sends the task again. A reviewer whose login is refused ends without a retry and counts as insufficient evidence; it never changes accounts.

  For a refusal recorded by the running daemon, Accounts shows that a new sign-in is needed. While the daemon retains that refusal, new runs skip the account and a pinned run stops before starting. Signing in again, a newer authenticated usage read or expiry after at most six hours clears the refusal. A standalone `claudexor review` does not update the daemon’s account state.

  A 401 that Claude was only retrying, before it went on working or ended for another reason such as HTTP 500, keeps the usual retries, continues started work on the same account and does not hold that account. A failure on the next account no longer advises signing in to the previous one. An Agent that had changed files before the refusal now advises signing in, and an organization's denial after a rate limit no longer reads as a spent quota window. Agent and Ask retries again honor the vendor's delay up to the configured maximum, even when the process then exits with an error.

- Three repairs to the opt-in Claude Code model source.

  A conversation that Claude Code itself refuses as too long (`blocking_limit`) now returns `context_overflow`, as the provider's own refusal does, so a caller knows to shorten it. Before, it came back as an unknown outcome. The result says that nothing was generated only when Claude Code's own account of the launch counts no use at all.

  A step no longer checks the sign-in of every connected Claude account before it starts. Auto ranks accounts by what is already known and stops at the first one that is signed in and lists the model, and a signed-out account is still never launched. Send a name that the account's model list shows: for one it does not show, such as `opus` where Claude Code lists `opus[1m]`, every account is still checked and read on each step, because another one may list exactly that name. An account that is signed out, or whose sign-in check gives no answer, is then asked once in that search rather than again after every other account.

  Clients can now learn the context window and output limit that Claude Code states for the model that answered. Create the operation with `includeModelLimits=true` to receive `modelLimits` in its result, and add the same flag to a catalog read to see the numbers the account's last result stated, marked with `limitsObservation`, until its sign-in or the Claude program changes or the daemon restarts. Before the first answer they stay unknown. A result can also carry `modelLimits.firstInputTokens`: the input the provider counted for the first response, cache included, so a client can check its own size estimate even when Claude Code corrected a reply inside the same launch and its usage total grew. It is left out whenever the launch does not prove it. Without the flag results and catalogs keep their earlier shape.

- Updated dependencies [e9b86b2]
- Updated dependencies
- Updated dependencies
- Updated dependencies [7e983eb]
  - @claudexor/schema@6.11.0
  - @claudexor/core@6.11.0
  - @claudexor/secrets@6.11.0
  - @claudexor/util@6.11.0

## 6.10.0

### Patch Changes

- Updated dependencies [d014b6c]
  - @claudexor/util@6.10.0
  - @claudexor/core@6.10.0
  - @claudexor/schema@6.10.0
  - @claudexor/secrets@6.10.0

## 6.9.0

### Minor Changes

- Add an opt-in Claude Code source for local applications that manage their own conversation and tools. Check Anthropic's terms for your use before setting `CLAUDEXOR_CLAUDE_MODEL_SOURCE=on` on your private daemon. All authenticated clients of that daemon can then use the source. It requires your own managed claude.ai sign-in.

  A model step launches the user's own Claude Code once. That CLI may retry, resume or correct an answer inside the launch, and doing so can use extra quota. Usage is the CLI's total for the launch, and Claudexor reports the repeats the CLI discloses. A text reply that was cut and resumed returns `incomplete` without a message, and structured replies come only from the CLI's native structured-output carrier. Inline images are supported; PDFs, other files and remote URLs are refused. Plan for resending the whole history at every step. Subscription usage and cache hits have not been measured.

  The source's catalog is a physical read of the CLI's model picker with its observed time, quota refusals carry the window's reset and model scope, and `captureFailureEvidence` returns the launch's output. Route and schema descriptions now name the Claude Code launch as the one exception to a single provider generation.

### Patch Changes

- 905cdd8: Keep Claude session transfers reversible and recover interrupted moves without overwriting either account's work. When enabled, an engine-selected subscription move uses the native CLI's advertised account-switch consent and records the actual launch.

  Keep the original holder and its reset time if the target cannot continue. Move to another ready account only after a definite quota refusal before work and verified restoration. A finished target answer stays delivered if custody still needs recovery.

- Updated dependencies [3dcc31c]
- Updated dependencies
- Updated dependencies [905cdd8]
- Updated dependencies [4b540c4]
  - @claudexor/core@6.9.0
  - @claudexor/schema@6.9.0
  - @claudexor/secrets@6.9.0
  - @claudexor/util@6.9.0

## 6.8.0

### Patch Changes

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
  - @claudexor/schema@6.8.0
  - @claudexor/core@6.8.0
  - @claudexor/secrets@6.8.0
  - @claudexor/util@6.8.0

## 6.7.0

### Patch Changes

- @claudexor/core@6.7.0
- @claudexor/schema@6.7.0
- @claudexor/secrets@6.7.0
- @claudexor/util@6.7.0

## 6.6.5

### Patch Changes

- Updated dependencies [230baf4]
- Updated dependencies [d85defd]
  - @claudexor/schema@6.6.5
  - @claudexor/core@6.6.5
  - @claudexor/secrets@6.6.5
  - @claudexor/util@6.6.5

## 6.6.4

### Patch Changes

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
  - @claudexor/core@6.6.4
  - @claudexor/schema@6.6.4
  - @claudexor/secrets@6.6.4
  - @claudexor/util@6.6.4

## 6.6.3

### Patch Changes

- @claudexor/core@6.6.3
- @claudexor/schema@6.6.3
- @claudexor/secrets@6.6.3
- @claudexor/util@6.6.3

## 6.6.2

### Patch Changes

- @claudexor/core@6.6.2
- @claudexor/schema@6.6.2
- @claudexor/secrets@6.6.2
- @claudexor/util@6.6.2

## 6.6.1

### Patch Changes

- @claudexor/core@6.6.1
- @claudexor/schema@6.6.1
- @claudexor/secrets@6.6.1
- @claudexor/util@6.6.1

## 6.6.0

### Patch Changes

- Updated dependencies [4f4a28c]
- Updated dependencies [e72f2fe]
  - @claudexor/schema@6.6.0
  - @claudexor/core@6.6.0
  - @claudexor/secrets@6.6.0
  - @claudexor/util@6.6.0

## 6.5.0

### Patch Changes

- Updated dependencies [69e2a62]
  - @claudexor/core@6.5.0
  - @claudexor/schema@6.5.0
  - @claudexor/secrets@6.5.0
  - @claudexor/util@6.5.0

## 6.4.2

### Patch Changes

- @claudexor/core@6.4.2
- @claudexor/schema@6.4.2
- @claudexor/secrets@6.4.2
- @claudexor/util@6.4.2

## 6.4.1

### Patch Changes

- @claudexor/core@6.4.1
- @claudexor/schema@6.4.1
- @claudexor/secrets@6.4.1
- @claudexor/util@6.4.1

## 6.4.0

### Patch Changes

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
- Updated dependencies [f536929]
- Updated dependencies [7a45ec2]
- Updated dependencies [5dc3b73]
  - @claudexor/schema@6.4.0
  - @claudexor/core@6.4.0
  - @claudexor/secrets@6.4.0
  - @claudexor/util@6.4.0

## 6.3.0

### Patch Changes

- Updated dependencies [c475738]
- Updated dependencies [095300e]
- Updated dependencies [cdcd850]
  - @claudexor/core@6.3.0
  - @claudexor/schema@6.3.0
  - @claudexor/util@6.3.0
  - @claudexor/secrets@6.3.0

## 6.2.0

### Patch Changes

- 42d1eb7: A Claude account the vendor holds for verification is no longer treated as a transport failure. The failed stdout result's exact `verification_required` code (HTTP 403; the vendor's words name the next step in its verification portal) adds the typed account denial beside the unchanged vendor record: `status.error_category` gains `verification_required`, and the account is marked `capability_refused` for every model of that subscription route, with `verification_required` as the detail Accounts shows. The engine attaches no login guidance to it, while Accounts still renders the row like any unverified one (`Not verified — log in`, a `Log in` action). No quota read lifts the mark; a served response on that account, a credential change (a login included) or the mark's own expiry does, and a login or expiry only makes the account eligible for another try, it does not mean the vendor repaired it. A retry frame naming the code proves nothing. Before, the run resumed the held account's session until its retry budget ran out.

  After progress within an already running attempt, the account its own hop moved the work to may refuse it this way before doing any work of its own. The same work now moves on to the next eligible account (the moved session, or an evidence packet), as after a typed limit, instead of ending the attempt. This covers the adapter-proven account-wide denial class: the new code and the organization's exact refusal (`oauth_not_allowed_for_organization` and its recorded results), which also used to end such an attempt. Only that try is judged. Its own agent progress, file change, accepted answer or workspace change, an unknown capture, an auth, model, request, permission or configuration refusal, a same-account resume, the first try of a new `continue_from` successor, a pin, a disabled account or another credential kind keep the existing stop. With no eligible account left the attempt ends `credential_pool_exhausted`; the held account adds no reset time to it.

  A strict reader that validates harness events against an older schema rejects the new `error_category` value.

- 7f01267: Separate Codex Ultrafast from ordinary Fast. `processingPreference` accepts `ultrafast`, and processing receipts and model capabilities report it as its own mode. Advisory Fast selects only an advertised `fast` or `priority` tier, whatever order the account lists its tiers in; before, a model that listed `ultrafast` first received Ultrafast for a Fast request. Ultrafast is submitted only where the selected model and account advertise it. Otherwise the request continues on ordinary service and the receipt keeps `requested: ultrafast` with its reason.

  When the selected model does not advertise a requested Fast, Ultrafast or Economy tier, a raw Codex HTTP request now omits `service_tier` instead of sending `default`; the Codex CLI still selects `default` explicitly so it cannot inherit a native setting. Claude reports `ultrafast_not_supported`. Cursor reports it when the model has a listed standard/`-fast` pair and selects the standard variant; a model without such a pair keeps `processing_variant_unconfirmed` with the selected model, and an explicitly selected `-fast` model remains native Fast (`native_explicit`) under the existing paid policy. Claude and Cursor now list `ultrafast` in `processing_preferences`, which names the preferences an adapter accepts and answers with a receipt, not the service a model or route provides.

  Claudexor does not establish an included allowance for Ultrafast, so its existing no-paid policy keeps ordinary service; this is not a claim about vendor billing. Observed Ultrafast is never inferred to be ordinary included work. A confirmed pre-generation refusal of a submitted Ultrafast tier may fall back to Standard like Fast; an unknown outcome is not retried. A retry keeps the Ultrafast intent of a receipt recorded before this change, which named it Fast.

  Strict readers using older schemas reject `ultrafast` in processing capability and receipt enums. The value can appear without an explicit Ultrafast request: Claude, Codex and Cursor capability rows advertise the preference, and Codex receipts can name an inherited or observed native Ultrafast tier. The existing data-root serving floor also prevents an older engine from opening a root this release has served; returning requires a complete stopped backup.

  Claudexor.app 6.0.0–6.1.2 cannot decode a run whose reviewer panel names `ultrafast`, so the runtime update floor requires Claudexor.app 6.2.0. The local updater reports `appUpdateRequired` and leaves the current engine in place; the SSH compatibility check instead prevents an older app from connecting to the host until the application is updated. This app floor does not establish embedding-host compatibility.

- Updated dependencies [42d1eb7]
- Updated dependencies [7f01267]
- Updated dependencies [d90d662]
- Updated dependencies [101e1a1]
  - @claudexor/schema@6.2.0
  - @claudexor/core@6.2.0
  - @claudexor/secrets@6.2.0
  - @claudexor/util@6.2.0

## 6.1.2

### Patch Changes

- Updated dependencies [e4cd2e5]
- Updated dependencies [c3a2d33]
- Updated dependencies [a20bc45]
  - @claudexor/core@6.1.2
  - @claudexor/schema@6.1.2
  - @claudexor/util@6.1.2
  - @claudexor/secrets@6.1.2

## 6.1.1

### Patch Changes

- @claudexor/core@6.1.1
- @claudexor/schema@6.1.1
- @claudexor/secrets@6.1.1
- @claudexor/util@6.1.1

## 6.1.0

### Patch Changes

- Updated dependencies [b789380]
- Updated dependencies [577e275]
- Updated dependencies
  - @claudexor/schema@6.1.0
  - @claudexor/core@6.1.0
  - @claudexor/util@6.1.0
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

- f4f8caf: Live messages and questions keep reaching a resumed Claude session while its
  prompt is still running (#536). The adapter remembers the uuid of the prompt
  frame it writes. Once Claude Code shows that it identifies commands by uuid (a
  lifecycle frame names the prompt, or a result names only commands the session
  never sent), the session's input stays open until a result names the prompt or
  the prompt's own lifecycle ends. Previously the first result closed the input
  whenever no message or background task was pending, so a result for an earlier
  turn of a resumed session could close it while Claude kept working; later
  messages were then refused with `not_active`/`no_live_session`. The input now
  stays open whether that earlier result arrives before or after Claude Code
  reports the prompt. An error result that names no command still ends the
  prompt, as the first result always did, and a Claude Code build that names no
  command keeps the close on the first result. An earlier result that names no
  command and arrives before the prompt's lifecycle still closes the input, and a
  success result that names no command leaves an identified prompt open until its
  own result, its lifecycle end or the run's time limits. A finished run still
  closes on its own result, queued messages and claimed background tasks still
  hold it, and a Monitor task without that claim still does not.

  A result for another turn also no longer decides the run's outcome. While the
  prompt runs, a result naming only commands the session never sent keeps its
  usage, and its failure, answer or context limit is kept as a `foreign_result`
  status instead of this run's error or final answer, so an earlier failed turn
  of a resumed session cannot fail a prompt that then succeeds. The prompt's own
  result, a live message's result and a result naming no command keep their
  meaning.

- f4f8caf: A Claude question whose answer the adapter could not obtain or deliver is no
  longer recorded as the user's decline (#622). An `AskUserQuestion` error result
  is now a neutral record with the CLI's own detail ("returned an error instead
  of answers") and the session input Claudexor held when it read the question.
  Frames can arrive in batches, so that state does not say when the model asked.
  When the adapter itself cannot obtain or send an answer, an
  `interaction_answer_unavailable` status names the reason with the request and
  tool-use ids: the run has no answer channel, the channel failed, the process
  ended before an answer was sent, the response could not be written, or the
  CLI's permission request was read after Claudexor had closed the session's
  stdin. That late request carries its exact native input instead of counting as
  a dropped frame. Only the no-channel and failed-channel denies tell the model
  why it got no answer; in the other cases it sees at most the CLI's own error,
  and a deny that cannot be written adds a second status. The stdin handle of a
  bidirectional session gains `send`, which reports whether a frame reached the
  child's pipe: nothing is written once the child has exited, even while a
  descendant still holds its output pipes, and a refused write reports its error.
  A declined or expired question keeps its benign decline and typed interaction
  events, and none of these is a blocking tool error. A failure inside the
  orchestrator's answer surface that it resolves as no answer is still sent as
  the benign decline.
- b9e88de: Interaction text reaches callers exactly (#651). The Codex access question
  now quotes the worker's complete final output instead of silently cutting it
  at 32,000 characters. A Codex approval refused for details over the
  32,000-character review limit now says so, with the measured size, instead of
  the generic "cannot grant" reason; readonly and workspace_write command refusals
  keep their priority. The bounded display labels (a harness event's timeline
  `title` and a Claude question's preview text) end in a visible "…" and never
  split a character; the complete text still rides beside them.
  `claudexor_run_wait` reports `wakeReason: "interactions"` when the next event is
  a question too large for any page. Each ACP multi-select include/skip round
  shows every option of the question with its description.
- 7be23bd: A Codex usage refusal that names no reopening time (#558) now lasts until its
  own five-minute recheck (#318). Before, any newer successful quota read, an
  empty one included, cleared it, so a Refresh or the background poll let the
  refused account be tried again at once. Reads no longer clear or extend it; a
  generic cooldown and a vendor-dated window keep their existing behavior. After
  the recheck the next requested run may try the account; nothing probes the
  vendor in between, and runs requested at the same moment each start.

  Claude's exact `oauth_not_allowed_for_organization` API error is now the
  existing subscription refusal (`oauth_org_not_allowed`) instead of an untyped
  failure, so the same request is no longer retried on the same account. The
  vendor's own code and words stay in the failure record, and the account is set
  aside for that refusal's existing period: up to an hour, or until a new sign-in
  or a later success on it. A pinned run still never moves to another account or
  an API key.

- Updated dependencies [80ca9ee]
- Updated dependencies [f4f8caf]
- Updated dependencies [f4f8caf]
- Updated dependencies [b9e88de]
- Updated dependencies [7be23bd]
- Updated dependencies [163b570]
  - @claudexor/schema@6.0.0
  - @claudexor/core@6.0.0
  - @claudexor/util@6.0.0
  - @claudexor/secrets@6.0.0

## 5.1.0

### Patch Changes

- 43b0491: The daemon's credential invalidation also drops the cached Claude model picker (#572). After a setup-job login, a profile created, toggled or removed, or a secret set, the next model listing that reads a profile's catalog probes it again, where it could previously answer with the earlier account's rows from the hour-long cache; a profile whose secret is missing, as after a delete, answers the hint rows without probing. The drop runs before the configuration and quota reads that can fail. A probe that started before the change still neither stores its answer nor displaces a newer probe. The same invalidation runs on every settings save, whatever it changed, and drops every scope including the credential-free binary one, so the next read of each scope spawns one prompt-free `initialize` probe again. The cache belongs to the daemon process and nothing re-reads it on a schedule: after a change the daemon does not observe, such as the CLI's direct Claude profile login or a vendor logout, `models()` keeps the earlier rows until its first call past the hour, an observed invalidation, a changed binary or a daemon restart, and no daemon models API offers a fresh picker read. The account view (`?view=accounts`) retains its own copy past that hour until an observed invalidation, harness maintenance, an Accounts refresh or a restart discards it, and a refresh inside the hour retains the adapter's cached rows again.
- b9f57d9: Continuation packets and D-16d checkpoints no longer drop a run's own recorded output because the carried answer, report or prompt contains its words (#568). Only the carried final itself is left out, with its keyed fragments and exact adjacent repeats; other attempts, earlier tries and earlier turns keep their messages whatever their text. `final/retained-output.md` groups keyed text by its speech key and keeps each native turn's final separate. In a Claude `text_runs_joined` response, the one deferred frame of a run of text blocks names the keys it joins (`payload.joined_speech_keys`) and becomes their single block when its words are exactly theirs; otherwise every block stays as recorded. Limits: a represented try without a typed final is still left out whole, since its joined narration is the answer; more evidence now competes for the bounded evidence section, whose cut stays marked; when the represented try is unknown nothing is left out, so the answer can appear twice; the earlier carried-text argument and option are still accepted and ignored.
- b63ceac: A credential refusal now keeps its actual scope (#609). A vendor model refusal on a run that named no model no longer marks the whole account failed or refuses other models on it for up to an hour: nothing is recorded as a hard mark, the run keeps its own failure diagnostics, and the existing pre-progress ordering mark applies only under its own conditions. A proven denial of subscription access, meaning the vendor's exact `oauth_org_not_allowed` code or its recorded organization-disabled result on a subscription route, now covers every model of that exact account and route even when the run named a model, and never another route, account or harness. Prose that only the parser's fallback files under that category proves nothing about other models: it keeps its diagnostics and retry class and restricts only the model the run named. A refusal of a known model stays exact, and success, expiry and credential-change clearing are unchanged.
- 2be1a9c: Questions Claude Code asks through `AskUserQuestion` now reach every answering surface without the former length cuts (2,000 characters for a question, 100 for a header, 500 for an option label and 1,000 for a description), and a selected long label goes back unchanged (#560). Non-blank free text is sent as written; `claudexor follow` and the macOS card take one line per question. The daemon refuses an answer row that names a question the interaction does not list, repeats a question, or carries neither a label nor non-blank text (`rejected`), and the question stays pending; partial answers, the empty-set decline and selected labels are handled as before. A pending question that no live session holds is answered `not_found` instead of `delivered`, and `delivered` does not prove that the Claude process read the answer. In ACP, each permission prompt now also shows the question's header and option descriptions, a multi-select question with every option skipped is left out instead of sent as an empty row, and a turn-text message names every question left without an answer: with nothing chosen the run stays paused on the set until it is answered elsewhere or expires, and otherwise the message says the chosen answers will be submitted as a partial answer that closes the set once it is accepted. The macOS question card wraps long option labels and scrolls long questions inside a bounded area. No live Claude CLI was run for this change, and the cause of the incident reported in #560 is not established.
- 8905c72: Add exact thread export (`claudexor thread export`, `GET /v2/threads/:id/export`) and conditional retirement against that export (`claudexor thread-retire`, `POST /v2/threads/:id/retire`), with `POST /v2/threads/:id/retire/abandon` to settle an unanswered operation and `GET /v2/threads/:id/retirement` (`claudexor thread retirement`) to read its outcome. A partial export names each gap and cannot retire. Retirement reaches only what a recorded real session proved, currently Claude 2.1.316 transcripts and spilled tool output on Darwin; any other host platform or session material is a named gap, exported byte-exact only where its harness declares its layout. A name the bundle's volume cannot hold is kept by item id, with the complete name in the manifest and the place in the receipt. `thread-retire` re-hashes and syncs every byte its bundle received, and the directories above it, before it sends a new operation, keeps that request in the bundle until an answer settles it, and names it in every unknown answer, so repeating the command repeats that operation. A purged thread admits no new work: a turn's create or retry, Exact Retry and decision rerun answer 409 `thread_purged`, while a command the thread accepted still answers its replay and a run's retained result can still be applied, discarded or reverted. Stop ends an export's journal or transcript read at its next chunk, and a restart's replay of an open retirement cleanup between lane entries. An export observes the thread's closure in the store maintenance worker's read-only snapshot, off the request thread, and an export read cancelled by Stop answers 503 `daemon_stopping` (retryable); the retirement decision still rereads the closure synchronously inside its transaction, at a cost that grows with the closure.
- 2e8b440: A run stopped by its max-turns cap now ends `interrupted` with the new reason `turn_limit_reached` (label "Turn limit reached", ACP stop reason `max_turn_requests`), and the caller decides what happens next (#299). Claude Code ends a capped turn with an `error_max_turns` result and exits 1; Claudexor read that exit as a process crash, resumed the same session under the same cap until the retry budget ran out, and reported a generic harness failure. Claude and Grok now report the capped turn as one error carrying the typed `turn_limit` field, whatever the exit code, so consumers that only read errors (the thread summary pass, the auth capability smoke, the reviewer engine) never take the partial narration for an answer. Nothing re-runs the work implicitly: the attempt is not resumed, moved to another account or replayed under the same cap, and neither the Ask `fallback_model` replay nor the solo Plan fallback to the next harness runs after it. The partial output stays in `final/retained-output.md` and is never written as the answer. An Agent run keeps its unfinished tree where the run keeps stopped work, and Agent and Ask terminals carry `resumable.cause: turn_limit` for an explicit `continueFrom`; Plan reports the same reason without in-run continuation facts, and an interrupted Plan attempt with no error of its own is described in the same words as Agent and Ask. The macOS app names the stop "Turn limit reached". New wire values: `RunReason` `turn_limit_reached`, `ResumableCause` `turn_limit` and `HarnessEvent.turn_limit`, so strict readers of those enums need the additions. The read-only terminals now also report a typed limit on an attempt whose CLI exited non-zero: an Ask whose Claude context was exhausted ends `interrupted / context_capacity_exhausted` instead of `failed / harness_failed`. Verified through the core run loop with a stand-in process that prints Claude Code 2.1.316's capped frames; no live capped run was made, and the Grok mapping is tested on synthetic frames only.
- 0d2d858: Run receipts now say what Web Off and an access profile actually did on each route, without changing either (#118, #413). Just before dispatching an adapter, the per-spawn gate records a `route_controls` receipt of what was prepared: the route's own web switch (`native`, `tools`, `uncontrolled` or `none`), the access profile, the vendor access arguments the adapter passes (for example Cursor `--force --sandbox enabled --trust --mode ask`, Codex `sandbox=read-only approvalPolicy=never approvalsReviewer=auto_review`) and the access mechanism, where only `fs_sandbox`, the vendor's own sandbox, declares an OS file boundary and `native_settings` (`inherit_native`) leaves it unknown. `native_session_started` reports whether the attempt's native session was reported started, so a pre-spawn refusal or a stop stays distinct from a launch; `false` never proves that no process ran. The gate checks Stop again after recording the receipt, so a stop that lands at the receipt keeps it and never dispatches the adapter. Agent attempts also carry their applied HOME fact, where `false` means the engine did not replace HOME; Ask and Plan record none, so none is claimed. The web evidence states its scope (`observation`: typed web tool calls and engine Browser calls; network traffic not measured), so `attempted: false` no longer reads as "no network". The run summary projects the distinct routes as `routeControls` together with `webEvidence.verification` and `webEvidence.observation`, and `claudexor inspect` prints `access route`, `web route`, `web retrieval` and `web scope` lines. Retrieval strength now says what came back. A verified result carries `verified_content`: Claude's WebFetch and a Browser navigation or snapshot of a loaded http(s) page are a `page`, while Claude's WebSearch is `search_results`, which is not a fetched page; its strength and the required-web gate are unchanged. A Browser page read that got an HTTP error status is `dispatched`, and a Browser call that read no web page (closing, clicking, listing tabs, an `about:blank` or `data:` page) carries no retrieval stamp: it still counts as completed web activity for the unchanged required-web gate, but the strength stays `none`. The Browser rule is checked against recorded replies of the pinned Browser MCP, and a denied or cancelled Claude web call is no longer stamped as a verified retrieval. The macOS run facts show "Web verified" for a verified page, "Web searched" for verified search results, "Web reached" for a web call without a typed result and "Web tools used" when completed web tools retrieved nothing or the engine sent no strength; for Web Off they show "Web tools off" only when a route reported a native session under the off switch, otherwise "Web Off requested"; and they describe access by its native setting and declared boundary instead of "enforced".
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
  - @claudexor/core@5.1.0
  - @claudexor/secrets@5.1.0

## 5.0.2

### Patch Changes

- Updated dependencies [d9f50f5]
- Updated dependencies [6ba9b91]
  - @claudexor/schema@5.0.2
  - @claudexor/util@5.0.2
  - @claudexor/core@5.0.2
  - @claudexor/secrets@5.0.2

## 5.0.1

### Patch Changes

- @claudexor/core@5.0.1
- @claudexor/schema@5.0.1
- @claudexor/secrets@5.0.1
- @claudexor/util@5.0.1

## 5.0.0

### Patch Changes

- fe7e2ae: Codex MCP tool results keep what the server returned. A completed call now carries the text of its result, or its structured content when no text came back, as the bounded `content_summary`, so a Browser navigation records the page URL and title it actually loaded instead of only the tool name. A failed call keeps the vendor's `error.message`, or the text of a result the server marked as an error, instead of a generic "mcp tool call failed". A completion with any other status is no longer reported as a success; it stays statusless. Tool names and the `server:tool` target that Browser and Delegate evidence match are unchanged. In both Codex and Claude, an MCP result's `content_summary` now keeps the line breaks of the server's text, so a Browser result's page fields, code and snapshot stay on their own lines; whitespace within a line still collapses, blank lines are dropped, and the 1,000-character bound is unchanged. The `error_summary`, the event text and the summaries of all other tools stay on one line.
- 8bae6ae: Credential-shaped text in your own work is no longer refused or masked (#555, INV-146 retires INV-062). A review brief, prompt, instruction, output schema, test command, live or deferred message, interaction answer or attachment that contains a bearer header, an `sk-`/`ghp_`/`AKIA` key, a JWT or a PEM block now reaches the selected harness exactly; the typed `inline_secret_rejected` error is gone from the CLI, `POST /v2/runs`, thread turns, MCP and ACP. The task contract, command journal, served job params, thread history, events, SSE frames, answers, plans, reports, retained output, saved `patch.diff` copies, reviewer packets, reviewer workspaces, context packs and served artifacts keep the exact bytes, so Exact Retry, Run Again, continuation and later turns read back what was sent, and reviewers judge the same patch apply uses. Files named `.env`, `credentials.json`, `*.pem`, `*.key`, `secrets/…`, `.ssh/…` or `.claude/…` inside the project are ordinary project files for context, review, directory results, uploads and served outputs; Codex approval requests for them are offered instead of declined, and `review --diff` no longer refuses a diff. Claude `AskUserQuestion` text is shown exactly and answered by its native question text. Tool calls keep unmasked targets (command, path, query, URL) within each adapter's existing bounds, and tool results keep unmasked summaries of their output (`content_summary`, and a failed tool's own `error_summary`, within each adapter's existing bound and whitespace normalization) for every adapter, a Cursor shell command whose end is unconfirmed keeps its complete native result (`native_result`) exactly, a failed raw-API completion keeps the model's bounded partial output (`partial_output`) exact in its error event while it stays a failure, never becomes the answer and the provider's error report stays masked, a Copilot ACP answer keeps credential-shaped text exact (only the managed token Claudexor injected is removed), a work report's required inputs stay exact in telemetry and run facts, a planner's own `plans/<harness>.md` copy is its exact text, and the gate argv disclosed to a candidate is the argv the gate runner executes. Images are no longer withheld from `produced/` or from served outputs for their bytes; an image Claudexor did not save (over the per-image or total size cap, unreadable, a link, not a regular file or an unsafe path) is listed in the attempt's `produced_omitted` with its size and reason, and the run summary names it. Credentials Claudexor itself owns stay in their stores, outside every worktree, behind daemon authentication, grants, read-only and trust policy, root and symlink containment and digest checks; engine diagnostics (errors, stderr tails, probe output, vendor failure reports, also inside the run, attempt and reviewer event journals, which all pass through one masking step) are still masked. Claudexor never places its engine credentials into prompts, events or artifacts; a harness process can read the credential the engine hands it, and whatever the harness prints is ordinary output kept exactly in local run records, as in the vendor's own transcript. Importing an arbitrary host file still refuses credential-store paths, and review risk still rates credential-named paths critical. The historical release-attestation sealer no longer refuses a reviewer report or metadata file for credential-shaped text: it still requires strict UTF-8, the digest and exact-key bindings and its other checks, and the attestation carries digests and validated fields, never report text. A real key you put in working content is ordinary task material: it reaches the selected model and stays in local run records. Runs written by earlier versions keep their masked copies; their `persisted_patch: redacted` patches still apply only from the private exact object (`patch_exact_bytes_unavailable` when it is missing), and the MCP read tools still project their `secretLike` disclosure, which is `null` for new runs.

  **Breaking:** `pr` delivery now needs the pinned open-source scanner Betterleaks 1.9.0 and checks what would leave the machine with it instead of Claudexor's own patterns; an npm-installed CLI bundles no scanner, so its `pr` refuses with `publication_scan_unavailable` until one is provided (below). Before any branch, index or ref changes, the exact outgoing commit, every earlier commit that a URL `git push origin` sends to (its push URL when one is set) does not already advertise, read with `git ls-remote` (a secret added and later deleted included, and a commit only the fetch URL or another remote holds still counts), what each merge in that range itself changed (Git's remerge view, Git 2.36 or newer: a conflict resolution or an "evil" merge, never content its parents already carried; an octopus merge has no such view and is scanned for what it adds over its first parent, which can re-flag content a non-first parent already published), the commit messages of that range, the branch name and the PR title and body are scanned with live validation off; the PR body `gh` reads is the scanned copy, and the push sends exactly the scanned commit object. A finding refuses typed (`publication_scan_findings`, rule and place only, never the matched text; a file name or label the scanner itself flags is shown as `withheld location (sha256 …)`, and every place is withheld when that check cannot run); a missing or unpinned scanner (`publication_scan_unavailable`) and a scan that fails, times out, writes no valid report or reads a Git history that Git's own trace2 record does not prove complete (every `git log` it ran exited 0 without a signal; a `git log` killed mid-stream otherwise looks clean) (`publication_scan_failed`) also refuse, and local apply, branch and commit stay available. The outgoing repository's own `.gitleaksignore`/`.betterleaksignore`, inline allow comments and scanner environment variables cannot suppress a finding. The macOS app and its update closure now bundle the darwin-arm64 and darwin-x64 builds and each SSH runtime archive bundles its own target's build, with the MIT license and provenance (the SBOMs list them). npm installs, and hosts on other platforms embedding the closure, bundle none for their platform: point `CLAUDEXOR_BETTERLEAKS_PATH` at the pinned build or provision it with `node scripts/provision-betterleaks.mjs`. Delivery never downloads it. Betterleaks skips some binary, archive and lockfile content by design, so a clean scan is not proof that nothing sensitive is present. Repository CI and release use the same adapter in place of the old `git grep` step, over the range's commits, merges and messages and the tracked tree; a release being published also scans its annotated tag's message.

- 2d83b87: Claude quota families now reach newly released models of that family (#394). A weekly Opus limit, whether read from the usage endpoint, reported during a run or carried by a typed Opus rejection, applies to every `claude-opus-…` id, including ones newer than the built-in model list, and no longer applies to `best`, a run that names no model, or another family. A weekly limit the vendor does not name, and an Antigravity quota group the adapter does not recognize, no longer block the whole account: each such window's id, usage and reset are written to the daemon's `quota.observation` log instead, even when the reading held no other window, while known family and account-wide limits keep blocking. A reading that held only such windows counts as a failed refresh, never as an account with no limits. Quota records written by earlier versions are read back in the new form, so an old Opus limit stops refusing `best` and is replaced by the next reading of the same window; an old reading that held only such unknown windows is read back as unknown, so it is not shown as current and the account is still polled. Other accounts, routes and windows are untouched.

  A short quota window that has reset no longer counts against an account, and no longer hides a weekly limit read at the same time (#457). Run admission judges each window separately at the moment it decides: within the five minutes a reading stays current, a weekly reserve still applies after the five-hour window resets. A reading never becomes fresher than when it was taken, and a reset window is not treated as new free quota. The next-account hint (both the ordinary Accounts read and an explicit refresh) and model operations make the same per-window decision as runs, so the hint never names an account a run would refuse. The quota display and the Accounts cards keep their existing whole-reading freshness.

  A pinned account refused by quota now says why (#318). The refusal keeps the `subscription_window_exhausted` code and adds `quotaRefusal.basis` to the run's failure record, `refusal_basis` to the problem context and `basis` to the `route.profile.headroom_exceeded` event: `owner_reserve` when usage reached your saved `headroom_threshold` while the provider still reports quota left, `provider_window` when the provider reports the window spent, and `provider_cooldown` for a provider rate-limit cooldown or a limit hit by the pinned run itself, in Agent, Ask, `--attempts` and Plan runs. A pinned Plan stopped by a provider limit now ends with the same typed code, reset time and basis instead of a generic harness error; a limit the vendor recovered from, or a Plan that ended for another reason (context exhaustion, an empty plan, an invalid work report, an outdated Claude Code CLI, a Claude API error other than HTTP 429 such as a rejected login, a crash or cancellation), keeps its own cause. A provider limit is never labelled as your reserve, whatever the threshold, including a spent window whose reset time is unknown. The window, usage and reset time reported with a refusal all come from the limit that decided it, and a run whose candidates hit different windows reports only what they share. The saved reserve still applies to a pinned account and a pin still never moves to another account; the default threshold stays 100%. When every account stopped only at its saved reserve, the next-account hint says so. Authentication and billing failures are not quota refusals and are not covered by this change.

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
  - @claudexor/core@5.0.0
  - @claudexor/util@5.0.0
  - @claudexor/secrets@5.0.0

## 4.8.2

### Patch Changes

- Updated dependencies [97e2f17]
- Updated dependencies [67b8833]
- Updated dependencies [f88a561]
  - @claudexor/schema@4.8.2
  - @claudexor/util@4.8.2
  - @claudexor/core@4.8.2
  - @claudexor/secrets@4.8.2

## 4.8.1

### Patch Changes

- @claudexor/core@4.8.1
- @claudexor/schema@4.8.1
- @claudexor/secrets@4.8.1
- @claudexor/util@4.8.1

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
  - @claudexor/secrets@4.8.0

## 4.7.1

### Patch Changes

- 8a9c2f6: On Windows, never hand a `.exe`/`.com` without the PE minimum shape (`MZ`, then `PE\0\0`) to the OS. The harness resolver skips such a PATH candidate or standard npm launcher target, naming the file, and uses a later healthy candidate; a broken Node interpreter is passed over for a later healthy one and named only when none remains. When nothing is selected, a bare-name spawn is refused before any process starts with `EFTYPE` if the install was proven broken, or if the spawn's own search (the cwd first, then PATH) would reach such a file; the message leads with that file. This covers the placeholder `claude.exe` an npm install leaves when the package's postinstall did not run. Windows PATH is read as libuv reads it: a quoted entry may contain `;`, and a child env without PATH searches the daemon's own PATH. Relative PATH entries resolve at the daemon's cwd for runs and probes alike, and the selected file is spawned by its absolute path; an explicitly relative override resolves from the spawn's cwd.

  Claude doctor and discovery report the unlaunchable file instead of "claude CLI not found on PATH", and the broken-install advisory shown by login and Codex doctor uses the same wording. The Claude auth-status probe treats a format failure (`EFTYPE`/`ENOEXEC`) as structural: one attempt, with no retry and no last-known-good fallback. Unreadable files, failed reads, busy or missing files and unknown loader errors keep their previous handling, and nothing about a refusal is remembered, so replacing the file recovers without a restart.

- Updated dependencies [880081d]
- Updated dependencies [30f8195]
- Updated dependencies [8a9c2f6]
  - @claudexor/schema@4.7.1
  - @claudexor/core@4.7.1
  - @claudexor/secrets@4.7.1
  - @claudexor/util@4.7.1

## 4.7.0

### Patch Changes

- 74fb275: Add `execution.auxiliaryWritableRoots`: exact caller-created service directories (a shared download cache, outside-Git scratch) an Agent run with effective `workspace_write` may also write. Admission records the canonical list in `TaskContract.access.auxiliary_writable_roots` and refuses unsafe, missing or conflicting grants with typed codes, including any overlap with the execution or source tree. Lanes negotiate it through `capability_profile.access_control.auxiliary_writable_roots` and the catalog's `accessControl.auxiliaryWritableRoots`: Codex applies it per turn through its native sandbox policy; a new turn with no roots drops the earlier grant, while `continueFrom` with no execution group inherits the predecessor's whole group. Other adapters refuse an explicit pool and drop from Auto. The CLI gains repeatable `--auxiliary-writable-root`; MCP run tools, `claudexor_thread_turn` and ACP carry the same member.
- Updated dependencies [74fb275]
  - @claudexor/schema@4.7.0
  - @claudexor/core@4.7.0
  - @claudexor/secrets@4.7.0
  - @claudexor/util@4.7.0

## 4.6.2

### Patch Changes

- @claudexor/core@4.6.2
- @claudexor/schema@4.6.2
- @claudexor/secrets@4.6.2
- @claudexor/util@4.6.2

## 4.6.1

### Patch Changes

- @claudexor/core@4.6.1
- @claudexor/schema@4.6.1
- @claudexor/secrets@4.6.1
- @claudexor/util@4.6.1

## 4.6.0

### Minor Changes

- a81897c: Choose the native prompt-cache lifetime of Claude Code sessions per run: `POST /v2/runs` and `POST /v2/threads/:id/turns` accept `promptCacheTtl: "5m" | "1h"` (CLI `--prompt-cache-ttl`, including plan answers the same command submits inline), and omission keeps native defaults, profile settings and the inherited environment. Adapters declare the values they translate in `capability_profile.prompt_cache_ttls`; `GET /v2/agent-capabilities` projects them as `harnesses[].promptCacheTtls` and lists the key in `runControlKeys`. The value is frozen into the task contract, inherited by a bare `continueFrom` (a successor cannot go back to Default; that takes a new run), re-injected by Exact Retry, and forwarded to task lanes, the continuity summary, reviewers and delegation-belt children on declaring harnesses. Elsewhere it is an `ignored_settings` disclosure, except in best-of synthesis, which emits no `harness.started`: an undeclared synthesis harness runs without the lifetime and without a disclosure. The deep-scan reducer's `harness.started` now discloses every route knob its harness ignores, including `max_turns` and tool lists. The Claude adapter sets `CLAUDE_CODE_PROMPT_CACHE_TTL` and `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`, keeps forcing and disabling controls, and discloses the ones known to govern instead (and a known older CLI). Each Claude attempt records `prompt_cache_ttl` in `final/telemetry.yaml` with the lifetime routed to its sessions (`requested`), the configured value and the observed split of the reported five-minute and one-hour cache-write tokens; an unreported split stays unknown.

### Patch Changes

- Updated dependencies [b344c39]
- Updated dependencies [a81897c]
- Updated dependencies [2593b90]
  - @claudexor/core@4.6.0
  - @claudexor/schema@4.6.0
  - @claudexor/util@4.6.0
  - @claudexor/secrets@4.6.0

## 4.5.0

### Patch Changes

- Updated dependencies [032b44b]
  - @claudexor/schema@4.5.0
  - @claudexor/core@4.5.0
  - @claudexor/secrets@4.5.0
  - @claudexor/util@4.5.0

## 4.4.0

### Minor Changes

- Declares its native sessions not pruned, because independent deletion safety is not proven, so engine retention leaves them in place (#477).

### Patch Changes

- Updated dependencies
  - @claudexor/util@4.4.0
  - @claudexor/schema@4.4.0
  - @claudexor/core@4.4.0
  - @claudexor/secrets@4.4.0

## 4.3.1

### Patch Changes

- @claudexor/core@4.3.1
- @claudexor/schema@4.3.1
- @claudexor/secrets@4.3.1
- @claudexor/util@4.3.1

## 4.3.0

### Patch Changes

- A Claude `workspace_write` run pre-approves `Read`, `Glob` and `Grep` outside its working folder, as `readonly` already does (#469). File-tool edits still follow `acceptEdits`; the default pre-approved shell was already unconfined (`write_mechanism: tool_policy`). Narrowing or denying `Bash`, or denying only one bare read tool, does not confine the remaining read tools: use explicit path-scoped `Read(...)` rules or the vendor's working-directory read block when that boundary is required. An explicit read allow pattern keeps all three bare tools out; deny rules remain effective, and a bare deny skips its own tool. Other access profiles are unchanged. The corrected flags have source and deterministic-test evidence, not a qualified live vendor run.
- Updated dependencies
- Updated dependencies [23a74cb]
  - @claudexor/core@4.3.0
  - @claudexor/schema@4.3.0
  - @claudexor/secrets@4.3.0
  - @claudexor/util@4.3.0

## 4.2.0

### Patch Changes

- @claudexor/core@4.2.0
- @claudexor/schema@4.2.0
- @claudexor/secrets@4.2.0
- @claudexor/util@4.2.0

## 4.1.1

### Patch Changes

- @claudexor/core@4.1.1
- @claudexor/schema@4.1.1
- @claudexor/secrets@4.1.1
- @claudexor/util@4.1.1

## 4.1.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@4.1.0
  - @claudexor/core@4.1.0
  - @claudexor/secrets@4.1.0
  - @claudexor/util@4.1.0

## 4.0.1

### Patch Changes

- @claudexor/core@4.0.1
- @claudexor/schema@4.0.1
- @claudexor/secrets@4.0.1
- @claudexor/util@4.0.1

## 4.0.0

### Patch Changes

- Updated dependencies [2fbf7c9]
  - @claudexor/schema@4.0.0
  - @claudexor/util@4.0.0
  - @claudexor/core@4.0.0
  - @claudexor/secrets@4.0.0

## 3.25.1

### Patch Changes

- @claudexor/core@3.25.1
- @claudexor/schema@3.25.1
- @claudexor/secrets@3.25.1
- @claudexor/util@3.25.1

## 3.25.0

### Minor Changes

- Expose independently dated account resources and explicit Codex and Claude resets through the control API, CLI, MCP and native Accounts. Preserve original request identity through uncertain outcomes and keep provider results separate from resource refresh.

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.25.0
  - @claudexor/core@3.25.0
  - @claudexor/secrets@3.25.0
  - @claudexor/util@3.25.0

## 3.24.0

### Patch Changes

- Updated dependencies
  - @claudexor/core@3.24.0
  - @claudexor/schema@3.24.0
  - @claudexor/secrets@3.24.0
  - @claudexor/util@3.24.0

## 3.23.2

### Patch Changes

- @claudexor/core@3.23.2
- @claudexor/schema@3.23.2
- @claudexor/secrets@3.23.2
- @claudexor/util@3.23.2

## 3.23.1

### Patch Changes

- 1111845: Keep session history bound to both its harness and profile when locating, moving and continuing it. Recognize Claude's failed missing-session diagnostic and continue through the existing evidence packet instead of retrying the unavailable native session. Previously misplaced histories remain preserved and are not relocated automatically.
  - @claudexor/core@3.23.1
  - @claudexor/schema@3.23.1
  - @claudexor/secrets@3.23.1
  - @claudexor/util@3.23.1

## 3.23.0

### Patch Changes

- @claudexor/core@3.23.0
- @claudexor/schema@3.23.0
- @claudexor/secrets@3.23.0
- @claudexor/util@3.23.0

## 3.22.1

### Patch Changes

- Updated dependencies [902532e]
  - @claudexor/schema@3.22.1
  - @claudexor/util@3.22.1
  - @claudexor/core@3.22.1
  - @claudexor/secrets@3.22.1

## 3.22.0

### Minor Changes

- 785bba7: Automatic continuation inside one attempt ("auto-rotation inside the work"). After a try that acted, a typed vendor limit hops the attempt to the next eligible account and the next process continues the same work: the claude/codex session file is moved into the target account's store and resumed there (`native_moved`), or — when it cannot be moved — a fresh session is re-grounded by a mechanical evidence index (`packet`); a transport death resumes the same session on the same account (`native`), bounded by `transient_retry.max_retries` per account. A partially acted attempt never replays its original prompt; the continued process receives one constant notice instead. Pinned accounts, `fail`/`ask` policies and a spent pool end typed. Every continued try settles with a `run.continuity` receipt (carrier, cause, accounts, memory, this try's attested model, identity check, input delivery) and every terminal whose work is unfinished carries `resumable` (cause, reset, carriers, native session, workspace) on the terminal event and in `final/resumable.yaml`. Adapters gain an optional `continuity` capability (`locate` / `move` / `rejectsCarriedState`); codex compares the recovered thread id before `turn/start`. The engine compares a resumed session's id with the requested one only on adapters with that capability (Claude Code and Codex keep the id on resume); other harnesses record a new id after a resume as before. A process that dies after it acted without ever reporting a session id continues on the same account with a packet re-brief, bounded by `transient_retry.max_retries`. Schema: `SessionCapsule`, `RunResumable`, `RunContinuityReceipt`; `RunEventType` gains `run.continuity`.

### Patch Changes

- Updated dependencies [51578d4]
- Updated dependencies [785bba7]
  - @claudexor/schema@3.22.0
  - @claudexor/core@3.22.0
  - @claudexor/secrets@3.22.0
  - @claudexor/util@3.22.0

## 3.21.0

### Patch Changes

- f0ab916: Make one effort word work on every route. The vendor's own order still ranks every level it lists; the shared preference order (`none < minimal < low < medium < high < xhigh < max < ultra`) now places a word a route's ladder does not list, so `ultra` on a Claude binary that stops at `max` resolves downward to `max` and `none`/`minimal` resolve to the known minimum instead of refusing the run. The receipt names that placement and claims neither vendor support nor equal quality across vendors. One resolution result feeds the native flag, the typed receipt and the disclosure on Claude, Codex (sessions and raw model calls) and the ACP client, which now resolves `--effort` through the same resolver and records a receipt. A reviewer whose harness declares no effort controls keeps the preference as omitted with disclosure instead of failing the explicit panel or erasing the automatic panel's request. A word neither order knows is still refused before generation on routes that have a native effort knob.
- Updated dependencies [7c541ba]
- Updated dependencies [f0ab916]
- Updated dependencies [83bc0da]
- Updated dependencies [9ccd45d]
- Updated dependencies [a4ff572]
  - @claudexor/core@3.21.0
  - @claudexor/schema@3.21.0
  - @claudexor/util@3.21.0
  - @claudexor/secrets@3.21.0

## 3.20.1

### Patch Changes

- eb506c1: Keep account refusal and recovery evidence consistent across execution, account selection and Accounts, with managed credential generations protecting newer state from late results. Preserve independently measured Claude Code and Codex quota windows from running sessions without treating partial observations as a complete refresh. Retain safe native refusal and refresh diagnostics.
- dc30eda: Complete managed CLI and remote sign-in flows, preserve actionable Claude CLI version failures, and resolve native and standard npm Node entrypoints consistently across launch, probes and login.
- Updated dependencies [eb506c1]
- Updated dependencies [dc30eda]
- Updated dependencies [705c2c1]
  - @claudexor/schema@3.20.1
  - @claudexor/core@3.20.1
  - @claudexor/secrets@3.20.1
  - @claudexor/util@3.20.1

## 3.20.0

### Patch Changes

- Updated dependencies [c12828c]
  - @claudexor/core@3.20.0
  - @claudexor/util@3.20.0
  - @claudexor/schema@3.20.0
  - @claudexor/secrets@3.20.0

## 3.19.0

### Patch Changes

- Updated dependencies
  - @claudexor/core@3.19.0
  - @claudexor/schema@3.19.0
  - @claudexor/secrets@3.19.0
  - @claudexor/util@3.19.0

## 3.18.0

### Patch Changes

- Updated dependencies [b00408e]
  - @claudexor/core@3.18.0
  - @claudexor/schema@3.18.0
  - @claudexor/secrets@3.18.0
  - @claudexor/util@3.18.0

## 3.17.2

### Patch Changes

- Preserve native input-size refusals without account retries or unrelated quota resets, publish measured ASK input budgets, distinguish proven undelivered Codex model requests, and move large Claude and AGY inputs off process arguments.
- Updated dependencies
  - @claudexor/schema@3.17.2
  - @claudexor/core@3.17.2
  - @claudexor/secrets@3.17.2
  - @claudexor/util@3.17.2

## 3.17.1

### Patch Changes

- 72825b9: Resolve effort preferences at the final native route using the strongest supported level at or below a known request, with an explicitly recorded minimum or vendor-default omission when applicable. Preserve advertised future values, original preferences and model identities. Add shared typed effort evidence to model results and final attempt telemetry; keep adaptation disclosures in logs.

  Preserve strict legacy model results unless creation opts into `captureEffortEvidence=true`, binding that choice to idempotency while keeping exact stored bytes and digest acknowledgement. Keep effort verification metadata in negotiated account catalogs only. Refuse unplaceable effort without retrying another route, clean temporary Codex authorization on preparation exit, and describe prepared controls without claiming dispatch.

- Updated dependencies [72825b9]
  - @claudexor/schema@3.17.1
  - @claudexor/core@3.17.1
  - @claudexor/secrets@3.17.1
  - @claudexor/util@3.17.1

## 3.17.0

### Minor Changes

- 092ec2b: Claude Code runs accept live messages: `POST /v2/runs/:id/messages` now reaches a running Claude Code attempt through the adapter's native stdin queue fold (`capability_profile.live_input = "next_tool_boundary"`).

  A message is written to the live stream-json stdin as a user frame carrying the message id as its `uuid`. Claude Code queues it at once (`command_lifecycle queued`, the `accepted` receipt) and consumes it inside the same turn right after the current tool batch; the `--replay-user-messages` echo (or the `started` lifecycle frame) is the consumption receipt (`delivered` when it settles a still-open request, otherwise the adapter's status event with code `live_input_delivered` keyed by `message_id`). A message that arrives while the model composes its final text runs as the next native turn of the same process: the run loop's new `session.onIo` seam and a `closeStdinOn` that returns false while a message is `queued|started` or a run-owned background task is open keep stdin open, the parser folds the second `system/init` into one `started` (a typed `native_turn_started` status marks the turn) and emits each result's cost as the delta of the cumulative `total_cost_usd`, and the last result's final text is the run's answer. No `queued` frame within 2 s answers `delivery_unknown`/`response_timeout`; a lost stdin answers `delivery_unknown`/`transport_lost`; a `cancelled|discarded|refused` lifecycle state is typed `live_input_refused` and never fails the run. Both flows were recorded on Claude Code 2.1.283 through the real adapter path (`packages/harness-claude/fixtures/stream-json/recorded-live-fold-2.1.283.jsonl`, `recorded-live-final-text-2.1.283.jsonl`) and are replayed 1:1 by the conformance tests. Cursor, Antigravity, OpenCode and raw-api keep `none`.

### Patch Changes

- Updated dependencies [092ec2b]
- Updated dependencies [951489f]
  - @claudexor/core@3.17.0
  - @claudexor/schema@3.17.0
  - @claudexor/secrets@3.17.0
  - @claudexor/util@3.17.0

## 3.16.0

### Patch Changes

- Updated dependencies [788ddca]
  - @claudexor/schema@3.16.0
  - @claudexor/core@3.16.0
  - @claudexor/secrets@3.16.0
  - @claudexor/util@3.16.0

## 3.15.1

### Patch Changes

- @claudexor/core@3.15.1
- @claudexor/schema@3.15.1
- @claudexor/secrets@3.15.1
- @claudexor/util@3.15.1

## 3.15.0

### Patch Changes

- Updated dependencies [3bc8af4]
  - @claudexor/core@3.15.0
  - @claudexor/schema@3.15.0
  - @claudexor/secrets@3.15.0
  - @claudexor/util@3.15.0

## 3.14.0

### Patch Changes

- 2c024ac: Claude models are discovered from the installed binary instead of a shipped list (#338, #340).

  The claude adapter gains a live `models()`: the prompt-free `initialize` handshake of the installed `claude` binary (one stdin frame, exit on EOF, never `--model`, `--setting-sources ""`, `--strict-mcp-config`, model-override env scrubbed) answers the picker's selectors with their vendor-reported resolutions; the rows travel as `origin: live` with `resolved_model`, followed by the frozen `CLAUDE_KNOWN_MODELS` ids as `origin: hint` so presence never shrinks below the manifest. A `config_dir_login` profile is probed under its own config dir and keychain bridge, an `api_key`/`oauth_token` profile with its own credential in the env var its runs use under a scratch HOME (the account's own rows in `?view=accounts`, cache keyed by profile id, never by a secret); the unscoped listing is a credential-free binary probe under a scratch HOME with non-essential traffic off. The answer is total: a missing or failing binary yields the hint rows and the registry reports `source: manifest` with the frozen `verifiedAgainst` stamp rather than a live claim. One cached single-flight capture per (scope, binary identity) lives an hour (a minute for failures); `harnessBinaryIdentity` in core keys it and the `--help` effort memo by realpath, inode, size and mtime, so an in-place CLI update is re-read without a daemon restart; a run whose env patch carries a PATH has its effort ladder, readonly flag set and `--version` read from the binary that PATH selects. The manifest declares `model_inventory_absence: "advisory"` and freezes `known_models_verified_against` at the literal 2.1.261. `HarnessModel` gains optional `origin` and `resolved_model` (absent = live; producers that predate the field need no change); `claudexor models` prints resolutions and hint marks.

  Invariants: INV-104 governs the declaration (amended in the sibling commit); INV-020/INV-022 hold (both new fields have a producer and readers).

- 7ab3c95: Pin the managed harness installer to Claude Code 2.1.281 and Codex 0.156.1, so a fresh managed Codex install can run GPT-6 Sol and GPT-6 Luna, which Codex 0.153.3 neither lists nor runs on a ChatGPT account. The Codex effort snapshot and manifest hints add both models from a live 0.156.1 `model/list` capture (the default stays GPT-6 Astra; older ladders are kept under the snapshot's union rule), and the Claude `--help` effort ladder was re-captured from 2.1.281 unchanged. Stream recordings that need no paid call and no credentials were re-recorded from the pinned binaries; recordings that need a paid live run or a real vendor incident keep the version they were captured from. The Claude known-model hint list keeps its last actual verification stamp (2.1.261) instead of following the pin. An already-installed CLI is not replaced; on an install that keeps 0.153.3 / 2.1.261 the recorded effort snapshot no longer vouches for that CLI, so a run whose live effort probe fails proceeds at the vendor default with the ignored-settings disclosure (INV-105).
- Updated dependencies [2c024ac]
- Updated dependencies [7e615b6]
- Updated dependencies [fb42a94]
  - @claudexor/core@3.14.0
  - @claudexor/schema@3.14.0
  - @claudexor/secrets@3.14.0
  - @claudexor/util@3.14.0

## 3.13.0

### Patch Changes

- @claudexor/core@3.13.0
- @claudexor/schema@3.13.0
- @claudexor/secrets@3.13.0
- @claudexor/util@3.13.0

## 3.12.10

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.10
  - @claudexor/core@3.12.10
  - @claudexor/secrets@3.12.10
  - @claudexor/util@3.12.10

## 3.12.9

### Patch Changes

- Updated dependencies [125aea9]
  - @claudexor/schema@3.12.9
  - @claudexor/core@3.12.9
  - @claudexor/secrets@3.12.9
  - @claudexor/util@3.12.9

## 3.12.8

### Patch Changes

- @claudexor/core@3.12.8
- @claudexor/schema@3.12.8
- @claudexor/secrets@3.12.8
- @claudexor/util@3.12.8

## 3.12.7

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.7
  - @claudexor/core@3.12.7
  - @claudexor/secrets@3.12.7
  - @claudexor/util@3.12.7

## 3.12.6

### Patch Changes

- @claudexor/core@3.12.6
- @claudexor/schema@3.12.6
- @claudexor/secrets@3.12.6
- @claudexor/util@3.12.6

## 3.12.5

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.5
  - @claudexor/core@3.12.5
  - @claudexor/secrets@3.12.5
  - @claudexor/util@3.12.5

## 3.12.4

### Patch Changes

- @claudexor/core@3.12.4
- @claudexor/schema@3.12.4
- @claudexor/secrets@3.12.4
- @claudexor/util@3.12.4

## 3.12.3

### Patch Changes

- @claudexor/core@3.12.3
- @claudexor/schema@3.12.3
- @claudexor/secrets@3.12.3
- @claudexor/util@3.12.3

## 3.12.2

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.2
  - @claudexor/core@3.12.2
  - @claudexor/secrets@3.12.2
  - @claudexor/util@3.12.2

## 3.12.1

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.1
  - @claudexor/core@3.12.1
  - @claudexor/secrets@3.12.1
  - @claudexor/util@3.12.1

## 3.12.0

### Patch Changes

- Updated dependencies [217d53f]
  - @claudexor/schema@3.12.0
  - @claudexor/core@3.12.0
  - @claudexor/secrets@3.12.0
  - @claudexor/util@3.12.0

## 3.11.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.11.0
  - @claudexor/core@3.11.0
  - @claudexor/secrets@3.11.0
  - @claudexor/util@3.11.0

## 3.10.5

### Patch Changes

- @claudexor/core@3.10.5
- @claudexor/schema@3.10.5
- @claudexor/secrets@3.10.5
- @claudexor/util@3.10.5

## 3.10.4

### Patch Changes

- Codex model operations carry the caller's live `x-codex-turn-state` transport continuation on the existing route-bound opaque envelope (opt-in per request, first successful header captured before the body, replayed unchanged on the matching route, empty on a changed route). Attempt telemetry, run telemetry and run summaries gain an additive normalized `input_token_usage` / `inputTokenUsage` object (complete input total, cache reads, cache writes; null stays unknown) folded strictly across contributions; legacy token fields keep their harness-specific meanings.
- Updated dependencies
  - @claudexor/schema@3.10.4
  - @claudexor/core@3.10.4
  - @claudexor/secrets@3.10.4
  - @claudexor/util@3.10.4

## 3.10.3

### Patch Changes

- @claudexor/core@3.10.3
- @claudexor/schema@3.10.3
- @claudexor/secrets@3.10.3
- @claudexor/util@3.10.3

## 3.10.2

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.2
  - @claudexor/core@3.10.2
  - @claudexor/secrets@3.10.2
  - @claudexor/util@3.10.2

## 3.10.1

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.1
  - @claudexor/core@3.10.1
  - @claudexor/secrets@3.10.1
  - @claudexor/util@3.10.1

## 3.10.0

### Patch Changes

- Updated dependencies
  - @claudexor/core@3.10.0
  - @claudexor/schema@3.10.0
  - @claudexor/secrets@3.10.0
  - @claudexor/util@3.10.0

## 3.9.8

### Patch Changes

- Pin Claude Code 2.1.261 so Fable 5.1 is runnable through the managed installer, and refresh its effort and native protocol recordings. Preserve historical asynchronous MCP startup coverage separately from current connection evidence.
- 069c6e3: Admit `claude-fable-5-1` (Claude Fable 5.1) to the Claude manifest known-model list, so an explicit Fable 5.1 pin is accepted and the Fable weekly window names the id; the model itself requires Claude Code 2.1.251 or newer.
- Updated dependencies
  - @claudexor/schema@3.9.8
  - @claudexor/core@3.9.8
  - @claudexor/secrets@3.9.8
  - @claudexor/util@3.9.8

## 3.9.7

### Patch Changes

- @claudexor/core@3.9.7
- @claudexor/schema@3.9.7
- @claudexor/secrets@3.9.7
- @claudexor/util@3.9.7

## 3.9.6

### Patch Changes

- @claudexor/core@3.9.6
- @claudexor/schema@3.9.6
- @claudexor/secrets@3.9.6
- @claudexor/util@3.9.6

## 3.9.5

### Patch Changes

- @claudexor/core@3.9.5
- @claudexor/schema@3.9.5
- @claudexor/secrets@3.9.5
- @claudexor/util@3.9.5

## 3.9.4

### Patch Changes

- @claudexor/core@3.9.4
- @claudexor/schema@3.9.4
- @claudexor/secrets@3.9.4
- @claudexor/util@3.9.4

## 3.9.3

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.9.3
  - @claudexor/core@3.9.3
  - @claudexor/secrets@3.9.3
  - @claudexor/util@3.9.3

## 3.9.2

### Patch Changes

- 14e1dd3: Refresh expired Claude subscription credentials through Claude Code before reading quota, without sending a model prompt or taking custody of refresh tokens.
  - @claudexor/core@3.9.2
  - @claudexor/schema@3.9.2
  - @claudexor/secrets@3.9.2
  - @claudexor/util@3.9.2

## 3.9.1

### Patch Changes

- @claudexor/core@3.9.1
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
  - @claudexor/core@3.9.0
  - @claudexor/secrets@3.9.0
  - @claudexor/util@3.9.0

## 3.8.4

### Patch Changes

- @claudexor/core@3.8.4
- @claudexor/schema@3.8.4
- @claudexor/secrets@3.8.4
- @claudexor/util@3.8.4

## 3.8.3

### Patch Changes

- @claudexor/core@3.8.3
- @claudexor/schema@3.8.3
- @claudexor/secrets@3.8.3
- @claudexor/util@3.8.3

## 3.8.2

### Patch Changes

- fc15ea8: Keep transient Claude native auth-status transport failures typed as unknown,
  with bounded retry and last-known-good disclosure instead of a false logout.
  - @claudexor/core@3.8.2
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
  - @claudexor/core@3.8.1
  - @claudexor/schema@3.8.1
  - @claudexor/util@3.8.1
  - @claudexor/secrets@3.8.1

## 3.8.0

### Patch Changes

- 6054b7d: Make credential-profile custody and managed setup login platform-aware, with an exact Windows Antigravity one-binding policy, vendor-proven doctor/quota results, durable ambiguity handling, and host-resolved terminal capability projection.
- Updated dependencies [6054b7d]
  - @claudexor/schema@3.8.0
  - @claudexor/core@3.8.0
  - @claudexor/secrets@3.8.0
  - @claudexor/util@3.8.0

## 3.7.0

### Patch Changes

- @claudexor/core@3.7.0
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
  - @claudexor/core@3.6.0
  - @claudexor/secrets@3.6.0
  - @claudexor/util@3.6.0

## 3.5.0

### Patch Changes

- Updated dependencies [2316ef8]
  - @claudexor/util@3.5.0
  - @claudexor/core@3.5.0
  - @claudexor/schema@3.5.0
  - @claudexor/secrets@3.5.0

## 3.4.2

### Patch Changes

- @claudexor/core@3.4.2
- @claudexor/schema@3.4.2
- @claudexor/secrets@3.4.2
- @claudexor/util@3.4.2

## 3.4.1

### Patch Changes

- @claudexor/core@3.4.1
- @claudexor/schema@3.4.1
- @claudexor/secrets@3.4.1
- @claudexor/util@3.4.1

## 3.4.0

### Patch Changes

- @claudexor/core@3.4.0
- @claudexor/schema@3.4.0
- @claudexor/secrets@3.4.0
- @claudexor/util@3.4.0

## 3.3.16

### Patch Changes

- @claudexor/core@3.3.16
- @claudexor/schema@3.3.16
- @claudexor/secrets@3.3.16
- @claudexor/util@3.3.16

## 3.3.15

### Patch Changes

- @claudexor/core@3.3.15
- @claudexor/schema@3.3.15
- @claudexor/secrets@3.3.15
- @claudexor/util@3.3.15

## 3.3.14

### Patch Changes

- @claudexor/core@3.3.14
- @claudexor/schema@3.3.14
- @claudexor/secrets@3.3.14
- @claudexor/util@3.3.14

## 3.3.13

### Patch Changes

- @claudexor/core@3.3.13
- @claudexor/schema@3.3.13
- @claudexor/secrets@3.3.13
- @claudexor/util@3.3.13

## 3.3.12

### Patch Changes

- @claudexor/core@3.3.12
- @claudexor/schema@3.3.12
- @claudexor/secrets@3.3.12
- @claudexor/util@3.3.12

## 3.3.0

### Patch Changes

- @claudexor/core@3.3.0
- @claudexor/schema@3.3.0
- @claudexor/secrets@3.3.0
- @claudexor/util@3.3.0

## 3.2.1

### Patch Changes

- Keep `allowed_warning` advisory and project proven quota/rejection family names onto verified model aliases.
- @claudexor/core@3.2.1
- @claudexor/schema@3.2.1
- @claudexor/secrets@3.2.1
- @claudexor/util@3.2.1

## 3.2.0

### Patch Changes

- Emit typed retry and status signals and keep interactive wait, answer, and cancellation semantics aligned with the shared run contract.
- The known-model list is a strict catalog verified against the installed vendor CLI, with the catalog and its verified-against stamp moved into capability-profile.ts.
- @claudexor/core@3.2.0
- @claudexor/schema@3.2.0
- @claudexor/secrets@3.2.0
- @claudexor/util@3.2.0

## 3.1.2

### Patch Changes

- Restore Delegate in packaged installs through the exact daemon self-entry; enforce required MCP startup, bounded shared parent/child budget and cancellation authority, typed lineage and degradation receipts, and durable CLI/macOS projections across reload and reconnect.
- Updated dependencies
  - @claudexor/core@3.1.2
  - @claudexor/schema@3.1.2
  - @claudexor/secrets@3.1.2
  - @claudexor/util@3.1.2

## 3.1.1

### Patch Changes

- Effort ladders are per (harness, model) and follow the vendor-advertised order.
  Levels are discovered live from each CLI (with a snapshot fallback when a probe
  is unavailable), the full official vocabularies are supported, and a level the
  run cannot honor is disclosed instead of silently clamped. A profile-scoped run
  is no longer held to the default account's ladder, and hint-less runs resolve
  against the default model's own ladder.
- Updated dependencies
- Updated dependencies
  - @claudexor/core@3.1.1
  - @claudexor/schema@3.1.1
  - @claudexor/secrets@3.1.1
  - @claudexor/util@3.1.1

## 3.1.0

### Patch Changes

- Updated dependencies [c3b7ece]
- Updated dependencies [6e36993]
  - @claudexor/schema@3.1.0
  - @claudexor/core@3.1.0
  - @claudexor/secrets@3.1.0
  - @claudexor/util@3.1.0

## 3.0.3

### Patch Changes

- @claudexor/core@3.0.3
- @claudexor/schema@3.0.3
- @claudexor/secrets@3.0.3
- @claudexor/util@3.0.3

## 3.0.0

### Patch Changes

- @claudexor/core@3.0.0
- @claudexor/schema@3.0.0
- @claudexor/secrets@3.0.0
- @claudexor/util@3.0.0

## 2.1.3

### Patch Changes

- @claudexor/core@2.1.3
- @claudexor/schema@2.1.3
- @claudexor/secrets@2.1.3
- @claudexor/util@2.1.3

## 2.1.2

### Patch Changes

- @claudexor/core@2.1.2
- @claudexor/schema@2.1.2
- @claudexor/secrets@2.1.2
- @claudexor/util@2.1.2

## 2.1.1

### Patch Changes

- @claudexor/core@2.1.1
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
  - @claudexor/core@2.1.0
  - @claudexor/secrets@2.1.0
  - @claudexor/util@2.1.0

## 2.0.2

### Patch Changes

- @claudexor/core@2.0.2
- @claudexor/schema@2.0.2
- @claudexor/secrets@2.0.2
- @claudexor/util@2.0.2

## 2.0.1

### Patch Changes

- @claudexor/core@2.0.1
- @claudexor/schema@2.0.1
- @claudexor/secrets@2.0.1
- @claudexor/util@2.0.1

## 2.0.0

### Patch Changes

- @claudexor/core@2.0.0
- @claudexor/schema@2.0.0
- @claudexor/secrets@2.0.0
- @claudexor/util@2.0.0

## 0.15.0

See the root CHANGELOG.md v0.15.0 entry (stabilization program release: concept freeze, model governance, run honesty, routing/output reality, per-commit review gate, MCP/ACP surface upgrade + integration suite).

## 0.14.1

### Patch Changes

- Updated dependencies
  - @claudexor/core@0.14.1
  - @claudexor/schema@0.14.1
  - @claudexor/secrets@0.14.1
  - @claudexor/util@0.14.1

## 0.14.0

### Patch Changes

- @claudexor/core@0.14.0
- @claudexor/schema@0.14.0
- @claudexor/secrets@0.14.0
- @claudexor/util@0.14.0

## 0.13.3

### Patch Changes

- @claudexor/core@0.13.3
- @claudexor/schema@0.13.3
- @claudexor/secrets@0.13.3
- @claudexor/util@0.13.3

## 0.12.1

### Patch Changes

- @claudexor/core@0.12.1
- @claudexor/schema@0.12.1
- @claudexor/secrets@0.12.1
- @claudexor/util@0.12.1
