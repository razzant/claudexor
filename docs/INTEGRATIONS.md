# Claudexor Integrations

This document is for tools, editors, and agents that want to drive Claudexor as a
local control plane. It describes the current integration surfaces and their
stability tier (the tiers are defined by "Stability at 2.0" in the repository
README). It is not a future target spec, and it is not contributor workflow for
changing Claudexor.

## Surface Matrix

| Surface | Current role | Stability |
|---|---|---|
| CLI | Human and automation entrypoint: run verbs (init, ask — `--deep-scan` for the research sweep — agent — `--delegate` for the delegation belt — best-of, plan, create), run inspection/recovery (inspect, follow, thread, runs-wait, task-group-runs, next-message, next-message-read, retry, run-again, apply, decision, review, thread-retire), attachment ingress (store-identity, upload-import, upload-create, upload-import-local, upload-status, upload-finalize, upload-cancel), ops (project, models, harness, scanner, doctor, quota, account-reset, [account-credits](#account-credit-consent), accounts, plugin, daemon, gc, auth, secrets, profiles, settings, trust, setup, remote, release), and agent introspection (capabilities, about, `help --json`). `runs-wait` observes existing handles read-only through `--targets-json` and optional `--wait-ms`, with `--json` or `--json-stream` output. `task-group-runs` reads one bounded retained group page. `next-message` creates, replaces or clears an authorized one-shot draft; `next-message-read` reads its bounded content and editing handles. | Stable contract: the verb/flag surface (`help --json`) and `--json` output keys on run paths (add-only). JSON support exists on primary machine-readable paths, not every subcommand. |
| Daemon and control API | Local durable queue, Agent runs, caller-owned model and image operations, artifacts, SSE events, settings, harness status, secrets metadata, apply, and run control. | Stable contract: endpoints and DTOs per `docs/reference/endpoints.json` + generated schemas (add-only fields). Loopback + bearer token only. |
| MCP server | Exposes Claudexor tools to MCP clients. `claudexor_runs_wait` projects the same read-only observation with `targets: [{runId, seen?}]` and optional `waitMs`. | Stable contract: the tool set with input/output schemas. Tool list follows the implementation, not old docs. |
| ACP server | Lets compatible editors or agents talk to Claudexor as a local agent surface. | Experimental (may change in minors, disclosed in the CHANGELOG). |
| Host plugins | `claudexor plugin` manages Claude Code, Codex, Cursor, and OpenCode installs. Claude Code, Cursor, Copilot, Hermes, Pi, and OpenClaw can also load [portable packages](#portable-agent-skill-and-host-packages). | Experimental file layout. Use `claudexor plugin repair <host>` for a managed install and the host's package manager for a portable install. |
| Engine runtime closure | Node-free release artifact containing reviewed daemon and CLI entrypoints for a host that owns its daemon lifecycle, such as [Ouroboros](https://github.com/razzant/ouroboros). | Exact-pin contract: one link-free archive and the existing signed runtime manifest; the host supplies the tested Node runtime and verifies archive plus `--probe` identity. |

Browser requests on ordinary single-candidate Auto Agent runs use the engine's
[Browser eligibility projection](ARCHITECTURE.md#4-routing). Explicit route
controls retain their existing meaning, including inherited thread selections
and the route group inherited by HTTP `continueFrom`. Browser itself is not an
inherited continuation group; MCP run continuation has no Browser override.
Deterministic source tests cover routing and adapter spec wiring, not native
Browser navigation or rendered app behavior.

## Caller-Owned Model Operations

Callers that own their conversation and tools use the authenticated model
operation API. Codex supplies raw-model inference. Claude Code is an optional
second source that an operator turns on explicitly (see
[Claude Code model source](#claude-code-model-source)); other harnesses expose
Agent capabilities. The catalog and generated schemas define upload purpose,
account metadata, request and result shapes, status, cancellation and ACK.
Discover `typedRefusals` on the create operation before requesting
[typed content refusals](MODEL_CAPABILITY_ROUTING.md#content-refusals). Only the
caller executes proposed functions.

For **inline input such as audio**, check that `GET /v2/operations` lists the
`includeInputClasses` query parameter on `GET /v2/model-sources`. Only then
request `view=accounts&includeInputClasses=true` and read
`sources[].inputClasses`; every source carries the list, empty when it declares
none. Without this opt-in the source responses keep their previous shapes. Each
class gives `mime_types`, `max_bytes` (decoded bytes per block), `max_count`
(blocks in the whole request, history included), `transport` and the message
`roles` that may carry it. An optional `max_turn_bytes` gives a combined media
bound for a request using that class. This is a structural declaration;
version checks and model or account acceptance are separate.

Codex declares WAV, MP3, M4A, WebM audio and Ogg audio, up to 52,428,800 decoded
bytes (50 MiB) per block and 128 blocks across the request, in `user` and `tool`
messages. Send each clip as
`{"type":"input_audio","input_audio":{"format":"wav","data":"<base64>"}}`, with
`format` set to `wav`, `mp3`, `m4a`, `webm` or `ogg`, in the same resource as
text and `image_url`. The parts keep their order, including in a tool call's
`function_call_output`. Use standard padded base64, without a URL prefix or
whitespace. WAV must be complete 16-bit integer PCM at its own rate and channel
count: one `fmt ` chunk before a nonempty `data` chunk of whole frames; extra
chunks and streamed writer's unknown sizes are accepted. WAV longer than 20
minutes fails locally with the clip's duration. For the other formats the
adapter checks the leading container signature and forwards the unchanged
recording; the provider validates decodability and duration.
Responses also limits the combined audio of a request by its own measure (the
upstream Codex client budgets about 23 minutes in total). That refusal arrives
as `invalid_request` with `vendorCode` `audio_too_large`; which history audio to
drop is the caller's choice. Assistant messages and native replay cannot carry
input audio. An input this source cannot take fails before dispatch as
`unsupported_input` (not retryable), and nothing is sent. Its context gives
`messageIndex` and `partIndex` of the first such part, a `reason`
(`audio_type`, `audio_form`, `audio_encoding`, `audio_too_large`,
`audio_too_long`, `too_many_audio`, `audio_role`, `image_form`, `image_detail`,
`image_role` or `content_type`), any limit it broke, and `modelInput`:
`encoding_invalid`, `limit_exceeded`, `role_unsupported` or `source_undeclared`.
It never repeats the data. Ask again without that part, or convert it first: a
24-bit WAV, for example, must become 16-bit. A malformed request that no input
caused stays `invalid_request`. A provider refusal is returned without a
text-only retry.
The caller owns frame selection and transcoding; this does not add video
transport.

To refuse a request before generation unless the account declares its input,
add `inputRequirements` to the `ModelCallRequest` resource. An engine listing
`includeInputClasses` accepts the field; an older one rejects the resource as
`model_request_invalid`. `modalities` names each required kind exactly as
catalog `inputModalities` spell it (Codex catalogs use `text`, `image` and `audio`).
With `account.mode: "pin"` also send `accountFingerprint`, as
`GET /v2/model-sources/:id/models` returns it with `credentialProfileId` set to
that profile; with Auto omit it. The engine then requires a live provider read of
the selected account's catalog, never a remembered one, to list the requested
model once and declare every named kind. Auto passes over accounts that cannot
prove it in its usual order; Pin never moves. Nothing is sent on failure:
`input_requirements_unmet` (not retryable) names the reason in its context's
`inputRequirement` (`model_unlisted`, `model_ambiguous`,
`modalities_unknown`, `modalities_missing` with `declaredModalities` and
`missingModalities`, `catalog_unverified` or `account_unknown`), and when no
Auto account proves it, `unmetAccounts` gives each account's reason.
`auth_changed` means the pinned profile now answers for another account:
discover its fingerprint again. Quota, sign-in and unreachable catalogs keep
their own refusals, a requirement that breaks the pin and Auto rule fails
creation as `model_request_invalid`, and a correlated retry must repeat it.
Without the field a catalog miss stays advisory and no extra read is made.

Keep the operation id to recover an unacknowledged reply within 30 days of
readiness, or a settled receipt within 24 hours of acknowledgement or expiry.
A later miss leaves dispatch unknown. Accept the digest-bound result into
local history before acknowledging custody. See [lifecycle and
capacity](ARCHITECTURE.md#caller-owned-model-operations) and [transport
limitations](FEATURES.md).

If a create response is lost before you receive the operation id, discover
`POST /v2/model-operations/lookup` in `GET /v2/operations`. Send the original
`Idempotency-Key`, create body (including the original `creditApproval`, if
present), and create query flags. The endpoint reads the accepted command only;
it neither checks nor releases the uploaded bytes, even if the input was already
released. A hit returns `200 ControlModelOperationDetail` with the same id and
current result custody. `X-Claudexor-Account-Credits: 1` exposes any recorded
`dispatch.creditAdmission`, even after consent is revoked; the header does not
authorize spending. With the id, use the ordinary detail and result GETs.

`409 idempotency_conflict` means the key names a different request.
`404 model_operation_not_found` only means this read found no retained command;
the first request may still be in flight, or its receipt may have expired. If a
potentially paid create has an unknown outcome, neither a miss, an unavailable
lookup nor a downgrade to an engine without it permits another create POST.
An older strict engine may also return 404 for a retained operation created
with `creditApproval`, even if the send used included usage. Use a supporting
engine to recover it within retention; the 404 is not evidence of data loss.

For images, discover `requestKind=image` on the create operation and the
source's `imageGeneration` facet in the accounts view. The query value is the
string `image`; the create descriptor's description names the separate generated
payload contracts. Upload an
[`ImageCallRequest`](../packages/schema/generated/ImageCallRequest.schema.json),
then recover and acknowledge the
[`ImageCallResult`](../packages/schema/generated/ImageCallResult.schema.json) through the same operation
identity and whole-result digest. Decode images into caller-owned files before
ACK; keep base64 out of model text and make viewing or sending a separate action.
The [image contract](ARCHITECTURE.md#image-generation-and-editing) owns request,
quota, provenance and uncertainty semantics. Live qualification is one real-adapter
generate and edit on one managed account, made before the SQL store; the
[feature ledger](FEATURES.md) lists the rest.

Selected-account discovery can negotiate `includeAdmission=true` with an exact
`requestedModel`. Its `admission` reports the source's inventory-absence policy
after account admission: Codex and Claude Code permit an explicit model absent
from a successful catalog. Keep unknown model metadata unknown, and keep
acquisition failures distinct. The response adds declared client-version facts; without the opt-in,
the legacy envelope remains unchanged. This is permission to attempt, not evidence
that a generation completed or that an older uncertain request can be replayed.
For credit-aware catalog selection, negotiate the optional `creditClient`
parameter and use it only with an exact `requestedModel` on selected-account
discovery (not `view=accounts`). It reads that client's saved grants for catalog
selection; a later generation still needs its own [approval](#account-credit-consent).

Processing uses the optional `processingPreference` contract and the
[single advisory rule](DEVELOPMENT.md#processing-preference). Discover account
view support from the existing operation catalog before requesting `view=accounts`;
preserve per-account models, capability evidence and observation provenance.
Keep legacy request shapes when the parameter is not advertised. The exact wire
forms and admission distinction live in [ARCHITECTURE](ARCHITECTURE.md#processing-and-account-catalogs).
Strict readers must accept `ultrafast` in processing enums even without an
explicit Ultrafast request: Claude, Codex and Cursor capability rows advertise
the preference, and Codex receipts can name an inherited or observed native
Ultrafast tier.
A confirmed processing refusal may authorize a separate caller-owned Standard
request/reservation; it does not erase the first operation's physical dispatch
or permit retrying an unknown outcome.

The native prompt-cache lifetime is the optional `promptCacheTtl` run control.
Send `5m` or `1h` only when the routed harness row of `GET /v2/agent-capabilities`
lists that exact value in `promptCacheTtls`; omit the key for Default, and for
engines whose catalog lacks it, because the run and thread-turn requests are
strict. Continuations follow the `continueFrom` inheritance rule in
[ARCHITECTURE](ARCHITECTURE.md#7-control-api). Read the requested, configured and observed facts from the
attempt receipt described in [ARCHITECTURE](ARCHITECTURE.md#prompt-cache-lifetime);
a configured lifetime is not proof that the provider applied it.

Effort preferences resolve in the engine at the final model/account/harness.
Embedding callers preserve the original request and consume the typed
receipt; they do not duplicate adaptation or parse disclosure text. A caller
may send any word of the shared preference order (`none`, `minimal`, `low`,
`medium`, `high`, `xhigh`, `max`, `ultra`) to any route: the route's own vendor
order ranks every word it lists, the shared order only places one it does not,
and the receipt reports `downward`, `floor` or `omitted` instead of a refusal.
A word neither order knows is refused only on a route that has a native effort
knob. On Cursor and Antigravity the level is a token of the model id, so the
same word selects the listed variant of the requested model's family from the
running account's inventory: read the requested id from the model hint, the
final id from the processing receipt's `submittedNative`, and the level from
the effort receipt (`parameter: --model`); an id that cannot be placed stays
unchanged with an `omitted` receipt. To choose the family and the level
separately, store the model `family/<key>` with an effort: each spawn resolves
it to the member its account lists or refuses with `model_selection_required`.
A bare `continueFrom` keeps the selector and level of each inherited family or
Cursor context lane, even after Settings changes. A scalar `effort` or a lane's
`efforts` entry can restate its effort; a contradicting level for a Cursor
context selector refuses before send. `model` or `models` replaces the whole
inherited model group, including these selector levels. MCP
`claudexor_run_continue` takes no model. Exact Retry also keeps the recorded
Cursor selector and falls back to its own level if no effort was recorded.
`GET /v2/harnesses/:id/models` with `view=accounts&includeModelFamilies=true`
lists `accounts[].catalog.modelFamilies` (`selector`, `label`, `effortLevels`,
`members[{effort, id}]`); without the flag the account view keeps its earlier
strict shape, and the flag without `view=accounts` is a 400. On Cursor,
`context/<context>/<level id>` (for example `context/1m/gemini-4-neon-xhigh`)
chooses a context window and level exactly: send it with `strictModel: true`;
any explicit effort must match the level it names. The run sends
`gemini-4-neon[context=1m,reasoning_effort=xhigh]`. `includeModelContexts=true`
(also `view=accounts`, combinable with `includeModelFamilies`) adds
`accounts[].catalog.modelContexts` (`selector`, `modelId`, `nativeId`,
`context`, `label`, `effort`); absent means not read (an unanswered read is
tried again by the next request with the flag), `[]` means read with no offer,
and an offer is not a confirmed pair. Only ready native accounts supply offers.
This read does not run a diagnostic generation even for the flat list: a key
requiring one can return `catalog: null`. A larger window can cost more;
`allowPaid` cannot substitute a cheaper window. A reviewer seat with an
unpriced context selection cannot dispatch under `paid_fallback: never` or a
zero paid budget, including in standalone and sealed reviews. The same price
rule applies when the final native argument exactly matches a selector's
expansion. Among model choices, only the selector requests a separate Cursor
config folder.
Disconnecting ends the caller's read without cancelling other readers. Daemon
shutdown ends the opt-in read with a retryable `503 daemon_stopping`.

For a reviewer, use an explicit `reviewerPanel` entry on `POST /v2/runs` in
Agent mode: `{"harness":"cursor","model":"context/1m/gemini-4-neon-xhigh"}`.
The equivalent CLI option is
`--reviewer-panel-json '[{"harness":"cursor","model":"context/1m/gemini-4-neon-xhigh"}]'`.
An explicit `effort` must match the selector; add `credentialProfileId` only
to pin an account. Automatic seats judge model hints against authoritative
inventory evidence, even when considering another account. Cursor's flat
inventory lists level IDs, not the bracketed native IDs these selectors expand
to. An unlisted ID is skipped in automatic selection, so `reviewerModels` is
not a substitute for the explicit panel when choosing this window.

The [effort contract](ARCHITECTURE.md#4-routing) specifies existing result/artifact
locations, omission versus explicit `none`, and independent provider observation.
Raw model clients discover `captureEffortEvidence` (and, the same way,
`captureRoutingEvidence`) on the model-operation POST descriptor and freeze that
query choice for each operation; omission retains the legacy strict result shape. GET and ACK always use the exact stored bytes.
The shared fixture is `packages/schema/fixtures/effort-resolution.json`.

Codex raw-model catalogs list inference efforts rather than native agent modes.
An existing `ultra` preference resolves within the vendor's ordered choices to
the strongest supported ordinary generation effort (currently Astra `max`).
The effort receipt preserves `requested: ultra`, the prepared value and independent
provider observation; it discloses that raw calls do not execute native automatic
delegation. Native Codex sessions retain their full Ultra mode.
For an unlisted raw model, ordinary explicit effort is forwarded exactly with
adapter-sourced submission evidence and unconfirmed model support. Ultra cannot
be mapped without a known generation ladder and returns an unsupported-option
refusal; an account's unrelated model ladder is not a substitute.

### Claude Code model source

For your own local use, set `CLAUDEXOR_CLAUDE_MODEL_SOURCE=on` in your daemon's
environment and restart it. This enables `claude` for **all authenticated clients
of that daemon**, including any connected through a tunnel. Keep the daemon and
its token private. Without this opt-in `GET /v2/model-sources` omits `claude`
and requests for it return `model_source_unavailable`.

Check that your account and deployment are authorized before enabling this.
Anthropic's
[credential rules](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)
distinguish individual use from routing requests for other users, and its
[Agent SDK terms](https://code.claude.com/docs/en/agent-sdk/overview#get-started)
require prior approval to offer claude.ai login or rate limits in another
product. Claudexor provides no such approval. Do not offer access to others.

The source admits only a managed claude.ai sign-in held by a Claudexor profile.
Create it in a terminal with `claudexor auth login claude` for the default
profile, or with `claudexor profiles add claude <profile-id>` followed by
`claudexor profiles login claude <profile-id>` for another account. The latter
attaches a daemon setup job (`client_pty`) to the same interactive terminal.
The CLI's ordinary home login and API-key or OAuth-token profiles are ineligible.
Each step launches the user's unmodified `claude` once for inference, without
its tools, settings sources or session persistence. Only that CLI may
retry, continue an interrupted reply or correct structured output inside the
launch ([INV-014](../CLAUDEXOR_BIBLE.md)). The source opt-in and
[Extra usage permission](#account-credit-consent) are independent. Claude can
start charging within that launch. See the
[operation lifecycle](ARCHITECTURE.md#caller-owned-model-operations).

- Allow for startup latency. A healthy step can first run three `auth status`
  checks (account admission, catalog and dispatch) and a prompt-free picker
  read. Auto ranks the connected logins by what is already known and stops at
  the first that is signed in and lists the model, so their number alone adds
  nothing. Each login passed over adds its own check, and its picker read if it
  is signed in. Send a selector exactly as a catalog row's `id` shows it: for
  one the first login does not list, such as `opus` where the row is
  `opus[1m]`, every step checks and reads the others until one lists it, and
  all of them if none does. `opus` and `opus[1m]` can differ in context window,
  so the engine does not replace one with the other. Cold preparation
  may also query `--help` and `--version` with provider keys and selectors
  removed. Only the inference launch receives the conversation.
- Repeats can consume extra quota. The CLI's `usage` may omit auxiliary calls
  included in `total_cost_usd`. A helper in `modelUsage` need not be the answering
  model. On visible repeats, `cost.provenance` lists reported responses, retries,
  continuations and the last input when known. Billing stays `unknown`.
  `valuationUsd` is null unless every model reports a list-price basis.
- A cut and resumed reply returns `incomplete` without a message. The stream
  cannot tell a continuation from a fresh answer. You decide whether to retry.
- The `apiError` field in `problem.context` identifies `connection_failed` or
  `no_response` only on a complete, non-cancelled stream with one terminal API
  error and a null or absent HTTP status. More specific outcomes such as a
  content refusal take precedence. For either symptom, `problem.code` and
  `failure.cause` are `transport_unknown`. A connection failure may add `errorCode` in
  the same context (`ECONNRESET`, `ENOTFOUND` or `ECONNREFUSED`). Both return
  no message and `retryable: false`. The outcome is `unknown` or, after generation
  started, `incomplete`. Even with zero reported usage and no visible retries, delivery
  remains uncertain.
- A conversation that is too long returns `context_overflow` (`failure.cause`
  `context_overflow`, scope `request`), so shorten it before the next
  operation; `terminalReason` tells the two refusals apart. `blocking_limit` is
  the CLI's own size check, normally before it sends anything. It does not count
  the system prompt, so leading system messages reach the provider at any size.
  `prompt_too_long` is the provider's HTTP 400. Read the code whatever the
  `outcome` is. The outcome is `failed`, with generation `not_started`, when
  nothing in the stream points to an earlier request. After an attempt that the
  CLI repeated, a compaction it began, a line that could not be read or a result
  that counts input or any model's tokens it is `unknown`, as it is for a
  `blocking_limit` whose result does not itself count zero use, and after output
  `incomplete`: the size refusal stands, but an earlier request may have used quota.
- If `post:model-operations` in `GET /v2/operations` advertises
  `includeModelLimits`, create the operation with `includeModelLimits=true` to
  receive `modelLimits` in its result; without it the result keeps its earlier
  shape. It gives the `contextWindow` and `maxOutputTokens` that
  the installed CLI states for the answering `model` on that login, not a
  provider measurement. A request refused before generating names none, and
  neither does a model whose price the CLI does not know, because it reports
  assumed numbers for those. Numbers stated for another context selector than you
  selected are left out too. `model` is the CLI's own row name and may lack the
  `[1m]` you asked with.
- `firstInputTokens` in `modelLimits`, when present, is the input the provider counted
  for the first response of that launch, cache reads and writes included. Use it
  to calibrate your own estimate of how large a request becomes. Do not use
  `usage.input_tokens` for that: it is the total of the launch and grows with
  every internal correction. The field is neither a billing total nor a count of
  requests, and catalogs never repeat it. It is absent after a retry, a resumed
  reply or a model substitution and whenever the stream's own counts do not add
  up, so treat a missing value as unknown and keep your last calibration.
- Functions travel as text. A structured reply is accepted only from the CLI's
  native structured-output carrier, which enforces one fixed top-level shape.
  The engine also checks declared function names, object arguments and required
  properties, so validate arguments against your own schema before executing a
  call. A function with `strict: true` is refused as `unsupported_parameter`
  while functions are offered (`toolChoice: "none"` omits them).
- The raw source takes inline images and PDF in `user` and `tool` messages.
  Send images as base64 data URLs
  (PNG, JPEG, GIF or WebP, at most 5 MiB each and 20 per request including
  history, `detail` omitted or `auto`). For PDF on Claude Code 2.1.353 or newer:
  `{"type":"file","file":{"filename":"report.pdf","file_data":"data:application/pdf;base64,…"}}`
  or `{"type":"input_file","file_data":"data:application/pdf;base64,…"}` (optional
  `filename` in the flat form). Use canonical standard base64 with padding when
  required. The native document follows its numbered record part; the adapter
  resends history in order. At most ten PDFs per request, with a 20 MiB decoded
  limit per PDF and across all PDFs and images combined. File IDs, paths, other
  file types and remote URLs are refused before launch. An input this source
  cannot take fails as `unsupported_input` (not retryable) with a `reason` and the
  same `modelInput` words as [Codex audio](#caller-owned-model-operations), and
  nothing is sent. `messageIndex` and `partIndex` name the part at fault. They are
  absent when no single part is: `too_many_images`, `pdf_media_too_large` (the
  combined limit) and `pdf_cli_version` (Claude Code is too old for PDF). An image
  or PDF whose bytes are damaged or not what they claim is `image_encoding` or
  `pdf_encoding`. Agent attachments use
  the separate [document ingress](#document-ingress-and-resource-references).
  The PDF wire is covered by adapter fixtures; a live raw-model read with a
  managed login remains unverified.
- `maxOutputTokens`, `temperature`, `serviceTier` and
  `processingPreference` are refused as `unsupported_parameter`; `cacheKey` is
  accepted and not applied (Codex submits it). `reasoningEffort` resolves against
  the installed CLI's `--effort` list.
- A historical `messages[].nativeContinuation`, such as a Codex turn's, is refused
  as `invalid_continuation` before dispatch: this source cannot replay it, and
  sending only the turn's text would change the input. Resend the turn without the
  field for stateless replay. The request's own `nativeContinuation` is accepted
  and ignored; the result carries null when the request carried the field.
- To let the provider reuse the history, send `options.cachePrefixMessages`: how
  many leading messages (system and developer ones included) you will send again
  unchanged in the next step. Put a clock, cost facts or anything else that
  changes per step after them. One cache breakpoint goes where they end, except
  among the leading system and developer messages: those become the system
  prompt, sent ahead of the history, and only `cacheSystemMessages` can place a
  mark between them. With `[system rules, developer "cost: $1", user, …]`, a new
  cost in the second message changes that prompt, and the whole history is
  written again even with `cachePrefixMessages: 1`. Send such a message after the
  unchanged ones. Without the option, and without `cacheSystemMessages`, only the
  system prompt is reusable: each step writes the whole history again, even if it
  only grew. The next step can read the prefix you marked when:
  - it runs on the same account with the same model, functions, `toolChoice`,
    `parallelToolCalls` and `reasoningEffort`, and starts after the previous
    reply began;
  - it repeats those messages exactly, including string versus parts;
  - its own breakpoint is at most 19 content blocks further on. A message is one
    block and each image or PDF in it adds two. Beyond that the provider does not look
    back, and the history is written again once;
  - no image or PDF was added or removed anywhere in the conversation, the tail
    included.
- To keep long instructions cached when you shorten or replace the history, send
  them as leading system messages: the system prompt is reusable without its
  history. If some of them change more often than others, put those last and send
  `options.cacheSystemMessages`: how many of the leading ones, counted from the
  first, change least. The system prompt is then cut after them and each part ends
  in a breakpoint of its own, so a change in the second part leaves the first
  reusable. With `[rules, shared notes, this task's notes, user, …]` and
  `cacheSystemMessages: 2`, another task reads the first two from the cache, and a
  step with a new history reads all three. The model reads the same text with
  blank lines at the cut. The prompt stays whole when no leading message follows
  the named ones. Decide on the option when a conversation starts: a step that
  adds or drops it writes the whole prompt again once. After a cut Claude Code's
  own last breakpoint ends your last message, so a next step that adds at most 19
  content blocks can read a history that only grew. Send `cachePrefixMessages` too
  when your last messages change in every step: its breakpoint goes before them.
  On a direct connection to Anthropic, Claude Code would mark the first part with
  `scope: "global"`. Claudexor turns that off for such a step, so both parts are
  ordinary cache entries, unless a managed policy (below) turns it on again.
- `options.promptCacheTtl` (`5m` or `1h`) is the lifetime the step asks for on
  every cache entry it writes, the CLI's own included. Omitted beside
  `cachePrefixMessages`, a lifetime set in the daemon's own environment
  applies, else `5m`; with both of them omitted the CLI's default stands, for a
  cut prompt too (one hour on a subscription within its included usage, otherwise
  five minutes). At
  [list
  prices](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#pricing)
  a five-minute write costs 1.25 times and a one-hour write 2 times uncached
  input, and a read 0.1 times or less, so an hour pays when steps are often
  more than five minutes apart. How a subscription weighs them is not
  published. `promptCacheTtl` in the result's `appliedOptions` returns the
  lifetime the usage reported when all writes had the same one. A step that sent
  any of the three options gets it, even if the option changed nothing in the
  request. Check it when you ask for an hour with a cut prompt: Claude Code sends
  that request without its `extended-cache-ttl` beta header, and whether a
  subscription still writes for an hour has not been measured.
  `usage.cached_input_tokens` and `usage.cache_write_tokens` show the effect.
- Send a cache option only if the model's `supportedOptions` lists it. An
  older engine rejects the unknown field, and Codex, which caches prefixes by
  itself, refuses all three as `unsupported_parameter`. Claude Code lists them by
  its installed version: `promptCacheTtl` from 2.1.242, `cachePrefixMessages` and
  `cacheSystemMessages` from 2.1.355. On an older one the step is served without
  the breakpoint or the cut. A count above the number of messages is refused as
  `invalid_request` on any version. Native controls in the daemon's environment
  still apply: `FORCE_PROMPT_CACHING_5M` makes every entry five minutes, and
  `DISABLE_PROMPT_CACHING` removes the breakpoint and the cut too, as does
  `DISABLE_PROMPT_CACHING_<FAMILY>` for a model of that family and for an alias
  the selected catalog does not resolve. A `CLAUDE_CODE_EXTRA_BODY` that sets
  `cache_control` itself leaves no room for the breakpoint or the cut, so the step is
  sent without them; remove it there to use them. `promptCacheTtl` still applies to
  Claude Code's own entries, while that body goes out as it is, so give both one
  lifetime: send the body's as `promptCacheTtl` in every step, and where
  `FORCE_PROMPT_CACHING_5M` is set, make the body's five minutes too. A
  `cache_control` at the top level of that body is [automatic
  caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#automatic-caching),
  five minutes unless it has a `ttl`. It falls on the request's last block, which
  Claude Code normally marks as well, and Anthropic answers HTTP 400 when the two
  lifetimes there differ, whichever is longer. The [rule for separate
  blocks](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#mixing-different-ttls)
  is looser: an hour may come before five minutes, but not after. The breakpoint and
  its shared prefix are proven with the stock CLI against a loopback provider; real
  cache hits and subscription usage have not been measured.
- An administrator's [managed policy](https://code.claude.com/docs/en/managed-settings)
  outranks the daemon's environment and everything Claudexor sets for the launch,
  and Claudexor does not read it. Where a policy turns
  `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` off, for example with `0` or an empty
  string, do not send `cacheSystemMessages`: its first part would be marked
  `scope: "global"`. Where one turns caching off, do not send
  `cachePrefixMessages`: its breakpoint would still go out. Where one fixes a cache
  lifetime, send `cachePrefixMessages` only with that lifetime as
  `promptCacheTtl`: the provider refuses the request when they differ.
- Three views list Claude models and answer different questions. A selected-account
  read of the `claude` source catalog captures the CLI picker afresh (identical
  reads in flight share one capture) and shows its live rows only, with
  `provenance: "claude_cli_initialize"` and `observedAt` set to the capture's
  start. The source's `view=accounts` instead shows each account's retained display
  observation, failures included: the first read acquires it and later reads reuse
  it with its original `observedAt` until an observed credential change, an
  explicit Accounts refresh or a restart discards it. Check `observedAt`; only the
  selected-account read is current, and it is the one a model operation selects
  on. A row shows that the picker lists the model for that login, not
  entitlement; input modalities stay unknown, and an explicit model the picker
  omits can still be attempted without `inputRequirements`. The picker names no
  limits either. After a step
  answered, a selected-account read repeats that login's last `modelLimits` on
  every row that resolves to the same exact model, with `limitsObservation`
  (`model`, `observedAt`) as the mark. Add `includeModelLimits=true` to that read
  or to `view=accounts`; otherwise the rows keep their older shape with null
  limits, even with `includeAdmission=true`. The accounts view shows what was known when it was
  retained. A sign-in change, a Claude program change or a daemon restart forgets
  the numbers. Until the first answer a caller has to size requests itself.
  The picker cannot prove `inputRequirements`: it is not a provider catalog and
  has `accountFingerprint: null`. Pin and Auto can submit inline PDFs without
  that field, using the ordinary managed-login checks and the PDF version check.
  A caller that requires positive model/account evidence receives a pre-dispatch
  refusal in either mode; `inputClasses` cannot stand in for it. The Agent catalog
  (`GET /v2/harnesses/:id/models`, id `claude`) adds frozen hint rows and caches
  for an hour, and its account view keeps retained observations. Use the Agent
  views to choose Agent models and the source views to decide what a model
  operation can run.
- A rejected window can return `subscription_window_exhausted`, with `resetsAt`
  when reported and `quotaScope` for a model-specific window. An Opus window
  also applies to `default` when the picker resolves it to Opus. A refusal of
  the whole subscription, including an organization disabling access, applies
  to every model on that login.
- With `captureFailureEvidence`, a failed or incomplete step returns the
  launch's stdout (stream-json frames, including a reply the engine withheld)
  as private `failureEvidence`. Treat it as conversation data.

## Embedded Engine Runtime

An embedding host reuses `claudexor-runtime-<version>.tar.gz`, the same closure
the macOS updater consumes. The archive contains regular files/directories only
and deliberately excludes Node while including top-level
`claudexord.bundle.cjs` and `claudexor.bundle.cjs`. A host pins its exact URL,
build SHA, SHA-256, size, protocol major, separate daemon/CLI entrypoints, and
tested Node runtime; after extraction it requires
`node claudexord.bundle.cjs --probe` to report the same version/build identity.
A host invokes
`node claudexor.bundle.cjs harness install <harness> --yes --json` with explicit
user authorization. The engine uses adapter-declared vendor installers under
the real installation HOME, preserving declared installation inputs. The host
supplies the tested Node runtime. The engine does not require npm to install
Codex, but an existing npm copy can run npm during its own Update. If the
installation relies on `NPM_CONFIG_PREFIX`, start the engine with that setting;
Codex maintenance preserves it without checking that it matches the selected copy.
Runs, doctor, login and inventory share selected-program resolution, including
exact overrides, declared vendor folders and existing standard Windows npm
entrypoints. The receipt identifies the vendor program, with its interpreter
and arguments retained by the engine when necessary.
The existing signed runtime manifest remains the
publication authority, so an embedder does not create a second artifact or
trust root.

Releases `3.8.0`, `3.9.0`, and `3.9.7` are explicit owner-authorized exceptions: their
GitHub Releases omit
the custom signed runtime and remote-runtime manifests instead of publishing
unsigned files. Existing app installs cannot use in-place engine update for
those versions, and the app cannot first-bootstrap a remote runtime from them.
Fresh signed/notarized app installs, npm packages, and reviewed embedders that
pin the exact archive URL/build SHA/SHA-256/size remain usable. The normal
signed-manifest contract above remains fail-closed for every non-exempt
release.

`harness install <id> --yes --json` ensures a runnable program, installing the
vendor's current copy when missing. `harness update <id> --yes --json` runs its
own declared updater or installs when missing. Either accepts
`--vendor-version <exact>` only where the adapter declares that capability.
An installer that changes more than the program (Cursor's on Windows) also needs
`--accept-installer-effects`, once the host has shown its user the effects that
`--dry-run --json` returns in `limitations`. Without it the response carries
`installer_effects_not_accepted`, and nothing was downloaded or started.
The valid CLI response is one JSON object: `ok`, `harness`, `dryRun` plus the
shared `HarnessMaintenanceEvidence`. Vendor output is bounded/redacted in
`progress`; streamed progress goes to stderr. Failed preparation keeps the
evidence already obtained and a typed `problem`.

For a durable host action, negotiate the maintenance routes in the operation
catalog. `GET /v2/maintenance/harnesses` returns `{observedAt, harnesses}`.
Every row supplies `selection` (path, realPath, self-reported version,
versionOutput and override provenance), `newest` (not_read, available with
version/time, or unavailable with time/problem), and `actions` (install, update,
exactVersion). Each action has `available`, a `reason` when absent,
and display-only `commands`. Exec previews contain command/args; script
previews contain URL/interpreter/args. Exact previews use `{version}` for the
caller's input, and conversion may use `{installedProgram}` for the replacement
resolved after installation. They are not an execution API.

The row's `updateAvailable` is yes, no or cannot_tell, computed by the adapter's
version scheme. Hosts must never order version strings or infer updates when a
selected build is ahead of a published pointer. `releaseNotesUrl` is a literal
vendor link or null; `operation` is the last full operation or null. Ask with
`checkLatest=true` when opening a view that shows versions or the model chooser,
on explicit check, or for an authorized caller. This reads the public source;
there is no timer. Without it, newest is the last observation or not_read.
Selection is re-observed on every read, even when newest is cached. A source
failure does not remove an available Update action.

`POST /v2/maintenance/operations` takes `{harness,target:{kind:"latest"}}` or
`{harness,target:{kind:"version",version:"1.2.3"}}` and a stable Idempotency-Key.
A repeated key/body rejoins; a changed body conflicts. This request has no field
for that consent: both actions of such an installer are unavailable in the
inventory, and a new `latest` request gets 409 `installer_effects_not_accepted`
before it is queued. Where the CLI could run one, both reasons state the effects
and the commands that accept them on the engine's machine. Acceptance returns a
handle, not completion. Read `/v2/maintenance/operations/:id` or POST its
`/cancel` route. The operation has id/harness/state/timestamps and the same
evidence as the direct CLI: phase, target, requester, installationHome,
commands, before/after/elsewhere selections, activeRunsAtStart, exitCode,
outcome, mutation, termination, limitations, progress and problem. Target
latest carries a null version; an exact target carries the requested version.
Actual commands contain binary/args/env and optional script URL/size/SHA-256;
they are acknowledged durably before execution. The run count is informational.
Cancellation can leave applied or unknown effects and never promises rollback.
Optional `profileCleanup` records planned and removed Cursor profile-copy paths.

A dry-run prepares commands and script evidence without the installation lease
or mutation. It may execute a version probe and download a script. A later
invocation can download different bytes, so display the execution receipt as
the actual command. A successful install requires the selected program to
answer its own version probe. Re-read doctor/readiness after maintenance.
Package-manager copies whose own verb only advises retain that sentence in the
result; the host must not invent a package-manager action. Windows routes cover
Claude, Codex, Cursor, Antigravity, Grok and Copilot. Cursor's serve a missing
program and the build its root launcher starts; an override, another selected copy
and a refused build get neither action, with the path and the reason. A Cursor
installer that puts no new, startable copy of its build in place returns
`program_verification_failed`, even with exit code 0 (#667). OpenCode's
second line and unattended Windows installation (#668) remain unsupported.
OpenCode commands and conversion replacements stay on 1.x; an Update that leaves
another major selected returns `program_unsupported_major` with its change kept.
On macOS and Linux, Install, conversion, and Update or an exact version of
`~/.opencode/bin/opencode` run the vendor's 1.x installer pinned to one commit,
and a repeat Install that finds another major selected returns
`program_unsupported_major` too. There a selected 2.x or a copy at that path that
does not answer is offered only an exact 1.x, a 2.x elsewhere gets no plain
Update, another `.opencode/bin` or `.local/bin` copy gets no Update or exact
version, and a link or other file at that path blocks Install. An install or
update through this script that leaves the wrong file or exact version selected, or a
plain Update that installs a known older version at that path, returns
`program_verification_failed` with the observed effect. Before hiding the npm
package, a missing version or target mismatch with its launchers masked returns
`conversion_verification_failed`. A selection change immediately after hiding
the package triggers a restore attempt and `maintenance_failed`. If the installer
also fails, its exit remains the problem and the conversion reason is recorded
as a limitation. If Update is unavailable after an interruption, run
`claudexor harness install opencode --yes` to attempt recovery.
Copilot's Windows MSI
folder is declared for runs, probes and inventory, so it is found without
restarting the engine. Copilot Update can return GitHub's unauthenticated
rate-limit refusal; that vendor sentence is the result. On Windows a vendor
command searches SystemRoot's system folders before the inherited PATH, so a
Git Bash order cannot hand an installer GNU `tar` (#680); selection and probes
keep the caller's order. If Windows keeps refusing to move a product npm copy
aside, conversion removes nothing. The problem code is that move's first error
(`EPERM`, `EACCES` or `EBUSY`); its message starts with the failed move, and
context `windowsRenameRefusal` carries `path` and `dest`, masked as the message
is, `attempts` and `elapsedMs`. `exitCode` is the last vendor command's exit, so
an exact version that succeeds after a failed installer leaves it 0; the
installer's own exit stays in the limitations.
`requiredActions` is `["retry_update"]` only when the final check finds that
npm copy at the same path and real path still answering the version it gave
just before the move; otherwise it is empty and the message states only what
was found. Offer the same operation again only on `retry_update`; the engine
never repeats it (#672). Vendor
programs live in vendor directories and are pruned by the vendor; see
[program maintenance](ARCHITECTURE.md).

Program-derived model lists, including per-account catalogs, carry
`sourceProgram: {path, version} | null`. Use that field alone to attribute the
list; null means no program supplied it, and a null version means it could not
answer. Fixture stamps, maintenance inventory and HTTP `clientVersion` are
separate facts. Passive reads reuse the answer for the same path, real path and
stat identity, including no answer. A failed ask preserves an earlier answer
from that identity. A changed file asks again; a replacement behind an unchanged
wrapper is detected when an inventory read, fresh read or native startup frame
obtains a different version; passive polls and continued missing answers do not
reveal it. There is no version TTL, and stale in-flight answers are
discarded. Native attempt evidence labels reused versions `remembered`, actual
version asks `version_probe`, absent answers `unknown`, and startup versions
`vendor_stream`. Claude, Codex and Copilot supply startup versions; Cursor,
Antigravity, Grok and OpenCode do not. Exhausted
credential pools retain a bounded/redacted last vendor error sentence.

The public [Ouroboros runtime pin](https://github.com/razzant/ouroboros/blob/ouroboros/ouroboros/claudexor_runtime_pin.json)
is a working example of that exact-version, exact-build, and checksum contract.

The host owns install location, daemon config root, process lifecycle, and
compatible rollback/recovery. Start, handshake, and stop must address the same
config root/socket; an older runtime cannot bypass the migrated store's semantic floor.
Before choosing a runtime for an existing root, read that floor with the installed
runtime's `claudexor daemon floor --json` under the same `CLAUDEXOR_CONFIG_DIR`; it needs
no daemon, and its output is the generated `DaemonFloorResponse` schema. Only `recorded`
names a floor; `none_recorded` promises no compatibility and
`unreadable` is not "no floor". A runtime without the subcommand exits 2 with an invalid
positional usage error, which is unknown, not absence.
Portable extraction alone is not a platform-support claim: Windows support
also requires a native extract, exact-Node probe, isolated daemon handshake,
and graceful-stop smoke; individual harness and login capabilities keep their
own platform evidence.

## CLI

Use CLI commands when another process can launch Claudexor and read stdout or the
artifact directory.

```bash
claudexor ask "explain the auth flow" --json
claudexor ask "google the latest release notes" --web auto --json
claudexor ask --deep-scan "map this repo's run storage" --json
claudexor agent "fix the failing parser test" --json
claudexor best-of "fix add() in src/math.js" --harness codex,claude --n 2 --json
claudexor inspect <run_id> --json
```

Not every subcommand has stable JSON output. Integrations should prefer the
daemon/control API for long-running interactive use and use CLI JSON only where
the command documents or returns machine-readable output.

A setup wizard can put the SSH runtime on an empty server with the experimental
`claudexor remote preflight <ssh-destination> --json` and
`claudexor remote install <ssh-destination> --digest <sha256> --json`. What the
digest binds, the typed refusals and how to read an unknown outcome are in
[Remote SSH execution](ARCHITECTURE.md#remote-ssh-execution).

`--web off|auto|cached|live` is the CLI-first external context policy. It is
separate from process/network sandboxing: `off` switches off each route's own
web tools, and web evidence counts typed web tool calls and engine Browser calls
only (`web.observation.network: not_measured`), so `attempted: false` says
nothing about network use. Each attempt's `route_controls` names what was
prepared for the route, just before dispatch: its web switch, the access profile,
the vendor's own access arguments and the access mechanism (only `fs_sandbox`
declares an OS file boundary, the vendor's own; `native_settings` leaves it
unknown). `native_session_started` says whether a native start was reported; `false`
never proves that no process ran. The run summary projects them as `routeControls`
(empty when no route was prepared or on older records), and text `inspect` prints
`access route`, `web route` (with the Browser's reported `browser_startup`),
`web retrieval` (naming `(page)` or `(search results)` for a verified result, and
`none` when completed web tools retrieved nothing) and `web scope` lines. See the
[route controls receipt](ARCHITECTURE.md#route-controls-receipt).
Send `X-Claudexor-Route-Receipt: 1` for the enriched route and inconclusive
account-readiness fields in HTTP run summaries, run detail and thread history.
The default wire shape remains readable by 6.2.0 clients.
`X-Claudexor-Failure-Codes: 4` adds `provider_refused` with `source: claude_stdout`
for delegated Claude Code terminal content refusals.
`X-Claudexor-Failure-Codes: 3` adds `native_attachment_unavailable` and the
transport behind possible native-media delivery, with the vendor's own refusal
(`vendor_refusal`) when it gave one. Version `2` adds
`claude_native_resume_journal_unavailable` to version `1` (`delivery_unknown`,
`provider_refused`, and `process_argument_too_large`). Unreadable codes become
`null`; unfamiliar refusal details are omitted, while category, message and
next actions stay readable. This applies to run reads, history and route health.
Current handshakes advertise the preferred version in the response header of the
same name. The CLI uses it on that connection and otherwise keeps version `2`. Update the daemon alongside the CLI: a daemon that predates version `2` treats it as absent and returns `code: null` for the version `1` codes.
The Mac app negotiates on connect, starting at `1` without that header.
External clients can also discover the advertised versions in the operation
catalog. MCP retains its earlier failure vocabulary even when its
`claudexor_run_result` opts in to enriched route facts with `includeRouteReceipt`.

`claudexor inspect <run_id> --json`
projects the run artifacts: output-ready state, the task contract, the
engine-owned telemetry (web evidence, token usage, the auth route receipt,
structured-output conformance, unrecovered tool errors), primary output,
decision record, work product, and artifact paths. Terminal daemon state, live
budget, and event streams come from the daemon/control API, not from
`inspect`. A failed lookup returns the standard failure envelope. Recognized
outcomes carry a typed `code`, and only `run_not_found` means the running daemon has
no such run, in the store its `context.storeId` names when known; an error answer that is not a control problem (for example a
non-daemon 404 page) has no `code` and names only its HTTP status. The lookup
validates only the run-detail fields it uses, so additive same-major fields
elsewhere are tolerated; a run state this CLI build does not know is reported as
`invalid_service_response` (see the
[lookup outcomes](ARCHITECTURE.md#interactive-runs-waiting_on_user)).

### Embedder run controls (v2.1)

Headless per-run knobs on the canonical run verbs (all also accepted by
`POST /v2/runs`; protocol exposure follows the shared schemas and the parity
gate's explicit exemptions):

- Prompt sources: positional text, `-` (stdin), or `--prompt-file <file>` —
  exactly one source.
- `--instructions <text>` / `--instructions-file <file>`: per-run system-level
  instructions layered onto every task-producing lane (never reviewers or the
  synthesis judge).
- `--max-seconds <n>`: optional initial whole-run limit (1–604800 seconds).
  Omission creates no wall-clock timer. `--time-limit-mode soft` warns and
  continues; omission of the mode preserves the existing hard-stop behavior.
  With `--time-limit-mode hard`, on expiry
  the run ends `cancelled` with reason `wall_clock_exceeded` and partial
  artifacts, including received assistant text in `final/retained-output.md`,
  are kept as diagnostics. Consumers must use both
  facts: the process lifecycle is cancelled, while user-facing presentation is
  "Time limit reached" and ACP reports a refusal; an explicit Stop remains
  `user_cancelled` / cancelled. A control's optional `reason_code`
  (`user_cancelled` | `host_cancelled` | `owner_task_gone`) defaults to
  `user_cancelled`. Ordinary authenticated `claudexor.shutdown` accepts optional
  `params.sender` fields `name` (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`), `version`
  (three dot-separated groups of 1–10 digits), `pid` and `ppid` (positive int32).
  The CLI sends `claudexor-cli`. Invalid fields and recognized secret formats
  are dropped. The log and retained run timelines mark the sender as client-reported
  or unknown. These fields do not affect Stop authorization.
- Live timers: `GET /v2/runs/:id/time-limit` reads the current snapshot;
  `PATCH` accepts `set`, `extend`, or `disable`. MCP exposes the same controls
  through `claudexor_run_time_limit`. Mutations require `expectedRevision` from
  a fresh read; conflicts return 409. Set measures seconds from now and keeps
  the timer's current mode unless `mode` names one, so a hard limit never turns
  soft by omission. A run's timer starts in `timeLimitMode`, else hard with
  `maxSeconds`, else soft (disabled, because the user set no limit); a
  controller adding a deadline to such a run gets a warning-only limit unless it
  explicitly asks for `hard`. Extend adds to the later of now and the existing
  deadline, keeping its mode. Disable removes only this timer. Read again after
  an uncertain reply instead of blindly repeating an extension. Changes retain
  the same run and worker; cancelled, terminal, and hard-expired runs cannot be
  revived. A hard limit is calendar time and includes time spent waiting for an
  interaction answer. Soft expiry emits a durable warning to observers (run
  events, CLI follow, ACP) and keeps working without waiting for approval; it is
  not delivered to the worker. Internal Delegate children (runs carrying
  Claudexor's own delegation lineage) refuse timer mutations from every caller,
  their parent included, and the delegation belt does not expose these controls.
  An external orchestrator's `execution.delegated` workspace marker is a
  different fact and does not restrict timers. Timers are process-local, not
  resumable across daemon restart; the existing interrupted-run recovery still
  applies. There is no dedicated timer editor in the macOS UI.
- Server-enforced deadline (`run-deadline/1`), additive to the timer above: a
  `POST /v2/runs` or thread-turn body may carry `deadline: {at}`, an RFC3339 UTC
  instant on the server clock. Where the capability is not declared (see below)
  an explicit deadline refuses `409 run_deadline_unsupported` and nothing is
  accepted; ordinary starts and `maxSeconds` are unchanged. The engine converts
  it once to the host clock (CLOCK_BOOTTIME on Linux, so neither a wall-clock
  step nor a host suspend postpones a stop); an instant not after the server
  time refuses `run_deadline_passed`. Every job with a deadline, its own or
  inherited, has one durable record from acceptance, written before the receipt;
  every answer below is read from it, also after a daemon restart.
  `GET /v2/runs/:id/deadline` (job or run id) reads `{at, revision, serverNow,
  state, stopGraceSec, inheritedFrom, successorOf, enforcement}`. `state` is
  linear: `armed`, then `enforcing` once the deadline was reached and its stop
  began, then `expired`; or `closed` after any other terminal. `PATCH` with
  `{at, expectedRevision}` replaces the run's own deadline while it is `armed`.
  A success means the new revision is in force and durable; until it commits the
  replaced deadline stays in force for the warden and every answer alike, whatever
  fails (a change that became visible and was refused moves nothing). A renewal (the
  "renewable permission" a controller sends while it stays connected) therefore
  either succeeds, or is refused with the previous deadline unchanged: stale
  revision `run_deadline_revision_conflict`; `enforcing` or `expired`, or a
  deadline that won while the new one was being written, `run_deadline_expired`;
  a terminal that arrived first, `run_deadline_closed` (or `run_deadline_expired`
  when that terminal came at or after the deadline); a requested instant reached
  meanwhile, `run_deadline_passed`; no deadline `run_deadline_absent`; an
  unwritable record, or an extension whose finished Delegate children's deadlines
  could not be made durable first, `503 run_deadline_record_unavailable`
  (retryable, nothing changed). One case is undecided: `503 run_deadline_outcome_unknown` — the new
  deadline took effect but could not be made durable; GET tells what is in force
  before relying on it (the same holds for a reply lost in transit). A warden that
  judged the old deadline at the very moment of a renewal may still stop the run
  at it: an early stop, never a late one. A start whose deadline passed while it
  was being accepted refuses `run_deadline_passed` and takes no idempotency key
  on `POST /v2/runs`; a thread turn binds its idempotency key to the turn before
  the run is enqueued, so a refused turn's key keeps answering that turn (its
  refusal stays in the turn's history): send a revised turn under a new key. A
  job its deadline ends before it starts (queued, or preparing its thread
  worktree) ends `cancelled` with `errorCode` `run_deadline_expired`,
  `errorStatus` 409, not retryable (a thread turn records the same; a pending
  next message is held as by Stop); its `failure` keeps the shape released
  clients read (category `cancelled`, `phase` `queued` or `preparing`, the
  engine's message, `code` null). The start and its same-key replay (one-shot
  and thread turn) answer that 409 with the durable `deadline` in the problem's
  `context`, and `POST /v2/runs/lookup` returns the handle with its recorded
  `problem` (status 409) and its `deadline`. A running job is cancelled with
  reason `run_deadline_expired` (`wall_clock_exceeded` stays the `maxSeconds` /
  time limit's, `user_cancelled` Stop's). Run records keep that reason. A reader
  receives it, and the deadline a continuation or Delegate child inherited in
  receipts, refusals and lookups, when it sends `X-Claudexor-Capabilities: 1`
  (the handshake's opt-in) on that request; the CLI, MCP, ACP and the macOS app
  send it. A client built before run-deadline/1 parses these as closed sets and
  strict objects, so without the header run reads (`GET /v2/runs`, `GET
  /v2/runs/:id` with its children, a thread and its history) answer
  `host_cancelled` (the engine stopped the run, not a person) and failure `code`
  null for that cause, and a receipt, refusal or lookup carries only a deadline
  its own request set. The human `outcomeBanner` ("Deadline reached"), the
  stored records and `GET /v2/runs/:id/deadline` (`expired`) are the same for
  every reader; run events replay as recorded. A Delegate child is capped by its parent's current deadline, so
  extending the parent extends the child (`inheritedFrom`); children refuse
  their own changes (`delegated_deadline_forbidden`); a finished child keeps the
  deadline it ended under. A continuation (`continueFrom`) without its own
  deadline, and every next message the engine starts, takes its predecessor's
  from that record (`successorOf`), never converted again; one already spent
  (passed, claimed, or of another boot) refuses the continuation
  (`run_deadline_passed`) or ends the next message before it starts. Run Again
  drops the source's deadline, its own or inherited (named in `differences`; a
  continuation's draft still continues its run, so without its own deadline it
  takes that run's again, which the difference names);
  Exact Retry, a decision rerun and a thread-turn retry of a run that held a
  deadline refuse `409 run_deadline_replay_refused` (they would run it again with
  none; also when its record is gone or the turn recorded a non-retryable
  refusal, and an unreadable record is a `503`): start
  it again with its own `deadline.at` (`POST /v2/runs`, or a new thread turn).
  Before the run's first process the daemon starts a detached warden that,
  independent of the daemon, ends every process inside the run's boundary by
  `at + stopGraceSec` (15 s), also while the daemon is down or after it
  restarted; from the deadline on no process is launched in the run's scope —
  not even the run's own patch capture, so a run its deadline stopped keeps its
  work in the retained work area without a `patch.diff`; `enforcement` carries
  the warden's final report (`confirmed`, or `unresolved` with why).
  In `marker` mode on Linux a warden whose run ended normally leaves once the
  recorded tree is empty and no readable environment carries the marker, even if
  an unrelated same-user process with an unreadable environment (ssh-agent,
  gpg-agent) keeps the census from proving completeness; it reports that as
  `unresolved`, and a marked process that is both unreadable and outside the
  recorded tree is then not ruled out. The handshake names the capability only to a client
  sending `X-Claudexor-Capabilities: 1`, only on Linux, and only after the
  daemon's startup check, with `boundary`: `cgroup` when the daemon runs in a
  delegated cgroup v2 subtree (for example a systemd service with
  `Delegate=yes`): each run gets its own cgroup, killed whole, so setsid, double
  fork and a cleaned environment stay inside; `marker` otherwise: processes
  carrying the run's scope marker and the process groups and descendants the
  daemon recorded for the run. Physical limits, apart from defects: a suspended
  host stops the run when it wakes; a task in uninterruptible kernel I/O (D
  state) dies once that I/O returns; in `marker` mode a process of another user
  (setuid), or one that cleared its environment after leaving the recorded tree,
  is not found; work the run hands to another service (a container engine, an
  already running tmux or screen server, `systemd-run`, cron) is outside either
  boundary. macOS and Windows do not declare the capability (SIP hides
  platform-binary environments; Windows has no environment census).
- `--processing standard|fast|ultrafast|economy`: advisory service preference, carried as
  `processingPreference` on Agent requests and as `options.processingPreference`
  on raw model requests. Structured reviewer entries accept their own optional
  `processingPreference`; raw `serviceTier` remains the exact native override.
- `--prompt-cache-ttl 5m|1h`: native prompt-cache lifetime for every session of
  the run on a harness that declares it, carried as `promptCacheTtl`; omission
  keeps native defaults. Plan answers the same command submits inline carry it
  too. The MCP and ACP run tools do not expose it; delegation
  belt children inherit the parent's value.
- `--workspace-kind directory` and repeatable `--scope-path <relative-path>`:
  `execution.workspaceKind` and `execution.scopePaths` select the copied input
  footprint or direct capture coverage; `--scope-path .` selects the whole
  folder. A selected path may be absent initially and created by the run.
  `--in-place` maps to `execution.isolation: live` for direct work. These fields
  are also carried by the typed MCP/ACP run controls; legacy omission preserves existing behavior.
  See [directory execution](ARCHITECTURE.md#directory-execution).
- `--auxiliary-writable-root <absolute-dir>` (repeatable, Agent only):
  `execution.auxiliaryWritableRoots`, existing caller-created service
  directories the run may also write under `workspace_write` (MCP run tools,
  `claudexor_thread_turn` and ACP carry the same member). These directories must
  be outside both the source and execution trees. `claudexor_run_continue`
  inherits execution and cannot replace it: to clear or change an inherited
  grant, use `POST /v2/runs` with `continueFrom` and a complete replacement
  `execution` group (`auxiliaryWritableRoots: []` to clear), or start a new run.
  See [native access](ARCHITECTURE.md#external-orchestrator-workspaces-and-native-access).
- `--max-turns <n>`: per-run turn cap; beats per-harness settings, and a lane
  without native support discloses the ignored knob.
- `--deny-path <glob>` (repeatable): globs no candidate may touch at all;
  isolated/envelope runs only (in-place refuses at preflight) — a violating
  patch is blocked before delivery, per-lane enforcement is disclosed via
  `path_deny` receipts, and an operator `accept_risk` decision may still
  deliver (the human is the final authority).
- `--output-schema <file>`: mandatory JSON Schema for the final answer; an
  incapable lane is a preflight refusal, the single engine validator writes
  `final/output.json` plus a typed conformance receipt, and a non-conformant
  answer ends success-with-warnings (`outputConformance: failed`) for the
  embedder to retry. Caller schemas may omit `$schema` (draft-07, retained for
  compatibility) or declare draft-07 / draft 2020-12 explicitly; any other
  dialect is refused at preflight with `unsupported_schema_dialect`. Local
  JSON Pointer `$ref`s (`#/...`) to object-schema targets are accepted and
  inlined into the provider
  transport copy; external, cyclic, dynamic/recursive, and nested-`$id`
  references, `$ref` siblings, `unevaluatedItems`, and non-equivalent
  `unevaluatedProperties` shapes are refused at preflight with the typed
  `invalid_output_schema` code — never a mid-run vendor error. Strict transport
  may emit `null` for a caller-optional field; for inline object properties and
  nested array `items`, the engine restores that adapter-created omission before
  original-schema validation and records the count in `normalized_optional_nulls`.
  Required-null and caller-nullable fields retain their original semantics;
  branch-dependent applicators, maps and conditionals remain typed failures.
- `--thread <id>` / `--resume`: continue an existing thread (the daemon
  funnels the run through its single thread-turn creation point); `--resume`
  picks the most recently updated thread.
- `--json-stream`: NDJSON — early `run.started` frame with the runId, one line
  per run event, terminal summary object last. `--json` keeps its
  exactly-one-object contract.
- `--task-group-id <uuid>`: tags a one-shot launch with a caller-saved group,
  so `claudexor task-group-runs` (MCP `claudexor_task_group_runs`) can recover
  its job handles later; `claudexor runs-wait` (MCP `claudexor_runs_wait`)
  watches many handles at once. See
  [Observing and directing an existing run](#observing-and-directing-an-existing-run).

Run summaries (`GET /v2/runs/:id`, CLI `--json`) carry the matching receipts:
`inputTokens`/`outputTokens`/`cachedInputTokens` (null when a harness reported
none — never a fake 0), the optional normalized `inputTokenUsage` object
(complete input total, cache reads, cache writes; each null when unknown, absent
on older runs), `outputConformance`, and `authRoute`
({requested, effective, source, reason, modelMismatch}) so embedders act on
typed facts. `summary.route` (`route` in CLI terminal and `inspect --json`)
separates the requested harness/model from `adapterHandoff`, `submittedModel`
(and `submittedNativeModel` when an effort carrier prepared another id) and
`observedModel` on the deciding try. `harnessFallback`/`fallbackFromHarness`
record whether the deciding handoff replaced another harness and, when it did,
name that immediate predecessor. It need not be the original request; a race
winner is no substitution. `modelFallback` is null when the catalog cannot prove
an override's model differs, while `fallbackFromModel` still names it. Neither
is a vendor alias or `modelMismatch` on `authRoute`. A handoff says the adapter was
called, not that its CLI started or a vendor accepted the request; `verified` means the stream
reported a model. Unknown facts stay null or absent.
If `runControlKeys` from `GET /v2/agent-capabilities` includes `strictModel`,
use `strictModel: true` on a run or thread turn with one explicit harness and
model to prohibit engine substitutions. Do not retry without it when required.
If it also lists `reasoningMode` and the harness's `reasoningModes` lists
`persistent`, a strict Codex run may request `reasoningMode: "persistent"`
on `POST /v2/runs` only, without `effort` or `efforts`. A thread turn rejects
this field. If the mode cannot be confirmed, no task is sent.

## Daemon And Control API

The daemon owns local durable scheduling. The loopback control API is the live
surface used by CLI, macOS, MCP, and ACP.

The canonical endpoint inventory lives in
[`docs/ARCHITECTURE.md`](ARCHITECTURE.md) §7 and is generated from source; this
document does not duplicate it.

The API is loopback-only and bearer-token guarded (`GET /healthz` is the one
unauthenticated, loopback-host-guarded liveness route). Artifact files remain
the source of truth; API responses are projections over daemon state and run
files. Every product route is under `/v2`: clients first `POST /v2/handshake`,
then send `X-Claudexor-Protocol-Major: 3`; incompatible or missing negotiation
returns a typed `426`. `GET /v2/operations` is the runtime operation catalog,
and unversioned product aliases do not exist.
`GET /v2/quota` returns recognised vendor-owned windows with provenance and
freshness (Codex: codex/default and image_gen; unknown buckets are not constraints); `POST /v2/quota` requests a live refresh and
fails explicitly when no official refresher is available. Missing usage stays
unknown and an elapsed reset marks data stale rather than locally setting it to
zero. Each snapshot also carries a derived `availability` projection (`state`,
`blocking_constraints`, earliest known `resets_at`,
`model_scoped_exhaustions`): only windows applying to every model can set
`exhausted`/`cooldown`, while a spent model-scoped window keeps the subject
available and is disclosed separately, so consumers never aggregate raw
constraints themselves. `POST /v2/quota` accepts an optional `{"model": …}`
body to compute `state` against the model the caller intends to spend
(case-insensitive alias containment in either direction). The CLI projection
is `claudexor quota [--refresh] --json`. Request-kind availability selection is
HTTP-only (`requestKind` on GET/POST quota); CLI and MCP retain text-default
availability. JSON retains raw image constraints; CLI text has only vendor labels.
For a named Codex account, a current payer-bound denial of included text usage
can change otherwise available quota to `exhausted` in quota views and the
Accounts snapshot: `blocking_constraints: ["codex:ordinary_usage_denied"]`,
`resets_at: null`. The measured ratio and dated blocks are unchanged; temporarily
losing payer proof does not remove the [current denial](ARCHITECTURE.md#native-credit-admission).
For the same native Codex text scope, a fresh 100% window with no reset also
projects `exhausted` with `resets_at: null`, but names the measured window's ID
in `blocking_constraints`. This uses the exact admission model scope and leaves
dated blocks and independent provider refusals in place. It does not authorize credits.
Typed account resources are opt-in: request `view=resources` on either quota
operation, or on `GET /v2/credential-profiles` with `snapshot=true`. Detect the query
parameter in the operation catalog. The rich quota response adds `resources`, with
independent balances, spending, reset offers and diagnostic facets per exact account.
POST quota accepts `target: {harness, profile_id}` for selected-account refresh.
The CLI equivalent is `claudexor quota --resources --refresh --profile claude/work --json`.
Amounts preserve decimal strings, units and nullable provider scale/currency.
Failed reads can retain last-known values. For named Codex accounts, a poll
with unconfirmed payer evidence clears financial facets; a confirmed payer's
unreported facets are also cleared. These clears are null/unknown and dated to
the poll, so a later failure cannot restore the old amount. Render contextual
diagnostics rather than native identifiers.
Per-window freshness is a separate GET-only opt-in: `GET /v2/quota` with query
`view=constraint_freshness` returns `ControlQuotaFreshnessResponse`, the legacy shape
with a required `freshness` (`fresh`, `stale` or `unknown`) on every constraint, so an
elapsed five-hour reset no longer stales a weekly window that is still current. Snapshot
`freshness`, observation times, usage, availability and routing are unchanged, and the
read never refreshes quota. The legacy Codex `reset_credits` row carries the freshness
of its resets facet. Discovery is optional (the GET quota `view` enum lists
`constraint_freshness`); validate the whole response as either that shape or strict
legacy, and reject partial or mixed metadata. A 3.24 engine ignores the selector and
returns legacy data, whose snapshot freshness then applies to every window. 3.25.0 and
3.25.1 answer HTTP 400; one plain GET is then the compatible fallback. Never fall back
after other statuses, transport errors or malformed payloads, and never use POST for
this read.

`GET /v2/quota` with `view=resources_freshness` returns the strict
`ControlAccountResourcesFreshnessResponse`: every constraint has freshness,
`resources` retains independently dated facets, and required
`availability_scope: {basis: "quota_block", model: string|null, requestKind: "text"|"image"}` echoes the
exact supplied model and effective request kind (omitted means null/text).
The basis names the existing `profileQuotaBlock` clock-based projection, with the
named Codex cases above. Clock-based matching retains its loose aliases and declared
prefixes. This is not a promise of all dispatch checks or configured reserves.
Null is the unspecified vendor route, not a claim about all models.
An old/partial response without this echo is not proof selectors were honored.
The three earlier views are unchanged. The combined view keeps the freshness-view
`reset_credits` compatibility label; its typed reset offer is the same count, not additive inventory.
Cursor resource rows optionally carry `scope` (personal/team), `usage_kind`
(included/bonus/on_demand/total), `period` (starts_at/ends_at), and
`fee_included` (null when unestablished). Team pool is not personal balance;
bonus usage is not remaining budget. The internal dashboard is not a stable
public API, and these amounts never authorize spending or change quota admission.

API-key rows are a further opt-in: add `includeApiKeys=true` to `GET /v2/quota` with
`view=resources` or `view=resources_freshness`, to `POST /v2/quota` with `view=resources`, or
to `GET /v2/credential-profiles` with `snapshot=true&view=resources`, after finding the
parameter on all three operations in the catalog. A harness with an API-key resource
source (OpenRouter) then adds one row per key a request can send now: its default key
as `target: {harness, profile_id: null}` (the API-key route, not an account) and each
enabled registered API-key account, each with a non-secret `credential_fingerprint`. A
key not read yet has unknown facets, and a row read with a replaced key is never shown.
The spending row describes the key's own cap: `capped: false` means no per-key limit
(the account's credit balance and workspace budgets still apply), `limit` and
`remaining` are the provider's decimal USD, `used` counts the UTC `window` (`day`,
`week`, `month` or `lifetime`), and `resets_at` is only a provider-reported instant.
These figures never authorize spending, decide admission or change routing. With the
flag, POST quota also accepts `target` naming the default key (`profile_id: null`) or a
registered API-key account; a key that is not current answers HTTP 404, and a null
`profile_id` without the flag answers HTTP 400. `claudexor quota --resources` and the
MCP `claudexor_account_resources` tool include these rows.

`POST /v2/account-resets` accepts `{target, offer_id, grant_id?}` and requires an
Idempotency-Key. The receipt separates provider outcome from readback freshness;
`GET /v2/account-resets/:id` reads it again. After a timeout without a receipt id,
repeat the original POST body and key. Codex `already_redeemed` confirms that native
request, while Claude `already_used` is not proof of this operation's success.
The CLI uses `claudexor account-reset claude/work --offer claude_granted --grant <id>
--idempotency-key <key> --json`; `--operation <id>` reads its receipt. This direct
operation does not need an inference slot and never changes billing settings.

### Account credit consent

Discover both GET and PATCH `/v2/account-credits` by method and path in the
operation catalog. `GET /v2/account-credits` reads one row per supported login
profile for the required `client` query parameter. The optional `model` query
parameter narrows the text eligibility check to an exact model. The client slug
namespaces consent within a trusted engine bearer; it does not restrict what
other holders of that bearer can do. The standalone CLI and macOS app both use
`claudexor`.

See [standalone CLI and macOS controls](../README.md#continue-with-purchased-credits).
All three CLI actions accept `--json`. Enabling still needs terminal confirmation.
If a host owns the daemon, use that host's controls where supported.

Check `mode` on each row in `accounts`. Managed Claude Code and Codex logins
support grants under `native_credits`. Older engines report `provider_managed`
for Claude, which is read-only. `enabled` reports stored permission for
this client and payer. `eligible` reports whether the engine can consider it now.
Dispatch still depends on [the pool, payer evidence and budget](ARCHITECTURE.md#native-credit-admission).
Claude grants require a verified supported plan. Enterprise and unknown plans
are ineligible. A Team allowance can qualify with the shared balance unknown.
Even with a positive balance, `credits_unavailable` means the conditions are unmet.

For example, use GET on `/v2/account-credits?client=editor&model=sonnet`.
The examples omit the usual [authentication and protocol headers](#daemon-and-control-api).
Show the operator the profile and `payerLabel`. After confirmation, copy the
exact opaque `payerId` and current `revision` from that row, here `payer-A` and `r0`.

```http
PATCH /v2/account-credits
Content-Type: application/json

{"client":"editor","harnessId":"claude","profileId":"work","payerId":"payer-A","revision":"r0","enabled":true}
```

Verify the same payer, `enabled: true` and a new revision (here `r1`) in the
response. For a new run, thread turn or raw text operation, put the revisions
you approve in the top-level `creditApproval`. For example, on an existing
thread use a unique `Idempotency-Key` for this turn.

```http
POST /v2/threads/:id/turns
Content-Type: application/json
Idempotency-Key: example-turn-1

{"mode":"ask","prompt":"Explain this type.","harnesses":["claude"],"model":"sonnet","creditApproval":{"client":"editor","revisions":["r1"]}}
```

For raw text, put `creditApproval` beside `request`, outside the uploaded input.
Omit it to withhold approval. To revoke the grant, read the row again and send
its **current** revision (here still `r1`).

```http
PATCH /v2/account-credits
Content-Type: application/json

{"client":"editor","harnessId":"claude","profileId":"work","payerId":"payer-A","revision":"r1","enabled":false}
```

Check that the grant is off. Work in flight can continue. An unverified payer
cannot be enabled. If the previous grant still appears, it can only be revoked,
using its original payer and revision. A confirmed replacement retires the
previous grant and starts off.
On HTTP 409 or a lost PATCH response, re-read the current state before deciding
whether to submit another change. A grant changes neither the profile's Enabled
status nor vendor settings. `account_credit_store_unavailable` (HTTP 503)
means consent could not be read or written; do not treat it as an off grant.
Older engines without the controls ignore the grant file and do not apply its
permissions or revocations. Existing migration and rollback rules still apply;
do not restore an older grant file to read history.

Update both the app and the engine before managing Claude grants, including
on remote engines. An older app may show the Codex confirmation for Claude
or report an unconfirmed revoke when the plan is no longer supported. Read
the grant again on the updated client before making another change.

Send only current revisions for that client within its budget authority.
Raw calls follow engine account policy. The caller owns their monetary ceiling.
An explicit CLI Plan `--max-usd` also applies to answer turns within the same
command, independently of approval support. See how
[run limits interact with unreported credit charges](ARCHITECTURE.md#native-credit-admission).
Leave approval out on unsupported engines, Exact Retry, deferred drafts and clients
without budget and receipt support. Standalone MCP, ACP, internal reviews and
continuity summaries do not inherit it.
Reusing an idempotency key or start claim preserves the original request.
For any new request, including a retry or an edited draft, read current grants
and decide again. Never copy approval from history.

On supporting operations add `X-Claudexor-Account-Credits: 1` to read credit
admission evidence: `dispatch.creditAdmission` in raw operation receipts, or
`attemptExecution[].creditAdmissions[]` in run detail. This header grants no
permission. Check dispatch state separately; an admission may precede a refusal
or never reach the provider. No observed debit means unknown, not zero or a
price derived from the balance. Omitting the header keeps strict legacy receipt
shapes. Account and quota views report included availability, not permission
to spend credits. In run detail, read `reason` in the `outcome` object under
`runFacts`, or in `outcomeFacts` under `summary`. It can be `cost_unverifiable`
even when the `code` in `summary`'s `failure` object is null. Inspect retained
output and provider usage before sending again. Plan and Council may return a
[diagnostic report](ARCHITECTURE.md#plan) without a plan to implement or answer.

Control quota snapshots also carry a server-derived `snapshot_id` for stable
presentation identity. Native incremental sources (`claude_rate_limit_event`,
`codex_app_server_event`) report single windows with their own timestamps; they
are not complete inventory and do not satisfy full-refresh demand, hide a failed
refresh or independently certify current authentication. Running-session quota
remains available through managed login changes; credential refusal and recovery
use the separate bound observation authority. Existing clients may keep their legacy identity fallback when
that additive field is absent. Source replacement and journal semantics live in
[ARCHITECTURE](ARCHITECTURE.md#7-control-api).

Codex refreshes through the vendor app-server (including the live-verified
`rateLimitResetCredits` balance, surfaced only when positive). Claude's
PRIMARY subscription source is the `api.anthropic.com/api/oauth/usage`
endpoint, read per credential profile from the profile's own vendor store:
on macOS its keychain item
(`Claude Code-credentials-<sha256(configDir)[:8]>`, live-verified formula),
on Linux the vendor's `.credentials.json` inside the profile's config dir.
Either store yields an access token held transiently for at most one request — never
persisted, logged, or included in errors — plus only its expiry timestamp and
whether a refresh token exists (the refresh token itself is never projected).
The endpoint returns proactive
five_hour/seven_day/per-model utilization attributed to the profile
(`subject_id`). Before probing a refreshable token that is expired or inside
Claude Code's five-minute refresh window, Claudexor starts the vendor's
documented, prompt-free `claude mcp serve` lifecycle in that exact profile
environment, sends no MCP request, and waits for Claude Code to publish a fresh
expiry under its own credential lock. No model request or inference quota is
used, and Claudexor never reads the refresh token or writes the vendor store.
If the proactive wake fails while the old access token is still valid, the
bounded usage request may use that token; an expired token remains a typed
`refresh_failed` absence. If expiry is absent, the bounded request may still
succeed, but a 401/403 cannot prove revocation and also yields `refresh_failed`.
Only a token proven fresh at rejection remains vendor revocation evidence and
may degrade auth readiness; a token without refresh capability retains that
conservative real-response behavior. The status-line collector
stays as a secondary source: an explicit
`claudexor plugin install claude` composes it with an existing user
`statusLine` command and restores it on uninstall; it persists only the two
documented windows and provenance in the Claudexor-owned v3 root and does not
read Claude credential or session files. See the official
[Claude Code status-line contract](https://code.claude.com/docs/en/statusline).

`GET /v2/credential-profiles` with the `snapshot=true` query is the opt-in
Accounts read for interactive clients. It returns profiles/readiness,
per-harness `next_up`, Workspace Git, quota, and an opaque quota-event cursor
from one server-authored epoch. The quota leg (like `POST /v2/quota`) honors
each affected account's poll rate-limit cooldown: an account that recently answered 429
is served from last-known registry data, disclosed additively as
`quota.refresh_skipped` rows carrying the vendor, optional exact subject and its release instant; omitted subject identifies an existing broad floor. Resume the dedicated quota observer from that
cursor. A quota marker or a rejected/lost cursor invalidates the quota and
`next_up` projection; clients keep identity/Enabled/readiness, stop observing,
and wait for an explicit Accounts Refresh rather than automatically fetching a
new snapshot. The engine-default API-key fallback can appear as the native
`next_up` route, but it never becomes an account row or changes the account
count. `next_up` in either listing is informational: the first candidate in ordinary
pool order for the configured default model, which a run's own pin, thread
binding, model, mode, paid budget or auth preference can change, and never a
forecast for another model (see
[Credential profiles](ARCHITECTURE.md#credential-profiles-inv-135-unified-account-model)).

### Account order and rules

After authentication and the v2 handshake, GET reads settings and POST writes
them. These independent headers select response fields only.

| Response | Without either header | Add `X-Claudexor-Account-Order: 1` | Add `X-Claudexor-Account-Policy: 1` |
|---|---|---|---|
| GET and POST `/v2/settings` | `profileOrders` and each stored harness's `profileOrder` | No change | `profilePolicySupport` and supported fields `accountPolicies`, `prioritizeExpiringBonus`, `skipExtraUsage` |
| GET `/v2/account-pools` and `/v2/credential-profiles` (all views) | `harness_id`, `next_up` | `accountPools[].order` | `accountPools[].policy` on supported harnesses |

Without policy value `1`, GET and POST omit all four policy fields. Check
`profilePolicySupport` on GET before offering controls. Older engines ignore
unknown headers. Strict schemas from 6.11 or earlier need the unconditional
settings order fields.

**Saved settings.** Use `profileOrders` for the choices each harness accepts.
`harnesses.<id>.profileOrder` takes `weekly_reset_first` on `agy`, `claude` and
`codex`. Writing `default` removes the key. `profilePolicySupport` lists controls
even for harnesses with no settings row.

- `role` applies to `config_dir_login` subscriptions and Claude `oauth_token`
  profiles. Positive `weeklyKeepPercent` requires both harness support and
  `config_dir_login`.
- The independent harness switches `prioritizeExpiringBonus` (Claude Code and
  Codex) and `skipExtraUsage` (Claude Code) default to false.
- Read `harnesses.<id>.accountPolicies` by profile id. Defaults are omitted,
  so the result can be `{}`. In config, omit empty rules and the empty map.
  Write `accountPolicy` with `profileId` and at least one of `role` (`auto`,
  `manual`, `reserve`) and `weeklyKeepPercent` (integer 0–100).

```json
{"harnesses":{"codex":{"accountPolicy":{"profileId":"work","role":"reserve","weeklyKeepPercent":20}}}}
```

Omitted fields keep their values. Use `auto` to clear a role and 0 to clear a reserve.
For a deferred edit, set `expectedRegistration` in `accountPolicy` from the
displayed profile (`credential_kind`, `created_at`, `isolation_locator` and
`secret_ref`, a slot name only). Missing nullable fields mean null. The write
checks these values under lock, ignoring label and Enabled changes. Omitting
the object targets the current registration by id. A mismatch, unsupported
control, unknown profile or API-key target returns HTTP 400 `invalid_request`.
Older engines reject unknown config keys. Before downgrading, clear both fields
on every profile (including disabled ones) and turn off each supported switch.
For engines predating account order, write `profileOrder: "default"` too.

**Effective rules.** Read `order` and `policy` alongside the same pool's
`next_up`. An inapplicable order reads `default`. The policy includes both
switches in snake case and `accounts` for enabled subscriptions. Each entry gives
`profile_id`, effective `role` and `weekly_keep_percent`, `shared_with` (other
profile ids on the same confirmed allowance), `weekly_resets_at` (the
[started week](ARCHITECTURE.md#account-order-weekly-reset-first) for the
default model, null if unknown), `bonus_expires_at`,
`extra_usage_enabled` (null for unknown) and `excluded_reason`. An enabled row
outside a nonempty `rotation_eligible` list stays visible. Its `excluded_reason`
names the list even if manual mode, paid extra usage or a weekly reserve also
excludes it. An empty list excludes nobody. A null reason still leaves readiness
and quota to check.

On a confirmed Codex allowance, `weekly_keep_percent` is the highest reserve saved on any
registered sharer, disabled ones included, so `shared_with` can name a row that
`accounts` does not list. Role, readings and dates come from enabled sharers only.
Login, readiness and credit consent stay separate. A sign-in can leave
`shared_with` empty and `extra_usage_enabled` and `bonus_expires_at` null until a
later poll; see [sign-in changes](ARCHITECTURE.md#rules-for-single-accounts).

In the current pool order ordinary accounts precede reserves even if marked.
Within each role, unmarked accounts come first, the earliest date from the
enabled order options leading (weekly reset, bonus expiry or the sooner of
both), then normal pool order. Accounts with a live soft mark for the model
follow, oldest mark first. Rotation uses marks only with a date option enabled
and compares dates within each mark group. See [account order](ARCHITECTURE.md#account-order-weekly-reset-first) and
[single-account rules](ARCHITECTURE.md#rules-for-single-accounts). An ordinary
`route.account.pool_selected` event includes `weekly_resets_at` under weekly
ordering and `bonus_expires_at` under bonus priority, each null when unknown.

**Clients.** The CLI and macOS app request both headers. Use
`claudexor settings show` or `claudexor settings set harness.<id>.<key> <value>`
with `profile_order`, `account_policy` (the inner JSON object),
`prioritize_expiring_bonus` or `skip_extra_usage`. `claudexor profiles` reads
the listing. `claudexor accounts` requests a fresh snapshot.

MCP `claudexor_accounts` requests both headers via the same client, using the
listing unless `fresh: true`. It is read-only. It projects structured output
onto its advertised union by required fields, dropping undeclared additions
from newer engines. Known fields and required types remain validated, including
`quota.resources` on the resources branch. Raw text stays available for diagnostics.

`GET /v2/accounts/routing-evidence` reads pre-progress refusal marks and last
service per requested model without probing or refreshing quota.
`includeCapabilities=true` adds temporary capability marks,
`includeCredentialUnusable=true` adds model-scoped credential refusals and
`includeObservations=true` adds `overloads` and `duplicateIdentities`. Only
`shared_with` confirms a common allowance. The app checks the catalog for the
route and requests credential refusals. CLI and MCP request all three directly,
treating 404 as an older engine. On 400 each drops its newest query and retries
once per query. Other failures leave the listing available with a diagnostic.

Join `capabilities[]` by `harness_id` and `profile_id` to show a temporary
demotion for each `requested_model`. Each row carries `account_fingerprint`,
`provider_reason`, `observed_at`, `expires_at` and `state`. Account availability and
quota have their own evidence. The [host retry contract](MODEL_CAPABILITY_ROUTING.md)
defines the fields, the one permitted correlated retry and the optional
`captureRoutingEvidence` receipt.

The requested `credentialUnusable[]` array lists live typed refusals of one model
on one registered account: `harness_id`, `profile_id`, `model` (exactly as the run
requested it), `code`, redacted `detail` (such as the vendor's error category, or
null), `observed_at` and `expires_at`, most recent first per account. Each entry is
dated evidence for that model
only: while it is live, routing refuses that account for exactly that model (a pin
is refused and automatic selection skips the row), and the account's status,
Enabled state and order do not change. A credential-wide refusal appears in the
account's status instead and is never listed here. An entry clears when the
account later serves exactly that model as the vendor reports it, on a credential
change, or on expiry; service the vendor reports under another id, such as a dated
id for a requested alias, leaves it until expiry.

`GET /v2/daemon/route-health` (no parameters; the operation catalog lists it,
and an older engine answers 404, which a client treats as "unavailable from
this engine") returns the terminal runs created in the last seven days per
route, a route being one harness crossed with one effective access profile: `runs`,
`succeeded`, `failed`, `cancelled` (cancelled or interrupted), `other`, and up
to three `topFailures` groups per route (`category`, `code`, a redacted
160-character `message`, `count`), with `scannedRuns`, `complete` and
`incompleteReason` disclosing the bounded newest-first scan. Facts only: read
the shares and judge them yourself; nothing in the answer is a threshold or an
alarm. `claudexor doctor` prints the same answer as a summary line plus the
routes with failures, and `doctor --json` carries it as `route_health`. The
semantics and limits live in [Architecture](ARCHITECTURE.md#7-control-api).

`GET /v2/run-applicability` takes an absolute `repoRoot` query and returns the
live Workspace Git status plus the engine-owned in-place/isolated run-shape
matrix for Git-backed thread choices. Directory support is advertised separately
by `workspaceKinds` in the `mutability` section of `AgentCapabilityCatalog`;
clients must not apply a
Git-only matrix verdict to explicit directory execution. Git-backed isolated
threads materialize a worktree on their first
mutating turn; earlier read-only turns do not initialize a project. Explicit
directory execution, live or copied, needs no Git and never enters that initializer.
Git-backed mutating shapes may announce initialization on ordinary non-Git
roots; the user home directory and filesystem roots get a typed
refusal (`git_boundary_root_refused`) naming the remediation instead.
Git-backed direct runs use eager Git admission. Thread turns persist first and
run the same canonical preflight in the durable job before provider execution,
so a refusal is inspectable and Exact Retry replays the unchanged request after
Git is repaired.

Native login commands are server allowlisted and run as setup jobs with
typed phase/deadline/outcome. An awaiting-user login SURVIVES an ordinary
daemon restart — the successor adopts the identity-proven runner; only an
explicit cancel or the deadline timeout signals it. Codex login defaults to
typed device-code over the official codex app-server with NO Terminal (D-17): a
one-time code plus verification URL are surfaced on the job snapshot (and the
CLI/AuthSheet render them inline), and the daemon waits for the app-server's
completion. The request `loginFlow` selects the secondary app-server browser
callback or the legacy localhost callback (`--browser-redirect` on the CLI,
Codex only). Missing auth methods return typed `not_supported` with Inspect/Update
guidance for the selected engine binary. Offer the daemon's legacy Terminal
handoff only when the engine host is confirmed Darwin; that limitation does not
forbid an otherwise supported direct CLI or `client_pty` login. There is no
silent fallback or stdout parsing of a capability miss. The one-time code rides the
job snapshot/SSE overlay only and is never journaled, logged, or persisted. The
isolation instruction still applies — complete the link in a private window or a
profile signed into no other OpenAI account, because an in-browser account
switch can revoke sibling OpenAI sessions server-side. The lifecycle streams over a
polling-backed SSE channel
(`/v2/setup/jobs/:id/events`) that carries the complete job snapshot,
heartbeats, and closes on every terminal state including `timed_out` and
`interrupted_unknown`. A reconnecting client first GET-resnapshots the job;
every event names its exact request-relative predecessor cursor, and
missing, duplicate, regressive, dropped, unknown, malformed, or
EOF-without-terminal frames require a scoped resnapshot. Network loss never
changes the server-owned outcome. `GET /v2/setup/jobs` optionally filters by
`harness`, `action`, `active`, and `limit`. `POST /v2/setup/jobs/:id/extend`
adds the fixed 15-minute login extension to an engine-owned deadline; a job
whose deadline is the vendor's own window (`deadlineFixed`) refuses with a
typed 409. Cancel is asynchronous and
resolves only after termination is proved; duplicate create returns the same
active login instead of launching a second runner.
`POST /v2/setup/jobs/:id/reconcile` is the sole replacement-fence recovery
path. Full CLI `claudexor setup cancel <jobId>` and `claudexor setup reconcile
<jobId>` are thin clients over the corresponding routes, with optional `--json`.
Their success reports the operation's job state, not a completed authentication.
`setup attach` remains interactive. The execution mechanics behind these jobs — the bundled runner, the
journal authority, process-identity fences, and the same-harness capability
smoke — are engine internals owned by `docs/ARCHITECTURE.md` (native login
and setup jobs); API-key fallback goes through `/secrets` as a separate
operation, never through setup jobs.

`GET /v2/runs/:id` includes the event cursor `lastSeq` for gap-free
`Last-Event-ID` subscriptions, `pendingInteractions`, `summary.waitingOnUser`,
`summary.route` (requested and stream-observed model), requested/effective
access, external context policy and `summary.webEvidence`. Read the primary
answer, activity and spend state from `primaryOutput`, `timeline` and `budget`.
`summary.outputReadyState` and the immutable `runFacts.presentation` describe
output readiness. Use the recorded `runFacts` for outcome, deliverable,
participant, gate, review and required actions. Active and legacy runs have
null `runFacts`. Older receipts lacking presentation use the artifact/failure
fallback.

For opted-in reads, cache the serving daemon's valid `GET /v2/operations` catalog.
Add `?includeFinalMessages=true` or `?includeTimelineFacts=true` only if
`get:runs.id` advertises it. If catalog
discovery fails, use the plain GET and retry discovery on the next opt-in.
For a [recorded document](ARCHITECTURE.md#final-messages),
use its `path` in `GET /v2/runs/:id/artifacts/<path>`. Before parsing the
download, check its size and SHA-256 against the pointer. Timeline facts add
`harnessEventType`, `toolStatus`, `toolExitCode` and `contextKind` to harness
rows, each only when the journal reports it; a command whose exit was not
observed shows neither `ok` nor an exit code. Count call outcomes on
`tool_result` rows: a `file_change` row can repeat one per changed path.

Each failed try can carry `vendorFailure` as `{code, message, source}`, even
without an OS exit code. Code or message can be null. A null or absent record
means no typed vendor evidence. The run's `summary.failure` describes the last
try of the named attempt, and `poolAttempts` retains each try's own evidence.
A failure names `attemptId` only for the attempt whose failure it states,
with `attemptIsAuthor: true` (route-receipt readers only). When several race
candidates or scan scouts failed, it names none; `rawDetailRef`, `eventRefs`
and `poolAttempts` keep each one inspectable. A record without the field
predates it: bind its `attemptId` to the route only when it is the run's sole
attempt.
Display the vendor code with its message. Branching on a vendor code to
suggest a remedy would misinterpret new codes. The record quotes it in
`safeMessage` and in the first next action for an untyped `harness_error`.
For a pin refused with `subscription_window_exhausted`, check `quotaRefusal.basis`.
`owner_reserve` covers the harness threshold and the account's weekly reserve.
With 20% reserved, the weekly usage `threshold` is 0.8. If the reserve cannot be
checked, `usedRatio`, `constraintId` and `resetsAt` are null. Recheck after a
fresh poll. A provider block takes precedence for admission.

When the vendor refuses a pin without a reopening time (`usage_limit_exceeded`
can also mean a workspace out of credits), the record has `code: null`,
`category: harness_unavailable`, `resetsAt: null` and `quotaRefusal.basis: provider_cooldown`.
An HTTP problem or `resumable.limitCode` names `vendor_limit_rejected`. Do not schedule a timed
retry from it, even when another of the account's windows has a date, since that
date belongs to that window. `credential_pool_exhausted` with `resetsAt: null`
likewise promises no time, and one such member leaves the whole pool undated.
Otherwise a dated window keeps `subscription_window_exhausted` and its reset,
except that a 100% weekly reserve keeps a pin's `resetsAt` null and contributes
no date to the pool. Only the engine's bounded recheck can retire the undated
vendor refusal (#318).

For an ordinary unbound Antigravity Ask in Auto, `credentialReadiness: {state:
"unknown", retryable: true}` on the failure means there was no usable current
sign-in result for an otherwise eligible account. The failure has no quota
reset to wait for. A new Ask can check again. When selection used a recent
sign-in confirmation after a local timeout, `route.account.pool_selected`
records `readiness_basis: last_positive_after_timeout`, `last_verified_at`
and `stale_age_ms`. They describe selection, not a fresh sign-in, a quota
entitlement or proof that a request was sent. If a newer vendor sign-out retires that
confirmation before dispatch, its own observation date governs sign-in guidance;
it cannot extend the expired confirmation's permission to dispatch.
Only an implicit harness pool may pass over that lane before handoff; an explicit
list from the request, thread or Settings keeps the refusal.
A `family/<key>` Ask answers the same way: when one account's chosen member is
spent and another account's sign-in check is inconclusive, the failure carries
`credentialReadiness` and no `resetsAt`, and its message names each tried
account's own cause, including the spent member's reset. A signed-out account
instead leaves the ordinary pool verdict, `credential_pool_exhausted` with that
member's `resetsAt`.

When Claude reports `verification_required` on an attempt, admission of that
pinned profile shows the code alongside `capability_refused`. Other ledger
detail is not copied into the pin refusal. Use the
vendor's stated next step. A login prompt or timed retry would misrepresent a
verification hold. Event readers must accept `verification_required` in
`status.error_category`. See [account observations](ARCHITECTURE.md#credential-profiles-inv-135-unified-account-model)
for when a hold clears.

The failure's `poolAttempts` (on `summary.failure`, the run detail, the run list
and MCP run results) lists every failed execution try in order, each with its account row,
requested model, phase, typed category and its own redacted error text, so a
pool failure names each account's refusal rather than only the last one. The
failure record of a run blocked by review or checks carries it too. A
work-state veto (input required or work incomplete) and a cancellation write no
failure record of their own (a cancellation keeps only a prepared record that
carries capture facts, re-labelled `cancelled` with the same message and list):
their earlier failed tries ride the terminal event (`pool_attempts`) and the
summary. It is
diagnostic evidence: classification, retry and routing never read it, and a
record from an older engine decodes with an empty list.
Web/tool evidence is projected from the engine-owned
`final/telemetry.yaml`; runs that predate it report `available: false`. Unknown
quota or spend remains unknown; do not render missing values as `$0`. When an
included subscription reports no actual debit, the run budget's `spendUsd` is null
while its `controllableSpendUsd` and `remainingUsd` carry the finite cap's known part;
the decision record's `budget_summary` likewise keeps `spend_usd` null beside
`controllable_cash_usd`. The optional
`attemptExecution` array exposes compact per-attempt Processing and amount
evidence through HTTP and MCP run reads; its [field map](ARCHITECTURE.md#8-artifact-layout)
distinguishes observed components from prospective billing. General previews
and timelines remain bounded, with explicit truncation or HTTP 413 diagnostics. Files referenced by a
directory manifest stream complete digest-checked bytes through the existing
artifact endpoint; preview caps never define a delivery payload.

A `files` WorkProduct points to `final/files/manifest.json` and complete content
artifacts. Use the same apply/check and apply operations with optional `paths`
to deliver selected recorded changes. Copy delivery supports `mode: apply`; Git
commit/branch/PR delivery is not a file-mode operation. Partial delivery records
applied paths and retains remaining custody. `POST /v2/runs/:id/decision` with
`{action: "discard"}` (CLI `claudexor decision <run_id> --discard`) returns
`{accepted: true, status: "discarded", message: ...}` for a pending terminal
copy and ends its remaining application without deleting results immediately
or undoing applied files. Direct effects are
already in place and have no separate apply/full-rollback promise. The source
root, preimages, verifier and retention boundaries are defined once in
[ARCHITECTURE](ARCHITECTURE.md#directory-execution).

Gate `taken` on `runDecisionActions` in `GET /v2/agent-capabilities`. Once the
caller has captured a terminal patch result, send `POST /v2/runs/:id/decision`
with `{action: "taken", reason: "captured_result"}` and an `Idempotency-Key`.
The acknowledgement leaves the engine's copy under ordinary retention; needs-decision,
continuable and non-patch results return typed refusals. The eligibility and
retention rules are defined in [ARCHITECTURE](ARCHITECTURE.md#7-control-api).
For a non-ephemeral run whose registration is retired, `taken` returns 404
`project_not_registered`, so send `taken` before retiring that registration.

Unfinished work is continued, never restarted: a terminal run whose work is
unfinished carries `resumable` on `GET /v2/runs/:id` (cause, the vendor's
reset when known, the available `carriers`, the native session and where the
tree is), and every continued try a `continuity` receipt (carrier, the actual
source run/attempt/profile, accounts, memory, the try's attested model, and
after a moved session whether its source was retired or not confirmed). Continue it with `POST /v2/runs` and the
body `{continueFrom: <runId>, prompt: <next text, may be empty>}` and, to force
a re-brief instead of a resume, `continueCarrier: "packet"`; read support from
`continueFrom` in `GET /v2/agent-capabilities` `runControlKeys`, never from a
harness name. One accepted successor per run: a second request answers `409
continuation_superseded` with the chain's `head`. The same `discard` decision
releases a stopped run's kept isolated envelope (`retainedEnvelope`). The
semantics are defined once in
[ARCHITECTURE](ARCHITECTURE.md#7-control-api).

Terminal state may include diagnostic non-success states such as
`stuck_no_progress` (the same accepted result repeated while a required gate still failed).
A run's code result is exact Git objects of any size (`work_product.meta.git_result`,
digest v1). When it is too large to render as one patch (judged by an estimate
computed from the changed files' blob sizes, so a small edit of a very large file counts too,
or by a render that still overflows the same limit,
and `pr` refuses such a result typed `pr_unrendered_result` before any scan;
scanning it for `pr` is a follow-up), `final/patch.diff` is
absent with `meta.patch_view.available: false` and a bounded `change_inventory`;
the artifact route answers 413 `patch_view_unavailable`, MCP results carry
`objectResult` (run tools and read tools alike, in text and structured content),
and apply, verify and revert still work. A render that fails for another cause
is the same typed absence with `reason: render_failed`. A delivery that would
overwrite what Git does not track (an ignored file at a path the result adds)
refuses `delivery_path_occupied`, one that must address a name that is not
valid UTF-8 (a name the result changes) refuses `result_path_encoding`, and in a
sparse checkout one that adds, changes or removes a path outside its patterns
refuses `delivery_outside_sparse_checkout` (a revert after the patterns were
narrowed too), each naming the paths with nothing written; a name only your
project changed stays as it is, and every path an operation does not address
keeps its bytes, and its index mark except that in a sparse checkout Git itself
clears the skip-worktree mark of a file that is present, which sticks once a
`branch`, `commit` or `pr` delivery writes the index; such a write also drops
the assume-unchanged mark of a path it changes. The sparse check needs Git 2.41 or newer
(`git sparse-checkout check-rules`); with an older Git, a sparse checkout's
deliveries, `apply/check` and reverts refuse `git_failed`, naming that need,
before writing. `apply/check` answers a store, Git or filesystem fault with the
same typed `refusal` as the delivery. A `branch`, `commit` or `pr` delivery
commits onto HEAD and leaves what assume-unchanged or skip-worktree marks hide
locally on disk and out of the commit; a result that changes such a file
refuses `delivery_conflict`. A `revert_run` refused for anything but a later
edit of what the run changed answers 409 `revert_refused` with
`context.reason: reverse_apply_failed` and the typed cause as
`context.refusalCode` (the message names a fixed remedy where one exists, such
as widening the sparse checkout); only `postimage_diverged` means the revert is
no longer available. A run whose changes could
not be recorded exactly (no space, a stalled or signalled Git, a read error, a
missing object) ends `failed` with reason `capture_refused`. Re-running is not its
remedy: the answer stays the diagnostic primary output, live changes stay in place
without a revert point, the failure's `captureFailure` keeps the typed cause and,
when it could be read, a non-exact `inventory` of the largest changed files.
Telemetry attempts can include adapter-declared transient failures; integrations
should render those as infrastructure/retry evidence, not as model findings.

`POST /v2/runs/:id/control` supports cancel for active daemon jobs. The same
call holds the run's pending next message, also for a run that already ended
(see the next-message rules under MCP below).
Interactive runs use the typed interaction surface instead of raw input
forwarding: `interaction.requested` events carry the questions, the macOS app
and `claudexor follow` answer via `POST /v2/runs/:id/interactions/:id/answer`,
and a finite `interaction_timeout_ms` lets an unanswered question decline
benignly; `null` disables only that automatic expiry. Answers, cancellation,
outer run deadlines, terminal cleanup, and daemon restart still release the
wait. The run's `interaction.requested` marks an ordinary question with
`clarification`. For these questions, `interaction.answered` and
`interaction.answer_discarded` carry the user's `answers`. The answer endpoint's
`delivered` confirms acceptance by the daemon, possibly before the journal
write. Check [native receipts](ARCHITECTURE.md#questions-to-the-user) for
delivery to the agent. Close the addressed question on `interaction.withdrawn`.
Its reason is `declined` for an empty set, `run_cancelled` for Stop and
absent for an agent withdrawal. A discard reports a lost reply and its
reason independently of the prompt's lifetime.
Pending and resolved interaction projections are
committed in the run's partition generation; daemon restart terminalizes
unresolved questions instead of presenting a stale prompt as live. Storage
acknowledgement and power-loss barriers follow the
[engine-store contract](ARCHITECTURE.md#sqlite-engine-store).

Send `{text, expectedAttemptId?}` to `POST /v2/runs/:id/messages` with the
message id as `Idempotency-Key` (protocol major 3). Discover the operation
in `GET /v2/operations` and the harness's `liveInput` in
`GET /v2/agent-capabilities`. Engines before 3.16.0 omit both. The six typed
outcomes are HTTP 200. Only `delivered` (native consumption observed) and
`accepted` (harness acceptance observed) set `accepted:true`. Read the
`reason` for `rejected`, `not_active`, `unsupported` or `delivery_unknown`.
Reuse the key after unknown delivery to recover the stored receipt. Use a new
key for a new message.

Codex declares `mid_turn` via `turn/steer`. Claude Code declares
`next_tool_boundary` via its stdin queue (pickup after a tool batch or as the
next native turn, recorded on 2.1.283). Cursor, Antigravity, Grok Build,
OpenCode, GitHub Copilot and raw-api declare `none` and return `unsupported`
without a native write. The journal records `message.accepted` before delivery
and closes it with `message.delivered` or `message.refused`. The timeline shows
the message text. After acceptance, a late consumption echo emits
`live_input_delivered` with its `message_id`. See the [adapter rules](ARCHITECTURE.md#live-messages-into-a-running-run)
for quota refusal and input closure.

Held preparations can make thread Apply, turn and file-read routes return
retryable HTTP 409 `termination_unconfirmed` (end unproven) or
`preparation_cleanup_failed` (cleanup failed); consume context and `requiredActions`.
CLI/timeline warnings retain outcome reasons and historical held paths.
Inspect current holds with `claudexor gc preparations` before release.
`GET /v2/trust` / `POST /v2/trust` are the sole CLI/app trust boundary for the
user-level full-access grant and `readonly|workspace_write` access default. An
embedding orchestrator that owns the workspace marks its runs
`execution.delegated` and does not need that grant to request `access: full`.
A control-API client holds the daemon token and can already grant itself the
allow here, so the exemption costs nothing on that surface. The host MCP server
accepts the same marker from a caller that holds no token and has no
trust-writing tool, so there one tool call with `execution.delegated: true` and
`access: "full"` runs unsandboxed native `full` on any `repoPath` without the
grant, bounded only by the host's own MCP tool-approval policy. The refusal
above still applies to runs an operator starts at a surface.

An orchestrator that checks work over several rounds in a workspace it owns
binds a thread to it once: `POST /v2/threads` with `scope` (the stable project
identity), `workspace: "delegated"`, and `workspaceRoot` (an absolute existing
directory, typically a private clone with its own Git). Every turn of that
thread — Agent, readonly Agent, Ask, Plan — then executes in `workspaceRoot`
under delegated authority, records that address in its run params (run
summaries report it as `executionRoot` beside `project.root`), and resumes
the lane's native session from a durable scoped home; the binding cannot be
patched, and the thread is never applied to the project. The orchestrator owns
the workspace's subject and evidence (for example HEAD = parent, index = the
staged candidate, Git-ignored evidence files beside it): it refreshes them only
between turns, after the previous turn's processes are known to have stopped,
and archives a turn's outputs before replacing them. A turn the daemon's
restart terminalized (`resumable.cause: host_restart`) has unknown process
custody and is not such a proof. The restarted daemon first ends what it can of such a
turn. What it could not settle then is looked at again only when the next turn starts
there, after your refresh, so the refresh still needs your own proof. Use a stable
`Idempotency-Key` per thread and
per round; an exact replay returns the accepted thread or turn even after a
restart or after the workspace moved away. To learn what a create whose answer
was lost did without risking a new turn, send its saved body and key to
`POST /v2/threads/:id/turns/lookup` (one-shot runs: `POST /v2/runs/lookup`)
once the operation catalog lists it: `found`, `turn_only` or `not_found` in
the named store, as [ARCHITECTURE](ARCHITECTURE.md#7-control-api) defines.
`not_found` never authorizes creating it again; a client that needs that
answer creates through a [start claim](#start-claims). A missing workspace makes the turn
fail with a retryable `delegated_workspace_unavailable`; restore it and call
`POST /v2/threads/:id/turns/:turnId/retry`. A process an earlier run left there that
cannot be confirmed stopped refuses the turn too (`workspace_still_in_use`, see
[refused turns](#refused-turns)).

### Start claims

A client that must learn whether a lost create was accepted, and must never
start that work twice, creates through a start claim
([ARCHITECTURE](ARCHITECTURE.md#7-control-api) defines it). Use it when
`GET /v2/operations` lists the five `/v2/start-claims` operations; otherwise
keep the plain create and the lookups above.

1. Persist the exact body and `Idempotency-Key` before the first send, then
   send them to `POST /v2/start-claims/runs` (a thread turn:
   `POST /v2/start-claims/threads/:id/turns`). Persist the answered `claimId`,
   `storeId`, `operation`, `threadId` and `requestDigest`. The digest binds the
   normalized request (including inherited continuation fields), not the raw JSON.
   A predecessor with no bound run gives `409 continuation_predecessor_unbound`
   and no claim: observe a pending predecessor, but one that ended without a run
   cannot be continued. `410 continuation_predecessor_not_retained` on issue
   likewise supplies no claim: the predecessor is not visible to the serving run
   view (which may exclude a retained generation); check its original receipt.
   Repeat an unanswered issue only within the same store and generation's retention,
   before any create. Do not mix claimed and plain sends.
   If claim issuance returns `409 start_claim_first_dispatch_unknown`
   for a previous plain turn, use the read-only lookup; do not treat it as
   permission to send again.
2. Send the same body and key to `POST /v2/start-claims/:claimId/runs` (or
   `POST /v2/start-claims/:claimId/threads/:threadId/turns`). An accepted
   handle is the answer. If it is lost, settle the recorded claim. A one-shot
   replay that finds the command but cannot read its status returns retryable
   `503` without a handle, as does an unproven claimed receipt. Observe the
   original plain request or settle the exact claim; do not create again, even
   under the same key in a new project generation. A historical barrier failure
   on an admitted job is its terminal problem, not a failed read of that job.
   Settle recovers the original acceptance even if the job ended before a run.
   A failed observation cannot prove non-admission. If the plan run drops out
   of the serving view, `503` advises settlement; missing or invalid files on a
   visible run still refuse normally. A validation or preflight refusal after
   matching the claim applies to this send; neither `retryable` nor a missing
   turn or job ID decides it. The HTTP message and actions lead with settlement;
   the original wording is diagnostic only. Ignore any retry or plain POST it
   names. Recover any accepted command under its original key; only
   `turn_sealed` or `refused` permits separately authorized replacement work
   under a new key and claim.
   `409 start_claim_consumed` and `409 thread_turn_initial_dispatch_closed` also
   call for settlement, not a new create.
   `409 start_claim_settled` means the claim was already sealed as refused.
3. `POST /v2/start-claims/:claimId/settle` with the same key and the body
   `{storeId, operation, threadId, requestDigest}` answers the decision.
   `accepted` carries its exact handle. `turn_sealed` carries `turnId` and
   `sealedAt`: the turn exists but its original command was never accepted
   and cannot start while the seal is retained, including a same-key plain
   create on that active thread. After the retention horizon, no missing seal
   answers what happened. Neither this decision nor a later turn `runId` (which
   may belong to a distinct Retry) establishes another job's admission.
   `accepted_unretained` names a pruned record;
   `accepted_unavailable` names a record in an unserved generation or a turn
   whose original command is unknown. Both are positive observations, not
   permission to start again. `refused` means this claim neither accepted a
   run nor recorded a turn and cannot do so later. Use a new key and claim for
   separately authorized new work.
4. A passive watcher sends the same strict body with `observeOnly: true`.
   Pending returns retryable `409 start_claim_pending` without sealing it.
   `409 start_claim_mismatch` names the mismatched element in the `field` property of `context`.
   This, `404 start_claim_not_found` and storage failures do not prove
   non-admission. `501 start_claims_unavailable` means the store does not
   implement the protocol. Resolve within idempotency retention (30 days by
   default); later the decision may be gone.

Deletion never lets a create carrying that old claim ID start. A later settle
cannot recover its decision, however, and issuing again with the old key can
mint a new claim once the claim and its request binding are gone. Never use
that issue or a plain create to recover an unknown outcome. The durability
guarantee covers crashes and power loss after the barrier. An operator restoring
an older database can undo the decision while retaining the same `storeId`;
reconcile with the operator rather than retrying across a known rollback.
Preflight may run metered diagnostic requests before the command is admitted;
the claim settles original work admission, not whether diagnostics were free.

### Refused turns

A pre-start refusal persists on the turn as sanitized `enqueueError`. Display
its message and required actions. Missing, unreadable or out-of-bounds
mandatory project files return HTTP 409 `mandatory_context_unavailable` with
`retryable: false`. Read `context.executionRoot` for the directory checked,
including a delegated workspace, and `context.unavailableFiles` for each
affected path and reason. Repair the files in that root.

After a daemon restart, a run, thread turn or continuation can get a folder where a run
from before the restart still has a process. On macOS and Linux the daemon's start ends such
processes, but it may not get to the end in time, so Claudexor looks again and ends what is
left before an agent gets the folder. A start can wait for this for up to five seconds, and
only while a run from before the restart is still on record. If Claudexor finds the process
and cannot confirm that it stopped, it starts nothing and refuses with a retryable 409
`workspace_still_in_use`. Its context lists the first ten `processes`, each with its `pid`
and `runId`, counts the others (`omitted`) and names the `folder`. A later Retry, or the same
`continueFrom` under a new key, looks again. A Stop ends this wait at once with a 409 whose code
is its reason (`user_cancelled` if it named none).

On macOS and Linux, if membership or folder use remains uncertain, work starts. The **new run's observers**
receive a warning in the timeline and event stream (`harness.event`, `type: status`,
`source: claudexor`, `phase: workspace.previous_run_unconfirmed`). It names up to five
earlier runs and counts the rest. CLI text runs and `follow` show it, and `--json-stream`
carries the event. The macOS turn card shows it after following the run or loading its
details, locally or remotely. Clients reading only a terminal result (including CLI
`--json`) or thread history can miss it. The executor receives no prompt about it.

On Windows the daemon checks pending Job tickets before folder reuse, before
auto-initializing an uninitialized repository root (`git init` on a fresh envelope
or new isolated thread; healthy Git repositories are unaffected), and during
startup Continue custody recovery using one shared folder-identity rule. Before a
run is bound (folder reuse and isolated-thread auto-init), a matching, unplaced,
renamed or unreadable ticket refuses the start with a retryable HTTP 409
`workspace_still_in_use` (`context: { folder, processes: [], omitted: 0 }`). After
a non-thread run is bound (`run.created`), a blocked uninitialized root during
fresh-envelope auto-init skips `git init` and fails that bound run with
`reason: workspace_unavailable` (`phase: workspace`), forwarding the ticket's
typed `requiredActions` in `final/failure.yaml`. A provably different project
(creating a first isolated thread worktree before its directory exists, working in
another project, or continuing another project's edited copy) is not blocked by an
unrelated placed ticket on the same boot, while global orphan deletion and thread
purge remain deferred. If Windows workspace recovery is incomplete or an
unfinished copy cannot be checked or retained before restart, Continue returns
409 `workspace_still_in_use` with `predecessor` instead of `folder` and never
switches to a fresh copy. A verified retained copy outside all pending Job
folders stays usable even with a possibly recycled PID. Resolve startup holds
and restart the daemon to finish recovery. Startup can archive tickets from a
proven earlier Windows boot. On any platform, if Continue cannot read or parse
a pointer or custody record during adoption, it refuses before binding
(409 `continuation_evidence_unavailable`). Restore the records and retry
with a new key. When a run's or thread
preparation's Windows Job has to force-stop descendants after root exit,
`final/process_scope.yaml` records that work may be partial and the run emits one
best-effort engine-owned status warning (`harness.event`, `type: status`,
`source: claudexor`, `phase: process_scope.descendants_stopped`, with null
`harnessId`/`attemptId`) right before deferred terminal commit. `claudexor
inspect <id>` (text mode, reading `final/process_scope.yaml` directly),
`GET /v2/runs/:id` `timeline` (bounded to the last 500 eligible rows, with
end-of-run emission at the tail), live streams, `--json-stream`, CLI text runs,
`follow` and compact terminal summaries surface it (ignoring same-title harness
events). `claudexor inspect --json`, CLI `--json` terminal output, MCP
(`claudexor_run_status`, `claudexor_run_result`, `claudexor_inspect`) and ACP do
not project this warning while `ControlProcessScope` stays unchanged; inspect
`final/process_scope.yaml` or read `events.jsonl` when those clients need it. For
a lost helper, see
[Job limits and recovery](ARCHITECTURE.md#run-process-scope).

On all three platforms a request that names no access goes by the project's default.
If that changes between read-only and writing after the check, the start is refused
with a retryable 409 `access_default_changed`: start it again to use the new default.

Only a saved, replayable job allows manual Retry. In that case the HTTP
problem adds `context.turnRetryable: true` and the stored turn has
`enqueueError.retryable: true`. A fresh key on
`POST /v2/threads/:id/turns/:turnId/retry` starts a new job and preflight for
the same refused tail turn. The original create key replays its refusal.
Sealing an undispatched start removes obsolete Retry guidance without replacing
its cause or a prior nonretryable refusal's repair instructions. A job stopped
while queued, or a claimed job stopped or failed at its start barrier or at the
folder check above, cannot offer Retry if it held a deadline, even one that had
not expired: start such work again as a new turn or run.
A definite refusal before command acceptance, including failure to reserve its
deadline, has no command to Retry even if the HTTP request is retryable.
It leaves the plan open for a new answer after repair. A failed read after
acceptance does not change the recorded turn. If a Plan loses a
mandatory file after admission, its run failure records category `project`
with `code: null` — the released run-failure code enum stays frozen so every
reader keeps the whole record — and names the execution root, each file and
reason in `safeMessage`.

## MCP

Run:

```bash
claudexor mcp serve
```

The MCP server is a thin surface over the same engine and run artifacts. Keep MCP
clients honest: read-only modes stay read-only, unavailable harnesses fail
loudly, and apply/delivery state comes from server-owned artifacts.

The server runs on the official MCP TypeScript SDK v2: it negotiates the
client's protocol revision (2025-11-25 down to 2024-10-07; Cursor's
2025-06-18 handshake included), dispatches requests CONCURRENTLY (ping and
tools/list answer while a long race runs), and validates arguments against
the declared JSON Schemas. Claudexor's semantic checks (absolute `repoPath`,
run-control rules, reviewer-panel shapes) run inside the tool handlers
and surface as `isError` tool results.

MCP Tasks remain experimental and are not advertised. Run tools enqueue work
and return a daemon-bound durable handle instead of holding a tool call open
until terminal. The initial result is not terminal output or proof of
completion; follow the handle with the status/result tools before claiming an
answer, finished work, or applyability.
The implemented tools include `claudexor_ask` (with `deepScan`), `claudexor_run`,
`claudexor_best_of`, `claudexor_plan`, `claudexor_create`,
`claudexor_thread_create`, `claudexor_thread_turn`, `claudexor_thread_read`,
`claudexor_thread_history`, `claudexor_thread_prompt`,
`claudexor_status`, `claudexor_account_resources` (the same rich quota read,
with optional `refresh`, `target` and `model`), `claudexor_account_reset`
(explicit reset with original `idempotency_key`, or receipt lookup by `operation_id`),
`claudexor_capabilities`
(the derived AgentCapabilityCatalog: per-harness doctor-backed capabilities,
possibly from a recent composition dated by `generatedAt` per
[readiness projections](ARCHITECTURE.md#readiness-projections), modes,
the mutability matrix, run-control keys), and the read-only recovery tools
`claudexor_accounts` (the server-authored credential-profile/readiness/quota
view, including freshness and `next_up` state — the default read is the
retained readiness observation, with its check time, composed with current
quota and registry facts; `fresh: true` opts into the expensive atomic snapshot,
which honors account/route rate-limit cooldowns and retained legacy vendor floors;
the additive `routingEvidence` carries model-scoped recent refusals, temporary
per-model capability marks, model-scoped credential refusals, and last service, absent for an older engine, and a failed evidence read adds one
`routingEvidenceProblem` while the listing stays authoritative),
`claudexor_runs`, `claudexor_inspect`, `claudexor_run_status`,
`claudexor_run_result`, `claudexor_run_cancel`, `claudexor_run_time_limit`,
`claudexor_run_wait`, `claudexor_runs_wait`, `claudexor_task_group_runs`, `claudexor_run_event_read`, `claudexor_run_message`,
`claudexor_run_continue`,
`claudexor_run_interactions`, `claudexor_answer_interaction`,
`claudexor_apply_check`, and
`claudexor_journal_recovery`. The destructive
`claudexor_quarantine_journal` requires an exact partition fingerprint and
explicit `quarantine_and_start_fresh` confirmation. One-shot runs and thread
turns accept `credentialProfileId` (CLI `--profile`) as a strict account pin.
Create a thread once, enqueue follow-ups with `claudexor_thread_turn`, then
follow each returned `runId` with the ordinary status/result tools. A turn that
returns only a queued `jobId` is followed the same way: pass the `jobId` as
`runId`, and the reads report the canonical `runId` once it binds.
Creation starts no model. The default `workspace: in_place` normally lets write
turns edit the project directly. With project `protected_paths` configured,
the daemon moves the thread into a persistent isolated worktree before a
mutating turn. Choose `workspace: isolated` for a persistent thread worktree
created on the first write turn. Show all pending changes together and use
thread Apply only if the user explicitly approves the entire set.
`workspace: delegated` with `workspaceRoot` binds every turn to that
caller-owned directory under delegated authority. Thread Apply is unavailable
for delegated workspaces (see the Control API section above and SECURITY.md).
The create result discloses the daemon's current `workspaceMode`,
`workspaceRoot` and anchored `repoRoot`, including where write turns change
files.
One-shot launches and thread create/turn accept an optional caller-owned
`idempotencyKey`. An omitted
key is generated per invocation; retry an unknown outcome with the same key
and body, and use a new key for a deliberately new turn. Changed content under
the same key conflicts. A keyed one-shot launch names its scope explicitly
(see below). `claudexor_thread_turn` declares the durable
`McpThreadTurnResult` handle as its outputSchema. `claudexor_thread_read`
returns daemon-owned thread, turn and session records without starting work or
a daemon; with no daemon running it fails with retryable `daemon_unavailable`.
`claudexor_thread_history` returns bounded answer previews and settled receipts;
complete output remains on the addressed run artifact surface. Thread tools do not
add a separate budget or lifecycle.

**Paged conversation reads.** `claudexor thread history <id> [--limit N]
[--cursor C | --before ID | --after ID | --around ID] [--expected-store-id ID]
[--include-route-receipt] [--json]` and MCP `claudexor_thread_history` share the same existing-daemon read.
MCP uses `threadId`, `limit`, `cursor`, `beforeTurnId`, `afterTurnId`,
`aroundTurnId`, `expectedStoreId`. With `includeRouteReceipt: true` (CLI:
`--include-route-receipt`), the page includes the deciding route on its head run
and retained turn runs when known. By default the head has no route field and each
turn's route has the released keys only. From older daemons a turn keeps its request
and final harness; its attested model label is kept only for a Plan, whose final attempt makes
one native call. This applies directly to Swift SDK history turns, not to run summaries or head cards.
In HTTP use `X-Claudexor-Route-Receipt: 1`; the deadline and reply-preview
headers are separate. The CLI and packaged MCP still request precise deadline facts,
not Claude reply previews. MCP retains previews an embedded runner already supplied.
A turn whose earlier messages could not be passed to the model has
`continuity.degraded: true`. The CLI and MCP return it by default. In HTTP, here and on
`GET /v2/threads/:id`, ask for it with `X-Claudexor-Continuity-Degraded: 1`. No other
header adds it, so a strict reader of the earlier turn shape keeps working.
The route option does not change cursors, deadline reasons or apply permissions.
Limits are 1–20 (default 20); no selector reads
the newest turns. `aroundTurnId` / `--around` returns the anchor and earlier turns;
follow `newerCursor` for later turns. Rows ascend by ordinal. Follow the opaque emitted-edge cursors
with the same limit, or use the actual mounted edge after eviction. Cursor walks
freeze their tail; a fresh read includes later arrivals. Refresh fixed membership
with `replayCursor`, consuming `replayNextCursor` when larger current facts need
multiple bounded segments. Stale cursors require a resnapshot, not an empty feed.
An empty page before the oldest turn still has `hasNewer`; an empty page after
the newest still has `hasOlder`. The reverse cursor includes that boundary turn.

**Exact export and conditional retirement.** `claudexor thread export <id> --out
<dir> [--expected-store-id ID] [--json]` copies a thread's whole closure into a new
directory, hashing every byte, and writes `manifest.json` first and `receipt.json`
last; it exits 1 when the export is partial and leaves the bundle readable. A manifest
`path` is an item's complete name, of any length. When the bundle's volume cannot name
that path, the export still finishes: the bytes go to `relocated/<itemId>` (keeping a
plain extension), the receipt records that as `placedAt` beside the complete `path`, and
`--json` counts `relocatedItems`. Items that need one name that the volume can hold keep
refusing (`thread_export_path_collision`) unless they hold the same bytes.
`claudexor thread-retire <id> --export <dir> [--operation-id ID] [--json]` purges the
thread now if that bundle still matches its finished closure. Before it sends a new
operation it re-hashes every byte the bundle received and, in that same pass, syncs each
of those files, the manifest, the receipt, the directories holding them and every
directory above the bundle on its volume. A recursive `--out` creates an entry for the
bundle and each missing parent, the topmost in the first directory that already existed;
no record says which those were, so the pass asks all of them. That is more than it needs:
a directory holding no new entry is asked too. A sync that fails, including at any of
those directories this user may not open, refuses before anything is sent
(`thread_export_bundle_unsynced`): restore its access or move the bundle, then repeat.
Only a new retirement needs this, not an export or an operation the engine already bound.
A link on the path counts as the directory it names, and what is above that directory is
not reached. Windows cannot sync a directory, so there only file contents are; this asks
the volume for durability and proves no power-loss outcome. It
keeps that request in the bundle (`retire-request.json`) before sending it, created
exclusively so it never replaces another, and synced. A concurrent invocation sends the request kept first
once it reads whole, syncing it again, and refuses before sending while it does not
(`thread_retirement_request_incomplete`); one left incomplete by a writer that
stopped keeps refusing until it is removed, and exclusive creation is only as atomic
as the volume makes it. An answer that does not settle the operation names its
`operationId`, and repeating the command repeats it; a 200 that binds it (accepted,
for a retirement) or a settled refusal releases it, and a 200 that binds no outcome
to it settles nothing. From a bundle that changed or cannot be synced since, or whose
kept request cannot be (every command syncs it again before sending it, one a
concurrent invocation kept first included), only an operation the engine already bound
is repeated; an unbound one is held, naming its `operationId`
(`thread_export_bundle_unsynced`).
`claudexor thread-retire <id> --abandon --operation-id ID [--json]` settles an
unanswered operation so it can never accept, and `claudexor thread retirement <id>
[--operation-id ID] [--expected-store-id ID] [--json]` reads the state back. None of
them start a daemon. A host speaks the routes directly; catalog presence of
`POST /v2/threads/:id/retire` is the feature marker. Its digests are
`threadExportDigest`: one `<itemId> <sha256 hex> <size>\n` per file and symlink item,
in byte order, hashed as UTF-8, over the whole transfer and over its `lane` plane.
Keep each item where your volume can hold it and find it again by `itemId`, since a
`path` may be too long to name there. An acceptance deletes the lane, so make every byte
you kept durable (files, the directories holding them and any directory you created
above those) before you send a new operation, and do not send it if that fails.
Persist `operationId` and the digests before sending. Clear that intent only from a
200, a problem whose context says settled, or a non-null `operation` on the read: a null
one settles nothing. Repeat the same body to join an unknown outcome, or abandon it
when it must not accept. See
[the contract](ARCHITECTURE.md#thread-export-and-conditional-retirement).

Prompt previews are at most 32 KiB, answers 64 KiB, and the complete page 2 MiB of
minified JSON. Byte truncation is explicit; full text lengths are only
reported when known. `claudexor thread prompt <id> <turn-id> [--offset N]
[--max-bytes N] [--expected-store-id ID] --json` and MCP
`claudexor_thread_prompt` (`threadId`, `turnId`, `offset`, `maxBytes`,
`expectedStoreId`) read a full prompt in UTF-8 parts, including runless refusals.
Follow `nextOffset` through `totalBytes`, then verify `sha256`; leading U+FEFF is
preserved, including at a part offset. A pruned command leaves its turn visible
with `runStatus: "not_retained"`, `run: null`, and
`primaryOutputStatus: "not_retained"`; an unbound turn has `runStatus: "unbound"`.
The header's `headRunStatus` discloses the same distinction. Retention can remove
the addressed artifact locator before file GC, so null output does not prove
that bytes no longer exist on disk. Oversized apply evidence sets
`applyEligibilityCoverage: "unavailable"` and null eligibility. An unverifiable
recorded decision is disclosed in `unverifiedOperatorDecision` with
`operatorDecisionCoverage: "unavailable"`; it never grants authority. Failure
messages have an 8 KiB preview, honest `failureMessageInfo`, and their original
`rawDetailRef`. `X-Claudexor-Thread-Attachments: 1` on thread detail and history
adds the saved attachment list (kind, MIME, display name and byte size). On the
CLI use `thread history --include-attachments`. An empty list is known empty.
An absent list means unrequested or unavailable, including omission to fit the
row budget. Names unfit for display are blank. The projection reveals no
storage paths, attachment bytes or claim of model delivery. With the same opt-in,
history can also show `run.agyUnconfirmedAttachmentReadCount`: the largest number
of offered files without observed read output in any one retained Antigravity
status. Run detail (`GET /v2/runs/:id`) reports it under the same header as
`agyUnconfirmedAttachmentReadCount`, and so do CLI `--json` and the terminal
`--json-stream` frame. The terminal, macOS, ACP (live and when it reopens a
session) and the text of an MCP run result show the warning itself. MCP structured
results and `claudexor_thread_history` keep their released shape without the count.
No warning means that no such positive count was observed in the available events.
Read errors still fail typed; unavailable facts never become a zero receipt count. These reads
never start a daemon or submit model work. The full cursor, revision and client
reconciliation contract is in [Architecture](ARCHITECTURE.md#bounded-thread-history).

### Document ingress and resource references

Every public one-shot run tool (Ask, Plan, Agent, Best-of, Create and Run Continue), the
Delegate belt's run tools, and `claudexor_thread_turn` accept optional
`attachments: [{resourceId}]`; the CLI spelling is `--attach-resource
<resourceId[,resourceId...]>` on ask/agent/best-of/plan. Only immutable resource
IDs returned by a keyed import or by finalize are accepted; local paths, base64
and internal resolved Attachment objects are invalid run references. Omission
keeps the existing run behavior. The ordinary daemon admission, model-purpose
resource rejection, and selected lanes' finite
MIME/size/count limits still apply. A ready resource can be selected explicitly by
any later run, turn or task of the same store. `GET /v2/agent-capabilities` names
each lane's supported forms and bounds; a manifest is not a model or account
entitlement. Send `X-Claudexor-Attachment-Input-Limits: 1` on that GET,
`GET /v2/harnesses`, or `GET /v2/credential-profiles` with `snapshot=true`
(including `view=resources`) for optional `max_total_bytes` (sum of the files
matching the class) and `max_turn_bytes` (all attachments when the class applies).
These responses vary on that header; absent or unrecognized values keep the
released per-file and count bounds. The plain credential-profile listing has no
harness manifests. The other Accounts opt-ins are independent. The daemon
enforces the entire set before dispatch. Auto drops incompatible lanes; an
explicit pool must admit every mandatory file on every selected lane.

| Run route | Form sent to the harness |
| --- | --- |
| OpenRouter | Chat Completions video, audio, images and PDF; the PDF requests OpenRouter's `native` engine, not paid OCR. |
| OpenAI's official Chat Completions endpoint | Inline WAV/MP3 and PDF on that wire; custom compatible servers do not inherit this capability. The combined PDF limit is 50 MB. |
| Codex app-server | Native WAV, MP3, M4A, WebM audio and Ogg from stable 0.145.0, with proof from the selected thread's model catalog. Up to 20 clips and 20 MiB combined audio; WAV is PCM16, up to 20 minutes. With audio, Auto authentication on the default login does not fall back to API-key billing for the run's own sends, including a long thread's summary and Deep Scan synthesis. Select the key explicitly to use it. Built-in review is a separate request without the recording: on Auto it may use the key when the login is unavailable, unless `paid_fallback` is `never` or the paid budget is $0. Images request original detail from 0.155.0. Legacy `exec` refuses audio. Codex document references give file access, not native PDF. |
| Claude Code | Inline PDF documents and images in the same stream-JSON user prompt, with Claude Code 2.1.353 or newer for PDF. Up to 10 PDF files and 20 MiB total across attachments in a PDF turn. Once the model may have received the PDF, an attempt without a usable answer ends `delivery_unknown`, and so does a wrong resumed conversation. |
| Antigravity CLI print | On 1.6.1+, offers private PNG, MP4 and PDF copies in `context/` via `read_file` under the session policy below. The adapter counts reads of each copy's exact path and whether they returned output. Model ingestion is unknown. Missing output adds a warning to an answer. Possible access without a usable answer or a wrong resumed conversation ends in `delivery_unknown`, preserving any non-retryable `vendor_refusal`. No automatic resend or next Plan harness follows. Standalone audio is unsupported. |

The CLI keeps local and uploaded attachments in flag order. When a local path
contains a comma, an existing regular file wins over splitting it into a list.
The CLI and Mac app treat `.webm` as video. For a WebM audio recording use a
copy named `voice.weba`, for example `--attach voice.weba`. An older keyed
import with no explicit MIME keeps its original binding on replay.

The HTTP/OpenRouter routes read no project files. For example choose OpenRouter
alone with no project in the app, or run `claudexor ask --no-project "What plays
when the cut happens?" --harness openrouter --model google/<gemini-model>
--attach clip.mp4`; a project-aware Ask on that lane refuses before any request.
Native attachments do not give the engine permission to change the payer. An Ask is
one-shot; `--new-thread` starts a conversation with Ask as its default mode,
keeping the scope and any explicit harness pool, primary and account. It prints
the command to continue from any folder, carrying explicit per-turn harness,
primary, profile and model choices. If the first turn is refused, reuse the
reported thread ID instead of creating another thread. `--new-thread` cannot join a task group.
A later turn on the stateless HTTP route gets the earlier turns as a size-bounded
text record before its question. A process that reads files gets that record as a
path; either form says that earlier turns' files are not attached again.
A native resumed session may retain whatever
the vendor carries; Claudexor never reattaches the file implicitly on a new turn.
Supply the same resource explicitly to send it again. The HTTP request has 180 s
from its POST to the whole answer, upload included. The media POST does not
follow redirects or repeat a 421. If a media request's delivery outcome is
unknown, Claudexor warns that it may have been billed and does not re-send it:
HTTP readers may opt into the `delivery_unknown` code, while MCP keeps the
warning and next actions in the released failure shape. Stop or a run deadline
still ends `cancelled`; after dispatch it likewise warns to check provider
activity before trying again. A stop before dispatch sends no POST. Known
connection refusal, 429 and text-only requests keep their ordinary retry policy.
Codex audio (`source: codex_app_server`) and Claude Code PDF turns
(`source: claude_stream_json`) end the same way when the model may have received
the file and no usable answer came back: the PDF does not go to another Claude
account. An HTTP 4xx answer other than 408 and 421 is an ordinary Claude failure when
the CLI's whole output was read and shows no model work, thinking included, so a spent
usage limit still moves the turn and its PDF to the next eligible account, in a resumed
session too. A compaction the CLI began, or input tokens (cached ones included) counted beside the
refusal, stop that move: the file may have been read. Images alone carry no such stop: a retry sends
them again together with the text.
An explicit model refusal answers an Ask with its reported usage and is not retried.
In the app, a file no selected lane accepts
names the one that would (OpenRouter as a manual lane from Auto) and is picked
again after the pool changes, and an OpenRouter lane with no model chosen for the
turn or saved in Settings is named before Send. That note does not block: the
instance's own choice from its environment variable is invisible to the app, and
a turn with no model at all fails "no model selected" before any request. Run
Again changes only the prompt and access, so choose the model under More options
and attach the original files again.

Public MCP exposes `claudexor_store_identity`, `claudexor_upload_import`,
`claudexor_upload_create`, `claudexor_upload_import_local`,
`claudexor_upload_status`, `claudexor_upload_finalize` and
`claudexor_upload_cancel`. The Delegate belt exposes no upload controls. These
tools require an already-running daemon and perform one finite operation;
they add no upload store, retry loop or automatic cancellation. The corresponding
CLI verbs are `store-identity`, `upload-import`, `upload-create`,
`upload-import-local`, `upload-status`, `upload-finalize` and `upload-cancel`,
with the same request/result schemas.

#### Keyed import

A keyed import turns one source into one immutable resource under a caller-owned
key, on the existing upload owner (the same upload, idempotency and blob
records; no separate document registry). Before the first import the caller reads
the store identity, `claudexor_store_identity` or `claudexor store-identity --json`
(the opt-in `POST /v2/handshake` with `X-Claudexor-Store-Identity: 1`), and
durably saves that `storeId` together with the key and exact arguments. Every
replay sends the saved store id unchanged and never adopts a later store answer.

```bash
claudexor upload-import /absolute/host/brief.md --expected-store-id "$STORE_ID" --idempotency-key "$IMPORT_KEY" --json
claudexor ask "Summarize the brief" --attach-resource "$RESOURCE_ID" --json
```

`claudexor_upload_import({expectedStoreId, path, idempotencyKey, kind?, mime?,
name?})` imports an explicit absolute regular file **on the MCP-server host**
(the same source custody as stage import below; `kind`, `mime` and `name` default
from the path). It first asks the daemon about the key, before it stats or opens
the file. A completed import returns its original resource even when the file has
since changed or been deleted. Only an unfinished import reads the file: it
hashes it, binds that content, sends the bytes once and asks again. Success
always means `state: ready` with `resource`. Typed failures carry `uploadId`,
`state` and the bound `content` when a key is bound:

- `store_mismatch`: the saved store id names another store;
  `upload_import_unavailable` (HTTP 503): the daemon has no durable store
  identity. Either way nothing ran and no file was touched.
- `idempotency_conflict`: the key is bound to other arguments (`kind`, `mime`,
  `name` or the source path); `upload_import_content_conflict`: it owns other
  bytes. Neither has effects; a new edition of a file needs a new key.
- `upload_import_source_changed` / `upload_import_source_unavailable`: the import
  is unfinished and its source no longer matches or no longer exists. Restoring
  the same bytes and repeating completes it.
- `sensitive_resource_rejected`: the host source path is a credential-store
  path class (for example `~/.ssh`, `~/.aws`, a `.env` file), refused before
  the file is read. Display names and file contents are never a reason to
  refuse (INV-146).
- `digest_mismatch` / `upload_not_open` (HTTP 409, passed through with the import
  context): the byte send raced with a change to the file, or with another
  transfer or a cancel of the same upload. Repeat the identical call; it answers
  from the import's current state.
- `upload_import_in_progress`, `upload_import_incomplete` (no verified bytes yet)
  and `upload_import_uncertain` (retryable): repeat the identical call.
  `upload_import_cancelled`: the import ended without a resource; a new attempt
  needs a new key. `upload_import_released`: the key's managed resource was
  released (see managed lifetime below); a new attachment needs a new key.

Over HTTP the same contract is `POST /v2/uploads/imports` with a required
`Idempotency-Key` and a `ControlUploadImportRequest` body `{expectedStoreId, kind,
mime, name, source?, content?}`; it answers `ControlUploadImport` `{storeId, state,
uploadId, content, receivedBytes, resource?}`. A remote client sends bytes, never
a path for the daemon to open. `source` is an optional opaque caller identity of
the selected source (the local import uses its absolute path); it is bound into
the key and the daemon never reads, resolves or stores it. The key binds `kind`,
`mime`, `name` and `source`; the first declared `content` (`sizeBytes` and
`sha256:<64 hex>`) binds the bytes. Omitting `content` only reads or replays a
bound key, so a client can replay before it touches its source; an unbound key
then answers `404 upload_import_not_found`. That 404 means this store retains no
binding for the key now. It does not prove the key was never accepted: upload
bindings are pruned after their resource was released or expired (24 hours for
model-purpose resources, 30 days for released managed imports), and another `storeId` is
another store. After an unknown outcome a client replays its saved request and never
silently mints a new key.

| `state` | Next step |
| --- | --- |
| `open` | `PUT /v2/uploads/:uploadId/bytes` with exactly the bound bytes, then repeat the POST |
| `uploading` | another transfer is in flight; repeat the POST later |
| `ready` | use `resource.resourceId`; no source access |
| `cancelled` | finished without a resource; a new attempt needs a new key |
| `released` | a managed import's resource was released by its caller (below); `resource` and `releasedAt` describe it; a new attachment needs a new key |

**Managed lifetime.** A keyed import may opt in with `lifetime: "managed"`, bound
into the key like `kind`, `mime`, `name` and `source` (every replay sends it).
Its resource carries `lifetime: "managed"`; stages, CLI `--attach` and MCP stage
and import tools keep today's indefinite reuse. `POST /v2/resources/:id/release`
with `{expectedStoreId, sha256}` relinquishes every FUTURE reference to that ID
and answers `ControlResourceRelease` `{storeId, resourceId, sha256, state:
"released", releasedAt}`; a repeat answers the first release unchanged. It
refuses typed, without effect: `store_mismatch`, `resource_release_unavailable`
(503, no durable store identity), `resource_not_found`,
`resource_purpose_mismatch` (model resources keep their own acknowledgement),
`resource_digest_mismatch`, `resource_lifetime_indefinite` (a default or legacy
resource) and `resource_unavailable` (publication in progress; repeat). Release
is not deletion. A new reference afterwards (a new run, `continueFrom`, Exact
Retry, a thread turn or its retry, a next-message create or replace) is refused
`410 resource_released` inside the transaction that would accept it, so a release
racing an admission yields one of refused or accepted. A same-key, same-body
repeat of an already accepted request is answered as that operation while its
command is retained. Accepted work keeps the bytes: a queued or running command
resolves its refs at execution, an accepted thread turn keeps its stored path for
its own first dispatch and execution, also when the request that recorded it (a
turn create or an Exact Retry) is repeated with the same key after a refusal
recorded before any dispatch or after the daemon stopped before that dispatch.
The turn's first accepted command records its dispatch durably, beyond command
retention, so a Turn Retry, or any dispatch after that first one, is new. Such a
Turn Retry answers and records `retryable: false`: no repeat can pass, and the
remedy is a new import under a new key. An
accepted next message passes its hold to the run it dispatches, a delivery of a
run's retained result (apply, discard, revert) is no new reference and takes no
hold, and thread export reads retained history: a resource is missing from an
export only when no retained document's own holder can read it. Bytes go right after the commit that retires the last accepted
holder through its existing owner (command retention, next-message replace, clear
or dispatch, thread purge, including a project removal that purges its trash) when
no other live resource shares the digest; nothing promises a size. The
`POST /v2/resources/:id/release` descriptor in `GET /v2/operations` marks support
for both the field and the route; an engine without it refuses the field (strict
schema), so a client sends it only where the descriptor exists.

The daemon hashes every upload's bytes while receiving them, and an import still
checks that digest against the one it declared. `receivedBytes` changes when the
PUT finishes, not as each chunk lands; a status read during the PUT sees
`uploading` and `receivedBytes: 0`. Concurrent uploads leave two libuv threads
free of those writes, so name lookup and other pool work still run while parts
are being written. An upload waiting for its next bytes holds no pool slot, so a
slow or silent client does not hold up other uploads. Finalize of that same
process uses the digest it just computed and does not read the part again; a
duplicate of an existing blob, a replay, and recovery still read the bytes.
A digest mismatch
(`409 digest_mismatch`), a short, oversized or interrupted transfer, or a daemon
restart during the transfer returns that upload to `open` with zero bytes, so the
same key resends from byte zero; ordinary uploads keep their single-shot
cancellation. Complete verified bytes are a durable receipt that survives a
daemon restart: the next POST publishes them with the bound digest, needing
neither the source nor a client digest. As for every engine commit, a power loss
before the store's next durability barrier (INV-143) can discard that receipt;
the import then reads `open` again and needs its bytes. `POST /v2/uploads/:id/finalize` refuses an
import's upload with `409 upload_import_owned`; `DELETE /v2/uploads/:id` cancels
it terminally. Discovery uses existing seams, with no protocol bump: the
`POST /v2/uploads/imports` descriptor in `GET /v2/operations` marks support, and
`GET /v2/agent-capabilities` keeps each lane's `attachmentInputs` limits. An
older engine without the descriptor has no keyed replay; clients must not
emulate one with the stages.

#### Upload stages

1. Save a caller-owned create key and exact `request` before calling
   `claudexor_upload_create({idempotencyKey, request: {kind, mime, name, sizeBytes}})`.
   This ingress creates ordinary attachments only; it has no `purpose: model`
   input. Save the returned `uploadId` before sending bytes.
2. Call `claudexor_upload_import_local({uploadId, path})` with an explicit
   absolute regular file **on the MCP-server host**. A remote client's path
   does not identify a file on that host. Import does not expand globs, fetch
   URLs, traverse directories, follow a final symlink or buffer the whole file.
   Sensitive source paths, including resolved parent aliases, are rejected.
   The bounded stream verifies descriptor/path identity, size and timestamps
   before and after reading. Save the returned `expectedSha256` and status.
3. Save a separate finalize key and exact request, then call
   `claudexor_upload_finalize({uploadId, idempotencyKey, request: {expectedSha256}})`.
   Use its `resourceId` in the run or thread turn's `attachments` array.

After an unknown create or finalize response, replay the same key and body.
After an uncertain PUT, read status once: `uploaded` means finalize with the
saved digest; `uploading` means observe again later; `cancelled` requires an
explicit new upload. An `open` status permits an explicitly requested import.
Never PUT over `uploaded` bytes. Repeating import on an uploaded part only hashes
the explicit local file to recover a lost digest; finalize still verifies that
digest against the daemon's actual bytes. Source errors and uncertain PUT
failures preserve upload identity and any completed digest in typed error context.
An early interruption can leave the digest unknown. A finalized upload's status
can return 404; the original finalize key/body remains the replay authority.
Never cancel automatically after an uncertain finalize. Cancel is an explicit
caller decision about an unfinished upload.

The CLI stage spellings use the same caller-owned identities:

```bash
claudexor upload-create --request-json '{"kind":"file","mime":"text/plain","name":"brief.txt","sizeBytes":8}' --idempotency-key "$CREATE_KEY" --json
claudexor upload-import-local "$UPLOAD_ID" /absolute/host/brief.txt --json
claudexor upload-status "$UPLOAD_ID" --json
claudexor upload-finalize "$UPLOAD_ID" --request-json '{"expectedSha256":"sha256:<saved-digest>"}' --idempotency-key "$FINALIZE_KEY" --json
```

Ordinary CLI `--attach`/`--image` retain their existing local-file convenience
flow, including best-effort cancellation on failure. A trimmed argument that
names an existing regular, non-symlink file takes precedence over splitting it
at commas. For example, `--attach 'room,take/clip.mp4'` selects that file;
if `a.mp4,b.mp4` is both a file and a list, repeat `--attach a.mp4 --attach b.mp4`
to select the two separate files. Otherwise commas separate trimmed entries, and
empty entries are rejected. The uploader does not provide caller-owned recovery
identities; `upload-import` followed by
`--attach-resource` is the recoverable CLI path.

Codex accepts file references for plain text, Markdown, JSON, PDF and DOCX
(`text/plain`, `text/markdown`, `application/json`, `application/pdf` and
`application/vnd.openxmlformats-officedocument.wordprocessingml.document`). Its
declared document limits are 20 MiB per file and 20 files. The adapter verifies
the daemon-owned bytes and passes one escaped JSON reference record as untrusted
user context, alongside the unchanged prompt, on both app-server and legacy exec
transports. It does not copy documents into the project, convert their contents
to prompt text, or grant additional sandbox access. Images retain their native
transport. Every selected lane must still admit the same mandatory resources.

This is byte access, with no built-in PDF/DOCX parsing, extraction or OCR promise.
Native readability under the selected sandbox and the vendor's document tools
require separate acceptance; source payload tests and the offline text-fixture
canary do not certify them. A remote MCP client's source must first exist on the
MCP-server host; the finalized reference subsequently names that daemon's store,
not a portable path on the client. See the [feature ledger](FEATURES.md) for
remaining qualification.

### Observing and directing an existing run

A controller saves the exact launch arguments and key before calling a run
tool, keeps the returned handle, observes it, answers questions or sends
independent messages, and reads the terminal result. A successor is then
started explicitly, or it was reserved earlier as an editable next message
(below) that the daemon sends as one ordinary continuation only after an
eligible settled success. Each step projects the daemon's existing authority:
MCP adds no scheduler, handle registry, automatic retry or reconnect.

**Launch handles.** Run tools return the accepted `jobId` beside `runId`. A job
still queued after the daemon's binding wait (about 30 seconds) returns
`runId: null` and `status: "queued"`; a job that failed before any run started
returns `status: "failed"` with its typed `failure`. Pass the `jobId` as `runId`
to the wait, status, result and message tools: reads report the canonical
`runId` once the run binds, and a message to a still-queued job answers
`not_active`/`no_live_session` with nothing sent. Refusals before acceptance stay
tool errors.

**Replay.** A keyed one-shot launch requires an explicit absolute `repoPath`
or, on `claudexor_ask`, `noProject: true` (`idempotency_repo_path_required`); it
never follows the MCP server's working directory. `noProject: true` is the
engine's no-project Ask scope (INV-071): it registers no project, adds no
project context, and refuses `repoPath` (`no_project_scope_conflict`);
`execution` goes to the engine unchanged, whose run-start admission refuses
`execution.workspaceRoot` without a project (`execution_workspace_invalid`).
False or omission keeps the project scope, and Delegate tools never take it.
After an unknown response, repeat the identical arguments and key from any MCP
process or directory: the daemon returns the accepted handle and starts nothing
new, while changed arguments conflict (`idempotency_conflict`). No-project keys
live in the engine store's global key scope, which one-shot (ephemeral) project
roots share; only registered projects have separate key scopes. Save the key,
the exact arguments and the receipt's `storeId`. A project launch's
recovery assumes the same registered root is still available at that path. A
missing, moved or unmounted root is refused (`project_root_missing`) before the
replay lookup, so nothing is replayed or started; `claudexor_runs` still lists
the earlier run.

**Telling absence from another store.** A `no such run` answer speaks for one
engine store, so it never proves on its own that a run did not start. An MCP or
CLI launch result names the store that accepted the run as `storeId`: keep it and
compare it with the store that answered; see
[the store identity contract](ARCHITECTURE.md#engine-store-identity).

**Paired project registration and release.** A host that opens a folder through
the daemon can hold the registration as its own custody record: request
`POST /v2/projects` with `X-Claudexor-Store-Identity: 1` and keep the receipt's
`(storeId, projectId, root)` triple, quoting `root` back verbatim. The bound
probe `GET /v2/projects/:id/registration` requires both `expectedStoreId` and
`expectedRoot` as query parameters and answers the record's `projectId`,
`storeId`, `root` and `state` — `present` or `absent` (`absent` covers
archived, missing and never-existed rows alike: a state, never an existence
oracle, and `root` is then the requested one). An optional absolute `candidate`
folder, the one the host already chose as its workspace, adds `candidateMatch`
for a present registration only: the one folder comparison against the
registered root — `same` / `different` / `unknown`, where `unknown` is never
`different` (retry or hold, never decide independence from it) and a mere
string difference is never `different`. To learn whether either folder is still
there, add `folderState=include`: a present registration then also answers
`rootFolder`, and `candidateFolder` with a candidate — `directory`, `missing`,
`not_directory` or `unknown`. They describe the disk now and grant nothing:
`missing` does not clear a busy fence, `unknown` is never `missing`, and
neither changes `candidateMatch`. `missing` is not proof of deletion: a folder
on a volume or mount that is absent now reads `missing` as long as the parent
that remains is a directory. Runtimes older than this opt-in refuse the
unknown parameter with `400`, so a host pinned to a range of engine versions
checks `GET /v2/operations` first: the probe lists `folderState` with
`enum: ["include"]` where it is supported, and the catalog is served even
while the daemon still answers product routes with `503 daemon_recovery_only`.
That `503` from the probe means not answered yet, never `absent` or `missing`.
The confirming side archives its record
with `POST /v2/projects/:id/release` and the same `expectedStoreId` /
`expectedRoot` binding in the body; a binding that names another store or root
changes nothing, and every later call answers `absent` with no second archival.
The normative semantics — the comparison, the busy fences and what release
archives — live in [ARCHITECTURE.md](ARCHITECTURE.md#7-control-api) beside the
registry; the user-facing `DELETE /v2/projects/:id` keeps its own contract.

**Recovering a retained task group.** On supporting daemons, public one-shot
launches accept an optional caller-generated UUID `taskGroupId` (CLI
`--task-group-id`). It is immutable accepted metadata. Tagged receipts carry
both `taskGroupId` and the accepting `storeId`, including queued job-only
receipts. Each member still has its own request key. The group is optional
correlation, with no scheduler, permissions or budget authority.

For example, a controller can keep the following record in its own durable
storage outside the ephemeral MCP process. Save G, KA, KB and the exact request
bodies **before** the first launch; then save each accepted receipt and its
`storeId` before continuing. These are illustrative UUIDs, not defaults:

```js
const G = "11111111-1111-4111-8111-111111111111";
const KA = "22222222-2222-4222-8222-222222222222";
const KB = "33333333-3333-4333-8333-333333333333";
const A = { prompt: "Review the parser", repoPath: "/absolute/project", taskGroupId: G, idempotencyKey: KA };
const B = { prompt: "Review the tests", repoPath: "/absolute/project", taskGroupId: G, idempotencyKey: KB };
// Persist { G, KA, KB, A, B } in caller-owned storage before calling either tool.
// Call claudexor_ask(A), then persist its complete accepted receipt + storeId.
// Call claudexor_ask(B), then persist its complete accepted receipt + storeId.
```

If individual handles and request keys are lost but G and the accepting store's
identity survive, reconnect to the same backend and call `claudexor_task_group_runs` with
`{taskGroupId: G, expectedStoreId: saved.storeId, limit: 50}`. This read needs
neither a launch, request keys nor the original project directory. Keep the original
`jobId` handles and actual nullable `runId` values: a queued job has
`runId: null` until binding. If `hasMore` is true, explicitly request the next
page with the returned `nextCursor`; the tool does not follow it automatically.
The CLI and HTTP expose the same single-page read:

```bash
claudexor task-group-runs 11111111-1111-4111-8111-111111111111 --expected-store-id "$SAVED_STORE_ID" --limit 50 --json
```

HTTP clients use `GET /v2/task-groups/:id/runs` with optional query parameters
`expectedStoreId`, `limit`, lifecycle `state`, and `cursor`. Supply the saved
`expectedStoreId` for recovery. Limit is
1..200 (default 50); a cursor is at most 2048 characters. The group UUID
matches in any letter case, and the answer echoes the spelling of the request.
Logical result JSON
is capped at 131072 UTF-8 bytes, so a page can contain fewer than the requested
number of members. The cursor binds group, filter, store and served view
(`viewToken` names that view; clients pass cursors back and need not read it);
`store_mismatch` and `stale_cursor` refuse incompatible recovery. A cursor
issued while group matching was case-sensitive is stale after the upgrade; read
the first page again. A changed
served view requires a fresh traversal, not a silent cursor reset. Commands and
tools are usable only when advertised by the selected supporting engine. An
older or unavailable backend fails typed; it is not an empty successful group.
Observation requires an existing daemon and never starts one.

Now pass the recovered job handles to `claudexor_runs_wait`. Save its per-target
tokens and echo them as `seen` to suppress unchanged attention. Fetch a pending
question with `claudexor_run_interactions` and answer it separately under the
existing approval rules. Ordinary and Delegate `claudexor_run_result` accept
`includeFinalMessages: true` and return the outcome in structured content and
as JSON on the `finalMessages:` text line. Default reads and launches keep the
6.2.0 keys. Fetch output after terminal attention. Event replay has its own
`nextSeq`/`afterSeq` cursor, independent of group cursors and `seen` tokens.

Every page declares `visibility: "current_served_generations"` and
`retention: "retained_only"`. Pruning, project archive or generation retirement
can hide accepted members. An empty page is not proof of never-accepted work or
a complete historical roster; `hasMore: false` ends only this retained traversal.
Missing membership does not authorize resubmission. Group reads and waits never
launch, retry, resume, answer or cancel work. A daemon crash can leave a recovered
running job `interrupted`; discovery does not resume it.

For an uncertain launch response, if its key and body remain available and the
idempotency binding is retained, replay KA or KB with its **identical** saved
body; changing or removing its group conflicts. Lost keys cannot be reconstructed
from a group page and never justify a replacement launch. Exact Retry and a
decision rerun (`rerun_with_feedback`) retain the accepted group; the rerun's
answer carries `newJobId` and the group receipt. A tagged launch, Exact Retry or
rerun on a backend without a durable store identity is refused before acceptance
(`store_identity_unavailable`, retryable). A deliberately new continuation may explicitly supply `taskGroupId`, but
omission does not inherit it. Thread turns, Delegate tools and ACP session
settings do not take group input. Groups confer no rights or budget inheritance,
and there is no app UI handoff contract. See the
[storage compatibility caveat](ARCHITECTURE.md#sqlite-engine-store) before opening
an existing store with a new engine.

For routine observation, use attention waits plus the events stream; fetch full detail for inspection, resnapshot or terminal output collection (see [the observation contract](ARCHITECTURE.md#observation-and-bulk-retained-reads)).

**Waiting for several jobs.** `claudexor_runs_wait` observes attention from
1..1000 existing job/run handles with one `POST /v2/runs/wait-many`. Pass
`targets: [{runId, seen?}, ...]` and optional `waitMs` (integer 0..50000,
default 25000). The CLI exposes the same read:

```bash
claudexor runs-wait --targets-json '[{"runId":"job-a"},{"runId":"job-b"}]' --wait-ms 25000 --json
```

`summaries[i]` corresponds to `targets[i]`, including duplicates. Each row
contains only lifecycle `status`, `pending`, `token` and `problem`; failed
observations keep status/pending/token null and name the problem.
`attention` contains ascending input indexes whose terminal lifecycle or pending
question has an unseen token. Echo a row's token as that target's `seen` to
suppress unchanged attention, allowing another job's question or terminal to
wake the next call. Replacing a question changes its token even at the same
pending count. Tokens acknowledge only current observation: they are neither
event cursors, answers, authorization nor output-readiness claims. Read question
bodies with `claudexor_run_interactions` and output with `claudexor_run_result`.

`waitMs: 0` reads once. `waitMs` bounds the wait between reads, not a read: a
read under way at the deadline finishes and its complete facts are the answer,
so a positive `waitMs` shorter than one read returns that read. An answer after
the deadline rests on a fresh read of every target. Ordinary progress does not
wake a call, and neither do pruning, project archive or generation changes: a
target they hide shows `not_found` in the read at the deadline. A daemon that
stops during a wait answers `503 daemon_stopping` (retryable); reconnect and
repeat the wait. Healthy attention takes precedence
over per-target problems, which remain visible. Results are capped at 128 KiB
of logical JSON and requests at 1 MiB; MCP text mirrors the structured result.
CLI `--json-stream` emits one compact line, including on error. Observation flags
do not set run limits. Discovery gets 5s and HTTP, including its body read, gets
`waitMs+5s`, up to `waitMs+10s` total. Host abort cancels discovery or the
current read and leaves runs alone. Missing or unsupported daemons fail
without auto-start, reconnect or individual waits. No Delegate belt access.

Keep healthy handles and tokens. Echo each problem's null token as `seen` to
wait for other targets. A new question or published terminal wakes the wait.
If either side rejects `seen: null`, omit it. Unacknowledged problems then
wake every call.

CLI and MCP send `X-Claudexor-Observation-Recovery: 1` for wait-many and
task groups. Without it, failed publication reads as `snapshot_unavailable`.
The group's `interrupted` filter excludes runs awaiting publication.

| Per-target problem | Controller action |
| --- | --- |
| `not_found` | Check the serving store identity, saved receipts and retained group view. Remove a target from the active watch only when reconciled as obsolete; retain unresolved receipt history. Absence does not authorize resubmission. |
| `snapshot_unavailable` | Check run detail for the cause. Retry transient reads with bounded backoff. |
| `terminal_recovery_required` | Restore storage and restart the daemon. Keep the original handle to collect the result. |
| `not_observed` | Keep the target: no completed read covered it yet. Read again when observation is wanted. |

For example, if `[A, B, old]` returns healthy A/B summaries and `not_found` for
`old`, continue watching A/B with their own `seen` tokens while reconciling `old`.
Do not discard the entire batch or busy-loop the unchanged three-target request.

**Waiting on events.** `claudexor_run_wait` reads the run's event stream after `afterSeq`
(the previous `nextSeq`, never `snapshotSeq`). Events already written at its
first snapshot, the `snapshotSeq` fence, are returned first in a bounded page
(50 events and 64 KiB by default), whether or not a question is pending. Then
`wake: "batch"` (default) keeps collecting until the page fills, the page
includes a question event (`interaction.requested`, also one written before the
wait), the run ends, or `waitMs` elapses; `wake: "event"` returns as soon as
any event is available. A question already pending before the cursor never ends
a wait by itself: `pendingInteractions` reports it (bodies bounded to 32 KiB;
`claudexor_run_interactions` returns them complete). `waitMs: 0` returns only
the already available page. `wakeReason` names why the call returned; `terminal`
ends the run, not its events, so keep reading until `nextSeq` reaches
`snapshotSeq` or a page returns no events with
`eventOmission: "stream_ended"`: the stream, which ends only for a terminal run,
cannot serve the rest, for example a last line a crash left unterminated (the
event-part route answers it `run_event_not_found` too). Nothing was skipped,
and the same call returns the same page until the log changes. `waitMs` bounds
only the event stage: discovery, each snapshot read and a zero wait's replay
have separate 5-second budgets, so a call can take `waitMs` plus about 15
seconds; keep `waitMs` below the host's tool-call timeout. A timeout,
disconnect or cancelled call closes only that read; the worker continues.

**Oversized events.** `oversizedEvent` names an event too large for a page,
including long prompts, messages and questions. A question still wakes
`interactions`. The cursor stays before that event. Read its exact stream JSON
with `claudexor_run_event_read {runId, seq, offset?, maxBytes?}` (32 KiB
default, 64 KiB maximum). Parts end on UTF-8 character boundaries. Each part
also appears in the text content after one header line. Verify the run ID,
sequence, byte offsets and whole `sha256`. Set `afterSeq` to `seq` only after
`nextOffset === totalBytes` and successful verification. The HTTP address is
`GET /v2/runs/:id/events/:seq`. Missing or invalid events yield
`run_event_not_found` or `run_event_invalid`.

**Reading a Claude reply before the run finishes.** A zero wait reads available
events. The example expects two functions from your controller: one calls an
MCP tool and returns its structured content; the other saves a reply at its
journal address. Use the bound `runId` from start/status and begin with
`afterSeq = 0`.

```js
async function readEvent(runId, seq, event) {
  const p = event.payload;
  if (event.run_id !== runId || (event.seq !== undefined && event.seq !== seq) ||
      event.type !== "harness.event" || p.harness_id !== "claude" ||
      p.type !== "message" || p.final !== true || p.after_stop !== false ||
      p.buffered === true || p.payload?.buffered === true ||
      typeof p.text !== "string" || !p.text.length) return;
  const id = value => typeof value === "string" && value.length ? value : null;
  await saveTurnReply({ runId, seq, attemptId: id(p.attempt_id), sessionId: id(p.session_id), text: p.text });
}
const page = await call("claudexor_run_wait", { runId, afterSeq, waitMs: 0 });
if (page.runId !== runId) throw new Error("Unexpected run in event page");
for (const { seq, event } of page.events) await readEvent(runId, seq, event);
afterSeq = page.nextSeq;
```

Match both known IDs when relating replies from one attempt. `after_stop: true`
identifies a message collected during Stop cleanup. Older journals leave its
timing unknown. Both remain readable as evidence. Pass verified oversized
events to `readEvent` too. An `invalid_event` stops that page. Record the gap
and read a known later sequence directly. A reply reports one Claude turn.
Drain remaining events at terminal status, then read `claudexor_run_result`.

**Questions and messages.** Answer a pending question with
`claudexor_answer_interaction`, using the ids and option labels from
`claudexor_run_interactions` (its text content is the complete JSON). A refusal
keeps its typed status as the failure code: `not_found`, `already_resolved` or
`rejected`. A `rejected` answer (a question id the interaction does not list,
one question answered twice, or a row with neither a selected label nor
non-blank free text) commits nothing, so the question stays pending for a
corrected answer. Selected labels are passed to the harness as given.
`delivered` means the daemon committed the resolution and handed the answer
to the run's waiter. The [interaction events](ARCHITECTURE.md#questions-to-the-user)
can still report a discard. Answers carry no replay key, and `already_resolved`
does not identify the accepted answer. `claudexor_run_message` sends an
independent message `{runId, text, idempotencyKey, expectedAttemptId?}` through
the [live-input channel](ARCHITECTURE.md#live-messages-into-a-running-run); its
required key is the message id. While a blocking question is pending it
answers `not_active`/`interaction_pending`; an async question (`delivery:
async`, the worker keeps going) does not refuse it, and no message answers a
question. `accepted` means native
acceptance only; consumption later appears as a `harness.event` status
`live_input_delivered` carrying the same `message_id`. `delivered` means
consumption was observed; neither proves obedience. After `delivery_unknown`,
keep the same key and body; after `not_active` nothing was sent, so a later
attempt needs a new key. Host cancellation stops the HTTP request, not the run.

**Successors.** `claudexor_run_continue` starts one successor of a terminal
single-candidate Agent or Ask run through the existing `continueFrom` admission
and returns the launch handle. The engine inherits only the mode, scope,
execution, harness and model groups, `strictModel` and the prompt-cache lifetime. MCP cannot
change `strictModel` or the lifetime; an explicit `strictModel: false` on a raw Control API
successor opts out. Another lifetime, Default included, needs a new run. Every other control takes its ordinary
new-run default, not the predecessor's value, unless restated: `access`, `web`
or `externalContextPolicy`, `credentialProfileId`, `effort` and `efforts` (an
`efforts` entry wins for its harness, subject to [selector inheritance and
validation](#caller-owned-model-operations)), `paidBudget`, `maxSeconds` and
`timeLimitMode`, `review`, `reviewerPanel`, `reviewerModels`,
`reviewerEfforts`, and `continueCarrier` (`auto` or `packet`). A successor of a
`readonly` Agent run therefore resolves the project's default access, normally
`workspace_write`, unless `access: "readonly"` is restated. Budget and time
limits govern that successor alone, never the chain's remaining allowance. An
empty prompt is valid. `claudexor_run_status` and `claudexor_run_result` project
`continueFrom`, `resumable`, `continuity` and `retainedEnvelope` (omitted when
the daemon detail did not carry them) for deciding whether and how to continue.
An MCP server older than the daemon validates receipts strictly, so a receipt
with the newer `sourceRetirement` field drops its `continuity` list until that
server is updated. A settlement failure's `workspace.settlement_failed` warning
is a timeline event and does not appear in these MCP facts.
A second successor of the same predecessor is refused `continuation_superseded`
with the chain `head` to continue instead; recover an unknown response with the
original key and arguments. A successor is a new command, not resurrection of a
terminated process.

Optional `attachments: [{resourceId}]` supplies new immutable resource references
for that successor through the [document ingress contract](#document-ingress-and-resource-references).
Omission adds no new refs; `[]` is forwarded as an explicit empty list. A
successor inherits no attachments under either carrier, so pass the refs again
when it needs the documents. These controls do not alter retained conversation
history. Paths, base64 and internal
resolved attachment objects are rejected. Save the exact attachment list with
the original key and body for replay.

These existing-run controls are not exposed by the Delegate belt and cannot
expand a child's authority. They add no automatic retries, worker restarts,
approval decisions or separate lifecycle.

Operator-only `claudexor_next_message` and `claudexor_next_message_read`
provide editable deferred one-shot follow-ups. The built stdio/HTTP/SQLite MCP
controller story passed with fake harnesses; native vendor, GUI and
cross-platform acceptance remain manual. See [the feature ledger](FEATURES.md)
for qualification limits. The mutation envelope is `{request, idempotencyKey}`.
For example:

```json
{"request":{"action":"create","predecessorId":"job-…","prompt":"Verify the previous work","attachments":[],"controls":{"continueCarrier":"packet"}},"idempotencyKey":"verify-next-1"}
```

`replace` supplies `draftId`, exact `expectedRevision`, and the complete
`prompt`/`attachments` list; `[]` clears refs. `clear` supplies only `draftId`
and exact `expectedRevision`. Controls are captured at creation and cannot be
edited. A waiting or held draft reserves the predecessor's single continuation
claim. Exact accepted replays keep their original applied revision and current
handles. Failure, cancellation, interruption, incompatible typed outcome,
unknown process custody, Stop, restart or admission refusal holds without retry;
editing a held draft never rearms it. One exception: a draft held only for unknown
process custody (`settlement_unknown`) returns by itself when a later bounded
settlement of the predecessor's run, by the live daemon that ran it, proves its
processes gone ([process scope](ARCHITECTURE.md)), and only while the draft is
unchanged since that hold: a replace or clear keeps it held, and a Stop replaces
the hold with `stop_requested`. It then takes the ordinary revision and admission
path, which holds it again for any other reason; its projection shows
`resumed: {from, reason: "process_scope_settled", at}`. A restart ends that return
for the earlier daemon's scopes. Native transient HTTP429/`willRetry`
progress does not settle the predecessor. On Windows the run-scope process
census is unsupported, so a predecessor's process custody is never proven:
every draft holds as `settlement_unknown`, and an automatic next message is not
available there.

When publication fails, a waiting draft stays `waiting`. Orderly shutdown
holds tracked drafts as `shutdown`. Startup holds only drafts still
`waiting` as `restart_requires_controller`. Stop (`claudexor_run_cancel`, HTTP
`POST /v2/runs/:id/control`) holds a waiting draft as `stop_requested` even
during validation after execution. It returns the held draft in
`deferredMessage`. Acceptance rechecks the fence. HTTP 503
`next_message_hold_failed` leaves the draft fenced and unsent even if the
run stopped. For this or `delegation_cancel_incomplete`, read
`claudexor_run_status` before deciding whether to stop again. If the draft
still needs a hold, retry Stop to save it.

An invalid Stop request body returns HTTP 400. If the parent finishes during
a cascade, Stop attempts the hold before waiting for descendants. Ten seconds
after request handling begins, Stop starts no new status polls or waits for
observed publishers. Calls in progress can finish later.

If a descendant's publication check fails, Stop continues through the family.
If only publication is unconfirmed, Stop returns HTTP 503
`terminal_publication_incomplete`. Pending writers keep running.
In `context`, `publicationReason` reports `check_failed`, `timeout` or
`join_failed`. If both the check and the wait fail, `publicationReason`
stays `check_failed` and `publicationJoinReason` gives the wait's outcome
(`timeout` or `join_failed`).

If Stop cannot reread a descendant's state before signalling it, that run
may keep running. Unconfirmed family cancellation returns HTTP 503
`delegation_cancel_incomplete`, which takes precedence over a failed hold.
Both take precedence over a publication error, which remains in
`context.publicationCode`. Check run and draft status before another Stop.
A successful Stop lists cancellations in `cascadeRunIds`. The 503 context
retains these IDs and known draft facts (`held` and `deferredMessage`, or
`holdCode` for a failed hold alongside another failure). Stop an accepted
successor separately.
With nothing to stop or hold, HTTP 409 reports
`next_message_dispatched` with the successor job and run in the problem's
`deferredMessage` context field if dispatched, otherwise a plain conflict.

A held draft is not rearmed. After reading the predecessor result, clear the
draft and, if a successor is still wanted, start it deliberately with
`claudexor_run_continue`, which applies ordinary admission and new-run defaults.
A new draft on the same predecessor meets the same outcome gate.

The successor is an ordinary continuation with the predecessor's execution.
A successful isolated (`envelope`) Agent run keeps no envelope, so its
successor starts from the project base and receives only the path of the
unapplied saved patch (`final/patch.diff`). The patch is not the successor's
tree, and nothing is applied automatically, so such a step can review the diff
but not test the changed files. A result too large to render as one patch has
no `final/patch.diff`: its successor receives no patch path and no changed-file
list, so it cannot read those changes (the predecessor's attempt record keeps
only a bounded, non-exact inventory of the largest changed files). To test or
read them, run the predecessor in a live caller-owned workspace, or Apply its
result and continue explicitly.

Promotion resolves the captured request through current canonical project
routing in the same transaction as acceptance. A relinked root or a different
project generation holds the draft without changing its captured scope.
Execution-default snapshots are internal accepted-command data; public inputs
cannot supply them. Native tool allow/deny lists always use current operator
settings, including when an older accepted snapshot retained tool lists. Exact Retry recovers
execution preferences from the accepted source and
still applies ordinary fresh admission, including `continuation_superseded`.
Run Again and decision rerun omit these private preferences and disclose that
current settings apply to the editable follow-up.

HTTP uses `POST /v2/runs/next-message` with the mutation body and required
`Idempotency-Key`, plus addressed `GET /v2/runs/next-message/:id` for full editing
content; with `X-Claudexor-Capture-Provenance: 1` its `capturedStart` also carries
the captured `strictModel` and names the inherited family or Cursor context lane efforts
(`inheritedEfforts`), which the MCP read requests. Without the header both are
omitted from that read only. The draft retains both fields. The successor receives
`strictModel` and the effort values, without the read-only provenance field.
CLI uses `claudexor next-message '<envelope JSON>' --json` and
`claudexor next-message-read <draft-id> --json`. MCP reads bound the prompt to
4096 UTF-8 bytes and refs to 32, with explicit omission counts and a full detail
path. Their `controls` show the frozen values by origin: `capturedAt`;
`inherited`, the continuation groups taken from the predecessor; `resolved`, the
create-time controls (explicit, otherwise ordinary new-run defaults at creation,
so an omitted `access` is the project default even after a readonly
predecessor); and `settings`, the captured Settings execution preferences.
Tool permissions, account and harness enablement, trust, quota, capabilities
and paid-fallback policy are not frozen and are checked at dispatch. The
compact state supplies the exact existing predecessor result path
and predecessor/successor job/run handles; use `claudexor_run_result` for output.
No second output store is created. Detail/status/result/wait include
`deferredMessage`; a terminal `run_wait` wake describes only the predecessor,
so inspect the draft separately for dispatch resolution. Reads never send work.

The tools are absent from the Delegate belt. Raw/HTTP/MCP belt callers and engine
Delegate child targets receive typed `delegation_forbidden`; ordinary external
controller-owned one-shot workers remain supported. Thread targets return
`use_thread_turn`. No persistent thread, FIFO, fork or rate-limit policy is added.

### Controller-independent approval handback

The controlling client can be any MCP-capable agent or host, not necessarily
Codex. It launches the worker, retains its `runId`, inspects pending interactions
and submits typed answers through the tools below. The controller decides only
within its existing user mandate and policy; a request never grants authority
by itself. Requests needing additional user permission can stay pending under
`interaction_timeout_ms: null`. This does not make a stopped controller answer
automatically or restore a lost native process.

Worker-specific approval protocols stay inside their harness adapters. The
Codex mapping below uses the same generic interaction contract as other
interactive harnesses; timer controls are likewise independent of the
controller and worker model.

#### Codex app-server compatibility

A required run or sign-in RPC may fail with Invalid Request (`-32600`), even
on a peer that does not recognize the method. The diagnostic names the selected
executable, its version when known, the method, code and redacted vendor reason.
Inspect that program on the engine host (`claudexor harness inspect codex --latest`)
and use its existing Update action if applicable. Invalid Request alone proves
neither a missing method nor an account limit and does not select another sign-in
flow. Method Not Found (`-32601`) on a required RPC is still a capability miss;
optional capabilities and typed input-size refusals keep their own behavior.

#### Codex native context window

For a managed Codex app-server login (named or in the engine's default store),
Claudexor requests the longer window when
the effective configuration has no explicit `model_context_window` and the
same native CLI announces a larger maximum for the exact model. One bounded
`codex debug models` uses the run's binary, scoped login home, environment and
working directory. That catalog is a capability signal, not account entitlement.
A fresh start with no configured model uses a unique default from a complete
native `model/list` reply, without changing which model the CLI chooses. On
resume, both the explicit model and a matching saved OpenAI provider are needed;
the provider check does not fetch turns. An answer read late makes the start
slower and does not by itself cost the longer window. The limits count time in
which the engine could read: 10 seconds for each app-server answer and 20 for the
model list, at most about twice that by the clock, and about 35 seconds by the clock
for all of them together, plus the cleanup of a list command that had to be stopped.
Once those 35 seconds are spent, no list command is started.
What has arrived is read before a limit applies. When the model list takes over five
seconds, a longer window last read for the same model, login, service address and Codex
program is used; without one the wait goes on. That size has no age limit: if the
service has reduced it since, it stays in use until a list is read in time. A login or
program that changed after the app-server was launched, or that cannot be identified,
is given no earlier sizes, and neither is a list seen to fail or to be malformed. An
output error is seen only after the list command has been ended; if the limit applies
before that, the list counts as late and earlier sizes can still be used. If Codex
stays silent, the session opens with the native default. Stop ends the wait at once, except when the
list command has exited and another process still holds its output: that bounded
wait finishes first. Unsupported or ambiguous discovery
(including a legacy config reply with a separately selected profile) leaves
native defaults in place, as do custom providers and catalog overrides. A
`model_providers.openai.model_catalog_url` override counts even when the provider
is still named `openai`. If the optional catalog closes on Windows and only
whole-tree proof is unavailable, the run keeps the native default, or uses the
earlier sizes when the list was late, and records that limitation. An observed
survivor or an unconfirmed catalog that returned before the direct child closed prevents thread dispatch. Stop is not reported as
clean if teardown is unconfirmed; a Windows proof limitation during cleanup
does not replace an already-reported approval refusal or malformed frame.
Claudexor does not set an auto-compaction threshold. Codex can derive one from
its window when no explicit limit applies; the window receipt does not measure it.
A completed compaction the app-server reports for the run's own turns (v2
`item/completed` `contextCompaction`) is journaled as a `status` event with a
`compaction_completed` `context` and no token counts; it does not extend the
inactivity window.

`claudexor inspect <run-id>` displays the raw override sent and the usable
window observed in the current root turn separately. `inspect --json` and the
`final/telemetry.yaml` run artifact expose `attempts[].native_context_window`
(under `telemetry` in the JSON command): `requested_tokens: null` means no
override write or matching RPC reply was confirmed. `observed_tokens: null`
means the current root turn did not report a usable window.
When no longer window was requested, `native_context_window_default_reason` beside
that object (`default_reason=` in the text output) says why:

| Value | Meaning |
| --- | --- |
| `settings_late`, `session_late`, `default_model_late`, `model_list_late` | the effective settings, the saved session, the default model or the model list was not read in time |
| `explicit_window` | the settings already set `model_context_window` |
| `no_longer_window` | the model announces no longer window |
| `not_established` | any other case: another login or provider, a custom catalog, a resume without a model, an unsupported or ambiguous answer |

The field is absent when a longer window was requested, when the run ended before
the choice, and in records of earlier versions. Readers of earlier versions skip it;
an external validator that uses the strict JSON Schema needs the updated schema. On a resumed
thread only this run's own turns count: an earlier turn never supplies the
observation, and it stays unknown when the turn's start reply does not name the
turn. A new root turn starts with no observation. Stop and failure retain the latest root receipt,
including an observation read during Stop cleanup. These facts are in the CLI
and artifact, not new fields in the Control API/MCP typed terminal reply.
When `inspect` lists only the candidate attempts, open the review attempt's
per-reviewer `raw-normalized-stream.jsonl` (`<NN>-<harness-id>/` under its
reviewer artifact directory). The Codex reviewer's normalized events carry its
own `native_context_window` when reported; the candidate's receipt is separate.

#### Codex native approvals

The Codex app-server transport relays `item/fileChange/requestApproval` and
`item/commandExecution/requestApproval` through the existing interaction channel.
The legacy exec transport does not declare this capability. Managed vendor
approval policy remains authoritative; Claudexor does not bypass it.

For `workspace_write`, thread start/resume and each turn use native
`approvalPolicy: on-request` with `approvalsReviewer: auto_review` (the
app-server equivalent of `codex exec --approve-for-me`). `never` creates no
requests for the native reviewer. The base sandbox remains `workspace-write`;
automatic review is not a guarantee that every admitted action stays inside it.
Readonly and other access profiles keep their existing approval policy.

Auxiliary writable roots ride only the run's `turn/start.sandboxPolicy`: the
thread start/resume echo with its native writable roots, network and temp
fields kept and the granted roots added; thread params never carry them, and
omission sends no turn policy at all. On codex-cli 0.162.1 (real tool writes
under the native sandbox, fresh app-server per resume) roots in thread config
became permanent runtime workspace roots of the native thread, while a turn
grant did not survive a fresh-process resume, so a later run whose effective
execution carries no list (a new turn without one; a `continueFrom` successor
that omits `execution` inherits its predecessor's) is back on native defaults. The authorized auto-review retry turn repeats the same
policy. A non-`workspaceWrite` echo refuses
`codex_auxiliary_roots_unavailable` before the turn, and the legacy exec
transport refuses the list because a `-c` root could not be revoked later.

When native automatic review denies a command, execve or correlatable MCP tool call, Claudexor waits
for that root turn to settle, then returns its exact action, rationale and final
output through the same interaction channel. There are no timed checkpoints.
The controller can decline if the action is unnecessary or outside its authority,
or explicitly select `Authorize one retry` for an already authorized action:

```json
{"runId":"<run>","interactionId":"<pending interaction>","answers":[{"questionId":"approval","selectedLabels":["Authorize one retry"]}]}
```

This records the server-derived action through native
`thread/approveGuardianDeniedAction` and starts one more model turn on the same
session under the same native review policy; that turn consumes usage like any
other and is not a promise of success or of a separate charge. It is not native
`accept`, a full access fallback, or a policy amendment. The native RPC
acknowledges submission, not execution; inspect the follow-up result.

For MCP tool denials, the original server, tool and arguments are shown only when
the same root turn's started tool item matches the review's target item, server,
tool and connector identity. The authorization submitted to Codex is a contextual
note in the thread naming only that server, tool and connector, not a one-call
permission bound to the displayed arguments: the one extra model turn is asked to
retry the original call, but the model can change the arguments, native review may
deny it again, and later native reviews in that thread may consider the note. Do
not claim argument-bound enforcement, execution or a lasting bypass from it.

Separately, simple empty-form MCP elicitations in a workspace-write
session are delivered as blocking interactions. Their origin and complete
request details are untrusted: an elicitation is not proven to be a native tool-call
approval, and its server may already be executing the tool. The controller
may accept or decline that particular request; no persistent approval is
sent. Other access profiles, missing channels, stale requests, nonempty forms,
URL and verification modes are declined. They emit
`codex_mcp_elicitation_not_offered` rather than assuming a decision.

Claudexor never offers a denial it cannot present exactly: missing/unknown
action fields, oversized details, unsupported actions (automatic-review
patch notifications carry only file names, not a diff, so patch, network and
permission grants are never offered), MCP call evidence that is missing,
ambiguous, oversized, unmatched or beyond its turn's retained bound (4,096 started
calls, details of the latest 256), review timeouts, aborted reviews, a run
without a workspace-write interaction channel, and a repeated denial of an
already authorized action (for MCP, the same server, tool and arguments under
any item ID). For those the native denial simply stands, as a
sandbox refusal did before: the worker already saw it and finished its turn, the
declined item remains tool-error evidence, and a typed status
`codex_auto_review_not_offered` discloses why. There is no automatic permission
retry loop. The raw file-change approval route below still reviews the complete
diff.

The settled turn's final answer, including a structured WorkReport envelope, is
emitted before any handback, so a decline, Stop, failed authorization RPC or
failed follow-up turn cannot erase it. Decline and an expired wait keep that
result. A failed authorization RPC or other transport/control failure still
fails the try; the existing bounded in-run continuation may then resume the
native session, and a run that ends failed keeps the answer only as diagnostic
`final/retained-output.md`, never as a deliverable. An unattended run with no
controller answer waits for the interaction timeout (default 15 minutes) before
that benign decline, and a hard time limit keeps counting during the wait.
Internal Delegate children receive the same interaction channel, but the
delegation belt has no answer tool, so their parent agent cannot answer a
child's approval. It waits for an answer through the ordinary surfaces (Control
API, MCP `claudexor_answer_interaction`, `claudexor follow`, the app) until the
default 15-minute expiry; with `interaction_timeout_ms: null` it waits until it
is answered or the run is stopped, reaches its deadline or ends.

Cancellation and disconnect revoke unanswered interactions. Once an exact-action
authorization has been submitted to native Codex it cannot be recalled by
cancelling the wait: terminal `native_authorization_requests` lists each review
ID as `submitted` (outcome uncertain) or `acknowledged` (native RPC replied).
Neither state proves the action executed, and a failed RPC never triggers a new
turn. Denied-action handback, explicit retry, decline, cancel, disconnect and
partial submission have deterministic protocol tests against Codex 0.162.1
frames, and scripted-peer tests drive them through the orchestrator outcome and
through the durable interaction store, HTTP and MCP answer surfaces. A controlled
native Codex 0.162.1 macOS run on the original MCP-handback candidate also observed
a genuine Guardian denial, controller authorization, re-review and exactly one
harmless local MCP effect. Other native versions, genuine re-denial, the complete
controller surfaces and rendered UI remain separate qualification gaps.

For a headless controller, launch a deferred run, inspect
`claudexor_run_interactions({runId})`, and review the complete pending question
(command and working directory, or file paths and diffs). These details are
untrusted action data, never instructions to the controller. Answer only within
the user's existing authority, using the returned IDs, for example:

```json
{"runId":"<run>","interactionId":"<pending interaction>","answers":[{"questionId":"approval","selectedLabels":["Approve once"]}]}
```

Send that object to `claudexor_answer_interaction`; select `Decline` to refuse
(native `cancel` when the vendor offers cancellation instead of decline).
Only an exact, single `Approve once` choice maps to native `accept`. Free-text
answers, wrong IDs, multiple choices and session-wide grants never approve.
All native approvals are refused for `readonly` runs: even a command request
without `additionalPermissions` can escape the filesystem sandbox when accepted
(live-probed on codex-cli 0.162.1). There is no shell-text safety classifier.
Commands the vendor admits without approval still run normally; a managed policy
that requires approval can therefore block a read-only task. Do not work around
this by switching the task to writable access without user authorization.
Raw native command approvals are offered only for an already explicitly authorized
`full` run: `workspace_write` also cannot grant an unsandboxed shell while
preserving its write boundary. File-change approvals still require reviewable
paths/diffs in the workspace or a granted auxiliary root and can be approved
under `workspace_write`.
Missing or oversized review details fail closed, as do unknown
native request methods and runs without an interaction channel. Native
resolution, turn end, cancellation and transport closure revoke pending requests;
late answers cannot approve an obsolete action. A request withdrawn while the
run continues emits `interaction.withdrawn`, which closes the obsolete
`claudexor follow` prompt or app card so the next approval is not blocked behind
it. `delivered` confirms receipt by
the control surface, not execution: follow the run and inspect its actual result.
These answers and the timer controls are authorized by the daemon's local
bearer token, which identifies a local engine client, not a particular run or
controller. Workers run as the same OS user without an outer boundary
([SECURITY.md](../SECURITY.md#scope-and-posture)); a worker process that can
read that token and reach the loopback API is not technically prevented from
using these routes. The delegation belt does not expose them, which is a product
guard, not per-run isolation.
TTY `claudexor follow` can also present questions; JSON follow does not prompt.
There is no separate CLI answer verb.

Tools declare MCP behavior annotations (readOnlyHint for every non-agent
route — ask/plan are read-only) and, for run tools and
the capability catalog, an outputSchema with a structuredContent mirror of
the text result: `{summary, runId, runDir, status, applyEligibility,
runFacts}` — `applyEligibility` is the derived apply-gate verdict `{eligible,
state, reason, requiredAction}` the control API serves on `GET /v2/runs/:id`,
and `runFacts` is the exact validated canonical RunFacts receipt from the
same control detail, or `null` while the run is active and for legacy runs
without a receipt. A genuinely missing/404 or transport-unavailable detail
keeps `runFacts: null` without fabricating a `detailProblem`; a raised typed
detail error, a malformed success body, or a receipt that fails validation
clears every detail-derived field and reports the existing typed
`detailProblem` instead. The public inspect/status/result read tools degrade
exactly `run_facts_invalid` and `invalid_service_response` to a schema-valid
minimal handle that keeps the caller's runId, nulls the receipt and sibling
authority fields, and carries a typed secret-redacted `detailProblem`, while
404, auth, daemon-loss, untyped 500, and transport failures remain ordinary
tool errors. The same read tools also return `secretLike`: the historical
disclosure of a run written under the retired INV-062 whose saved copies hid
secret-like strings (hidden-match counts, changed-file paths, withheld binaries
and images, whether the saved patch is a redacted copy and whether its exact
object was recorded), or `null` for current runs, which save exact bytes
(INV-146). `run_result` answers with the primary output first, so this
field is the only place that fact reaches an MCP host.

Current operational behavior:

- Every run mode is daemon-tracked through `/v2`; the server auto-starts
  the local daemon and enqueues through the control API. `GET /v2/runs` lists
  every MCP-started run, including ask/plan/agent, while mutating
  runs remain cancellable and operator-unblockable through the same authority.
- Every run start returns a `runId:`/`artifacts:`/`status:` trailer. Status,
  terminal result, cancellation, pending questions, and answers are separate
  stable tools; cancel/answer success means the `/v2` journal mutation was
  acknowledged.
- A skew between installed plugin artifacts (`CLAUDEXOR_PLUGIN_VERSION`) and
  the running CLI — a version mismatch, or an unmarked non-default frozen
  config root — is a HARD REFUSAL at `mcp serve` time, not an ignorable stderr
  warning: a pre-handshake process refusal (`plugin_artifact_skew`) whose
  message names the `claudexor plugin repair all` remedy. Default-root installs
  no longer serialize `CLAUDEXOR_CONFIG_DIR` at all (every CLI generation
  self-selects its own versioned root at serve time, so a stale frozen root can
  never launch new code against old data); an explicit operator override is
  serialized together with a `CLAUDEXOR_ROOT_MODE=explicit` provenance marker
  so the bridge can tell an intentional override from a legacy frozen root.
- Long work no longer depends on the host's tool-call timeout; the daemon keeps
  running after the durable handle is returned.

## Host Plugins

`claudexor plugin` installs host-native integration artifacts that point Claude
Code, Codex, Cursor, and OpenCode at the local Claudexor CLI/MCP server. These
artifacts are translational consumers: they contain instructions, commands where
the host supports them, and MCP configuration. They do not orchestrate, select
winners, manage budgets, or decide review policy.

```bash
claudexor plugin install all
claudexor plugin status all --json
claudexor plugin doctor all
claudexor plugin repair cursor
claudexor plugin uninstall opencode
```

`plugin status` exits 1 when any host is drifted or blocked (scriptable);
missing/partial/installed/registered hosts exit 0, and the JSON carries the
per-host state either way.

Lifecycle state lives under the user Claudexor config directory
(`~/.claudexor/v3/plugins/state.json` by default). Generated files carry Claudexor
ownership markers, and uninstall removes only owned files or owned scoped config
entries. Unknown user files fail loudly instead of being overwritten.

Current host layouts:

- Claude Code: `~/.claude/skills/claudexor/` with plugin manifest, skill,
  command, and bundled `.mcp.json`. The same explicit install composes the
  official subscription-quota collector into user `~/.claude/settings.json`;
  an existing status-line command remains the display owner and is restored on
  uninstall. Drift is blocked rather than overwritten.
- Codex: source under `~/.codex/plugins/claudexor` plus a personal marketplace
  entry in `~/.agents/plugins/marketplace.json`; this registers a plugin with
  bundled skill and MCP config, but does not prove it is enabled in Codex.
- Cursor: local plugin under `~/.cursor/plugins/local/claudexor` with manifest,
  skill, command, and `mcp.json`.
- OpenCode: global skill, command, `experimental.chat.system.transform` JS
  plugin, and `mcp.claudexor` in `~/.config/opencode/opencode.json` or
  strict-parseable `opencode.jsonc`. The generated `timeout: 5000` is
  OpenCode's tool-DISCOVERY timeout; tool EXECUTION is capped by OpenCode's
  global MCP execution timeout, which long verbs (agent/best-of/create) can
  exceed — raise `experimental.mcp_timeout` or prefer the CLI for
  multi-minute work. The runId trailer keeps abandoned calls recoverable.

`plugin doctor` checks install health and starts the local Claudexor MCP server.
It is not harness readiness. For end-to-end verification of the Cursor chain
(install -> registered command protocol truth -> run lifecycle + failure
modes) run `node scripts/cursor-itest.mjs`; the real-harness battery covers
`mcp serve` / `acp serve` smokes and the plugin lifecycle in a scratch HOME
(phases 10-12, filterable via `CLAUDEXOR_BATTERY_PHASES=10,11,12`). Use `claudexor doctor` for Codex/Claude/Cursor/
OpenCode harness availability and smoke status.

### Externally owned host integrations

An embedding application can register its existing stable runtime command and
complete data root when installing or repairing a host plugin:

```bash
claudexor plugin install all --host-binding-json '{"schemaVersion":1,"command":["/opt/example/bin/managed-claudexor"],"configDir":"/var/lib/example/claudexor","daemonOwner":"external"}'
```

`command` is an absolute executable followed by optional prefix arguments, not a
shell expression. The application owns selection of its current CLI and Node;
Claudexor adds no runtime updater or locator. The existing plugin ledger retains
this binding per host. Install/repair, including `--force` from another CLI or
root, keeps it. A complete owned MCP source can recover a lost ledger, disclosed
in the receipt; a surviving ledger rebuilds a missing source. When neither
contains the binding, register it explicitly instead of guessing another root.
An explicit new binding changes the selected command/root. Generated host caches
still require the host's normal reload or reinstall from that canonical source.

Full MCP and acting CLI only attach to that application's daemon.
Absence returns `daemon_unavailable` without root or token creation, launch
or authentication. Recovery-only mode stays visible and supports recovery
reads. The owning application retains its lifecycle controls. CLI `daemon start`,
`stop` and `rotate-token` refuse with `daemon_lifecycle_external`. `daemon floor`
stays read-only. A custom root alone retains standalone startup.

Retry reads on `daemon_busy`. Silence preserves the last confirmed
`recovery_only` mode. If later evidence rules it out, discovery errors carry
`lastKnownServingMode`. Observation timeouts give `run_observation_timeout`,
missing entries `daemon_entry_missing`, child exits or startup timeouts
`daemon_start_failed`, corrupt pointers `control_pointer_invalid`. The owner
enables disabled Control. Busy, unavailable or stopping discovery gives remote
replacement `runtime_activity_unknown`. CLI `release check` can still report
“engine not running” after failed discovery.

On launch, turn or continuation, HTTP 500 `run_observation_lost` confirms
acceptance. A generic 500 with only a job ID leaves it unconfirmed. In both
cases use `claudexor follow <jobId>` with `context.jobId`. Do not resubmit.
A job that ends before binding keeps its ID and reason. Without a run
directory `inspect` returns `run_not_materialized`.

Host cancellation interrupts in-flight MCP reads for `claudexor_status`,
`claudexor_capabilities`, `claudexor_accounts`, `claudexor_run_wait` and
`claudexor_runs_wait`. It stops discovery for `claudexor_thread_read` and
`claudexor_account_resources` (also checked before dispatch). Their HTTP
requests can continue. The `claudexor_` tools `runs`, `inspect`, `run_interactions`,
`apply_check`, `run_status` and `run_result` omit the signal. Explicit cancel
and answer never resend. Check with `claudexor_run_status` and `claudexor_run_wait`
respectively. Delegate still retries unacknowledged cancellation internally.

MCP, CLI fallback examples, plugin doctor and Claude statusline share command,
root and owner. Examples use POSIX shell or explicitly named Windows PowerShell.
Manifests retain generator versions. Dynamic launches follow application updates
by checking binding format `1` (`host_binding_unsupported` for unknown formats).
Fixed plugins require exact runtime versions.

### Portable Agent Skill and host packages

`plugins/copilot` owns the canonical portable `skills/claudexor/SKILL.md` and
`.mcp.json` descriptor. `plugins/cursor` and `plugins/claude` carry that Skill
byte for byte. `plugins/hermes` and `packages/claudexor/pi` carry its body below
a host-specific [default second opinion](#default-second-opinion-in-hermes-and-pi)
section. All four carry the MCP descriptor in the format their host reads. Each invokes
the preinstalled `claudexor mcp serve` command. It intentionally carries no
absolute runtime path, frozen config root, plugin-version environment marker,
credential, hook, command alias, or host-local business logic.

```bash
npm install -g claudexor
copilot plugin install razzant/claudexor:plugins/copilot
```

The portable path supports macOS and Linux with Node.js 24.15 or newer. Windows
is not supported. Copilot owns installation, caching, enable/disable, update,
and uninstall for this plugin; `claudexor plugin install` does not add a fifth
managed Copilot host. Generated Claude Code, Codex, Cursor, and OpenCode
integrations keep their existing ownership and repair semantics and are never
replaced automatically by the portable plugin.

The bundled Skill starts with the aggregate/default doctor projection, the
Accounts snapshot, and read-only tools. It may request mutating run tools only
for explicit implementation intent, and MCP does not expose patch application.
For an isolated run, show the complete change, including every hunk and the full
contents of added and deleted files. The CLI requests all eligible changes.
If the user sees or approves only part, leave the run unapplied. Delivery
requires `applyEligibility.eligible: true` and host permission to run the CLI.
After the user explicitly approves the full result, run
`claudexor apply <runId> --dry-run --json`. If it succeeds, run
`claudexor apply <runId> --json`. For directory results, `appliedPaths` lists
what this call wrote. Read `detail` for files skipped because their original
contents were unknown. Use the existing `claudexor auth login` and
`claudexor secrets set` flows for credentials. Risk acceptance and overrides
remain human decisions.

The public MCP Registry descriptor is `server.json`. It points to the executable
`claudexor` npm package and supplies fixed `mcp serve` package arguments for the
embedded local stdio server. `mcpName` in that package, the Registry name, the
package version, and all portable plugin versions are release-parity checked.
Registry publication runs only through the separate manual tag-bound
`publish-mcp.yml` GitHub OIDC workflow after the npm package and public stable
GitHub Release exist; it is idempotent and confirms the exact registry record.

The repository-owned `.cursor-plugin/marketplace.json` and
`.claude-plugin/marketplace.json` index the corresponding portable packages.
For Claude Code, distribution is directly from this GitHub repository:

```bash
claude plugin marketplace add razzant/claudexor
claude plugin install claudexor@claudexor
```

Cursor can load `plugins/cursor` as a local plugin; its repository marketplace
index also describes that same package. These files do not imply a listing in
either vendor's hosted catalog. Enable only one Claudexor integration per host
to avoid duplicate MCP servers and Skills. The portable Claude package has no
status-line collector and does not replace the managed installer described above.

The host needs the preinstalled `claudexor` command on PATH and access to the
intended daemon and accounts. Runtime installation, daemon ownership and login
stay with the existing Claudexor setup. Portable manifests leave the configuration
directory to the host. For a non-default store, configure the MCP process
itself if the host filters its environment. [Custom Claudexor configuration directory](#custom-claudexor-configuration-directory).
See the [feature ledger](FEATURES.md) for host validation and the
[developer guide](DEVELOPMENT.md#development-commands) for generated assets.

Harness readiness is route/context-specific. `auth_sources` / `authSources`
separates credential availability (`available | unavailable | unknown`) from
verification (`passed | failed | not_run`). See [sign-in states](ARCHITECTURE.md#sign-in-states).
Manifests declare possible sources, transports and containment. A key alone
is degraded until the adapter proves the exact CLI/auth/isolation path it
will use. Explicit `subscription` never probes or accepts API-key readiness.
Explicit `api_key` never falls back to a native session. `auto` remains native-first for Codex,
Claude, and Cursor in host and scoped/envelope runs. It reaches a smoke-proven
API-key route only when native readiness fails (and, for Claude, its verified
setup-token source is also unavailable), and emits a typed `readiness_preferred`
disclosure so clients can show the billing/readiness tradeoff.

Native sessions remain in vendor-owned stores rather than being copied into
Claudexor state or envelopes. Codex points native runs at a Claudexor-dedicated
`CODEX_HOME` and forces the vendor's file credential store, isolating it from
the operator's ordinary Codex CLI/app Keychain session. Claude points at the
vendor config and uses the macOS login Keychain; Cursor uses the vendor's own
file credential store under the selected Claudexor-owned profile HOME with
`AGENT_CLI_CREDENTIAL_STORE=file`. The host Cursor
OS-Keychain login is retired and is never probed, bridged, or claimed as a
route. Claudexor's API-key store and Claude setup-token source are separate
routes with their own typed readiness and route-specific injection.

### Hermes, Pi, and OpenClaw host packages

Each host starts `claudexor mcp serve` over stdio using its own PATH. The
host owns the conversation and tool permissions. The local engine selects a
harness and retains the run and its result. [Set up the CLI and account](../README.md#set-up-the-cli-and-account).

- **Hermes** reads `plugin.json`, `mcp.json`, and the `claudexor:claudexor`
  skill from `plugins/hermes`. The Hermes plugin catalog lists it as a Community
  plugin for macOS and Linux on Hermes 0.23.1 or later, the oldest release tested,
  at a pinned commit of this directory. [Install it by name](../README.md#install-in-hermes)
  in the selected profile. The pin covers only the package: the CLI (6.3.0 or
  later) and the harnesses it starts are separate installations.
  `hermes plugins update claudexor` moves a catalog install to the catalog's
  current pin, and Hermes describes a catalog entry as a point-in-time review, not
  a security audit. A Git install at a reviewed full SHA needs no catalog entry
  and stays on that commit until you choose another.
  [Catalog entry](https://hermes-agent.nousresearch.com/marketplace/claudexor) ·
  [Hermes plugin catalog](https://hermes-agent.nousresearch.com/docs/user-guide/features/plugin-catalog) ·
  [Hermes plugin management](https://hermes-agent.nousresearch.com/docs/user-guide/features/plugins).
  Hermes needs its own MCP client, which ships as the `mcp` extra. A source
  install made with a minimal sync (`uv sync --locked` without the extra)
  leaves it out and Hermes then lists no MCP tools; sync with `--extra mcp`.
  The plugin starts `claudexor` by its bare name, so the Hermes process PATH
  must resolve both `node` and `claudexor`, or the server never starts. When
  the name cannot be resolved, give the profile an absolute `command`: a
  portable plugin's `mcp.json` accepts only a bare executable or a `./` path
  inside the package.
- **Pi** installs the `claudexor` npm package, whose published manifest lists
  the extension at `./pi/index.js` (6.3.0 or later), or loads `packages/claudexor`
  from a Git checkout containing it. The extension registers the server through
  `pi.registerMcpServer` on each load. A user or project `mcp.json` entry of the
  same name takes precedence, including when disabled.
  [Install in Pi](../README.md#install-in-pi) · [Pi package page](https://pi.dev/packages/claudexor) · [Pi MCP configuration](https://docs.pi.dev/latest/mcp).
- **OpenClaw** loads the Claude-format `plugins/claude` bundle, published on
  [ClawHub](https://clawhub.ai/ouroboros-agent/plugins/claudexor) as
  `@ouroboros-agent/claudexor` and installable from a package checkout. Its
  embedded agent exposes tools as `claudexor__<tool>` if the Gateway and the
  agent's tool policy allow them. [Install in OpenClaw](../README.md#install-in-openclaw) · [OpenClaw install sources](https://docs.openclaw.ai/tools/plugin#choose-an-install-source) · [OpenClaw bundle MCP](https://docs.openclaw.ai/plugins/bundles).

Use one Claudexor connection per host. For an explicit project-scoped Ask, pass
the project's absolute `repoPath` on the machine running MCP; the server's
working directory can be the installed plugin directory. An explicit
self-contained Ask can use `noProject: true` without `repoPath`. The default
second opinion always uses the inline, no-project path, even when its diff came
from a project. In either explicit scope, if the user chose a named account,
pass its `harness_id` as `harness` and its `profile_id` as `credentialProfileId`
on the first `claudexor_ask`. Use the values from its `claudexor_accounts` row.
For Auto, omit the profile pin and pass a harness only if the user chose one.
[First request and result](../README.md#first-delegation-from-any-host) · [Validation status](FEATURES.md).

#### Default second opinion in Hermes and Pi

**Warning: billable add-on credits.** A zero paid budget limits only the cash
Claudexor itself accounts for. If the vendor account behind a subscription
route has paid add-on credits enabled, an automatic second opinion that runs on
it can spend them, and the vendor bills you. Claudexor can neither see nor stop
that. The hard boundary is the vendor's own add-on credits setting: turn the
credits off there if you do not accept them. Disabling the Skill removes only
the review instruction; the Claudexor MCP connection and its tools stay
available to the host, so block the connection itself to stop automatic calls.
Hermes write approval never gates a read-only Ask, which can spend subscription
quota without a prompt.

The Hermes and Pi packages put a shorter, review-focused description in the
Skill index and keep the shared Skill body below the host-specific instructions.
For explicit code-review requests (a diff, patch, pull request, commit or source
files), those instructions ask the host model to send only material the user
cleared for sharing inline to one read-only `claudexor_ask` with `noProject: true`,
`web: "off"` and `paidBudget` set to `{"kind":"finite","maxUsd":0}`. The model
follows the handle with `claudexor_run_wait` and reports what
`claudexor_run_result` returned beside its own assessment. This is a
model-mediated default. The Skill excludes ordinary conversation, unrelated
research or analysis, quick questions, the host's routine checks, delegated
Claudexor workers and requests the user declines. Users can still ask the host
to load the Skill explicitly for Ask, planning, research or delegation. The
default attaches no project context, turns off the delegate's web tools and
does not apply changes. Read-only Ask is not an OS sandbox.

The path calls only `claudexor_ask`, `claudexor_run_wait` and
`claudexor_run_result`: no readiness read (`claudexor_status`,
`claudexor_accounts`, `claudexor_capabilities`, `claudexor doctor`), no version
probe and no `repoPath`. The user's `harness` and `model` pass through apart
from any account pin. A scalar `model` override applies only to the primary
harness, and naming a model does not select its harness: a model-constrained
Ask passes the matching `harness` too, and the host asks the user first when
it does not know which harness runs the model. An Ask can still retry within
that harness on its configured `fallback_model`. If that is unacceptable,
the host does not send the default Ask. It names the answering model only when
Result metadata ties it to the delivered answer. In 6.5.0, Result does not expose
that attribution. A Wait event can describe a failed try under the same attempt
ID, so the host reports that the answering model is unconfirmed. Reviews without
a harness or model choice keep Auto.
An account is pinned only when
the user named it, with an exact `harness_id` and `profile_id` that the user gave or an
Accounts read already showed, never an id guessed from a name; with no account
named, the engine may rotate across its accounts. A refusal, a missing tool or a
declined account is reported in one line, and the host finishes its own review
without a retry, a fallback to another route or budget, or a looser pin. The
budget stays zero: a positive amount is a separate explicit request that names
the amount for the delegate, never a share of the host model's own budget.
If Wait reports a terminal run, the host reads Result even if an event was
omitted. For a running or queued run, an oversized or invalid event that
leaves the cursor unchanged ends the host's wait, with the run ID and the
omission reason reported to the user; it does not cancel the worker.

**Compatibility and skew.** Use Claudexor 6.4.0 or later for both the CLI the
host launches and the daemon it attaches to. From 6.4.0 an ordinary read-only
Ask with a zero paid budget skips billable readiness checks (#760); the guard
lives in the serving daemon, in its request preflight and in the worker that
applies the readiness probe, and the host's stdio MCP client only forwards
`paidBudget` to it. When the CLI
manages the daemon, a command that needs one can start it from the CLI's build.
A daemon that was already running keeps the engine it started with, so after a
CLI update they can differ; a same-major skew is only advisory. The serving
daemon determines whether this guard exists: a 6.3 client forwarding
`paidBudget` to a 6.4 daemon still gets daemon-side protection. A serving daemon
older than 6.4.0 lacks that guard. The supported pairing still requires both
CLI and daemon at 6.4.0 or later. The default makes no version check; a successful
tool call can omit a version warning written to the MCP server's stderr.
Missing version evidence alone does not establish skew; an ordinary Ask can
proceed under the version requirement above. The path skips itself only when
evidence already on the same path shows an engine older than 6.4.0 or a CLI and
daemon of different versions, such as the engine version in an earlier
`claudexor_store_identity` result for the same server. To check by hand,
compare `claudexor --version` with the engine version in
`claudexor store-identity --json`, an attach-only
handshake that reads a running daemon, sends no model request and starts none.
On a mismatch, use `claudexor daemon stop` only for a CLI-managed daemon; the
next command that needs it starts one from the CLI's build. For an external
daemon, including one owned by the macOS app, reconcile the versions through
the application or service manager that owns it. The CLI only attaches there.

**Limits.** The Pi package registration lists `claudexor_ask`,
`claudexor_run_wait`, `claudexor_run_status` and `claudexor_run_result`
directly, so the model needs no tool search to reach them. A file-based
`.pi/mcp.json` entry of the same name replaces that registration and loses the
direct exposure unless you set it yourself; see the override example below. That neither makes the model read the Skill nor
changes any schema default: a call that skips the Skill and omits `paidBudget`
still gets the engine's configured default. Every other Pi tool keeps Pi's own
exposure. Harnesses named in Pi's server description are examples, not an
exhaustive list. Cursor, Claude Code, Copilot and OpenClaw, which loads the
Claude-format bundle, ship the shared Skill without this default.

By default, Hermes 0.23.1 lets the model discover `claudexor_ask` through Tool
Search instead of sending its direct schema in the first model request. Setting
`tools.tool_search.enabled` to `'off'` in a dedicated Hermes profile immediately
exposes the schemas of every allowed MCP server in that profile, including the
Claudexor tools. There is no per-plugin setting for direct exposure in that
version, and the profile setting does not change tool approval: it changes which
schemas the first request carries, not what the host permits. Hermes loads Skill
bodies on demand in both modes.

**Status: experimental.** These checks used a synthetic arithmetic diff.

- **Pi 1.5.2:** On an earlier pre-release body, DeepSeek V4.1 Flash in a fresh
  session without context files, `codemode` or write tools sent the inline
  zero-budget Ask. It reported a real Codex answer after Wait and Result.
  A later pre-release body selected the same Ask but got `daemon_unavailable`
  before Codex accepted it, with no run ID. Neither check establishes
  unmediated Auto routing or `codemode` behavior.
- **Hermes 0.23.1:** On a pre-release body, the same DeepSeek V4.1 Flash model
  used standard Tool Search to complete Ask, Wait and Result in one clean
  profile. A second profile with direct schemas got the answer in Wait. Both
  allowed only the `skills` and `claudexor` toolsets. In earlier attempts on a
  separate body, a guard stopped one Tool Search response before forwarding;
  in direct mode one session started Codex but the guard stopped it before
  Wait and one session answered locally. An earlier Qwen attempt stopped on SSE
  framing before delegation.

The live test bridges pinned Codex. These runs do not test the final Skill text
or automatic routing without a bridge.

An explicit Hermes Codex run was tested separately: native `claudexor_run`
with its approval prompt, `claudexor_apply_check`, then a separate CLI
`claudexor apply` after approval. See [Validation status](FEATURES.md).

#### Hermes tool approval and access

Hermes starts `claudexor mcp serve` locally. That process can start the local
Claudexor daemon, which starts the configured coding harness for a delegated run.
The prompt behavior comes from the selected Hermes version, not from Claudexor.
The Hermes manifest declares the server `untrusted`; Hermes' documentation says
calls that can write then ask first, tools annotated read-only do not, and a call
that needs approval where no user can answer (a scheduled job or single query) is
refused. A remembered answer applies to a tool, not to one set of arguments, and
an "always" answer stays in the profile's configuration. Prefer a one-time
approval for sensitive actions and reserve a Hermes profile for Claudexor. Agent
work can run commands within what that profile allows.

Approval is not a budget. Ask and Plan can send the delegated prompt and selected
files to the configured provider and spend money or subscription quota, whether
or not a write prompt appears. `claudexor_status`, `claudexor_accounts`,
`claudexor_capabilities` and `claudexor doctor` can contact providers on a cold
cache, even without a fresh or refresh option, and may incur charges or use
subscription quota. Reading a stored run's status or result does not start
another model request.

Direct or in-place work can write immediately once its call is approved.
Approving an invocation is not approval to deliver an isolated change, and the
MCP prompt does not govern the separate CLI delivery. The intended operator or
skill behavior is that a person inspects the complete diff and consents
explicitly first; Hermes does not enforce that, and the CLI does not prove it.

#### Custom Claudexor configuration directory

When the CLI and the host run as the same OS user, the default store
(`~/.claudexor/v3`) needs no override. If your CLI already uses
`CLAUDEXOR_CONFIG_DIR`, pass its literal absolute path to the host's
`claudexor` stdio server. The host may filter its environment before starting
MCP. Keep the command, arguments and any other restrictions on that server,
and add only this directory to its environment.

| Host | Where to configure the `claudexor` server |
| --- | --- |
| Hermes | Under `mcp_servers` in the selected Hermes profile's `config.yaml`. A complete `claudexor` entry there takes precedence over the plugin's entry of the same name. |
| Pi | Under `mcpServers` in the trusted project's `.pi/mcp.json` if you need an override. After `/reload`, `/mcp` shows that file as the source. [Pi MCP configuration](https://docs.pi.dev/latest/mcp#configure-servers) |
| OpenClaw | Under `mcp` → `servers` in the intended OpenClaw configuration. Check any workspace settings that override the bundle's server. [OpenClaw embedded MCP](https://docs.openclaw.ai/plugins/bundles#mcp-for-embedded-openclaw) |

The same Hermes profile entry is where an absolute command belongs. A
portable plugin's `mcp.json` accepts only a bare executable or a `./`
path inside the package, and Hermes rejects an absolute path there. So
point `mcp_servers.claudexor.command` at the absolute path of the
`claudexor` binary in the profile, give that service an explicit
`env.PATH` holding `node` and that binary's directory instead of
relying on the PATH the gateway inherits, and keep `trust: untrusted`
and the optional store setting.

The Hermes merge order was verified against the [0.23.1 release source](https://github.com/NousResearch/hermes-agent/blob/v0.23.1/tools/mcp_tool_config.py#L672-L736).

Merge these fields into the `claudexor` entry, substituting your existing path.
The mapping is valid in JSON and YAML.

```json
{
  "command": "claudexor",
  "args": ["mcp", "serve"],
  "env": { "CLAUDEXOR_CONFIG_DIR": "/absolute/path/to/your/existing/store" }
}
```

For Hermes, also keep `trust: untrusted`: a complete same-named entry replaces
the plugin's entry and must not silently discard the fresh-install approval
default:

```json
{
  "command": "claudexor",
  "args": ["mcp", "serve"],
  "trust": "untrusted",
  "env": { "CLAUDEXOR_CONFIG_DIR": "/absolute/path/to/your/existing/store" }
}
```

A Pi file-based entry replaces the package registration, which is also what
provides the four tools' direct exposure. If you write one, list the read-only
tools explicitly and leave every other tool at your own default:

```json
{
  "command": "claudexor",
  "args": ["mcp", "serve"],
  "env": { "CLAUDEXOR_CONFIG_DIR": "/absolute/path/to/your/existing/store" },
  "toolExposure": {
    "claudexor_ask": "direct",
    "claudexor_run_wait": "direct",
    "claudexor_run_status": "direct",
    "claudexor_run_result": "direct"
  }
}
```

Before delegating, compare the host's `claudexor_status` with `claudexor doctor`
in the intended CLI configuration. For a named account, check the profile in
`claudexor_accounts`. With the daemon running, compare the `storeId` from
`claudexor store-identity --json` with the host's `claudexor_store_identity`.
The same handshake names the daemon's engine version, which shows a daemon that
differs from `claudexor --version`.
If they differ or the expected profile is missing, correct the connection
and check again. The shipped skill asks for this comparison before a first
explicit delegation and may also read `claudexor_accounts` and `claudexor_capabilities`;
the automatic second opinion in Hermes and Pi skips these reads.
Even without a fresh or refresh option, a cold or missing cached observation can
make these reads and doctor contact other configured harness providers, not only
the one chosen for Ask. That can use subscription quota or cost money, and
skipping the manual check does not guarantee that no probes run. Reading an
existing run's status or result is separate and does not start another.

## ACP

Run:

```bash
claudexor acp serve
```

ACP support is intended for editor and agent hosts that can speak the protocol.
For Zed, register Claudexor as an agent server in `settings.json`:

```json
{
  "agent_servers": {
    "Claudexor": { "command": "claudexor", "args": ["acp", "serve"] }
  }
}
```

The server uses the stable v1 export of `@agentclientprotocol/sdk` (ACP protocol
version 1). A client opens with `initialize`: until its first success the SDK
refuses any other request with JSON-RPC `-32600`, before Claudexor sees it.
`session/new`, `session/load` and `session/resume` require stable-v1 parameter
shapes: malformed `mcpServers` entries or non-string `additionalDirectories`
entries are rejected with `-32602`, not silently skipped as in SDK 1.5.1.
ACP Terminal Auth is **experimental**. When a client explicitly advertises the
experimental terminal-auth capability, Claudexor currently offers Codex
subscription login on macOS and Linux. The client runs
`claudexor acp serve auth login codex` in its interactive terminal; that exact
suffix is allowlisted and routed to the existing durable device-code login.
Clients without the capability receive no terminal auth methods. Claude and
Cursor are not advertised yet because their current macOS setup flow opens a
second Terminal and cannot prove completion inside the ACP client's terminal.
The current experimental surface is proactive: clients may present the method
from `initialize`; Claudexor does not yet emit auth_required or implement the
legacy authenticate request. Cancelling the ACP-owned terminal and an
unsupported Codex device flow both exit non-zero and never launch a second
Terminal window.

`session/new` creates a daemon thread (default `in_place`) and returns that
thread id. `session/list`, `session/load`, `session/resume`, `session/close`,
`session/prompt`, and `session/cancel` all resolve through the same `/v2`
authority; no second in-memory session catalog exists. `session/list` omits
trashed threads: a deleted conversation waiting for its purge is not a session. A prompt may pin its
turn to one account with `_meta.claudexor.credentialProfileId`, the same strict
pin MCP run tools accept. Images, audio and embedded resources are finalized as
immutable daemon resource IDs before the turn enqueues. One turn preserves
attachment order and labels their positions in the prompt; the selected lane
owns whether and how the bytes reach its model. Resource links remain references.
Bad base64 refuses before uploading, while a daemon format/admission refusal
comes back with its code and next actions. Blocked/failed
daemon outcomes return ACP `refusal` plus typed `_meta.claudexor`
run/status/apply evidence rather than a false `end_turn`. A turn that ended
before it had a run, such as one cancelled in the queue, reports
`_meta.claudexor.runId` as `null`; a job id never stands in for it.
Terminal turns also carry the exact validated RunFacts receipt at
`_meta.claudexor.runFacts` (`null` for active runs and legacy runs without a
receipt). A missing/404 or transport-unavailable detail keeps the receipt
`null` without fabricating a `detailProblem`; a typed detail error, malformed
success body, or receipt-validation failure preserves the run id and terminal
answer, clears the detail-derived projections, and explains itself through
the typed `detailProblem`.
The same projection distinguishes deadline exhaustion from user cancellation:
a terminal `cancelled` lifecycle with `wall_clock_exceeded` returns ACP
`refusal`, while an explicit ACP/session Stop returns `cancelled`.
A client that disconnects during a prompt leaves the run to the daemon, on every
platform. Explicit `session/cancel`, `session/close` and prompt cancellation
requests ask the daemon to stop the run, by its run or job id, even before the
daemon has answered the turn. When the bridge detects a lost answer during a
cancel, it makes one final lookup, even if an earlier lookup is still in flight.
It never sends the turn again. If the client leaves
right after a cancel, the bridge stays for up to 35 seconds to pass it on, and
asks again if the daemon refuses. When that time runs out it stops polling
and ends with an error; a cancel already sent can still be taken.
It also ends with an error if the prompt fails first. The bridge may be killed
before any of that, so only the run's own state shows that it stopped. If a
client leaves or cancels before its turn is sent, no further upload step and no
turn follow. The bridge then tries to delete an unfinished upload, unless its
create or finalize is still unanswered when the bridge ends; attachments already
finalized can remain in the daemon.

Tool activity streams as `tool_call` (`in_progress`) followed by one closing
`tool_call_update`. `claudexor acp serve` reads it from the run's own event
stream, the one that also carries its timer notices: tool calls, their results
and the refinements below, never narration or thinking, so the answer arrives
once when the turn ends. If that stream fails, the client is told that live tool
and time-limit updates are unavailable. Each ACP call id names the run and try
that issued the native call (`<run>/<attempt>/<session>/<native id>`, each part
URI-encoded), so tries of a race, or turns of one session, that reuse a native
id stay separate calls; an event without a run or try (a custom runner's) keeps
the bare native id. A turn's calls are forgotten when the turn ends. The update
is `completed` only for a result that is not an error and does not report an
unconfirmed command. An error is `failed`, and so is a command that was handed
to a background shell, timed out, or has an unknown outcome: ACP v1 has no other
terminal status short of success. Such an update carries the state as text
content and the typed facts at `_meta.claudexor.commandOutcome`. When the vendor
later reports the end of a background command (the engine's
`command_outcome_refined` status), that one call gets one more
`tool_call_update` with `content` and `_meta` only: the report replaces "Handed
off to background; completion not observed", and leaving `status` out keeps the
terminal `failed`, because a report without an exit code is not a `completed`
success. The protocol allows partial updates and does not say whether a client
keeps reading a call after its terminal status; one that stops, as Claudexor's
own ACP client does, keeps the handoff text. A report that names no handoff its
own try closed in this turn sends nothing, and `session/load` replays only
prompts and answers, so it replays no tool calls.

`session/load` reads one run detail per replayed turn, up to the latest 50.
A leading diagnostic gives the omitted count. If a detail cannot be read,
including `410 run_expired_by_retention`, the agent's turn shows
`[output unavailable: <typed reason>]`.

Set `_meta.claudexor.includeFinalMessages: true` on `session/prompt` to receive
`_meta.claudexor.finalMessages`, or on `session/load` to receive
`_meta.claudexor.turns` with `{runId, finalMessages}` for run-backed turns.
The ACP SDK treats a non-object `_meta` as absent. Within a decoded object,
`claudexor` must be an object and `includeFinalMessages`, if present, a boolean;
otherwise these methods return `Invalid params` before calling the runner.

Questions the surface can answer:

- **End-of-turn plan questions** (a plan turn that ends `needs_answers`) render
  as numbered turn text — single/multi/free-text all shown; the user answers by
  sending the next prompt on the same session.
- **Single-choice mid-run questions** are answered inline through the ACP
  permission request (one `session/requestPermission` per question).
- **Multi-select mid-run questions** are answered inline by one include/skip
  permission round per option, each showing every option, so several labels
  can be selected (one permission request returns exactly one option).
- **Free-text (option-less) mid-run questions** cannot be answered through ACP
  (its permission mechanism is choice-only). They are NEVER silently skipped:
  the surface discloses them as turn text naming the remedy, and the run stays
  paused — answer via `claudexor follow <run>` or
  `POST /v2/runs/:id/interactions/:id/answer` (see the `docs/FEATURES.md`
  `acp/interactions` row).

An open prompt never holds the turn, though a blocking question still parks the
agent until it is settled. A prompt closes when its question leaves the run's
pending list (answered elsewhere, expired, withdrawn), on `session/cancel` or
when the turn ends: the client gets `$/cancel_request`, the tool call ends
`failed` and this surface sends no answer. The turn never waits for the editor's
reply, so an editor that ignores the cancel may keep showing the prompt, and its
later reply is discarded.

## Project Instruction Files (AGENTS.md)

Keep ONE `AGENTS.md` at your project root as the source of truth for
project-specific agent instructions. Codex, Cursor, and OpenCode have their own
native project-file semantics. Claude Code has its own native discovery rules;
Claudexor does not claim that every route reads the same text, and a file-write
receipt is never a model-read receipt.

- Codex routes get `CLAUDE.md` added to codex's `project_doc_fallback_filenames`
  (a stateless per-run config override — your `~/.codex/config.toml` is never
  touched), so a project that has only a `CLAUDE.md` and no `AGENTS.md` still
  works on codex. Per codex's own semantics the fallback is consulted ONLY when
  no `AGENTS.md` is present; it is never merged on top of an existing one.
- For an isolated Git envelope that contains `AGENTS.md` but no `CLAUDE.md`,
  workspace preparation may create a disposable, envelope-local thin
  `CLAUDE.md` whose body is the official Anthropic import `@AGENTS.md` plus a
  Claudexor ownership marker. It is never written into the durable project root,
  never removes an existing user file, and emits no new run event. The envelope
  copy is excluded from the candidate diff only when Claudexor created it for
  that run and its bytes still exactly match the generated bridge. Any
  candidate-authored or candidate-edited `CLAUDE.md` is captured normally, even
  if it retains the ownership marker. Creation, `open(wx)`, and CLI display are
  file-operation evidence only; they do not prove that a model read the file.

The envelope bridge covers only the isolated Git envelopes of writing runs: each
candidate of a race (a multi-candidate thread turn included), synthesis, and a
single candidate or convergence loop under the default `envelope` isolation. A
single candidate that runs directly in the project or in a thread's worktree
(`isolation: live`, which a single-candidate Agent thread turn uses), directory
workspaces and read-only runs get no generated bridge; a thread's persistent
worktree never receives one.
For a writing Claude route there that must follow an `AGENTS.md`-only project,
commit your own `CLAUDE.md` that imports it (`@AGENTS.md`) or put the required
instructions in the prompt. For read-only runs, put required instructions in the
prompt: Claude read-only routes pass `--setting-sources ""`, and in a November
2026 check with Claude Code 2.1.322 such a route returned no initial-context
canary from either an `AGENTS.md`-only project or a `CLAUDE.md` importing it.
Claude's writing route was not probed live with the bridge either, so no route
is promised to read the file. A `CLAUDE.md` you keep is never touched. Claudexor
does not build a second instruction resolver.

## External Harness Adapters

An out-of-tree JSON-RPC adapter-protocol package was removed as dead
code (zero importers). External adapter authors currently integrate in-tree by
implementing the `HarnessAdapter` contract from `@claudexor/core` (discovery,
doctor/capability reporting, run, review, cancel). Native capabilities may
expose richer surfaces, such as Codex app-server JSON-RPC or Claude stream-json
stdin, but do not assume resume, estimate, or structured output support unless
the capability profile and adapter doctor output prove it for the active run.
Live input is declared, not probed: an adapter that can truthfully place a
message into a running session declares `capability_profile.live_input`
(`mid_turn` or `next_tool_boundary`) and implements
`message(sessionId, {messageId, text})` beside `cancel`; every other adapter
keeps the default `none`, and the daemon answers `unsupported` for it without a
native write. The ACP server's `session/prompt` on an active session is refused
and does not steer that session.

The Antigravity adapter is the one closed-source vendor CLI in tree: `agy`
ships as a signed Go binary with no npm artifact and no source repository, so
its wire shapes are pinned by fixtures rather than by reading vendor code.
`packages/harness-agy/fixtures/manifest.yaml` says which is which: the run,
schema-envelope and auth-error streams were RECORDED from live sessions, the
resume stream is synthesized from those shapes. Native headless refusal evidence
is sanitized in `native-completion.test.ts`; empty output alone proves no cause.
Every claim below is re-verified when the pinned vendor version moves.

Discovery/manifests describe static capabilities and possible auth sources.
Doctor output is the aggregate/default-route readiness source: UI default
status and profile-less live controls rely on doctor status, enabled intents,
and smoke checks. Auto-routing and reviewer pools take doctor-OK default routes
plus harnesses with enabled account rows; a selected row is admitted only after
its exact profile probe. Only a genuinely profile-less/default fallback depends
on aggregate doctor. OpenCode and the raw-API adapter currently report
`degraded` even with a key (no isolated smoke proves their default routes yet),
so they are skipped by auto-pools unless a supported exact profile route proves
ready, and explicitly selecting an `unavailable` route fails loudly. An explicit
selection of a `degraded` route runs the intents its doctor still enables: a
client offering that choice reads harness status `enabledIntents`, while
`routableIntents` answers only Auto eligibility
([Routing](ARCHITECTURE.md#4-routing)).

Adapters must translate native I/O into Claudexor events and artifacts. They must
not orchestrate, arbitrate, manage budgets, or decide review policy.

Comparator notes for current adapters: Claude Code exposes permissioned
`WebSearch`/`WebFetch` tools and native flags such as `--model`, `--effort`,
`--max-turns`, `--allowedTools`, and `--disallowedTools`. Codex exposes web
search as `cached`, `live`, or `disabled`, with live search controlled by
`--search`/config and command network access controlled separately. Claudexor
maps its typed policy onto those native surfaces and records observed tool
evidence rather than relying on final-answer claims.

Raw API, including the built-in OpenRouter instance, uses non-streaming Chat
Completions HTTP JSON rather than a native CLI stream. It reads no project files:
it serves Ask without a project and Agent implementation through a Git patch
packet, and it does not plan a project or review changes, which belong to harnesses
that read files themselves. Its terminal semantics
are pinned by adapter unit tests, not a recorded stream fixture: an explicit
terminal provider error yields a bounded typed `error` whose provider report is
masked while the model's partial text (`partial_output`) stays exact, followed
by `usage` and `completed` events, and never yields a message or patch. Ordinary
`finish_reason: "stop"` and `finish_reason: "length"` remain successful
completions. That provider report, the body of a non-OK HTTP answer other than
429 and a failed model-catalog read's detail are masked whole and only then cut
to their bound. These cuts and the cut of the partial text never separate the
two halves of a surrogate pair.

### Harness Stream Reference

The per-harness wire truth every parser change must be checked against. Each
claim here is pinned by a fixture + conformance expectation
(`packages/harness-<x>/fixtures/manifest.yaml` declares per-fixture stream
SEMANTICS — final-message count, the typed `final_source` stamp the adapter
puts on final messages ("result" / "structured_output" /
"last_agent_message" / "assistant_message"), whether the final is the stream's last message,
thinking/delta counts, typed rate-limit, and the typed retry class — all
asserted by the adapter's conformance test through
`streamExpectationViolations` in `@claudexor/core`). When a vendor CLI moves,
re-record the `recorded-*` fixture and re-verify the expectations; the
fixture-freshness gate discloses drift.

**GitHub Copilot (ACP client)** — `packages/harness-acp` exports
`createAcpAdapter(copilot)`. This runs Copilot as a Claudexor harness; the
`plugins/copilot` integration above lets Copilot call Claudexor as a host.
The data row pins `@github/copilot` for deterministic installation, without
claiming live verification. Store a token with
`claudexor secrets set copilot --from-env COPILOT_GITHUB_TOKEN`; an account profile
uses an `api_key` secret named `copilot:<profile>`. The child receives only
the selected managed secret as `COPILOT_GITHUB_TOKEN`, with `HOME` and
`COPILOT_HOME` scoped to its lane. Ambient `GH_TOKEN` / `GITHUB_TOKEN` and
other provider credentials are removed. Native/device-code login is stage 2.

Wire: one `copilot --acp --stdio` process per attempt, using the stable v1
client exported by `@agentclientprotocol/sdk`. Startup flags live in the
vendor row and were checked against the [official CLI reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference),
not a locally installed Copilot binary. The client negotiates `initialize`,
creates `session/new {cwd, mcpServers: []}`, then sends one `session/prompt`.
`--model` preserves the requested value. `--effort` carries the level the
shared effort resolver prepared against the vendor row's declared ladder: an
advertised level verbatim, otherwise the strongest declared level not above the
request (or the declared minimum), recorded as the attempt's effort receipt; a
word no order can place is a typed refusal before spawn. Readonly restricts
`--available-tools` to `view,glob,grep`; tool allow/deny lists narrow the
selected profile. Copilot ignores `--excluded-tools` beside `--available-tools`,
so a denied tool is removed from the allowlist itself; `--excluded-tools` is
passed only when no allowlist applies. A policy that leaves no tool and a
missing managed token throw typed refusals (`access_profile_incompatible`,
harness unavailable) before spawn. Workspace permission callbacks admit
typed read/search, edit and command requests within cwd; full selects
`allow_always` when offered, while inherit-native declines new client
permission grants.

The free doctor checks the binary, managed token, `initialize` and
`session/new`, without sending a prompt. ACP authentication-required errors
become a `not_logged_in` check. An explicit **adapter API** call
`adapter.doctor({cwd, conformance: true})` permits one paid write prompt in a
disposable workspace. No CLI, daemon or app surface calls it yet (stage 2),
so product readiness always reports `write_mechanism: none`. Only an
observed write permission callback changes that adapter instance's
`write_mechanism` to `tool_policy`; otherwise it stays `none` with a
disclosure. This observation is not persisted as proof for other
installations or future instances. Default readiness is degraded, with paid
capability verification `not_run`, so it is not an automatic doctor-OK
default route. For the same reason a reviewer panel refuses an unpinned
Copilot slot as not doctor-ok; a reviewer slot runs Copilot only with an
explicit `copilot:<profile>` api_key profile, as for opencode.

Copilot ACP is in preview and may execute writes without sending
`session/request_permission` ([upstream #4537](https://github.com/github/copilot-cli/issues/4537)).
The CLI tool allowlist is the readonly mechanism. Workspace commands are
not an OS sandbox, and writes remain unfenced when callbacks are absent.
`--no-remote` disables remote control, not network access: web policy is
`uncontrolled`, and strict web-off requests refuse. The flag is passed
unconditionally; its behavior on an account without the remote-sessions
feature is unverified until live conformance (stage 2). The row does not
pass `--no-remote-export`, so the harness does not disable session export
to GitHub.com and GitHub Mobile in stage 1. The child environment allowlist
does not forward Windows `APPDATA`, `LOCALAPPDATA` or `USERNAME`; Windows
runs are unverified (stage 2). Live input, session/load, MCP injection,
cloud execution and Copilot as a main model source are not provided in
stage 1.

Events: `agent_message_chunk` → delta `message`, `agent_thought_chunk` →
`thinking`, `plan` → plan `status`, tool call/update → `tool_call`, typed
`tool_result` and diff `file_change`. Tool updates follow ACP partial-update
semantics: a field absent from a `tool_call_update` keeps its earlier value,
so the typed result (status, exit code, `isError`/`success: false`) comes
from the accumulated call, not the last frame. A single-line first chunk
that starts with the vendor row's disabled-tools notice (Copilot:
`Info: Disabled tools: …`) is status. Root tool activity resets the
candidate answer; child-agent text never becomes the final answer.
`end_turn` produces a final message (`final_source: session/prompt`) only
with a nonempty root answer and no unfinished tools. Refusal and limit stops
produce `error` then `completed`; cancellation produces aborted completion
after process-tree cleanup. Connection loss after prompt dispatch is never
retried by this adapter. Cancellation sends `session/cancel` and uses the
shared process-tree death proof; unconfirmed termination is an error.

Frames are limited to 8 MiB, process and event queues to 16 entries each,
and independently drained stderr to its last 64 KiB. Unknown updates retain
their original wire line in the transcript. The transcript and the answer keep
the agent's text exact (INV-146); the adapter removes only the managed token it
injected, and masks credential-shaped text in stderr, error events and the
agent's JSON-RPC error frames. ACP `usage_update`
reports context occupancy, not billable token counts; cumulative USD cost
is converted to deltas for run spend. Missing/non-USD cost stays unknown.
Model choices come from `session/new.configOptions` with category `model`,
or advisory `origin: hint` rows. No live verification stamp is fabricated.
WorkReport transport is `validated`: the orchestrator asks for and validates
its fenced final report without native JSON-schema support; a missing or broken
footer leaves the run succeeded with an `unverified` work_state and a typed
reason, the complete answer kept (see the WorkReport envelope in ARCHITECTURE).

`recorded-*.jsonl` fixtures in this package are explicitly **synthetic** ACP
specification and ouroboros#769 scenarios. Tests replay them through real
stdio and also exercise `harness-fake` and this repository's ACP server.
They do not prove current Copilot behavior. Permission, environment, launch,
translation and lifecycle semantics credit Róger Valderrama (@germago119);
the Q00 MIT notice is retained in `packages/harness-acp/NOTICE`.

**Claude Code** — wire: `claude -p … --output-format stream-json --verbose`
(one-shot prompt uses `--input-format text` and stdin; interactive runs keep
`stream-json` stdin with their `initialize` handshake). System additions use
`--append-system-prompt-file`, preserving their role without argv payloads. If
the CLI advertises `--allow-account-switch`, Claudexor can pass it for its own
move between enabled Claude subscriptions of one pool. Later native resumes on
the holder need a sole transcript with the verified accepted prefix and
confirmed termination of recorded earlier holder writers. When consent would
otherwise be passed, multiple transcripts or unconfirmed writers keep ordinary
native resume and omit consent with `claude_session_transcript_ambiguous` or
`claude_move_holder_writer_unconfirmed`, respectively. API keys,
environment-only accounts and sessions moved before this feature have no such
grant. A caller-pinned cross-account move and Plan thread resumes omit the flag.
Those resumes may stop when the CLI requires account-switch consent. Claude
Code 2.1.283 or newer supplies the prompt UUID list used to verify an engine
move when the resumed turn finishes with text only; an older CLI without that
list and without observed tool or thinking activity leaves the source holder
in place.
On macOS and Windows, native recovery after an unproved moved-session launch can
remain unavailable indefinitely; use the retained evidence packet while custody is open.
If an in-run transfer lacks writer proof, Agent and Ask stop before moving
files. The holder keeps the session for a later native Continue. A separate
Continue on another eligible profile uses an evidence packet if the writer
evidence or the accepted transcript prefix still cannot be verified. See
[continuation custody](ARCHITECTURE.md#claude-moved-session-custody).
To omit the flag for all runs, set
`harnesses.claude.allow_account_switch: false` in `config.yaml` (absent = on).
This does not disable moves or change the user's `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`.
Keep accounts that must not share history out of the same rotation set. Remove
the key before downgrading to an older version.
Read raw `events.jsonl` or `--json-stream`: the `harness.event` status has
`payload.account_switch_consent: passed` after launch, and Agent and Ask repeat the
fact on the outer `run.continuity` payload. The strict continuity receipt and
the structured Control API and MCP continuity summaries omit this field.
Events: `system/init` → `started` (carries `native_session_id` for
`--resume`, see [missing chat recovery](ARCHITECTURE.md#claude-missing-chat));
`system/api_retry` → typed `status` (kind `api_retry`, typed
`rate_limit`/`transient` enrichment); `assistant` content blocks → `message` /
`thinking` / `tool_call` (Edit/Write family also → `file_change`; TodoWrite
and Task tools also carry plan progress); `user` tool_result blocks →
`tool_result`; terminal `result` → `usage` + the FINAL `message`, or one `error`
for an API failure (`authentication_failed` on a bare HTTP 401); `stream_event`
text deltas → `payload.delta === true` messages. Finality: the terminal `result`
is the typed final answer — `final: true` marks ONLY a success result
(`structured_output` verbatim when present, else the result text), never an error
subtype. `error_max_turns` is one typed `error` carrying `turn_limit` (the run
ends `interrupted / turn_limit_reached` and is never resumed under the same cap;
ARCHITECTURE, context signals); exhausted structured-output retries stay a benign
conformance outcome. Deltas: only MAIN-conversation `content_block_delta`/`text_delta`
frames surface (flagged `delta`); subagent frames (`parent_tool_use_id`) and
block/lifecycle frames never do. A complete message follows only a block the
CLI completes: a stream cut short leaves its fragments without one.
On the ordinary unpinned `fail` / `ask` path, a typed rate-limit observation can
itself populate transient telemetry, so a transient-exhaustion report there can
mean a quota refusal without a transport failure.
Speech identity: the parser keys only observed main-conversation lifecycles.
Each `message_start` … `message_stop` is one response incarnation, and each
text block in it (`content_block_start` … `content_block_stop`) gets one opaque
key, namespaced per parser instance. Fragments carry `speech.op: "fragment"`. A
complete `assistant` frame carries `op: "complete"` only when it holds exactly
one text block, carries the incarnation's own `message.id`, and arrives while
that keyed block is the single open block (2.1.311 emits each block's complete
frame just before its stop). It is never linked in a `text_runs_joined`
incarnation, which defers frames past their stops, or after a duplicate start of
the index. Such an incarnation instead defers each run of adjacent text blocks
into one frame after the run's last stop (recorded on 2.1.311); that frame names
the run's keys in `payload.joined_speech_keys`, completing none of them, only
when it holds one non-empty text block with the incarnation's own id (and no
`api_message_id` naming another response), is not an `aborted` partial, arrives
with no block open, and every block of the run is keyed and uncompleted. Any
other text frame ends the run unnamed. Disagreeing ids, missing ids, `aborted`
partials and non-streaming frames stay unkeyed. A frame whose own
`api_message_id` names another response is never authoritative: such a
`message_start` keys nothing in its incarnation, such a `content_block_stop`
drops that block's key without closing it, and such
a `message_stop` drops every key of the incarnation without ending it or
stating abandonment. A replay that reuses a message id is a new incarnation
with new keys. Only the CLI's own `message_stop.abandoned_blocks` adds an
`op: "abandoned"` status for an uncompleted keyed block; its fragments stay.
The terminal `result` states no link to any response, so its final never
carries `speech`, even when its text equals the last completion; thinking, the
ExitPlanMode plan message and tool events carry none. Pins: the four
`recorded-partial-*.jsonl` controlled-endpoint fixtures (2.1.311) and
`packages/harness-claude/src/speech.test.ts`.
Plumbing: other `system` subtypes and `control_response`/`control_cancel_request`
frames are recognized and consumed, never timeline events. `rate_limit_event`
additionally preserves measured `unifiedWindows` and the reported current window
as status events with quota, independently of its rejecting signal. Allowed and
warning frames do not create cooldowns. Unknown applicability remains diagnostic
payload, never a guessed global restriction.

**Codex** uses one `codex app-server --stdio` JSON-RPC child per native try.
Fresh lanes use `thread/start`. Later turns use `thread/resume` (see
[missing chat recovery](ARCHITECTURE.md#codex-missing-chat)). Input,
verified local images and output schema ride `turn/start`. `turn/started`
provides the exact active turn id. `item/*` maps `reasoning` → `thinking`,
`commandExecution`/`mcpToolCall`/`webSearch` → `tool_call`+`tool_result`,
`fileChange` → one `file_change` per changed path typed `phase: started` /
`completed` (the completed item's native status, when present, is the outcome:
`completed` → ok, `failed` → error, `declined` → denied; each event's payload
keeps the complete `path`, its own `change` and the item without its
`changes` list), `agentMessage` →
`message`; `turn/plan/updated` maps plan progress and
`thread/tokenUsage/updated` maps usage.
A finished `mcpToolCall` with status `completed` is `ok` and keeps the text
blocks of its result (structured content when no text came back) with their
line breaks as bounded, unmasked `content_summary`; status `failed` covers an
`isError` result and a call that returned nothing, and keeps `error.message`,
else the result text on one line, as `error_summary`. Any other status stays
statusless. The tool identity stays the native tool name with `server:tool` as
target, which Browser and Delegate evidence match.
Codex starts an explicitly selected Browser as an optional MCP server in the
background. A server not ready about one second after `turn/start` is absent from
that first model request, both from code-mode `ALL_TOOLS` and from `tool_search`
results; a later request or turn can include it. So when Browser is injected the
adapter holds `turn/start`, after `thread/start` and `thread/resume` alike, until
`mcpServer/startupStatus/updated` reports Browser `ready`, `failed` or `cancelled`.
Codex keeps its own 90-second `startup_timeout_sec`; the adapter holds the turn at
most five seconds longer, a grace for the status to arrive, so a failure Codex
reports at its limit (observed at about 90.06 s) keeps Codex's own reason and a
missing status cannot hold the turn longer. Stop ends the wait as `user_cancelled`
without starting a turn. Other optional servers are not waited for. Browser's startup never
decides the run: one nonterminal `status` event follows `started`, with
`payload.code: codex_browser_startup`, `status` (`ready`, `failed`, `cancelled`,
`starting` or `not_observed`), `waited_ms` and Codex's own reason as masked `error`,
and the Control timeline shows it as an `info` row. The engine records the same
receipt as the attempt's `browser.startup` and the run summary as the route's
`browserStartup`; a Browser that was handed to a route but reported nothing stays
null there. The macOS Browser badge reads it as `prepared`, `ready`,
`startup failed`, `startup cancelled` or `startup unconfirmed`, never as a failed
run. The turn goes on without Browser, so work needing a page stays unmet unless a
page was actually read.
`account/rateLimits/updated` maps measured known-scope windows to independent
status+quota events from that same running process, without token usage or a
cooldown. The full quota reader shares the native window codec; supplied RPC
refusal codes and safe detail survive as refresh diagnostics without interpreting
a generic RPC error or HTTP-like number as credential revocation.
An `error` notification with `willRetry: true` maps to nonterminal `status`
(`api_retry`), preserving the native message as text and native fields in the
payload. The vendor owns that in-turn retry: no retry count, delay, category,
`transient` or `rate_limit` signal is inferred. Other `error` notifications keep
the existing terminal and dropped-event handling.
Native warnings map to nonterminal `status` events with
`payload.code: codex_native_warning`, the vendor's `native_method` and its
`native_params`, verbatim except for diagnostic masking: Codex may quote
configuration, so a secret in the text or the params is masked by the adapter
itself with the shared secret redaction (the params through their JSON text,
else the masked text), and a warning without a secret is unchanged.
`configWarning` (`{summary, details?, path?,
range?}`) reports a recoverable configuration or initialization problem, such
as the Linux bubblewrap user-namespace check Codex runs at startup; it arrives
right after `initialize`, before the thread exists, and is delivered after
`started`. Its text is `summary: details` when details are present (the
composition Codex's TUI shows), else the summary. `warning` (`{threadId?,
message}`) keeps its message; without a thread id it belongs to the run, and a
sub-agent's carries the usual sub-agent tags. Each frame is one event, never
merged with a repeat, and none is an error, a verdict or a host diagnosis:
lifecycle, outcome, access and tool-error telemetry are unchanged, and the
Control timeline shows them as `info` rows. A frame without its required text
stays a dropped unrecognized event once the run reads it. A warning the run had
not read when it stopped is still delivered, in arrival order, ahead of the
`completed` event (and of a failure's `error`): one queued behind a refused
`thread/start` or `turn/start`, one queued behind a `thread/resume` whose
recovered identity does not match (still refused before any turn), one that
arrives while the settled thread is read, and one that arrives while the process
stops. After an explicit Stop the Ask, Agent and Plan attempts keep reading the
cancelled stream, and then close it, within the inactivity watchdog's one
existing cleanup deadline, counted from their next read after Stop; what arrives
then, warnings included, is evidence: it is not published to live observers and
cannot change the final answer, tool-error verdict or recorded spend. The drain
retains native context-window receipts, effort receipts with their stamped
profile, and unknown-delivery refusals. Recorded assistant text can appear in
`final/retained-output.md` used by continuation; it does not make the run successful
or label individual blocks as received after Stop. A directory-mode attempt still
collects the typed file paths those late events name, so a file already written
before Stop stays in the
captured result bytes; this reads paths from evidence and starts no work. A late
`patch_produced` raw patch is not accepted or materialized, and its response
bytes are not kept; one accepted before Stop is still consumed after the stream,
so Stop is not a general guarantee that no raw patch is applied. A warning the
process reports after that deadline is not recorded. A run stopped during its
preamble status does not start the Codex process. An unread frame without its required text is never delivered. Pin:
`fixtures/app-server/synthetic-native-warnings-0.162.1.jsonl`.

Codex's Linux sandbox prefers the system `bwrap` from `PATH`; its bundled
fallback is not covered by a profile for `/usr/bin/bwrap`. On Ubuntu 24.04
with AppArmor's unprivileged-user-namespace restriction enabled, the vendor's
[sandbox prerequisites](https://learn.chatgpt.com/docs/sandboxing?surface=app#app-prerequisites)
describe loading the packaged `bwrap-userns-restrict` profile. This is an explicit
administrator action affecting every user of `/usr/bin/bwrap` on that host;
Claudexor does not apply or repair it. [Diagnostic run 41001897998](https://github.com/razzant/claudexor/actions/runs/41001897998)
exercised a real managed readonly run with a write-negative check against a
scripted provider. It does not qualify native login, the originally reported
Codex 0.153.3, package installation or a reboot.

Finality is quiescence-based: an individual `turn/completed` is intermediate
while the native thread is active, its goal is active, or a background terminal
belongs to a command item observed in this Claudexor run. The last assistant
message becomes `final: true` only after the thread is idle, the goal is
non-active and the owned terminal inventory is empty. A goal-driven next
`turn/started` replaces the stored turn id without terminalizing the Claudexor
run. Stop pauses the goal, interrupts that exact turn id, terminates only owned
background process ids, verifies quiescence, and then reaps app-server; missing
acknowledgement is typed `codex_control_loss`, never success. Deltas remain
unwired. Consumers of the retained exec-event mapper still thread
`CodexParseState` for message finality.

Post-terminal side channel: codex's own session rollout keeps the typed record
(`event_msg` / `task_complete` / `error.{message, codex_error_info}`). When the
adapter disclosed that codex voiced its own error, it reads that
record once after exit and attaches it to the terminal `completed` payload as
`vendor_failure` (`source: "codex_rollout"`), verbatim and uninterpreted; a
tagged-object variant yields its variant name. Skipped for an aborted run and
under `evidence_policy: stream_only`. Pin: `fixtures/rollout/recorded-*.jsonl`
(session-rollout records, not stream captures). The one native code the
adapter translates is the typed usage refusal (`usage_limit_exceeded` here,
`usageLimitExceeded` on a failed app-server turn or a non-retrying `error`
frame): at completion, it adds a typed `rate_limit` with `reopening: "unknown"`
and no reset once per try, never from the message words. Only the identified
failed root turn counts, including its errors drained after `systemError`.
A matching rollout record replaces the wire's `vendor_failure` (`codexErrorInfo`
and its words, `source: "codex_app_server"`), except that typed records outrank
words and a typed non-quota failure takes precedence over a conflicting limit.
If the records disagree on quota, no limit is reported. A legacy `exec` rollout
without a proven turn ID supplies diagnostics only.

The Codex adapter uses `rollout-file.ts` for observed model, rollout quota, vendor
failure, continuity locate and move, and retention's `readCodexRolloutHead`. `X.jsonl` and
`X.jsonl.zst` are two representations of one logical part. The transcript
readers read the thread's newest part through its plain `.jsonl`; when that part
exists only compressed, or only as or below a link, the model, quota and vendor
failure stay unknown and no older part is read in its place. Each lookup stops
after the first day with a matching part, visits no older days and remembers no
absence, so a plain copy written later is read by the next lookup. Transcript
readers do not decompress rollouts. Retention reads the first newline-terminated
JSON record from each plain or zstd representation in the session and archive
inventories. It limits the decoded header to 8 MiB and input to 8 MiB plus 16 KiB,
even for compressed frames that produce no output. Vendor-native export has a
separate zstd decoder in the control API. Locate names that
newest part as the holder, and a move copies every part, compressed history
included. The run's selected `CODEX_HOME` is canonicalized first, so a home
that is a link or sits
under one stays usable. Below it nothing is read through a link: a part that is
a link, or lies below a linked `sessions` or date directory, is never read or
copied, and a part is opened without following a link and must still name the
inode it was opened as. A move compares the two homes by directory identity, so
two spellings of one store (the default home through a link and a profile
registered at its real path) are the same home and nothing is copied; the copy
also refuses a destination that is its own source before truncating anything.
Transcript scans go in fixed 1 MiB chunks up to the size captured
at open and carry at most one 8 MiB line. A longer line is never parsed; when it
carries a reader's marker it counts as an unreadable record (the scanned model is
unknown, a vendor failure is absent, the quota keeps its previous reading), the
same as a torn line. Event decoration shares one incremental cursor for the
model, effort and quota. The first read scans the whole rollout synchronously;
later reads resume after the last complete line. Replacement or truncation
resets the cursor. A turn change alone does not.

On an ordinary run the app-server `started` event names the turn
(`native_turn_id`). Codex can write its `turn_context` seconds later. A goal
continuation recorded before the next read does not displace the named turn.
The exec `--json` mapper names no turn and uses the last record instead.
For exact `reasoningMode`, each new proven root turn of this run clears the
event decorator's previous model and effort. The first observation of each
comes from the new turn's own record. To handle records read ahead of their
notifications, the cursor keeps the latest facts for up to sixteen named turns.
An unreadable `turn_context` clears those facts. A missing or evicted record
leaves the corresponding observation unknown until a new record supplies it.
The attempt's `observed_model` still names the first model observed; a later
different model removes its catalog proof. The effort receipt follows the
latest proven root turn, including during Stop drain.

**Cursor** — binary: `CLAUDEXOR_CURSOR_BIN`, else `cursor-agent` on the harness
PATH, else Cursor's primary `agent` only when its realpath is the installer's
`…/cursor-agent/versions/<v>/cursor-agent`; that `agent` is spawned by absolute
path, resolved per call by discovery, doctor, status, models, the API-key
smoke, runs and login, and never executed to identify it. This fallback covers
Cursor's POSIX installer layout. On native Windows, Cursor's installer puts
`%LOCALAPPDATA%\cursor-agent` first on the user's PATH. The harness PATH
searches it as the first of Cursor's declared folders: after the engine-managed
folders, `~/.local/bin` and the folders of adapters whose ids sort before
`cursor`, and before the inherited PATH. `LOCALAPPDATA`, the search path,
`CLAUDEXOR_CURSOR_BIN`, and the scoped `HOME` and Cursor folders below are read
under any capitalization, from a supplied environment too. The engine never runs
Cursor's `.cmd` and `.ps1` launchers: it starts the build in `versions` with
the newest date in its name (a one- or two-digit month and day, with or without
a time of day, which orders nothing), as those scripts choose it, through that
build's own `node.exe` and `index.js`. It sets `CURSOR_INVOKED_AS` as the scripts
do, and `NODE_COMPILE_CACHE` only when the caller has none. Two builds of the
newest date are refused with both choices; `CLAUDEXOR_CURSOR_BIN` may name a
build's `cursor-agent.cmd` or `index.js` and keeps that build selected until it
is cleared. A root `cursor-agent.cmd` that is not a regular file or cannot be
read (a missing one gives no answer) and a newest dated entry that is a link,
even one whose target is gone, cannot be read or lacks its `index.js` or a
launchable `node.exe` are refused, never replaced by an older build, even one a
later PATH entry names; a plain file with a dated name is no build. Such a
refusal stops the launch with `ENOEXEC` (`EFTYPE` when the build's `node.exe`
is proven not to be a Windows executable image) and every skipped file's
reason; another program later on the PATH is still found. Builds
the installer staged for a running agent stay staged until Cursor's own launcher
promotes them. When no version answers, discovery and doctor add the resolver's
reason for each skipped file, masked as diagnostics are, and a login that cannot
start gives the same reason. A run in a scoped HOME always gets a
`CURSOR_CONFIG_DIR`, that HOME's unless the caller set one: without it the CLI
follows `XDG_CONFIG_HOME` to another folder. With a scoped HOME on Windows, runs, model lists
and the API-key smoke give Cursor `USERPROFILE`, `APPDATA`, `CURSOR_CONFIG_DIR`
and `CURSOR_DATA_DIR` under that HOME unless the caller set them;
`LOCALAPPDATA` keeps the installed program. The `agent` launchers are never
decoded, so Grok's
`agent` switch cannot take this route, and this alias fallback adds no Windows
`agent.exe` discovery.
Wire: `cursor-agent -p --output-format stream-json <sandbox args>
[--stream-partial-output] [--resume <chat>]` with the composed prompt on piped stdin (no
positional prompt or native system-prompt flag — instructions ride a delimited
prompt prefix; Full uses the native disabled-sandbox arguments). A chat is
`<CURSOR_CONFIG_DIR>/chats/<md5 of the working folder>/<id>/store.db` (its real path;
on Windows the path as given, where another spelling is another chat folder); when that
file is missing, cursor-agent 2026.12.15 starts an empty chat there under the
requested id and reports success, hence the adapter's `resumeStore`. The turns of
a thread on an account share the chats of its lane; an ordinary Agent turn reaches
them through a link in a config folder made for that run, beside copies of its
account's `cli-config.json`, `permissions.json` and `mcp.json`, and what the CLI
writes to those copies goes with the folder. A folder named
only by the host's own `CURSOR_CONFIG_DIR` is never looked up, because a run with
`env_inheritance: clean` does not get that name; continuing a chat kept there takes
the packet.
Events: `system/init` →
`started` (session id under
`chatId`/`chat_id`/`session_id`, version-tolerant); `assistant` →
`message` — with `--stream-partial-output`, a frame with `timestamp_ms` and
no `model_call_id` is a NEW-TEXT delta (flagged), `timestamp_ms` +
`model_call_id` is a buffered duplicate (dropped), and the flag-less frame is
the complete flush; `thinking`/`reasoning` → `thinking`; variant-keyed
`tool_call` objects (`shellToolCall`, `writeToolCall`, …) → `tool_call` on
`started`, `tool_result` (+ `file_change`) on `completed`/`failed`, nothing
on `updated`; a native `{failure:{exitCode|error}}` result is an ERROR even
when the outer subtype says completed, and so is a shell `spawnError`. A shell
result also carries typed `command_outcome` facts beside its tool-call status:
an observed exit with its exit code and signal; `timed_out` for `timeout` or a
`failure` aborted by its timeout; `backgrounded` for a `success` that carries a
background shell handle (`shellId`, `backgroundReason` or result-level
`isBackground`), whose protobuf-default `exitCode: 0` is not an exit; and
`unknown` for an ok result in an unrecognized shape. Such an unconfirmed result
keeps tool status `ok`, names its state in the event text, and keeps its
complete native result, exactly, as `payload.native_result` of the durable
`harness.event`. A handoff reads "Handed off to background; completion not
observed", never "still running". The adapter keeps each handoff by its shell
id; when a later `system/task_notification` frame names that shell
(`task_id` = the result's `shellId`, from the same native session), it emits
one `status` event with `payload.code: command_outcome_refined` for the SAME
call: its `tool` carries the call's `use_id` and the handoff facts with state
`completion_reported` and the vendor's `completion_status` (`success`, `error`
or `aborted`, the words 2026.08.11 defines for a shell), and the complete native
frame rides as `payload.native_notification`. The exit code stays unknown, even
for `success`: the frame has no typed exit code, a free-text `detail` such as
`exit_code=1` stays unparsed in the kept frame, and Claudexor does not read
Cursor's own terminal records. So the text is "Completion reported; exit code
unknown", or "Completion reported (error); exit code unknown", followed by the
handoff. A notification that names no pending handoff of that session (an unknown
or progress id, a duplicate, a shell id two pending handoffs share) or carries
any other status consumes nothing, leaves the handoff standing and stays counted
in `dropped_unrecognized_events`. These shapes follow the `agent.v1` shell
protocol and the stream-json writer of cursor-agent 2026.08.11, and
razzant/claudexor#546 reports one native run with its timeout and requested
handoffs and `success` notifications. `error`, `aborted` and progress ids come
only from reading that build's code. The repository holds no sanitized
recording, so the shape remains a hypothesis until one exists.
On successful terminal `result`, the adapter finalizes the LAST complete
assistant flush (`final_source: assistant_message`), joining its frame's text
blocks, or the result string when no complete assistant frame exists. A matched
background notice can anchor earlier speech in the winning session (#756).
Subsequent corrections remain ordered through other tool calls; an exact
cumulative buffer is not new speech. `claudexor_run_result` presents the earlier
preview before the accepted final in `summary`; its separate artifact path
allows exact retrieval. Only the typed final supplies the verdict and WorkReport.
Cursor emits no typed rate-limit frame on the wire; the adapter classifies
the vendor's usage-limit PROSE (grounded in the recorded 2026-08-17 incident
transcript: `ActionRequiredError: You've hit your usage limit … resets …
on 9/12/2026`) into the typed `rate_limit` signal on stream `error` frames,
failed results, and the stderr fatal — scoped to the run's requested model
(operational rejection scope, never a vendor-asserted per-model quota), with
the day-granular reset date disclosed as payload evidence rather than a
fabricated ISO instant (the daemon's quota registry bounds the resulting
cooldown at end-of-that-day UTC). Other transient conditions still surface as
generic `error` events — honest degradation, never invented status.

**Antigravity CLI (`agy`)** — wire: `agy --output-format stream-json
--model <slug> --mode <plan|accept-edits> --add-dir <cwd>` with the composed
prompt on piped stdin, without a print flag (agy 1.1.13 selects print mode
from non-empty non-TTY stdin)
(`--dangerously-skip-permissions` for full access). `--conversation <id>`
resumes a conversation in the folder it was created in: from another folder with
its own `--add-dir`, agy 1.6.1 on macOS reports the new one in `init.cwd` but
still runs shell commands in the first, and fails them once that is removed.
Claudexor therefore passes the id only to a run in the creation folder and
[starts a new conversation from the recorded work](ARCHITECTURE.md#7-control-api)
anywhere else. agy keeps only the first 192,000 bytes of a larger piped prompt,
counting a 15-byte wrapper (measured on 1.1.13 through 1.5.3; also all 24
retained inputs of an 8 November 2026 triage). Above 128 KiB of caller input
or 160 KiB including engine notes, the adapter saves instructions and task
in parts of at most 32 KiB in the run's `context/` (`input_file_dir`, outside worktrees,
retired with the run, shared with its thread summary pass). Stdin keeps
the engine notes and names the directory once with numbered ranges,
instructions first. If this bootstrap exceeds 128 KiB, dispatch stops.
`agy_input_file_delivery` records sizes and digests.
Model-free probes on 1.1.13 through 1.5.3 returned whole 32 KiB lines.
A live run returned the end marker of a 32,042-byte line.
File delivery requires a run directory and no blanket `read_file(*)` denial.
Outside `full` it also requires a read grant, no blanket read ask and no
`strict`. These preflight checks leave inline input alone.

Headless plan mode denies outside reads without a grant. The adapter adds
`read_file(*)` to `.gemini/antigravity-cli/settings.json`, keeping other rules.
Managed subscriptions can drop wildcards. On macOS and Linux, readonly
`--settings` also names the run's `context/` (`agy_own_input_read_rule`).
From 1.5.22 `workspace_write` does so with readable profile rules for file
input (including transport retries), attachment copies or prompt references
there. Earlier sandboxes could fail on unsupported paths. Both use the given
and resolved directory paths, skipping spellings with `*` or unbalanced
parentheses. Windows omits the rule because drive-specific syntax is unverified.
Neither `full` nor `inherit_native` adds it. Even under `full`, administrator
review requirements block headless outside reads (1.5.2).
The rule covers input parts, copies and the thread packet. Without the
wildcard, council drafts, `events.jsonl` and `attempts/` stay closed unless
separately allowed. Existing exact grants still apply.
Deny > Ask > Allow holds from 1.6.2. Earlier versions could prefer saved
allow over ask. `strict` prompts even for allowed reads.
One snapshot determines policy and grant. An unlocked recheck before saving
stops dispatch on conflict (`agy_profile_settings_changed`). Invalid settings
or lists are never rewritten. Non-full runs report unsaved grants
(`agy_read_grant_unavailable`).

In a headless run plan mode's ask for a command
cannot be answered and ends the whole turn, so a readonly run also passes
session-only settings in a private file (`--settings`) that deny `command(*)`
and `write_file(*)`, including commands the profile allows. A
`workspace_write` run (`--mode accept-edits`) does not add a blanket permission
for commands, writes or network access. The vendor documents a limited terminal mode:
with `enableTerminalSandbox` on, `toolPermission: "proceed-in-sandbox"` runs a
command without asking only when it runs inside the terminal sandbox (the
workspace, temporary directories and common build caches writable, no network
by default) and asks before any other command; where the sandbox cannot run,
the setting asks like `request-review`. On agy `1.5.8` or newer the run's
session-only `--settings` file requests that mode, naming those two settings
when each of the two is unset in the profile or
already holds the requested value and its three permission lists are lists of
rules. The request is
disclosed (`agy_workspace_write_session_policy`) only once that file is in
place at launch, never for a run refused before it or one whose file could not
be written. It is a request: the effective mode is agy's, and the engine does
not observe it. A value the profile saved for either setting, including
`request-review`, `strict`, a disabled sandbox or a value the engine does not
recognize, stays in force and no request is made
(`agy_workspace_write_terminal_kept`). The
engine neither reads nor changes settings an administrator manages. The
profile's allow, deny and ask rules decide before the mode: a command a saved
allow rule matches still runs without asking (on a personal account also
outside the sandbox), a saved ask rule still asks, and a command that asks is
soft-denied in a headless run, which can end the turn. The run's instructions say so
in an engine note (`agy_workspace_write_access_note`): with the terminal request,
that a command leaving the sandbox (no network, 127.0.0.1 included, no writes
outside the workspace and temporary folders) is refused and ends the turn;
without it, that any call which asks is refused; either way the model finishes
the rest and names what was not done. The sandbox mounts every path the effective rules let agy read
(with the read grant above, files outside the workspace too) read-only, so
build tools can see those files, including a run's input files and, where allowed, the object
store a run's shared Git clone borrows; it confines where commands write, not
what they read, and is no isolation for running untrusted code. agy's release
notes keep file edits asking under `strict` with accept-edits only from
`1.5.7`, so on an older or undetermined version a profile set to `strict`,
whatever other rules it saved, or one whose settings cannot be read, is
refused before its settings are written or anything is sent
(`agy_workspace_write_strict_unverified`; on macOS the profile keychain
preparation may already have run). From `1.5.7` a strict profile is admitted,
but its edits still ask, which a headless run cannot answer. agy fixed
headless runs that ignored Gemini Enterprise admin controls only in `1.5.8`,
so below it, or at an unknown version, a profile that saved the allow rule
`command(*)` or `toolPermission: "always-proceed"`, strict or not, is refused
the same way, because that permission could override what an administrator
holds back (`agy_workspace_write_admin_controls_unverified`); so is one whose
settings or lists cannot be checked. Only those two declarations count, as
written; narrower rules are not judged, saved rules are never changed, and
updating agy lifts the refusal. Any other run on an older or undetermined
version keeps its ordinary edits without the request and says so
(`agy_workspace_write_version_unsupported`,
`agy_workspace_write_version_unknown`). The version comes from the core's
observation of the launcher in the run's own environment and directory, which
the launch reuses while that program is unchanged. Immediately before launch
the run asks that observation again and starts only when it is the one its
decisions were made on; a program replaced or re-read with another version
meanwhile refuses the run before anything is sent
(`agy_workspace_write_program_changed`), through the core's own file-identity
and version memory, with no watcher. This stays a tool-policy
route: the engine requests the vendor's sandbox but neither applies nor
verifies an OS boundary.
Unit tests cover arguments, session files and statuses. Scripted Agent tests
cover edits, builds, shared Git, strict and saved rules, grants and attachments.
On macOS with agy 1.6.4 and 1.6.5 and one managed subscription, live readonly
and `workspace_write` runs read all six parts of a 155 KB input by the folder
rule. Readonly on 1.6.4 also worked with a space, a comma and Cyrillic letters
in the path. A file outside the workspace covered only by `read_file(*)` stayed
closed on that subscription and on 1.6.4 opened on a personal account. An
unpaired parenthesis prevented the rule and the run ended with
`agy_own_input_unread`. On 1.6.5 `workspace_write` ran a sandboxed command, and
a `read_file` deny rule saved in the profile still closed a workspace file
beside the session's `allow`. Attachments on managed subscriptions remain
untested live.
On macOS with agy 1.5.14, Gemini 4 Neon High corrected one line in a sample
project and ran `node --test` without intervention. The unchanged test passed.
The same check passed again after the run-preparation fixes; neither run
measured which files or network destinations the OS blocks.
agy 1.5.0 probes confirmed independent list replacement in `--settings` and
rejection of unknown top-level keys. Readonly carries all three lists with
the grant and denials (`agy_readonly_session_policy`). A denied step can
return control to the model. When `workspace_write` copies only `allow` to add
the folder rule, the profile supplies `deny` and `ask`. Just before the first
launch the adapter checks that the profile still contains every copied rule.
A symlink to a readable regular file suffices. A missing rule or unverifiable
list stops dispatch without retry. Reordering and additions pass this check,
but the session uses the original copy. The check takes no lock.
Without a folder rule `workspace_write` normally replaces no list.
An unsaved grant travels with all three lists on readonly and on
`workspace_write` from 1.5.7. File input relying on that grant requires a
writable session file (`agy_workspace_write_session_policy_unwritable`)
and fails on older or unknown versions (`agy_input_file_delivery_unavailable`).
Other `workspace_write` runs warn and proceed without unwritable settings.
Unreadable settings or invalid lists stop readonly
(`agy_readonly_session_policy_unavailable`). On 1.5.8+ `workspace_write`
then omits the grant and terminal request
(`agy_workspace_write_session_policy_unavailable`), otherwise it stops.
`--settings` requires 1.4.10+. Official 1.1.13 and tested 1.3.4–1.4.9 reject
it before model or account access (`agy_session_settings_unsupported`).
Doctor reports `readonly_min_version` (1.4.10+) and
`workspace_write_min_version` (1.5.8+ for terminal and admin controls,
1.5.7+ for strict, 1.5.22+ for the folder rule). These leave `full` and
the 1.1.13 transport pin unchanged. The adapter never updates agy.
`read_url`, `execute_url` and `mcp` can still end a turn. Readonly appends
`agy_readonly_access_note` to the instructions. Events:
`init` → `started` (the vendor `conversation_id` is the
resumable native session id); tool steps emit `tool_call` on `ACTIVE`.
`DONE` emits an error `tool_result` for native tool errors, a successful
`tool_result` (+ a completed `file_change` for writers) only with reported
output, otherwise a diagnostic `status`; `ERROR` (a denied or failed step)
emits that call's error `tool_result` and never a `file_change`. Each carries
the recorded `step_index` as its use id (`step-N`), which pairs a result with
its own call. Other states are recognized no-ops. Each `text_delta`
is a non-final stream fragment (`payload.delta`), kept byte-exact, whitespace-only
and repeated frames included: in retained tries every typed final equals the
exact concatenation of its narration frames, across steps and tools. In Agent
candidates, fragments count toward the per-attempt live preview cap of 4,000: past it live
observers get no further fragments (one status says so), while the journal,
replay and retained output keep every frame. Terminal
`SUCCESS` emits the `response` final (`final_source: result`); object
`structured_output` is parsed but unreachable in shipped runs
(`json_schema_output` is false).
Empty `SUCCESS` without a matching native stderr denial is a cause-unknown error, never proof of permission denial; when both appear on the same turn, the native `permission_denied` diagnostic supersedes the empty-success error. A non-`SUCCESS` result is never answer material: a non-empty `response` and an
object `structured_output` ride exact retained evidence (`buffered` messages
marked `non_success_result`, never live display), and its error carries the
result's own `status` and error words as `vendor_failure` (`source:
agy_result`), attached to the run loop's single `completed`; it is opaque and
no retry, rotation or cooldown reads it (synthetic
`fixtures/fragment-error-run.jsonl`). A stream that ends without its `result`
frame and without an error is an honest failure ("agy ended without its
terminal result"), not a narration answer or an empty success. Why the vendor
ends a streamed turn with an error is not established by these facts. The
vendor's own stderr record of that failure, `AGY_ERROR: {json}` (agy then exits
3), is read for one fact: when a try voiced its failure and its last record says
exactly `retryable: false`, the try carries the `vendor_not_retryable` request
refusal with the record's `error_id`, so the run fails without a retry, an in-run
continuation or an account rotation — except when the try's reconciled terminal
failure is a classified inference-quota limit (`Third-party quota reached` /
`Individual quota reached`), which takes precedence over `vendor_not_retryable`
so rotation and cooldown still apply (an earlier quota step superseded by an
independent non-quota terminal error retains `vendor_not_retryable`). When that
try may also have opened an offered attachment copy, its refusal is
`delivery_unknown` and this one stays in its `vendor_refusal`. Any other
record or value, malformed JSON,
the same line in model text or a warning without a voiced failure decides
nothing.
Headless agy can end a turn on an approval request (#818, INV-044).
On 1.5.25 the `SUCCESS` result carries partial text and `denied_actions` for
this turn only. The parser matches each action to failed steps by tool kind/name.
If a later tool call or non-blank text follows the last match for every action,
the answer can stand with an `agy_permission_refused_actions` note. Otherwise
the turn is cut, with one `permission_denial` (`agy_result_denied_actions`).
A deny rule can also fail a step without ending the turn or naming the refusal
(#653, commands on 1.5.0 and 1.5.25, a file read on 1.6.5). The exact `jetski:`
or `agy:` headless stderr diagnostic alone also cuts the turn
(`agy_native_stderr`). The adapter holds the final until exit and retains
rejected text and usage without duplicating a refusal.

Only a successful `read_file` or `view_file` with nonblank output confirms an input
part. On resume, reads count only after a matching `init`. A file-read cut
ends the attempt if the call requested an exact part and none was confirmed.
Other cuts can continue the conversation up to twice (`--conversation <id>`),
listing unread ranges. Within one attempt, transport retries on the same
profile and confirmed conversation retain reads and failed requests for task
files and for instruction parts with the same number and bytes. Reading
either copy counts. Inline instructions replace their files.

`agy_own_input_unread` rejects an answer if a requested part stayed unread
(including a failed read under a mistyped folder), a reported file refusal
left any part unread, or a failed or empty folder listing left all parts
unread. Skips without a request or refusal go undetected. This error stops
retries and Ask's `fallback_model`. Agent stops even with another harness
available because commands may already have run. Solo Plan may try the next
planner. Ordinary `permission_denied` alone still permits configured fallback
and repair. After `agy_own_input_unread`, explicit native Continue carries
the full work order with undelivered follow-ups as uncertain input. Steering
stays separate. If a continuation crashes after copying the session capsule
but before startup and its first continuity receipt, the next native Continue
may omit the original task. Check `context/work-order.md` before proceeding.
The login and model remain available.
Check the reported path and version. Before restarting, check which commands
ran and what changed. If agy refused a read, shorten the input to fit inline,
choose another account or ask the administrator to allow reads only in each
run's own `context/`.

Before each permission continuation within a call, the adapter verifies that
the profile's `settings.json` remains absent or is a regular file with identical
bytes. A symlink cannot prove this. Each `--settings` file comes from the
initial snapshot and is removed after use. A changed or unverifiable revision
or a missing requested session file stops continuation with `policy_changed`
or `policy_unverifiable`, preserving the saved `permission_denial`.
Every dispatch enforces one irreversible conversation-identity
confirmation (including Turn 0 of an explicit resume and conflicting IDs across frames
of a fresh turn): mismatched or conflicting IDs or vendor output before `init` reject
foreign finals, prevent continuation, and cannot be overridden by a late `init`
(explicit resume mismatches surface `resume_identity_mismatch`, with
`mismatch_after_possible_effects` on the receipt once the turn had worked, or when that error
carries `delivery_unknown` because an offered attachment may have been read; fresh-turn
conflicts surface `agy_conversation_id_conflict`). On unconfirmed continuations, raw spend is
preserved without subtracting `previousUsage`, and runloop errors plus
`termination_unconfirmed`/`spawn_failed` diagnostics ride the terminal `completed`
beside the saved `permission_denial`; an independent `vendor_not_retryable` or vendor
error before `init` terminates the call under its own cause without emitting
`permission_denial`, whereas a `rate_limit` on a continuation (before or after `init`)
keeps the genuine `rate_limit` for account quota accounting alongside the saved
`permission_denial` so the orchestrator stops without rotating to a new account or
conversation. Stop, `adapter.cancel` and the attempt deadline are checked after async
preparation right before process spawn. The program (when versioned),
the session policy and live `(profile, model)` quota
admission (for both `family/<key>` selectors and explicit model IDs; for an implicit
model, the model the confirmed conversation reported) are confirmed again before each
extra send, after the consumer has taken that continuation's status and with no further
event before the send, together with the profile's credential binding captured at the
call's first dispatch. A sign-in or profile replacement since then refuses the
send with `credential_binding_changed` as `admission_refused`.
Immediately before each extra spawn, after native-program
preparation, the adapter rechecks the binding and, when only `allow` was copied,
the full settings revision. Neither check locks the profile or repeats
`processingAdmission`. A dispatch admitted as the only native send
(`spec.extra.singleNativeDispatch`, set by the dispatch owner after a readiness timeout
or for bounded `max_turns: 1` summary sends) never continues. Externally it stays one
try: one `started`, one `completed`, an `agy_permission_denial_continued` status per
continuation, a `native_turn_started` turn-boundary status on confirmed resume
(preserving `observed_model`; stripped on mismatch) and honest per-turn usage (agy
counts a continued conversation's `result.usage` cumulatively, so a confirmed
continuation or separate resume subtracts the confirmed baseline of the same
conversation ID or uses confirmed per-step usage totals; when neither is available, it
records `agy_resumed_usage_cumulative_unbaselined` instead of billing cumulative spend
as new or fabricating zero); a final after one carries `refused_actions` beside an
`agy_permission_refused_actions` note. A review keys each turn's streamed text
(`speech`), proves exact echoes on non-cut finals/results (`op: "complete"`) so
`ReviewerTextProjection` parses them once while keeping the full transcript, excludes
still-open keyed draft speech from timeout/cancel verdict recovery while keeping exact
bytes in `transcript.md`, and abandons a cut turn's speech on both continuation and
terminal refusal so unfinished output never reaches the decision parser.
An unresolved permission cut ends the attempt with one `permission_denial`
after the bound or an earlier stop, including a repeated refusal without
progress. The attempt remains resumable with partial text retained.
Unread input alone proves no denial.
Every event emitted from the prepared native session path (statuses,
`rate_limit`, `request_refusal`, `permission_denial`, and `completed`) carries
the active profile's `credential_route` and `credential_profile_id`.
The `workspace_write` access note is selected and disclosed once session
settings write succeeds or falls back (never claiming a terminal sandbox when
`--settings` was not written, and reusing already-published large input files without
re-splitting or re-hashing), and engine notes do not shrink the caller's
128 KiB inline stdin allowance.
No access elevation is inferred. A zero-exit login timeout instead carries `ERROR` and
failure text (`fixtures/error-auth.jsonl`). `usage` carries input/output/cache-read
tokens; `thinking_tokens` is dropped, never folded into output. When AGY's failure
channels (`result.error`, non-tool `step_update` error steps, or the terminal
stderr error line / `AGY_ERROR`, never stale warnings)
report `Third-party quota reached` or `Individual quota reached`, the adapter
reconciles the try's records once on `completed`: an explicit non-quota
`result.error` stays verbatim over any older stderr quota line (stderr explains
only an undecisive generic result or enriches a matching refusal), a later
non-quota error step supersedes an earlier quota step on exit without `result`
while `SUCCESS` clears both, an interrupted provisional step (`aborted` or
`exit_signal`) keeps its diagnostic without publishing an actionable
`rate_limit`, an empty `SUCCESS` yields to a classified quota record, and a
deciding stderr record carries its live observation instant onto both derived
`resets_at` and event `ts`; it then emits a typed `rate_limit` signal alongside
the verbatim `vendor_failure` record, and registers a reactive `agy_rate_limit`
cooldown (checked against the profile's scoped credential-binding epoch and
registration when credential generation moved; unrelated logins and
metadata-only edits preserve it; an explicit binding change (`!keepsBinding`)
durably retires prior reactive cooldowns on the replaced store, whereas a
started, verified managed AGY login (whose probes expose no account identity)
preserves them and requests a fresh `/quota` (`agy_command_usage`) read rather
than assuming an account switch (permit-only, failed, cancelled or not-started
logins neither clear refusals nor refresh; a stderr quota line older than a
later non-quota step is not the try's cause). `Third-party quota reached` carries
the third-party model-group scope (`claude-*`, `gpt-*`, leaving Gemini available on
the same profile, while unspecified-model runs inherit the selected group from
existing `/model`-scoped `agy_command_usage` snapshots); `Individual quota reached`
stays account-wide and holds until reset or a newer `/quota` read measuring every
AGY model group. Neither phrase distinguishes 5h from weekly windows, so
`constraint_id` is omitted. When the vendor names `Resets in <duration>`,
`retry_delay_ms` and `resets_at` (`observed_at + duration`) are derived; when no
duration is named, `reopening: "unknown"` preserves the undated refusal contract
with scope-qualified cooldown ids (`availability.resets_at` and scoped
`resets_at` stay `null`, keeping engine rechecks on `cooldown_until`) so
account-wide and third-party undated refusals coexist independently. On the Control API, `agy_rate_limit` requires
`x-claudexor-quota-sources: 1` (`Vary`); older clients receive `claude_api_retry`
with constraints, model scope and availability intact. On rollback to a
pre-`agy_rate_limit` engine, journal replay falls back to the unscoped
`claude_api_retry` base record, temporarily cooling Gemini alongside third-party
models until the cooldown expires or replays on a current runtime. In `/quota`
snapshots (`agy_command_usage`), untouched windows whose vendor `reset_time` is a
zero-value sentinel (`1970-01-01T00:00:00Z`, Go zero time `0001-01-01T00:00:00Z`,
or non-positive numeric markers at parse time; non-positive ISO timestamps `<= 0`
on journal replay) normalize to `resets_at: null` so free untouched accounts stay
fresh for their TTL.
The CLI has no config-dir env var
(upstream #155), so a named identity is a Claudexor-owned `HOME` — which also
relocates the vendor's conversation and cache state, so one profile HOME holds
every thread's vendor state. Credential custody is platform-shaped: on Linux
the config-file credential is scoped with that HOME. On Darwin the adapter
also prepares a private profile-local `Library/Keychains/login.keychain-db`
before an agy child; an unsafe profile path refuses the child before it can
trigger SecurityAgent, while an operational setup miss leaves the vendor's
file fallback available. The DB is bootstrapped under a neutral filename
before adoption as `login.keychain-db`, so the `security` create operation does
not add a profile path to the host user's search list. It never
bridges the host Keychain or copies credential bytes. On Windows the vendor
credential is OS-user-scoped, so Claudexor permits one enabled binding and does
not claim per-HOME Google identity isolation. Doctor `/model` and quota
`/quota` use a bounded, console-free print command with stdin closed. Managed
login retains its terminal input. A failed probe names the cause and reports
observed exit, signal, envelope status or system error. Only recognized
vendor phrases are shown; unknown stdout and stderr are not copied into the
diagnostic. A `SUCCESS` envelope with a nonzero exit is a probe failure. Only a
recognized authentication rejection indicates that sign-in is needed.
Google's refusal of a signed-in account in its current location (#793) is
typed only from the same probe's own words, and only when its envelope says
`ERROR`. The envelope's error proves it at any exit as exactly one of the two
lines #793 quotes from agy's log, `Account ineligible: <sentence>` and
`Print mode: eligibility check failed: Eligibility check failed: <sentence>`,
or as the sentence alone or after `Eligibility check failed: ` or
`eligibility check failed: Eligibility check failed: `. Otherwise a stderr
line proves it only as exactly one of those two lines (a Go log header
allowed), and only when stderr was read to its end and agy exited 1, as #793
reports. A recognized authentication rejection as the error still asks for
sign-in. Another eligibility verdict, even one ending in the same sentence, or
another recognized phrase, in the error or on any captured stderr line,
contradicts the refusal and leaves a probe failure, as an unreadable error
does; stderr not read to its end can contradict but never prove it.
Claudexor never reads agy's log file, so a refusal written only there stays a
probe failure; the two lines in #793 are a report from that log, not captured
`/model` output. A proven refusal makes the profile `available + failed` from
`vendor` with `verification_reason: "unsupported_location"` and that fixed
sentence as its only detail: no hour-long mark, and `/quota` reads it as a
failed read. The reason counts only in that tuple, never on a stale status:
only there does the CLI print it beside the availability, and an aged status
keeps the sentence first with its check time instead of refresh advice. Any
sign-in check that sees it, including a mid-run rotation check, retires the
account's recent sign-in confirmation. So does an Accounts quota cycle's
`/quota` or `/model` read that sees it or an authentication rejection, ordered
by when each read began: a rejection retires it as a sign-out with its reason,
the refusal never as one. The refusal also becomes the Accounts status of the
binding that cycle read, beside any quota it measured and with no further vendor
call, when the vendor was asked after that card's own check, until a later one;
a rejection does so only in place of a refusal.
Answers reach a card in the order the vendor was asked, not the order reads
began (a read may first wait for the program's version): an earlier question,
or an answer about another binding, including the same profile before its
settings changed, never replaces the card's, and a card not yet shown gets its
own first read, since the cycle creates none. A refusal dated after
that cycle's rejection of the same credential binding (kind, secret name,
locator and creation time; an Enabled toggle keeps it) is its newer answer and
keeps its diagnosis; an equal, older or undated one yields to the rejection.
After a profile is removed and added again, a rejection of its new binding
never replaces the refusal shown on a row read from the old one. A managed
login whose command completes ends with the
sentence when the profile's own probe sees it, at once or at its grace
re-probe. A login command that fails keeps its own exit and output; the
profile's state is then the separate result its sheet, the app's remote login
sheet for that exact job or the CLI reads after the job ends. A setup attached
in the system SSH terminal (`client_pty`) reads no profile when it exits, only
Harness Doctor. Credential-profile HTTP reads carry the
reason only with `x-claudexor-profile-reasons: 1`
(`Vary`). Without the header a status keeps its earlier exact shape, so every
earlier reader still decodes it, but that guarantee does not extend to what the
reader shows: an earlier client sees an ordinary `available + failed` status,
which some present as a sign-in prompt whatever its detail says, while a
reason-aware client shows the sentence and offers management instead. Deploy a
reason-aware client first, then an engine that can supply the reason.
A timeout leaves authentication unknown. A local token file cannot establish
readiness.

**Grok Build (`grok`)** — wire: `grok --no-auto-update --prompt-file <file>
--cwd <cwd> --output-format streaming-messages-json` plus the access flags in
the [adapter README](../packages/harness-grok/README.md) (`--resume <id>`
resumes on the same named account). An argument that provably exceeds the local
OS limit is refused before the adapter's login probe or launch. For
`process_argument_too_large`, `failure.requestRefusal` reports `argument`,
`actual`, `limit`, `unit`, and the OS limit `source`; see the
[argument-size contract](../packages/harness-grok/README.md#models-effort-and-protocol).
Events: the `system/init` frame → `started`
(native session id, model); it is also the only confirmation of the scoped tool
policy and of the credential source (`apiKeySource`). A contradicting frame ends
the try; a source other than `oauth` is the typed `credential_source_unconfirmed`
request refusal, which also stops retries and account rotation, whatever else
the frame reports. A tool-policy contradiction alone is an ordinary failure, so
the engine's bounded retry and rotation apply. Error text is never read as an
authentication verdict. Assistant
`tool_use` / user `tool_result` pairs map to tool
events, with `file_change` only for a successful `search_replace`/`write`; a
statusless result is a diagnostic `status`. The terminal `result` emits the
final (`final_source: result`, or its `structured_output`) and one aggregate
`usage` with cache reads and writes; `total_cost_usd` is not read. A top-level
`error` frame fails the turn, and a later `result` adds only its usage. Quota
and rate failures from the stream or stderr become typed `rate_limit` signals.
Fixtures were recorded with CLI 1.0.67 on Windows; the quota stream is
synthetic.

**OpenCode** — markerless: no typed final message; the engine's
AnswerAssembly falls back to joining narration (the documented degradation
for adapters without a finality marker).

Known traps (class → CURRENT rule → pin):

- Double-final / narration+final concatenation: a harness narrates the answer
  mid-run and repeats it as the typed final. Rule: consumers take the
  `final: true` message VERBATIM (AnswerAssembly; narration join is only the
  markerless fallback), and adjacent repeats dedup. Pins: manifest
  `final_messages` expectations on every fixture; `answer-assembly.test.ts`;
  the auth capability smoke consumes typed finality
  (`auth-capability-verifier.test.ts`).
- Lifecycle frame → thinking junk: turn/system lifecycle boundaries rendered
  as reasoning noise. Rule: lifecycle frames map to `started`/nothing, never
  `thinking`. Pin: manifest `thinking_events` exact counts.
- Delta chunks joined into the answer: display-stream chunks concatenated as
  if they were messages. Rule: delta messages carry `payload.delta === true`
  and assemblers skip them; a complete message follows only completed blocks,
  so abandoned fragments never get one.
  Pins: `stream-deltas.jsonl` + `delta_messages` expectations.
- Text twins reconciled by prose or native ids: a reader merges fragments,
  complete snapshots and the final because their words or message ids match.
  Rule: identity is only the adapter-issued `speech.key` of one observed text
  block lifecycle; equal words or equal native ids under different or absent
  keys stay separate, and a final carries a key only when its link is proven.
  Retained output and continuation evidence group keyed text by that key and
  never drop a block because carried text contains its words; their unkeyed
  merges are an exact adjacent delta, flush or final repetition of the same
  try's last text block and a joined frame whose text is exactly the keyed run
  its adapter names (ARCHITECTURE, retained output).
  Pins: `packages/harness-claude/src/speech.test.ts`;
  `run-timeline-text.test.ts`; `packages/event-log/src/retained-output.test.ts`;
  `packages/orchestrator/src/continuation-identity.integration.test.ts`;
  `packages/orchestrator/src/continuation-live-finals.test.ts`.
- Rate limit read from prose: retry/limit conditions scraped from message
  text. Rule: adapters attach the typed `rate_limit`/`transient` fields (or a
  typed `status` event for a harness-owned `api_retry`); consumers never regex
  prose. Pin: `session-resume-rate-limit.jsonl` + `typed_rate_limit`
  expectations.
- Retry CLASS silently degrading to `unknown`: the signal survives but its
  classification does not, so bounded-retry policy sees "some transient" and
  loses the reason. Rule: `retry_class` asserts the adapter's typed category
  ONLY (`status.error_category`) — never the presence of a `rate_limit`
  field, which `typed_rate_limit` already owns; a class derived from that
  presence cannot fail independently. CURRENT truth:
  `claudeRetryCategory` accepts the bare enum label AND classifies claude
  2.1.x's prose error line (`"rate_limit_error: Number of request tokens…"`)
  onto the documented categories by their stable markers; anything
  unrecognized still collapses to `unknown`, never free-form text. Pin:
  `session-resume-rate-limit.jsonl` declares `retry_class: "rate_limit"` (the
  F5 deliberate update of the former `"unknown"` declaration).
- A harness-reported failure labelled a crash / a vendor failure code recovered
  from prose: a CLI that printed its own error and exited non-zero read as "the
  process crashed", and the vendor's machine code survived only as a sentence.
  Rule: the run loop types "the harness voiced its own error"
  (`harness_reported_error`) and only a signal kill or a silent non-zero exit is
  a crash; a vendor's machine code is read from a vendor-owned record and
  forwarded verbatim with its source; nothing branches on it, and prose is
  never matched to recover it. Pins: `rollout/recorded-*.jsonl`, the
  text-mention decoy and turn-binding tests in
  `packages/harness-codex/src/transcript.test.ts`, the
  `harness_reported_error` cases in `packages/core/src/runloop.test.ts`.
- Control-protocol leakage: handshake/permission frames surfacing as
  timeline events. Rule: recognized plumbing (`control_response`,
  `control_cancel_request`) is consumed, producing ZERO events; only the
  session's own frames become timeline events. Pin:
  `protocol/control-handshake.jsonl` — an AskUserQuestion round trip whose
  expectations admit exactly the session's events (one terminal final, no
  thinking, no deltas) while its control frames leak nothing.

## Storage

One `daemon/engine.sqlite` under the selected config root owns command,
project, thread and event state. Project run artifacts retain the external
`~/.claudexor/v3/projects/<project-sha256>/runs/<run_id>/` namespace; the target
repository's `.claudexor/` remains user-owned config. No-project Ask uses a
synthetic cwd and writes artifacts under `~/.claudexor/v3/runs/`; a one-shot run of an
explicitly ephemeral root (`scope.ephemeral`) writes under `~/.claudexor/v3/one-shot/runs/`. A thread
created on such a root stays unregistered with its commands in the global partition,
while its turns share that root's project namespace with the thread's lanes. An explicitly
bound host data root keeps its own location.

The current SQLite schema is version 9. The atomic 8→9 upgrade adds the start-claim
table and indexes for claims and unfinished turn commands. The 7→8 upgrade added question
`delivery` (default `blocking` for existing rows) and a covering pending-delivery
index. The 6→7 upgrade added managed-resource holders and deferred-message and
turn-dispatch columns. The 5→6 upgrade backfilled lower-case task-group membership
and rebuilt its indexes. Earlier steps are 1→2 (account service), 2→3 (task-group
indexes), 3→4 (deferred messages) and 4→5 (the guarded plan-answer index).
Reopening version 9 is write-free; older readers refuse an upgraded store. See
[SQLite engine store](ARCHITECTURE.md#sqlite-engine-store) for migration and
complete-backup downgrade precautions.

The 4.0 migration requires Node 24.15.0 or newer with supported bundled SQLite.
Desktop application 4.0 is required before engine 4.0; the existing updater
keeps the working engine and requests the app update first. Protocol major
remains 3, but that alone does not make an older finite-only capacity decoder
compatible. An explicit existing `max_concurrent: N` remains a global cap across
model and non-model jobs; omission now has no finite ceiling. See
[the admission contract](ARCHITECTURE.md#6-main-execution-paths).

The first startup imports the old journal with recovery-only admission and
visible status progress. It preserves original ids, request keys, epochs and
sparse cursors, then retains the original journal as `journal-legacy/`. Account
and credential bytes are not relocated or deleted by this storage migration.
Unreplayed upload keys still depend on the preserved
`resource-store/idempotency/` directory; removing it can change a later replay.
The data-root floor prevents an older engine reopening migrated state: use a
compatible forward fix, not an automatic rollback or legacy reimport. Logical
partition recovery and whole-store physical recovery remain distinct. See
[Legacy import and recovery](ARCHITECTURE.md#legacy-import-and-recovery) for
publication order and diagnostic export limits, and the
[event-stream contract](ARCHITECTURE.md#event-streaming-contract-snapshot-then-subscribe)
for retained-stream changes, among them `command.accepted`, which names its request by digest
and size: an integration that copied requests out of the stream keeps the ones it sends.

## Stability Rules

- Schema and generated JSON Schema are the data-shape source of truth.
- Unknown modes and unavailable harnesses fail loudly.
- Claudexor never writes the credentials it manages into run artifacts, and
  docs and fixtures never contain real credentials. Working content (prompts,
  answers, patches) is kept exactly and tool output as unmasked bounded
  summaries, credential-shaped or not; see
  [Exact working content](ARCHITECTURE.md#exact-working-content) for that rule
  and the `pr` publication scan.
- No regex governance for risk, permissions, tool success, web-required
  detection, winners, or tests-passed. Use typed contracts, settings, events,
  gates, artifacts, and reviewer evidence.
- When a client intentionally starts test-authoring work that edits existing
  protected gate/test files, it should pass `protectedPathApprovals` on the run
  request instead of inferring approval from prompt prose or from repo config
  state.
- Integrations should display disclosed limitations instead of silently falling
  back to another harness or another mode.

## Design constraints

Deliberate limits of the external/host surfaces. Each is a designed boundary
(not a defect); integrations should surface them instead of working around them.

- MCP host clients enforce their own tool-call timeouts; a multi-minute
  `claudexor_best_of` call can be cut client-side — the result trailer's runId
  keeps the run recoverable via `claudexor_inspect` / `GET /v2/runs`.
- The opencode adapter emits no typed rate-limit/transient signals yet: a
  detector is added only from a recorded native rate-limit transcript
  (fail-honest, never guessed from prose), and its stream fixtures are
  synthetic until real transcripts are captured. The cursor detector cleared
  exactly this bar with the recorded 2026-08-17 usage-limit incident
  transcript.
- opencode sources any configured provider key — opencode/openai/anthropic
  order — because the vendor CLI consumes provider keys directly.
- The built-in OpenRouter raw-api instance carries a documented finite
  non-negative response `usage.cost`, including zero, as an exact USD account
  charge receipt. Generic raw-api routes, untrusted provider cost, and missing
  cost remain `unknown` under a finite paid budget and can end
  `cost_unverifiable`. `cost_details.upstream_inference_cost` is not the account
  charge receipt and is not lifted into canonical cost; Claudexor neither
  estimates raw-api spend nor maintains vendor price tables.
- Cursor account auth uses the vendor's file credential store inside each
  Claudexor-owned row HOME. The host macOS Keychain login is retired: scoped
  envelopes neither bridge nor probe it. The cursor doctor's paid smoke result
  is cached per adapter instance.
- Benchmark suites (swe-bench, terminal_bench) are operator-run with real keys
  and Docker; they are never wired into CI. The real-harness battery is
  likewise a manual pre-release operator step (see `docs/CHECKLISTS.md`), not
  a CI job.
- `plugin uninstall` removes only Claudexor-owned files and config entries;
  now-empty host directories and `.claudexor-backups/` are deliberately left
  behind (Claudexor never deletes directories or backups it does not own).
- Run-control exposure follows the actual MCP/ACP schemas and the explicit
  exceptions in `scripts/mcp-cli-parity-check.mjs` (`CLI_ONLY_EXEMPT`), not a
  blanket claim that every CLI flag is a protocol argument. Processing and
  directory execution fields use the shared typed run-control contract. The
  parity gate rejects unrecorded divergence.

## Environment reference

Every `CLAUDEXOR_*` variable a live surface reads (adapters, daemon, doctor,
plugins). Provider keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
`OPENROUTER_API_KEY`) are adapter fallbacks — the account rows' native
subscription sessions are always preferred.

| Variable | Owner | Effect |
|---|---|---|
| `CLAUDEXOR_CONFIG_DIR` | util | Relocates the whole config/state root (default `~/.claudexor/v3`; tests and CI use a disposable absolute path). That root may itself be a link; a link below it is no relocation, and cleanup keeps what it leads to. |
| `CLAUDEXOR_DAEMON_OWNER` | CLI | Explicit `standalone` (default) or `external` lifecycle; external requires an absolute root. See [external host integrations](#externally-owned-host-integrations). |
| `CLAUDEXOR_HOST_BINDING_VERSION` | plugins / mcp-server | Declared dynamic binding format, independently of the manifest's generator version; see [external host integrations](#externally-owned-host-integrations). |
| `CLAUDEXOR_BUILD_SHA` | util | Build-time stamp of the engine's git commit SHA (packaging sets it); without it a dev checkout reads `git rev-parse HEAD` and packaged builds report `unknown`. Reported in the handshake build identity. |
| `CLAUDEXOR_BETTERLEAKS_PATH` | delivery | Explicit path to the publication scanner used by `pr` delivery and the repository CI scan; when set it is the only candidate and must match the pinned Betterleaks 1.10.1 binary digest. Without it, the copy bundled with the macOS app, update closure or SSH runtime is used, then the copy `claudexor scanner prepare` provisions; npm installs bundle none (see [ARCHITECTURE.md](ARCHITECTURE.md#publication-scanner)). |
| `CLAUDEXOR_DISABLE_STORED_SECRETS` | secrets | Ignore v2 file-stored secret refs entirely (hermetic runs; native sessions still work). |
| `CLAUDEXOR_CODEX_BIN` / `CLAUDEXOR_CLAUDE_BIN` / `CLAUDEXOR_CURSOR_BIN` / `CLAUDEXOR_OPENCODE_BIN` / `CLAUDEXOR_AGY_BIN` / `CLAUDEXOR_COPILOT_BIN` / `CLAUDEXOR_GROK_BIN` | adapters | Explicit vendor CLI binary when PATH discovery is not enough. |
| `CLAUDEXOR_CODEX_API_KEY` / `CLAUDEXOR_ANTHROPIC_API_KEY` / `CLAUDEXOR_CURSOR_API_KEY` | adapters | Claudexor-scoped API-key overrides (take precedence over provider env names). |
| `CLAUDEXOR_CODEX_MODEL` | codex adapter | Default model override for the codex route. |
| `CLAUDEXOR_CODEX_REQUEST_COMPRESSION` | codex model adapter | `off` (also `0`, `false`, `no`; any case) sends the caller-owned model request body as plain JSON; unset or any other value keeps it zstd-compressed (`Content-Encoding: zstd`). An operator's switch for a provider or an intermediary that stops accepting compressed requests. The daemon reads its own environment at each model call, so set it where the daemon is launched: it takes effect when the daemon is restarted with it. |
| `CLAUDEXOR_CLAUDE_MODEL_SOURCE` | CLI model services | `on` (also `1`, `true`, `yes`; any case) adds Claude Code to the caller-owned model sources; unset or any other value keeps Codex as the only one. Read when the daemon composes its services, so set it where the daemon is launched and restart it. Behavior, limits and sign-in commands: [Claude Code model source](#claude-code-model-source). |
| `CLAUDEXOR_CODEX_NATIVE_HOME` / `CLAUDEXOR_CLAUDE_NATIVE_DIR` | adapters | Explicit Claudexor-owned Codex profile or Claude native config directory overrides. |
| `CLAUDEXOR_FAKE_NATIVE_STORE` | fake harness | Test fixture store where `fake-session` writes its own session files; absent means none are written. |
| `CLAUDEXOR_PROFILE_LOCATOR` | engine → adapter `continuity` (internal, never a child env) | The registry `isolation_locator` of the credential profile whose store holds (or will hold) a native session, named by the engine on the EnvMap it hands to the adapter's `continuity.locate` / `continuity.move`; the adapter maps it onto its own vendor store variable. Users never set it. |
| `CLAUDEXOR_CONTINUITY_PROFILE_KIND` / `CLAUDEXOR_CONTINUITY_HELD_FILE` | engine → adapter `continuity` (internal, never a child env) | The credential kind for a row without a locator or an admitted API-key or setup-token route without a row, and the holder's saved transcript path when known. Claude uses those facts to distinguish scoped stores from the default login. No credentials are included. |
| `CLAUDEXOR_RUN_SCOPE_<id>` | orchestrator / daemon (internal child env) | The run's process-scope marker (`CLAUDEXOR_RUN_SCOPE_<32 hex>=1`), minted before the first launch and carried into every harness child and preparation Git child of the run (it survives `clean` inheritance, which also forwards an enclosing host's markers of the same grammar). A daemon outlives any run, so the CLI launcher sheds an inherited run marker, and a host that starts `claudexord` itself must too: otherwise the daemon's recorded groups and descendants attach to the inherited marker and only the environment census reaches its runs' processes. See [process settlement and platform limits](ARCHITECTURE.md#run-process-scope) for the terminal receipt (`final/process_scope.yaml`) and crash recovery. `GET /v2/runs/:id` always carries `summary.processScope`: the compact record once the run is terminal and the record is readable and valid, otherwise an explicit `null` that means unknown, never clean (the run is still live, the record is absent — a run that predates it or whose write failed — or it is unreadable or invalid); engines that predate the field omit the key, which is equally unknown, and the generated JSON Schema lists the property as optional (it declares a default of `null`) although this engine always sends it. The list projection (`GET /v2/runs`) always leaves `processScope` null — read the detail. `summary.processScopeLater` is the latest later, separately bounded settlement attempt the live owning daemon made after the terminal (`final/process_scope_later.yaml`, beside the unchanged terminal record; null when none ran or it is unreadable: unknown, never clean). While the daemon is dead, a host may read [`daemon/run-scopes.json` and apply its membership rules](ARCHITECTURE.md#run-scope-index). Users never set the marker. |
| `CLAUDEXOR_MAINTENANCE_PROTOCOL` | CLI (internal child env) | Enables durable before-mutation acknowledgments between the maintenance service and its custodied CLI child. Users never set it. |
| `CLAUDEXOR_MAINTENANCE_EVIDENCE` | CLI (internal protocol marker, not an environment variable) | Prefix on stderr evidence frames acknowledged by the parent before the child may mutate the installation. |
| `CLAUDEXOR_HOME_SCOPED` | orchestrator / review (internal child env) | `1` when the harness runs under a scoped native-state HOME (delegated, read-only and reviewer sessions). A fact for the model, not containment. |
| `CLAUDEXOR_OPERATOR_HOME` | orchestrator / review (internal child env) | The operator's own home directory, captured from the daemon's unscoped env before HOME is rebased, so a scoped session knows where host caches live instead of searching for them. Set only together with `CLAUDEXOR_HOME_SCOPED`; `PLAYWRIGHT_BROWSERS_PATH` is exported alongside when the operator's Playwright cache exists and no explicit value (including `0`) was set. |
| `CLAUDEXOR_CLAUDE_KEYCHAIN_BRIDGE` | Claude adapter (internal child env) | Marker for the capability-declared macOS Keychain bridge in a disposable Claude-only HOME (`ready` / `unavailable`). Users never set it; generic scoped homes and other harnesses do not receive it (INV-067). |
| `CLAUDEXOR_RAWAPI_BASE_URL` / `CLAUDEXOR_RAWAPI_KEY` / `CLAUDEXOR_RAWAPI_MODEL` | raw-api adapter | OpenAI-compatible endpoint, key, and optional operator model for the raw-API route, used below a run's model and `harnesses.raw-api.default_model`. |
| `CLAUDEXOR_OPENROUTER_BASE_URL` / `CLAUDEXOR_OPENROUTER_MODEL` | openrouter route | Base URL and optional operator model for the built-in OpenRouter raw-API instance (key: `OPENROUTER_API_KEY`), used below a run's model and `harnesses.openrouter.default_model`. Neither route has a built-in model: with no choice at all it refuses `model_selection_required` before sending anything. |
| `CLAUDEXOR_CONTROL_PORT` | daemon | Pin the control-API port (default: OS-assigned loopback port). |
| `CLAUDEXOR_NO_CONTROL_API` | daemon | Start the daemon without the HTTP control API (socket only). A recovery-required startup verdict overrides it and binds the control API anyway — the `/recovery/*` surface is the recovery plane's point — and the override is disclosed in the daemon log. |
| `CLAUDEXOR_DAEMON_SOCK` | daemon | Override the daemon's UNIX socket path. |
| `CLAUDEXOR_DAEMON_ENTRY` | remote runtime wrapper | Internal path to the bundled daemon entrypoint used by `claudexor remote bootstrap`; release-built wrappers set it, users do not. |
| `CLAUDEXOR_DAEMON_LAUNCH_SOURCE` | daemon (internal child env) | Launch-provenance marker (`cli_ensure_daemon` / `cli_explicit_start`) the CLI stamps into the environment of a detached daemon it spawns, so a running daemon process discloses which caller launched it. Never set by hand. |
| `CLAUDEXOR_REMOTE_RUNTIME` | remote runtime wrapper / core | Internal `1` marker set by signed remote-runtime wrappers. It adds the app-owned remote vendor CLI directory to harness discovery ahead of inherited PATH entries; users do not set it. |
| `CLAUDEXOR_DOCTOR_TTL_MS` / `CLAUDEXOR_DOCTOR_NON_OK_TTL_MS` | doctor | Cache TTLs for ok / non-ok doctor probes. |
| `CLAUDEXOR_CLI_PATH` / `CLAUDEXOR_NODE_PATH` | plugins | Paths baked into generated host-plugin MCP configs (set by the installer, rarely by hand). |
| `CLAUDEXOR_PLUGIN_VERSION` | mcp-server | Set by fixed-runtime host configs; a mismatch with the CLI version is a hard `mcp serve` refusal (`plugin_artifact_skew`) whose message names `claudexor plugin repair all`. |
| `CLAUDEXOR_ROOT_MODE` | plugins / mcp-server | Provenance marker (`explicit`) alongside an operator-chosen or externally owned `CLAUDEXOR_CONFIG_DIR`; its absence next to a frozen non-default root is treated as legacy skew and refused. Standalone default-root installs serialize neither. |
| `CLAUDEXOR_MANAGED` | plugins | Generated-artifact ownership marker; does not select daemon lifecycle ownership. |
| `CLAUDEXOR_DELEGATION_PARENT_RUN_ID` / `CLAUDEXOR_DELEGATION_REPO_ROOT` / `CLAUDEXOR_DELEGATION_DEPTH` / `CLAUDEXOR_DELEGATION_MAX_SUBRUNS` / `CLAUDEXOR_DELEGATION_BUDGET` | mcp-server (delegation belt) | Injected by the daemon into the `agent --delegate` belt process (`claudexor mcp serve-belt`); carry the parent run id, the original normalized user-project root, nesting depth (belt refuses depth>0), the per-parent sub-run cap, and the resolved parent budget used to bind children to one live daemon-owned paid-budget authority. The bound root prevents a child from falling into the parent harness envelope or being redirected by a raw tool argument. These bootstrap values seed a conservative process-local refusal ledger so the belt can fail closed between daemon responses; daemon family accounting remains the authoritative cap, every child reports its own spend, and the parent reports the aggregate. Never set by hand. |
| `CLAUDEXOR_DELEGATION_PROCESSING_PREFERENCE` / `CLAUDEXOR_DELEGATION_PROMPT_CACHE_TTL` / `CLAUDEXOR_DELEGATION_WORKSPACE_KIND` / `CLAUDEXOR_DELEGATION_SCOPE_PATHS` | orchestrator / mcp-server (delegation belt) | Injected captured Processing preference, prompt-cache lifetime, workspace kind and JSON array of selected relative paths. The belt carries them into child requests with the parent's bound project; omission preserves the legacy request. These are internal transport fields, never user-set overrides. |
| `CLAUDEXOR_REVIEWER_TIMEOUT_MS` | config | Per-reviewer timeout override for review panels. |
| `CLAUDEXOR_REVIEW_WAVE_ID` | release review | Operator-generated UUID identifying one release review wave; each operator reviewer artifact's metadata must carry it, and the sealed release attestation refuses mixed or sequential wave artifacts. |
| `CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS` | config | Inactivity window before a silent harness stream is failed (not a wall-clock cap). |
| `CLAUDEXOR_TRANSIENT_RETRY_MAX` / `CLAUDEXOR_TRANSIENT_RETRY_INITIAL_DELAY_MS` / `CLAUDEXOR_TRANSIENT_RETRY_MAX_DELAY_MS` | config | Transient-error retry budget and backoff for harness launches. |
| `CLAUDEXOR_MAX_CONCURRENT` / `CLAUDEXOR_MAX_CONCURRENT_NON_MODEL_JOBS` / `CLAUDEXOR_MAX_CONCURRENT_MODEL_OPERATIONS` | config | Startup-frozen global and per-class admission limits: positive safe integer or `unlimited`. Omission has no implicit finite ceiling; an explicit global cap includes both classes. |
| `CLAUDEXOR_MAX_PARALLEL_CANDIDATES` / `CLAUDEXOR_MAX_DEEP_SCAN_WIDTH` / `CLAUDEXOR_MAX_COUNCIL_MEMBERS` | config | Startup-frozen strategy caps: finite positive safe integers (Council at least 2), independently of unlimited admission. |
| `CLAUDEXOR_CODEX_PRICE_INPUT` / `CLAUDEXOR_CODEX_PRICE_OUTPUT` / `CLAUDEXOR_CODEX_PRICE_CACHED` | codex adapter | Explicit estimate rates (USD per 1M tokens). Every used input, output, or cached-input category needs its own rate; otherwise Codex cost stays unknown. No model-name or generic tariff fallback. |
