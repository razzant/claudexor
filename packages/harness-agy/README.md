# @claudexor/harness-agy

Adapter for Google's Antigravity CLI (`agy`): translates
`agy --output-format stream-json` with piped stdin into typed `HarnessEvent`s.

Accounts use NAMED credential-profile bindings only (there is no engine-default
agy credential). Every binding has a Claudexor-owned HOME that scopes vendor
state under `$HOME/.gemini/...`; credential custody is platform-defined.
On Darwin, Claudexor lazily prepares the profile's own
`Library/Keychains/login.keychain-db` before an agy child starts. When setup
succeeds this prevents the missing-keychain prompt; an unsafe profile path
refuses that child before it can trigger SecurityAgent, while an operational
setup miss leaves the vendor's own file fallback available. The implementation
bootstraps the DB under a neutral filename and adopts the canonical name,
because Apple's `security` tool treats a path containing `login.keychain` as a
user search-list entry. This keeps host default/list preferences untouched.
The vendor still owns the item; no host Keychain is bridged and no credential
bytes are copied. Linux keeps the config-file/HOME route.
Windows uses the current OS user's Credential Manager identity, permits one
enabled binding, and treats HOME as state scoping rather than an independent
Google identity.
Readiness always comes from the bounded vendor `/model` probe, never from the
presence or absence of `antigravity-oauth-token`. See `src/profile.ts` for the
route and verification contract.

Readonly requires agy 1.4.10+ and readable profile settings. Session-only
command and write denials return errors to the model (`src/session-policy.ts`).
An older CLI stops before dispatch with an update remedy. The adapter adds
`read_file(*)` using a single profile snapshot. A change detected just before
saving stops dispatch without overwriting it. Invalid lists are never rewritten.

On agy 1.5.8+, `workspace_write` requests the terminal sandbox
(`enableTerminalSandbox` and `proceed-in-sandbox`) with valid lists and both
settings unset or already matching. It grants no blanket command, write or
network access. agy decides the effective mode. The sandbox mounts allowed
paths, so use only trusted code. For an unsaved grant the adapter carries all
three lists in session settings (readonly or `workspace_write` from 1.5.7).
File input that depends on this grant requires a writable session file.

Managed subscriptions may drop wildcard grants. On macOS and Linux, readonly
also names the run's `context/` directory if its exact path fits a rule.
From agy 1.5.22 `workspace_write` adds this rule to a session copy of `allow`
for file input, attachment copies or prompt references there. When only
`allow` is copied, the profile supplies `deny` and `ask`. The first launch
stops unless the adapter can still verify every copied rule. A symlink to
a readable regular file suffices. Before spawning a permission continuation
in that call, the adapter requires a regular file with unchanged bytes.
Other exact grants still apply. Neither `full` nor
`inherit_native` adds the rule. Administrator limits can apply even to `full`.

Before 1.5.7 `workspace_write` refuses strict profiles because accept-edits
could loosen strict. Later versions still ask about strict edits. Before
1.5.8 it also refuses unreadable settings, `command(*)` grants and
`always-proceed` because these versions can ignore administrator controls.
Unknown versions count as older. These checks precede settings changes and
dispatch, though macOS keychain preparation may already have run. Updating
agy lifts these refusals. Other older installations keep ordinary edits.
The adapter rechecks program identity at launch (`src/workspace-write-cli.ts`,
`src/run-input.ts`).

agy 1.1.13 through 1.5.3 cut piped input at 192,000 bytes. Above 128 KiB of
caller input or 160 KiB including notes, the adapter saves parts in the
run's `context/` and pipes a bounded file list (`src/input-file.ts`).
A blanket read denial stops file delivery. Outside `full`
so do strict mode, a blanket read prompt or no grant.
The adapter rejects an answer (`agy_own_input_unread`)
when a requested part stayed unread, a file refusal left any part unread or a
directory failure left all parts unread. The check misses a skipped task
with no attempt or refusal. Within an attempt, a transport retry on the same
profile and confirmed conversation retains reads and failed requests for
task files and identical numbered instruction parts. Inline instructions
replace their files. Unread input stops Agent even if another harness is
available. Ask skips its fallback model. Solo Plan may try the next planner.
After this error, explicit native Continue carries the full work order and
undelivered follow-ups as uncertain input. If a continuation crashes before
its first continuity receipt, the next native Continue may omit the original task.

Print mode has no native media input (its `--input-format stream-json` carries
text only), so a PNG, PDF or MP4 attachment is offered as an exact private copy,
checked against its resource digest, in the run's `context/` directory and named
by an engine note for the model's own tools (`src/attachments.ts`). Reading is
not promised. A run with attachments needs agy 1.6.1 or newer, its own
directory and a profile that lets agy read without asking, or it refuses typed
(`native_attachment_unavailable`) before anything is sent. Audio is not
offered: on 1.6.1 a WAV or OGG read through `read_file` ended the turn with an
ERROR result. From the vendor's raw frames, before conversation filtering, the
run counts each copy's exact-path `read_file` calls, DONE results with and
without reported output, and errors; a reported output is not proof that the
model received the file. Delivery can be uncertain after a tool step or when a
launched process ended without a readable vendor terminal. The adapter's own
permission continuation does not start in those cases, and a run without a usable answer fails
`delivery_unknown`, so it is not replayed, moved to another account or followed by
a Plan's next harness; the vendor's own not-retryable refusal stays beside it in
`vendor_refusal`. The declared counts and sizes are admission bounds: agy's own
per-request media budget (its 1.5.32 notes name 24 MiB) can leave media out, and
no run was qualified at those maxima.

Fixtures under `fixtures/` pin the recorded 1.1.13 stream shapes, plus one
1.5.0 readonly denial recording; see `fixtures/manifest.yaml` for provenance
and stream-semantics expectations.

Model enumeration uses the named profile's `agy models` table through the same
bounded, pipe-EOF runner as doctor and quota, with self-update disabled. Failed
or malformed reads remain unknown. An unscoped query returns marked historical
hints without probing a host account. Catalog absence is advisory: an explicit
unlisted id reaches the vendor unchanged with the engine's unverified-model
disclosure. Known Gemini and Claude/GPT families retain their declared quota
scope for new ids; an unrelated model family has unknown applicability.
`fixtures/models.tsv` records the October 2026 table with the version ambiguity
disclosed in `fixtures/manifest.yaml`.
