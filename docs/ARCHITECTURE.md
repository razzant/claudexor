# Claudexor Architecture Reference

This document is the current codebase map: package boundaries, run flow,
artifact layout, and invariants. It describes what is implemented now, not a
future wish list.

Read this with [`../CLAUDEXOR_BIBLE.md`](../CLAUDEXOR_BIBLE.md). The Bible is the
compact constitution; this file is the operational map. Contributor workflow,
release gates, and integration notes live in
[`DEVELOPMENT.md`](DEVELOPMENT.md), [`CHECKLISTS.md`](CHECKLISTS.md), and
[`INTEGRATIONS.md`](INTEGRATIONS.md). Public rationale lives in
[`WHITEPAPER.md`](WHITEPAPER.md).

## 1. System Shape

Claudexor is a local-first control plane over external coding harnesses:
Codex CLI, Claude Code, Cursor CLI, OpenCode, Grok Build, raw APIs, and future adapters.
A harness is not a role. Roles are intents (`explain`, `plan`, `spec`,
`implement`, `create_from_scratch`, `repair`, `review`, `verify`,
`synthesize`, `audit`).

```text
surface -> schema/control DTO -> orchestrator/core -> gateway -> harness adapter -> native tool/API
        <- typed events/artifacts/reviews/budget/WorkProduct <-
```

Surfaces stay thin. Business logic belongs in core/orchestrator/control-plane
packages, never in macOS or CLI-specific state.

## 2. Canonical Modes

`ModeKind` lives in `packages/schema` and is the single source of truth. The
v3.0.0 collapse (BREAKING) reduced the surface to THREE conversation intents;
engine strategies are flags on a mode, never modes:

- `ask` - one selected read-only `explain` route; writes `final/answer.md`.
  `--deep-scan` widens it into the bounded multi-scout research sweep that used
  to be `audit --swarm` / `explore` (`intent: audit`), writing
  `final/report.md`, `final/explore-findings.yaml`, and `final/omissions.md`
  (see §6 for the synthesis reducer that produces `final/report.md`).
- `plan` - one read-only planner by default; `--council` enables the explicit
  multi-harness draft-and-merge strategy. Both use the same [plan artifacts](#plan).
- `agent` - default `claudexor agent`; one primary-biased envelope route. Flags
  select the strategy on the SAME mode: `--n N` (best-of-N race with isolated
  candidate envelopes, review, synthesis, arbitration), `--attempts N`
  (convergence loop with an explicit cap), `--until-clean` (convergence loop
  with no fixed cap; stops on clean review/gates, budget/quota exhaustion,
  cancellation, or no-progress stall), `--create` (create-from-scratch intent),
  `--delegate` (the delegation belt — see below).

Ordinary Agent model review is opt-in. `review: true` (`--review`) requests the
automatic panel; explicit reviewer panel/model/effort controls request it too.
Best-of and until-clean retain review. Capped `attempts` defaults to review but
allows explicit `review: false`; the ordinary GUI Single uses that form with
its existing three-attempt cap. Executor selection never determines review.

### Delegation belt (`agent --delegate`, D32)

`--delegate` (agent-only) injects a SCOPED Claudexor MCP belt into the harness
sandbox — the generalized `HarnessRunSpec.extra_mcp_servers` seam translated per
adapter (claude `--mcp-config` inline JSON, codex `-c mcp_servers.<name>.*`,
cursor a reconciled `mcp.json` in the Claudexor-owned lane `CURSOR_CONFIG_DIR`
plus `--approve-mcps` — a run without `extra_mcp_servers` removes any
previously Claudexor-managed entries so a stale belt never rides a
non-delegate run, and the host `~/.cursor` is never written).
The running daemon entry must itself dispatch `mcp serve-belt`; every in-repo
launcher preserves that executable-entry contract.
The harness decides when to spawn bounded, isolated sub-runs; the belt exposes
ONLY `claudexor_ask`, `claudexor_plan`, `claudexor_run` (isolated envelope
sub-run — forced envelope, forced no-thread), `claudexor_best_of`,
`claudexor_run_status`, `claudexor_run_result`. There is NO
apply/decision/thread/settings tool: the PARENT integrates results in its own
workspace. Policy is enforced SERVER-SIDE at the tool boundary (never trusting
the harness): nesting depth is 1 (the sub-runs a belt spawns carry no belt of
their own, so nesting cannot exceed 1 — the belt also refuses when observed at
depth>0), a max sub-run count per parent (default 8), and one live parent-owned
paid-budget authority shared by the parent and every child. Reservations and
settlements are global to that authority, while each child reports its own spend
and the parent reports the aggregate; exhaustion is a typed refusal, never a
silent independent or unlimited budget. `--delegate` is permission rather than
a promise that a child will run, so the parent keeps ordinary first-slot cost
evidence. Once server-owned `delegatedFromRunId` proves that a real child
overlaps the live parent, every child-side reservation uses the configured
estimate floor; settlement remains authoritative and insufficient shared
headroom still refuses the child with a typed budget cause. The daemon keeps that family authority
for the run lifetime: child admission is atomic and monotonic (pending starts
count toward the max of 8), parent cancellation closes admission before it
cascades, and the parent's terminal record waits for child drain. A bounded
broken-runner fail-safe financially fences a survivor and records a typed
failure; it never permits late child cash to appear after a successful parent
terminal. After the drain, the ledger rechecks the family terminal state and
reconciles the returned result plus `decision.yaml`; a late overshoot or
unverifiable child settlement replaces the prepared success with a typed budget
failure. Only adapters
whose `capability_profile.mcp_injection` is true (claude, codex, cursor) can host the
belt. `HarnessStatusDto` and the agent capability catalog carry one derived
`delegation` projection (`available`, typed `reason`, remediation, and the access
requirement), so CLI, Control API, and macOS consume the same readiness truth.
The flag is permission, not a child-count promise: current top-level summaries
record `delegation {requested,effective,used,reason,remediation}`; the field is
nullable when reading legacy artifacts that predate this receipt. A known pre-injection
runtime, manifest, or access incompatibility may continue as an ordinary Agent
run with `effective:false` and a durable warning. An MCP startup failure AFTER
the descriptor was injected is terminal and never silently degrades on
adapters with a startup receipt (claude's `mcp_servers` init frames, codex's
required-MCP failure frames); cursor has NO post-spawn startup receipt yet —
its injection failures refuse typed pre-spawn only, and closing the post-spawn
gap is the recorded acceptance condition on its `docs/FEATURES.md` row. An
unrecovered non-ok result from an exact injected belt tool likewise hard-fails
the Agent outcome; the Delegate receipt still says `used:true` because it records
which path ran, not whether that operation succeeded. An isolated-envelope
deliverable remains diagnostic and cannot be auto-adopted. If an explicitly
Git-backed in-place lane already changed the live tree, the failure first emits a durable
`adopted:true`, `applied_review_blocked` WorkProduct with pre/post snapshots and
a revert anchor, then emits the failed terminal; this records unavoidable live
bytes honestly without treating them as reviewed success. Direct directory
effects instead use the [file-result contract](#directory-execution), with no
unproved revert anchor. Secret-like output takes no exception on this path:
the live bytes stay where the harness wrote them, and the WorkProduct, its
exact result (with its patch view when one renders) and its revert anchor are
recorded as for any other turn (see
[Exact working content](#exact-working-content)). The one
remaining capture-time refusal is a capture that could not observe the changes
at all; it is recorded as `capture_refused` with `applied_review_blocked` and no
anchor, never as a rollback. In a mixed
pool, a capable lane keeps the run `effective:true`, while any selected lane
that continued before injection makes the run reason `partially_degraded` and
keeps the prominent warning; per-lane requirement receipts preserve its cause.

Every belt child is scoped to the normalized original user-project root bound
by the engine. It never inherits the parent harness's isolated envelope as its
project, and a raw tool `repoPath` cannot redirect that server-owned boundary.
The descriptor starts with an empty fail-closed placeholder and the orchestrator
rebinds the exact root before injection. Every child also receives the real top-level `parentRunId` plus
`delegatedFromRunId`; only the latter establishes Delegate provenance. Parent
cancellation cascades to those children, and retry/run-again creates a fresh
top-level family rather than inheriting Delegate lineage or admission state.
Native Claude Code/Codex subagents do
not receive `delegatedFromRunId`, are not Claudexor children, and cannot satisfy
`used:true`. This replaces the former `orchestrate` mode (retired in v3);
ordinary `claudexor plan` covers the "suggest"-style use-case.

Old mode ids (`audit`, `orchestrate`, `best_of_n`, `max_attempts`,
`until_clean`, `explore`, `create`, `readonly_audit`, plus the older
`daily`/`until_convergence`/`readonly_swarm`) are NOT aliases: they hard-error
at every wire boundary.

## 3. Package Map

- `packages/schema`: Zod schemas, TypeScript types, generated JSON Schema,
  control DTOs, mode ids, config shapes, `RunTelemetry`, and the validated
  terminal `RunFacts` receipt.
- `packages/util`: shared helpers (ids, time, hashing, redaction, config dirs,
  safe file IO).
- `packages/core`: adapter interface, shared CLI run loop, process helpers,
  doctor runner, typed errors. Default write modes are orchestrator/envelope
  paths, not direct live-tree execution.
- `packages/orchestrator`: the canonical mode pipelines (ask, plan, agent) with
  separate schema-owned strategy controls; owns run telemetry and policy gates
  (trust, risk, protected paths),
  typed transient retry policy, no-progress outcomes, and the one terminal
  `RunFacts` projection from canonical run artifacts.
- `packages/gateway`: harness discovery and capability/intent gating (route
  selection itself lives in the budget router and orchestrator routing).
- `packages/harness-codex|claude|cursor|opencode|agy|grok|acp|raw-api|fake`: adapters that
  translate native CLI/API streams into typed `HarnessEvent`s. The `fake-*` kinds
  are deterministic offline test fixtures (incl. `fake-implement`, which writes a
  real worktree file); they are explicit-`--harness` only and never enter
  auto/reviewer pools.
- `packages/workspace`: Git-backed disposable candidates use private shared-clone Git
  authority; explicit directory workspaces use a selected live folder or a
  complete copy of the selected input footprint. Git-backed persistent threads
  materialize git worktrees on their first
  mutating turn (read-only turns reuse one if present); scoped harness homes/
  config dirs for write envelopes and read-only routes via `readOnlyHomeEnv` keep
  relocatable, route-local state outside both the worktree and the operator's
  home. An in-place run normally keeps the native environment so its vendor
  session stays resumable; a run marked `execution.delegated` (started by an
  external orchestrator that owns the workspace) is scoped even in place, and
  refuses rather than starting a harness in the operator's home. The in-place
  candidate of a delegated thread's turn uses that thread's durable lane home
  instead of a per-attempt one (below).
  A selected native Codex route uses its Claudexor-owned file-only profile;
  native Claude also uses a Claudexor-owned config dir and exposes only the
  narrow host Keychain bridge described in §5. The package also owns Git diff
  capture, digest-bound directory manifests and
  content, per-file application, and path-safe disposal.
- `packages/review`: deterministic gates, review, revalidation, convergence
  predicate, readiness ledger.
- `packages/arbitration`, `packages/synthesis`, `packages/budget`: evidence
  ranking, synthesis decision/prompting, spend/quota ledger + routing-goal
  router with loop detection.
- `packages/policy`: typed risk classification, protected-path/human-approval
  rules, workspace path guard.
- `packages/context`: scope atlas, the lazy ContextPack for read-only modes and the
  window-sized raw-api `RawContextPacket`.
- `packages/config`: layered config loading (global, project, user-level trust).
- `packages/secrets`: v2 file-only 0600 secret store and secret resolution.
- `packages/delivery`: patch check/apply/commit/branch/PR delivery, copied-file
  verification and application, and the
  single-owner apply gate.
- `packages/artifact-store`, `packages/event-log`: run artifact tree and
  append-only event log writers.
- `packages/control-api`: loopback HTTP/SSE facade over daemon and run artifacts.
- `packages/daemon`: the durable local queue (Unix socket on POSIX, named pipe
  on Windows), its in-process facade client, and one SQLite engine store for
  commands, projects, threads and logical event ledgers. SQL state tables are
  the projections; addressed queries hydrate only selected bodies. The existing
  quota and setup reducers replay selected SQL event rows. The importer alone
  uses the read-only frame/intent reader under `store/legacy-journal/`; writable
  journal serving and compaction are retired. The frozen legacy implementation
  remains test-only. See [SQLite engine store](#sqlite-engine-store) for commit,
  retention, migration and recovery semantics.
- `packages/cli`: thin command surface plus local host-integration lifecycle
  (`claudexor plugin`) for generated Claude Code/Codex/Cursor/OpenCode
  skill/MCP artifacts and commands. Portable bundles live under `plugins/`,
  with the canonical Skill and stdio descriptor in `plugins/copilot`.
  The CLI owns this user-level setup outside the control API.
- `packages/claudexor`: the bare-name npm bin wrapper — `claudexor` and
  `claudexord` bins that import `@claudexor/cli`'s explicit entry exports;
  the published global install (`npm install -g claudexor`) and the ONE owner
  of the global bin names. Its Pi declarations in `package.json` and the
  extension that registers the server (`pi/index.js`) are hand-written.
  `gen:version` copies the portable MCP descriptor into `pi/` and composes its
  Skill, like Hermes', from the canonical body below the host default section in
  `host-skills/`; Cursor and Claude copy the canonical Skill unchanged.
- `packages/mcp-server`, `packages/acp-server`: thin protocol surfaces. The
  MCP server rides the official TypeScript SDK v2 (concurrent dispatch, era
  negotiation down to 2024-10-07, schema-validated arguments, elicitation);
  all three run modes enqueue through the daemon `/v2` control API. Until MCP
  Tasks stabilize, MCP returns a durable run handle and exposes explicit
  status/result/cancel/interaction tools; launch calls do not wait for terminal,
  return the accepted job (queued or bound) as the handle, and the server does
  not advertise Tasks. One-shot launches and MCP
  persistent-thread create/turn pass an optional caller key
  to the daemon's existing idempotent command authority; read projects its
  thread detail
  without starting a run or a daemon. Existing-run wait, event-part, live-message
  and continuation controllers project the same daemon authority; their bounded
  observation and receipt contracts live in [MCP controls](INTEGRATIONS.md#observing-and-directing-an-existing-run).
  ACP uses the official TypeScript SDK at stable protocol v1;
  its session IDs are daemon thread IDs and list/load/resume/close/prompt/cancel
  all project the same `/v2` thread authority. ACP images and embedded resources
  are finalized through the daemon attachment pipeline before a turn enqueues.
  MCP upload controls and CLI stage commands project that same HTTP resource
  owner. A keyed import (`POST /v2/uploads/imports`,
  `packages/daemon/src/store/upload-imports.ts`) binds a caller key, the
  semantic request and the first declared digest in the existing upload and
  idempotency tables, checks the saved store id first and publishes verified
  bytes on replay; the one-call MCP/CLI client asks before it reads its source.
  An import may opt in to a managed lifetime: a release
  (`POST /v2/resources/:id/release`, `packages/daemon/src/store/resource-release.ts`)
  only changes the resource row, while accepted commands, turns and next messages
  hold its bytes through typed `resource_use` rows written in their own acceptance
  transaction and dropped by their existing retirement (`resource-uses.ts`); the
  blob owner predicate counts them.
  MCP public/belt runs and thread turns forward strict resource refs;
  local import owns only a bounded host-file descriptor, never durable upload
  state. The [ingress contract](INTEGRATIONS.md#document-ingress-and-resource-references)
  defines keyed and stage identities, source custody and uncertain-response recovery.
  Codex's shared attachment translator verifies document bytes and constructs
  user-context references for app-server and exec; format and native-readability
  limits are described in that same contract.
- `packages/canary`: canary golden stories — user-level E2E smokes over the
  BUILT CLI with offline fake harnesses, each pinned to a Bible invariant
  tag (`pnpm canary`; runs in CI on every PR). The shared fixture pins the built
  daemon entry and its own endpoint. Disposal removes its root only after the
  writer lease proves absence or a stale owner; a failed stop or live/unknown
  successor retains the root and cleanup diagnostic.
- `benchmarks/runner`: the SWE-bench Verified benchmark runner (predictions
  via the Claudexor CLI; see `benchmarks/`).
- `apps/macos`: native app; displays/edits what the engine exposes.

Adapters translate native I/O into `HarnessEvent`s. They do not select winners,
manage budgets, decide review policy, or orchestrate.

Host integrations are generated translational artifacts: Claude Code, Codex,
Cursor, and OpenCode files point at the local CLI/MCP server and carry ownership
markers for safe repair/uninstall. They do not route work or duplicate
orchestration logic.

The schema-owned `ExternalHostBinding` is optional local integration state in
the existing plugin `HostState` ledger. `plugin-runtime.ts` projects one argv
prefix and environment into MCP, shell fallbacks, doctor and Claude statusline.
An installed canonical MCP source addresses its ledger even when repair runs
from another CLI/root; host caches remain host-owned copies. `daemon-owner.ts`
validates explicit lifecycle ownership, and `ensureDaemon` attaches before
token/root creation when ownership is external. The same existing connection
retains recovery-only mode. Delegate lineage is independent of this connection
policy. Registration and compatibility are documented under
[externally owned host integrations](INTEGRATIONS.md#externally-owned-host-integrations).

### External-orchestrator workspaces and native access

`execution.delegated` marks a run whose external caller owns the mutable
workspace; it is independent of the `agent --delegate` belt. For a
project-scoped delegated Agent with `execution.isolation: live`, `scope.root`
is the stable project identity used for registration, configuration, trust,
TaskContract, artifacts, and history. `execution.workspaceRoot` is the
one-shot absolute existing directory used as the `executionRoot` field on
`RunInput`, so the
harness cwd and workspace operations happen only there. Every new mutating
delegated-live request must supply it and never falls back to `scope.root`.
Read-only requests may omit it. Exact Retry revalidates a frozen new-shape
workspace; the bounded legacy no-field replay retains its historical
`scope.root` execution semantics.

A persistent delegated thread binds that execution address once.
`POST /v2/threads` with `workspace: "delegated"` requires `workspaceRoot` (and
accepts it only then) on a project scope; it must be an absolute existing
directory, kept in the spelling sent. The thread persists it as
`workspace.workspace_root` (projected as `workspaceRoot`), separate from the
managed `worktree_path`; no PATCH or turn field can change it. An exact
creation replay is answered from retained, registered project partitions before
checking the project or workspace path again. The existing startup ghost-project
quarantine can unregister a missing author root and remove its partition from
this lookup; replay after that retirement is not guaranteed. Before a turn's
command is accepted, the turn route
records the effective execution in its params: Agent turns carry
`{delegated: true, isolation: "live", workspaceRoot}`, while Ask and Plan keep
their ordinary isolation and readonly clamp and carry the same delegated root
(the shared normalizer admits `workspaceRoot` for a delegated project-scoped
read-only run, or an Agent that is live or uses directory execution, and
nowhere else). A per-turn `execution.isolation: "envelope"` on an Agent Git
turn contradicts the binding and is refused `thread_execution_conflict`. The
turn's idempotency digest still covers only the client's request body. The
runner then enforces agreement for every thread-bound run, the raw daemon
socket included: the run's project is the thread's project, a delegated
thread's run carries exactly its bound root under delegated authority, and an
ordinary thread's run carries neither (`thread_execution_mismatch`). The
root's existence is checked inside the durable job, so a missing workspace is
a retryable `delegated_workspace_unavailable` refusal on the exact turn; Turn
Retry replays the accepted request after the caller restores it. Every mode
and access level resolves to the bound root before any managed-workspace rule:
no thread worktree is created, protected paths never promote the thread, and
nothing reads or writes the author tree in its place. Directory execution
keeps its own live/copy semantics with the bound root as its source.
Mandatory-context checks and the Plan scope atlas read that execution tree;
their mandatory paths and include/exclude rules remain project configuration.
Manual run Apply, Apply Check, eligibility, and Accept Clean Patch use the
recorded execution workspace as the original delivery target when present.
Copied directory results return there through the ordinary verifier and
preimage checks; the stable project still owns configuration and run identity.
An unavailable execution workspace never substitutes the project directory.

The caller owns the workspace's contents. Claudexor captures each mutating
turn's Git-visible changes against a pre-turn snapshot of the workspace (so a
subject the caller staged before the turn is never attributed to it, and
Git-ignored evidence never enters `patch.diff`), never applies the workspace to
the project (Thread Apply refuses `thread_workspace_caller_owned`), and never
resets, cleans, or deletes it; purge removes only Claudexor's lane state and
keeps the binding as history. The snapshot is written with a scratch index
into the project object store ([Design constraints](#design-constraints) name the
exceptions); the workspace's HEAD, index, refs, and stash are not changed, and its
object database takes nothing of the snapshot. `/produced`, revert, continuation, and the Run Again
draft all read the recorded `execution.workspaceRoot` and never fall back to
`scope.root`. Run summaries project that address as `executionRoot` beside the
stable `project.root` (the project root for every other project run, null
without a project). The macOS terminal and local preview use the thread's same
bound workspace and explicitly report a missing binding; the thread's
changed-image gallery, turn file links, and Run Detail's answer, retained output
and artifact previews resolve only in that workspace, never in same-named project
files, and a run whose summary carries no `executionRoot` scopes only its run
directory. A remote image names its run (`runId` on `GET /v2/projects/:id/file`):
the remote runtime verifies that every supplied run belongs to the addressed
project, including ordinary runs without a workspace override. A run without
project scope cannot name project files. Reads without a run retain the project
root, and a recorded workspace needs no project registration. A missing
root answers `execution_workspace_unavailable` from `/produced` and from that
file read (410), never the project's file. Refreshing the workspace between turns is the caller's job, and
only after it has established that the previous turn's processes stopped: a
restart-interrupted turn proves nothing about that (see Daemon lifecycle).

The active access profiles are `readonly`, `workspace_write`, `full`, and
`inherit_native`. Each adapter translates that request to its own native
permission mode; the generic run loop invokes the adapter command directly.
Claudexor adds no outer Seatbelt or other OS filesystem boundary; each spawn
records the native setting prepared for it
([route controls receipt](#route-controls-receipt)). A scoped
`HOME` or named vendor profile selects credentials and keeps vendor-written
state separate, but it is not containment and does not prevent same-user host
access. New delegated attempt and candidate evidence records this deliberate
absence with null mechanism/proof fields; a delegated mutating run refuses
(`delegated_evidence_incomplete`) to end while an attempt that reached its
adapter lacks it. An attempt whose preparation failed before its HOME was decided
started no child: the catch that saw it marks it, its record keeps the gap and
its own failure stands (race siblings continue, convergence ends with it); a
record's missing fields never exempt it. Historical proven Seatbelt evidence
and the retired `external_sandbox_full` literal remain decoder-only so old
runs stay inspectable.

`execution.auxiliaryWritableRoots` names exact caller-created service
directories (a shared download cache, outside-Git scratch) that an Agent run
with effective `workspace_write` may also write; omission and `[]` grant
nothing. Any other mode or effective access is a typed
`auxiliary_writable_roots_access_conflict`, never a changed profile. Request
boundaries keep the caller spelling and refuse relative or missing paths
(`auxiliary_writable_root_invalid`; thread turns defer existence to their
durable job). Run admission resolves each root to its real directory,
deduplicates it, creates nothing, and refuses (`auxiliary_writable_root_unsafe`)
a filesystem root, HOME or its ancestors, Claudexor's own state or a configured
credential-profile home, any overlap with the execution or source tree
(ancestors and descendants included), and Git metadata of either tree; HOME descendants are
allowed. Realpath spelling and directory-identity ancestry are checked, so macOS
firmlink aliases cannot hide the same project directory. `TaskContract.access.auxiliary_writable_roots` records the canonical
list. Only a lane whose own access is `workspace_write` and whose
`capability_profile.access_control.auxiliary_writable_roots` is true (catalog
`accessControl.auxiliaryWritableRoots`; Codex today) receives it: an explicit
incapable lane refuses `auxiliary_writable_roots_unsupported` before spawning,
Auto drops it with a `route.pool.degraded` `access` receipt. Requirements preflight
filters these Auto lanes before discovery and profile-cardinality checks;
request pools, Settings pools and credential pins retain typed refusal. Writable candidate
synthesis keeps the grant; planner, reviewer, read-only reducer, Ask and patch-producer lanes do not. A thread turn
carries its own list beside the fixed binding, and a turn without one has no
grant; `continueFrom` inherits or replaces it with the execution group, and
Exact Retry replays it. Files written there stay outside capture, apply, revert
and run lifecycle.

An exact idempotency replay is resolved before current access or filesystem
admission: if the daemon already accepted the historical command, the same
handle is returned. Only an absent replay may refuse retired
`external_sandbox_full` with `retired_access_profile`. Run Again removes that
value and requires an explicit active replacement; a historical sticky thread
likewise requires an active PATCH or turn override. Browser and Delegate use
the selected adapter's existing native MCP-injection access requirement:
Claude can host Browser or the belt under `workspace_write`, while Codex needs
explicit trusted `full`; no access rewrite hides that difference.

#### Route controls receipt

Control API read projections keep the released run and thread shapes unless the
client sends `X-Claudexor-Route-Receipt: 1`, independently of the deadline header.
Opted-in readers get the enriched route and inconclusive-readiness facts. Thread
detail and history add a turn's `continuity.degraded` only for its own header,
`X-Claudexor-Continuity-Degraded: 1`: strict clients that already send the others
reject a new key.
Run, thread-history and route-health reads negotiate failure vocabulary separately:
`X-Claudexor-Failure-Codes: 2` adds the Claude journal refusal to vocabulary `1`.
Version `3` adds native attachment refusals and the delivery-unknown sources
for native sessions. Version `4` adds `provider_refused` with `source: claude_stdout`
for delegated Claude Code terminal content refusals. The CLI and Mac app read the version at handshake.
Unknown codes become `null` and unknown request refusals are omitted for that
reader; the surrounding failure facts stay intact.

Every routed spawn passes the per-spawn gate, which records, just before it
dispatches the adapter, what the engine prepared for that route
(`HarnessEvent.route_controls`, folded into `attempts[].route_controls` of
`final/telemetry.yaml`): `web_mechanism` (the route's declared `web_policy`),
`access` (the profile handed over), `native_access` (the vendor's own access
arguments or request parameters, from the same adapter helper that passes them;
Codex, Claude, Cursor and Antigravity disclose it, other adapters leave it null)
and `access_mechanism` (the manifest's `readonly_mechanism` or `write_mechanism`
for that profile, `none` for `full`, `native_settings` for `inherit_native`).
A Stop observed before this receipt suppresses the receipt. The gate checks Stop
again after it, so a Stop that lands while it is read keeps the receipt and
never calls the adapter. The receipt is not proof that anything ran: an adapter
can still refuse before launching, as a logged-out Cursor or Claude's unsupported
readonly profile does, and a stop can still land after dispatch. So
`native_session_started` beside it reports whether any try of the attempt emitted
the typed `started` event, which such a refusal never does. `false` means none was
observed, not that no process ran: events after Stop are stored but not folded,
so a child stopped after its dispatch can have run briefly. Raw API routes
emit `started` just before their POST and have no native process.

The receipt changes nothing the harness receives. Only `fs_sandbox` declares an OS
file boundary, the vendor's own as the vendor applies it; Claudexor does not verify
its coverage. The other mechanisms declare none, which is what the manifest says,
not a measurement: Cursor's `--sandbox enabled` still appears verbatim in
`native_access`. `native_settings` means Claudexor passes no access profile, so the
harness's own configuration decides and what it confines is unknown here, including
any confinement of its own.

An attempt whose lane records the applied HOME fact (Agent attempts) also carries
`harness_home_isolated`. `true` means the engine assigned its child a Claudexor-owned HOME: an
isolated envelope, a delegated run, or a named account's `childHome` (Cursor,
Antigravity, Grok). `false` means the engine did not replace HOME, as for an
in-place readonly Agent, so the child inherits the engine's own environment; that
is the operator's HOME unless a host started the engine with another, and an adapter
can still relocate vendor state. Ask and Plan spawns run in a scoped route-context
or lane HOME but record no such fact, so nothing is claimed for them. The run summary
projects the distinct routes as `routeControls`, and `claudexor inspect` prints them.
A route handed the engine Browser also carries `browserStartup`: the startup its
adapter reported before the first model request (Codex today), or null when it
reported none, so an armed Browser that was only prepared never reads as connected.

## 4. Routing

Routing is `Pool + Primary + Routing Goal`:

- selected harness ids are the eligible pool;
- `primaryHarness` is a bias/ordering hint, not a privileged semantic role;
- one explicitly selected harness becomes the effective primary when no explicit
  primary is supplied; an explicit primary must belong to the selected pool;
- `routingGoal` is recorded as `TaskContract.budget.routing_goal`, default
  `auto`; the other goals are `quality` and `economy`. The v1 portfolio ids
  have no aliases and fail at every boundary.

The single-route read-only mode (`ask`) chooses one route from the eligible
pool, primary first. `Agent` is a one-candidate envelope run. `ask --deep-scan`
(the old `audit --swarm` / `explore`) expands a bounded read-only pool (default
width 4, capped by `runtime.max_deep_scan_width`, default 8; see
[Main Execution Paths](#6-main-execution-paths)). Best-of-N expands the eligible pool over N candidates. Convergence rotates compatible
harnesses when a stall signature persists.

Ordinary single-candidate Auto Agent runs requesting Browser project the
already-resolved Browser receipts onto effective lanes before account quota
preflight, processing preparation, ranking and width selection. This uses
`RequestRequirementsResolver`; it never widens access or web policy. Request,
Settings and inherited thread pools, credential pins, explicitly supplied or
inherited primaries, multi-candidate runs and convergence keep their existing
selection semantics. A configured default primary remains a bias among eligible
lanes; if Browser compatibility excludes it, `route.primary.diverged` reports
`capability_incompatible`, and `route.pool.degraded` records the actual access,
web or capability cause. Ordinary account readiness, quota and billing checks
remain in force; a later refusal never restores an incompatible lane. The
selected-pool Browser assertion remains the final backstop. The macOS app copies
a Settings primary into a new thread's sticky primary, which remains outside
this Auto projection. The run-detail timeline exposes the exact drop detail;
the app's primary note uses the coarse reason, while human CLI progress names
only the omitted harnesses (JSON/NDJSON retains the complete events).

Route resolution is honest about membership. An EXPLICITLY selected lane that
becomes ineligible (unavailable, no manifest, wrong access profile, incompatible
web policy, unsupported attachment, or unable to perform the intent) is a loud
typed refusal at preflight that names the lane and the gap — never a silent
substitution. An AUTO pool may drop such a lane, but the resolver NEVER refills a
dropped lane's slot by duplicating a surviving harness (the self-race class that
faked Best-of diversity): effective width clamps to distinct survivors and the
omission is disclosed once via a `route.pool.degraded` event carrying the
requested-vs-effective harnesses/width and every dropped lane's typed stage. A
profile id shared across harnesses creates an implicit AUTO pool: a typed quota
refusal removes only that lane while a sibling survives, whereas an explicit
pool (request, sticky thread or Settings) remains strict even if an account check
fails at the last gate before adapter handoff. A named harness is not an
account pin: the ordinary Auto Ask rule below may still admit its one dated try. An exhausted primary keeps its original typed terminal
if no fallback survives admission and ordering. A
pool smaller than `N` with NO drops is still a legitimate best-of-N on the
available harness(es); deep-scan likewise repeats a surviving harness for scout
coverage, since its width is distinct slices, not distinct harnesses.

A thread carries sticky routing so the chat surface stays a thin gateway: a
`Thread` persists `primary_harness` (which harness answers in chat) and
`eligible_harnesses` (the pool Best-of runs — one candidate per harness, so its N is
the pool size). A turn inherits both unless its request overrides them
(`POST /v2/threads/:id/turns` accepts `primaryHarness` / `harnesses`); precedence is
**turn body > thread sticky > engine default** (config `routing.primary_harness`,
otherwise an auto-pool of doctor-OK default routes plus harnesses with enabled
account rows; a selected row must pass exact profile preflight). All
ordering/validation stays in the engine —
`primaryHarness` is only pinned first, and an EXPLICITLY-selected primary outside
the selected pool fails loudly (the engine rejects it). A single-item explicit
pool infers itself as the primary (no duplicate `--primary-harness` needed); a
MULTI-harness pool whose CONFIGURED default primary is absent, with no primary
pinned, is a structured ambiguity refusal that names the pool, the missing
primary, and the exact `--primary-harness` flag to add (GH #25) — never a silent
reroute. An INHERITED sticky
primary that no longer fits the pool is instead dropped by the thin gateway
before the turn is enqueued (so a stale bias never forces routing). Surfaces just
set the sticky values (`POST /v2/threads`, `PATCH /v2/threads/:id`) and send DTOs; they
never route.

Harness availability is determined by discovery + route-specific readiness +
capabilities: `available` alone is not enough. A genuinely profile-less/default
route joins the Auto pool only while doctor-`ok`; an explicitly selected one may
also be `degraded` and then runs only the intents its doctor still enables, with
its reasons disclosed. Harness status carries both answers: `routableIntents` is
Auto eligibility and `enabledIntents` is explicit-selection eligibility, so a
surface offering an explicit choice reads `enabledIntents` (#133). An exact
account row may instead admit its harness
after that selected profile passes readiness, quota, and model preflight, even
when the default store is unavailable. Either route must expose the selected
mode's intent (`explain` for Ask, `audit` for Ask's `--deep-scan` sweep,
`implement` for Agent/repair paths, `plan`, etc.) and support read-only when the
mode requires it. Answering needs no file access, so `explain` does not depend
on `read_files`: a route that cannot read files (raw API) answers Ask without a
project, while a project-scoped Ask or Plan on it refuses before dispatch as
`cannot read project files: ask without a project or choose a harness that
reads files`, because those prompts carry a path atlas, never file contents.
Automatic selection omits such a lane with that reason, and a Council resolves
its pool through this same admission, so neither a draft nor a merge of a project
plan runs on it. Public Plan requires a project scope, so text-only planning there
is Ask without a project; the engine's own no-project Plan stays admitted. Change
review needs file reading too (INV-042), so the raw manifest and doctor declare no
`review`: an explicit reviewer panel refuses such a route and the automatic panel
skips it, both naming `cannot read the candidate evidence files itself`, before
any model check or request. The automatic panel tests this first; the explicit
panel resolves the entry's account first, so an account refusal can be the one it
reports. `audit` still requires `read_files`. Surfaces keep aggregate/default doctor evidence distinct from
exact-profile evidence and routing gates on the identity actually selected.

Attachment and Browser request admission (requests with neither skip it) uses
execution's pool projection and candidate membership: the request's pool (a thread
turn carries its sticky pool), else Settings `routing.eligible_harnesses`, is
strict; otherwise Auto membership comes from host status, enabled account rows and
a pinned profile's harnesses (`orchestrator/route-admission.ts`). One precedence
owner resolves the profile for admission and the run: an explicit per-turn id
wins, explicit `null` clears the thread pin for that turn (the run still keeps the
thread's durable account binding), and omission inherits it. Admission checks
static facts only. Missing, disabled or wrong-harness pins and unavailable lanes
refuse with 400 `harness_unavailable`, including an empty Auto candidate pool.
Every explicit-pool lane must accept each mandatory attachment; Auto may drop
incompatible lanes. This uses the declared harness input classes. Raw HTTP
attachments keep their native wire on the selected endpoint; known modality
omissions are advisory from the per-spawn catalog read without an extra lookup.
The serving Codex app-server proves the effective model and media modalities
before writing a native audio turn, in addition to that static pool admission.
The [run attachment contract](INTEGRATIONS.md#document-ingress-and-resource-references)
describes the separate forms and their receipts. Remaining lanes with ambiguous
platform bindings refuse with
409 `credential_profile_ambiguous`; Browser needs one effective remaining lane
under its access and web declarations. One bounded asymmetry remains: Browser-only
Auto on Windows can reject ambiguous AGY rows that execution would have dropped
as unready. Admission deliberately does not probe readiness to resolve that edge.
Account readiness, quota and model admission belong to the run (owner decision),
so a named profile admits its harness even when the default store is logged out.
An accepted run whose selected account is not ready fails after run preparation
(artifacts, Git boundary and any in-place snapshot) and before any provider
starts; run-level Exact Retry replays the same request. A direct
`POST /v2/runs` carrying `threadId` is refused before admission reads that thread.

Read-only routing additionally re-derives the env-sensitive readiness
evidence in the run's own resolved context: a read-only run spawns inside a
scoped throwaway HOME, so the router resolves that context ONCE (a typed
`ResolvedRouteContext`), points a source-targeted readiness probe
(`gateway.routeStatus`) at each surviving candidate with the exact env/cwd
the run will receive, and the same context object then feeds `spec.env` at
spawn. Discovery and manifests stay host-level (`statusAll`); readiness
evidence gathered in an env the run never executes in is not evidence and
can no longer admit a route whose auth truth dies inside the scoped env.
Credential transports must be env-portable or honestly refused (INV-067):
claude.ai credentials live in the macOS login Keychain, which a scoped HOME
hides. Only the Claude child receives a disposable nested HOME with one
declared host bridge: `Library/Keychains` points at the user's login Keychain;
`CLAUDE_CONFIG_DIR` remains the exact Claudexor-owned default/profile config
dir, so Claude itself selects the correct independently-keyed credential item;
ordinary `~/.claude` is never used. The generic
envelope HOME (and every other harness) remains unbridged, all writable Claude
state stays in the disposable child HOME/config dir, and disposal removes the
bridge. No credential is read, copied, exported, or persisted by Claudexor.
The shared AccountsSurface's per-row `Log in` / `Manage` action is the sole
product UX and rides the daemon-owned Native setup job; the pre-existing
setup-token route is an advanced CI transport, not a separate account/setup
surface. Codex is
portable by construction (file-only `CODEX_HOME` seed, INV-061).

Harness manifests carry capability booleans the engine consumes (intent
gating, knob support, the interactive-channel gate) and a small structured
`capability_profile` limited to what is actually read: auth sources and
credential transports, isolation containment, the honest readonly mechanism,
and finite `attachment_inputs` declarations (the never-consumed execution-surface/session/output
subtrees were deleted in the stabilization triage — a declared capability with no
consumer is a staged field). Capabilities are data-driven and declared by the
adapter: `effort_levels` + `model_effort_levels` (+ the
`effort_levels_verified_against` freshness note) and `known_models` (+ the
`known_models_verified_against` freshness note) as the manifest model truth
source, judged under the harness's own `model_inventory_absence` declaration
described in the model-governance section above: strict where the harness
declares its lists complete, forward-and-disclose where it declares them
advisory — there is no silent pass-through tier either way.

Reasoning effort is an OPEN vocabulary, mirroring the vendors: codex types its
own `ReasoningEffort` as any non-empty value the model advertises, and Claude
Code's ladder belongs to the INSTALLED binary (2.1.89 stops at `max`; 2.1.165
adds `xhigh`). So `EffortHint` is a bounded lowercase slug rather than an
enum, and the PRIMARY ORDERING AUTHORITY is the vendor's own advertised
sequence. Vendors return their levels already ordered
weakest→strongest (codex `app-server` `model/list` →
`supportedReasoningEfforts` per model; the `--effort` line of `claude --help`),
so a model's ladder is its own ordered list, a harness's ladder is the
positional merge of its models' lists (`mergeEffortLadders`; the Swift
`EffortLadder` merges the manifest's already-ordered arrays the same way), and
a level's rank is its position in that merged order — which is what lets a
brand-new vendor level sort correctly with no code change. Should two models
advertise contradictory or incomparable orders, the resolver refuses
cross-model substitutions rather than treating display order as rank.

`EFFORT_PREFERENCE_ORDER` (`none < minimal < low < medium < high < xhigh < max <
ultra`, the one row every Claudexor client speaks) is NOT a second rank table
and never replaces the vendor's order. The resolver consults it only to PLACE a
requested word that the route's own ladder does not list at all: `ultra` on a
Claude binary that stops at `max` resolves downward to `max`, and `none` or
`minimal` on a ladder that starts at `low` resolve to that known minimum. A word
the vendor ladder does list is always ranked by the vendor (`ultra` on gpt-5.5
clamps to `xhigh` because a sibling Codex model lists it, with no shared-order
claim). Placing a word declares neither that the vendor supports it nor that two
vendors' levels of the same name are of equal quality: only a level the final
route itself advertises is ever submitted, and the receipt's `reason` states
that the shared order did the placing. The fallback merges the shared words
from the same RAW vendor lists (`effortLadders`), so contradictory orders among
comparable words disable it instead of being masked. Extra vendor-only words
do not disable placement onto the advertised/shared intersection: `ultra` on
`low, medium, high, turbo` resolves downward to `high`, never to the unranked
`turbo`; a floor uses the weakest comparable advertised level. Adapters
discover what is really advertised at discovery time and fall back to a
recorded snapshot (stamped vendor data, kept in its captured order) when a
probe cannot answer, so a probe failure costs freshness, never the run; both
probes are cached, and `scripts/model-hints-freshness.mjs` WARNS when the live
ladders disagree with the snapshot. Codex model membership is account-scoped,
so its recorded fallback covers the union of verified account catalogs: every
live model must match its recorded ladder/default, while a recorded-only model
does not make another account stale. Effort ceilings are per MODEL, not per
harness (gpt-6-astra and gpt-5.6-sol take `ultra`, gpt-5.4 stops at `xhigh`), so
`effortLevelsForModel` narrows the harness-wide merged ladder for the routed
model on the native session surface. The shared normalizer passes an accepted level through verbatim,
resolves a known unadvertised preference to the strongest supported level not
above the request. Only when every supported level exceeds the request may the
known minimum be used. Display tie-breaking between incomparable vendor chains
is not rank evidence; unknown order never authorizes a guessed substitution.
ONE resolution result per route feeds everything downstream: the arg builder
sends the receipt's `submitted`, the disclosure event describes the same
receipt, and `downward`/`floor` are judged on the order that actually chose the
level — so the native flag and the recorded receipt cannot disagree. WHICH LAYER clamps is part
of the contract: `discover()` probes the DEFAULT native harness home, so the
manifest carries the default account's ladders, while codex advertises per
ACCOUNT and every credential profile and API-key route runs under its own
`CODEX_HOME`. Run preflight therefore forwards the original preference
unchanged even when default-account discovery lacks it. Native effort adapters
(Claude, Codex, the ACP client) resolve only after the account, model and
harness are bound. Settings writes and reviewer admission preserve these
preferences too. On an adapter without any effort carrier a settings WRITE
keeps its typed validation (a refusal before anything is stored, never lost
paid work), while a run or a review is never lost to it: a harness that
declares no effort controls keeps the preference in the receipt as `omitted`
and discloses it — an unknown word included, which is noted as outside the
shared order rather than refused — and only a reviewer ladder that exists and
cannot place the word still refuses an explicit panel entry or drops an
automatic one with disclosure. Cursor and Antigravity carry the level inside
the compound model id and declare `--model` as their effort carrier: given an
effort preference, `prepareProcessing` selects the listed variant of the
requested model's family from the inventory of the account that will run (the
family is the id with exactly one shared-order level token removed; `fast`,
`thinking` and every other token stay in the key; a family exists only when
that account lists two or more levels; the level is placed by the shared
preference order alone, the vendor's list order being a menu, never a ladder),
so `grok-4.7-high` + `max` runs the listed `grok-4.7-xhigh` and
`gemini-3.8-flash-low` + `max` runs `gemini-3.8-flash-high`. Without a
preference the id is sent as written. The requested id stays in
`spec.model_hint` / `attempts[].requested_model`; the final id is the
processing receipt's `submittedNative` (the `--model` argument, the native
truth gate's second check and the telemetry `model_mismatch` baseline); the
level receipt is that preparation's `EffortResolution` (`parameter: --model`,
`source: account_catalog`, `submitted` = level token), recorded once by the
engine's spawn gate or the reviewer dispatch — never a second `omitted`. An
ambiguous id (two level tokens), a family-less id, an unknown word, an empty or
unread account list (Antigravity: no pinned account; the static hint list never
authorizes a rewrite) keep the id unchanged with an `omitted` receipt and a
note; nothing refuses. A `family/<key>` model (owner decision 2026-12-03) is
the separate, explicit form of the same choice: the key is that family, the
level comes from the run's effort, and the same preparation picks the member
the running account lists (`core/model-families.ts`, the one owner of family
discovery for both the spawn and the `modelFamilies` an account catalog
publishes). No effort, an unread or empty list, no member, two ids for one
level or members disagreeing on a KNOWN window, route or modality refuse it
before the task is sent; an inventory read may already have run
(`ModelFamilyUnresolvedError`, code `model_selection_required`);
a Cursor fast pair may not change a known window either, and an unknown window
stays unknown. Routing-time preparation only defers that refusal to each
spawn and reviewer dispatch, which re-prepare from their own account, and the
adapter refuses a selector that still reaches its `--model` argument. The
selector stays the requested model; it is never sent or stripped to the key.
Its level is the harness's run effort (`efforts[id]`, else `effort`); a
reviewer uses its own effort, else the run's (its scalar too when the reviewer
is outside the candidate pool), else the harness setting. A
missing or blank effort, or a word outside the shared order, refuses before any
account or catalog read. The refusal ends that lane: neither `fallback_model`
nor another harness stands in for the chosen family, and an `--attempts` or
`--until-clean` convergence stops on it. Quota speaks of the
member: an unresolved selector is governed only by a window naming the selector
(or a prefix of its key), so an account choice made before that account's
preparation (run preflight, a reviewer seat, the next account of a rotation)
judges only such family-wide windows. Once an account has prepared its member,
that account's own windows judge the member by the router's exact rule
(`quotaConstraintAppliesToModel`; a `…-high-fast` window never cools `…-high`,
a High-only cooldown never blocks a Low the account actually resolves), in two
existing seams (`family-account-admission.ts`). Run admission
(`prepareRoutedProcessing`): when the admitted account's member is spent, or
its read list lacks the family or holds it ambiguously
(`ModelFamilyUnresolvedError`, `accountScoped`), an unpinned lane is moved to the
next account of the ordinary account choice (`excludedProfileIds`) and
prepared there, each account once, re-admitted whole on that account
(`admitLaneAccount`: route, billing verification, native pin and its own
one-attempt Ask readiness). If none serves, the tried accounts and the ordinary
choice's rows for the rest decide: only absent families (the rest disabled or
incompatible) leave the first account to its spawn gate's typed refusal; a
spent member on the one account the lane may use (pinned, profile-less, no
other admits) is that account's quota refusal, code and reset kept; otherwise
the ordinary pool verdict over all of them (`credential_pool_exhausted`,
earliest reset or unknown; a not-ready account, also one an Ask's readiness
rule refused, is a cause whose windows set no reset; an absent family is no
quota cause), recorded once as `route.account.pool_exhausted` with that reset.
When the ordinary choice refused an Ask because an account's sign-in check was
inconclusive, that retryable readiness refusal stands instead (INV-135): no
reset and no pool event, its message naming each tried account's own cause.
Stop ends the choice with no verdict.
Like an ordinary preflight refusal, an implicit multi-harness pool omits that
lane and an explicit pool refuses.
The spawn gate (`runModelGovernedRoute`) re-judges the member it prepared: the
same verdict is an account-scoped dispatch refusal (`subscription_window_exhausted`
or the reopening-unknown code; `model_selection_required` for an absent family),
recorded as the try's pre-progress death, so the existing structural rotation
tries the next account, which re-prepares and is judged at its own gate. A pin,
a `fail` limit policy, a try that already acted and an exhausted pool keep
that typed refusal terminal; a request error (malformed selector, no or
unplaceable effort, an unread or empty list) is terminal without walking the
pool. The router's admission and Cursor's limit scope use the prepared
`submittedNative`; native ids keep their existing matching. A reviewer seat
uses the same verdict: the panel's admission (`prepareReviewerProcessing`,
before candidate cost) moves an unpinned seat whose account lacks the family or
has its member spent to the next account of the ordinary reviewer account
choice (`excludedProfileIds`), keeping its effort, processing preference and
paid policy. When the pin's account, or every eligible account, already has
its own member spent (or lists no such family), that known refusal (the same
verdicts as run admission) ends the run in the reviewer preflight before any
candidate for an explicit seat; an automatic panel discloses and omits that
family and tries the next (an unread list stays deferred). Standalone and
sealed diff review admit their seats the same way, except that a seat's
untyped preparation failure (native or family branch) is left to that seat's
own dispatch on its own account: that seat records `INSUFFICIENT_EVIDENCE`,
the others still answer, and only a typed quota, budget or configuration
refusal or an unserved family (its pool verdict included) refuses the panel; Agent review refuses on any
failure before candidate cost. Each actual reviewer dispatch re-prepares on the account that runs
and judges that member against that account's quota before the panel's own
admission (`withReviewerFamilyGate`): a window first seen there refuses that
seat with nothing sent, without moving it. Quota evidence comes only from an
injected reader: the daemon's, or in the standalone `claudexor review` a
[read-only reader of the daemon's journal](#rules-for-single-accounts). That
command keeps its independent process boundary (FEATURES engine/profiles). A
continuation that inherits a selector keeps it unpinned and
keeps each family lane's frozen selector (one a Settings default chose too) and
effective effort unless the caller sends `model`/`models` (which replace the
whole inherited model group, every lane), or an effort for it (a
scalar `effort`, or that lane's `efforts` entry; from the predecessor's frozen
`routing_models`/`routing_efforts`, else its accepted request; native lanes
unchanged). A
continuity summary (cache miss only) on a model-id effort carrier (Cursor,
Antigravity) prepares the current attempt's model, selector or native id, at
that attempt's effort on its own account (one catalog read), never sending an
id an earlier receipt or another account chose, and keeps the mechanical
collapse when that account's quota refuses a family member. Account catalogs publish `modelFamilies` only to a request with
`includeModelFamilies=true` (`view=accounts`); the same observation without it
keeps the released strict catalog shape.
A Cursor `context/<context>/<level id>` model chooses one exact context window
and level (`schema/model-context.ts` owns the codec, `core/model-contexts.ts`
the refusals). An adapter implementing `modelContexts` expands it at spawn to
`<key>[context=<c>,reasoning_effort=<level>]` without choosing a processing
variant or looking up a different level. The normal account and model checks
still apply. No inventory establishes the price of this explicit native choice
(`source: cursor_context_selector`): omitted and explicit processing preferences
both use unknown-cost admission and settlement. The identical literal native
argument gets the same price treatment but retains native selection semantics.
At reviewer dispatch, including
standalone and sealed reviews without a lease, a zero paid budget or
`paid_fallback: never` refuses a context seat whose inclusion is not proven.
A run-supplied selector takes precedence over a saved effort; a saved selector
without an effort supplies its own. An explicit effort must match its level
(`resolution: exact`). A malformed selector, a contradicting effort or a
carried `submittedNative` naming another id refuses with
`model_selection_required` before the task is sent. A settings write checks the
merged model and effort together. An implicit pool drops the conflicting lane;
an automatic reviewer panel skips the conflicting seat. Every other harness keeps
`context/...` an ordinary manual id. The selector stays `model_hint` on every
path (governed spawn, reviewer, continuity summary, a `continueFrom` successor,
Exact Retry, and decision rerun). Continue and Exact Retry recover a missing
recorded level from the selector, not newer Settings. For an implicitly bound
`context/`-shaped scalar, decision rerun uses `TaskContract.routing_primary`, the
original primary at input resolution, not the harness that eventually ran. A
named model on that lane shadowed the scalar; other lanes' omitted choices still
use current Settings. Without `routing_primary`, decision rerun uses the same
historical rule as Continue and Exact Retry: keep the scalar on exact
`routing_models` matches (including manual ids outside Cursor), or drop it when
there are no matches and all nonblank named choices survive in the snapshot.
Without that evidence the earlier request remains authoritative.
The quota view, account choice, admission,
rotation and continuity summary judge the same expansion as Cursor's limit
scope. The requested selector, `processing.submittedNative` and the final
attempt's vendor observation are separate evidence. A stream observation can
identify the profile and show a display name, not prove the window or billing;
string inequality with the native argument alone does not prove substitution.
Cursor persists the chosen model and Max Mode in its config folder, so after
the lane's MCP reconcile (its stale-belt
cleanup stays in the lane) the run gets `<lane>-run-<uuid>` as
`CURSOR_CONFIG_DIR`: copies of `cli-config.json`, `permissions.json` and
`mcp.json`, and the lane's `chats` (where `--resume` looks) linked in; it is
removed afterwards without following the link, while HOME, XDG, APPDATA
credentials and `CURSOR_DATA_DIR` stay. An interrupted process or a file still
locked during cleanup can leave the private copy behind; a failed cleanup
does not overturn the result. cursor-agent 2026.12.04 reads user MCP
only from `HOME/.cursor/mcp.json`, so on an account row (HOME the profile,
`CURSOR_CONFIG_DIR` the lane) that reading stays the profile's file without
the engine's injection. A context run without a Claudexor-owned config
folder refuses. A thread's ordinary Agent turn on an account gets such a folder on
any model, because its settings are the account's (the copies, injected MCP
included) and its chats the lane's. If a copy fails, nothing is spawned and the
turn ends there (`config_error`), with no retry and no other account.
A vendor "Cannot use this model" error names the sent id and
both likely causes (the account lacks that context, or the vendor's
parameterized list did not load in time). Account catalogs publish
`modelContexts` only to `includeModelContexts=true` (`view=accounts`): an
explicit read through `cursor-agent acp` (`initialize`, then
`cursor/list_available_models`, stdin closed after the one answer; no session,
no generation). The opt-in flat read also forbids diagnostic generation;
a key that needs a smoke may have no catalog here. Only a currently eligible
native account can supply the new observation. ACP offers
only models whose parameters are exactly `context,reasoning_effort` and whose
levels the same account lists as legacy ids. It never delays the ordinary
catalog. An answer (`[]` or offers) belongs to one flat observation and
program; Refresh or a credential change invalidates it. Only current waiters
share an unanswered read, so the next explicit request can try again. A
disconnect cancels that reader; the last departure aborts a pending read.
Daemon Stop ends pending opt-in reads with a retryable `503 daemon_stopping`.
The level choice never crosses fast/standard: the
existing fast-pair and paid policy run after it on the selected id. A settings
write accepts the preference for these routes like any flag carrier. Claude
uses the installed binary's accepted list and its
recorded same-provider vendor order for known gaps, and the shared preference
order for a word neither lists; no ordering can authorize submitting a value
absent from the current accepted list. Snapshot
fallback authorizes values only on its recorded CLI version. An unverifiable
knob uses the current vendor default with an explicit omission receipt; known
absence and unknown capability remain distinct. A request that neither order
can place against an available nonempty ladder refuses before generation; the
ACP client refuses it before spawn instead of forwarding a flag the vendor CLI
would reject. The CLI help, the MCP tool
schema and the macOS picker's ordering all derive from that single source. `doctor` validates each
harness's CONFIGURED default model against the truth source, so a broken
default (e.g. a model the CLI cannot run) is reported honestly instead of
masked by a smoke that used a different model, and the same verdict rides
the harness status DTO (`configuredModelCheck`) into the Settings UI.
The reusable `EffortResolution` schema records `requested` (the original
preference), `submitted` (native option or explicit null omission), `resolution`
(`exact`, `downward`, `floor`, `omitted`, `unverifiable`, `rejected`), `source`
(the resolution authority), and `parameter` (the native carrier, null if absent).
`observed` and `observedSource` stay null unless a provider field, or a native
agent's own record of the turn it ran, reports effort; submission never becomes
observation. Existing dispatch/lifecycle evidence still
determines whether the prepared option was physically sent. The receipt is
optional on historical records. Model operations retain `effortResolution` in the
existing `ModelCallResult` resource only when creation opted into
`captureEffortEvidence=true` (see [model operations](#caller-owned-model-operations)).

Runs record it as `attempts[].effort_resolution` in
`final/telemetry.yaml`, carried through `HarnessEvent.effort_resolution`. The
attempt retains the final native execution's receipt after account rotation.
Codex model results obtain observation only from Responses' `reasoning.effort`;
`appliedOptions` keeps its existing provider-echo meaning. Session adapters do
not claim an observed effort, except Codex's exact `reasoningMode` (below). Its
receipt describes the run's newest own root turn: the one the `turn/start`
reply named (on a fresh thread, the first), then each root turn started after it.
Only that turn's rollout `turn_context` with the same turn id, a local agent
record rather than a provider field, supplies the observation. A newer own turn
resets it and the adapter's per-event model observation to unknown; the run's
`observed_model` remains the first model reported in the attempt. Adaptation
disclosures, including an exact effort
selection that changes a `--model` id, are status/log events and
never injected assistant messages. These fields add no operation, generation,
retry, account-selection or budget authority. A rejected final-route preference
ends that attempt without account rotation, model/harness fallback or repair retry;
ordinary availability failover retains its existing policy.

Cursor's stream names its model by the vendor's display label (`init.model`,
for example `GPT-5.5 High`), while runs request and send the listed id
(`gpt-5.5-high`). `attempts[].observed_model` keeps the raw string. Beside it,
`attempts[].observed_model_catalog_match` records
`{label, id, source: account_catalog, profile_id}` when the account catalog
that the same spawn's processing preparation already read lists exactly one
live row whose label is byte-identical to that string and no other row uses the
string as its id; `profile_id` names the account whose catalog answered (null
for engine-default credentials). The per-spawn model gate is the only author:
it stamps `HarnessEvent.observed_model_catalog_match` on that spawn's events of
the same profile and strips any value it did not compute. The attempt takes the
proof only from the event that set its first-wins `observed_model`, so a later
try, another account or the requested model never supplies it, and the label
is never trimmed, case-folded or fuzzy-matched. The proof then lasts only while
that event's native try is the attempt's latest and no later event names
another model: when the Agent or Ask/report loop starts another try of the
same attempt (an in-run continuation, a transient retry or a rotation to
another account), the proof is dropped, because the later try may run another
model or report none. A retried attempt therefore stays unverified even when
every try reported the same label; only when no earlier try reported any model
does the first try that reports one supply both the string and its proof. The
`run.continuity` receipt still names each continued try's own model.
`observed_model` itself stays first-wins and can name an earlier try's model,
a pre-existing limit shared by harnesses whose streams report listed ids. A
reader verifying the attempt's model still requires `label` to equal
`observed_model` and `profile_id` to equal the attempt's last-wins
`profile_id`. Every other case leaves the field null and the model unverified: an
empty or failed catalog read, an unmatched or duplicated label, a label that is
another row's id, and a harness whose preparation supplies no catalog. Internal
reviewer and continuity-summary spawns run outside the per-spawn gate, so their
observed models carry no proof. A null field only means no proof exists, and
readers do not treat it as a mismatch. Reusing the preparation's read adds no
vendor call; admission, routing, inventory-absence policy and
`auth_route.model_mismatch`, which compares the reported string with the model
id prepared for that adapter call, are unchanged.

Codex raw model calls expose ordinary inference efforts, while the native CLI's
`ultra` selector also owns automatic task delegation. The raw adapter excludes
that agent-mode selector from `reasoningEfforts` and retains the vendor's original
`reasoningEffortPreferenceOrder` internally through operation-local catalog parsing.
The existing preference resolver chooses the strongest accepted generation effort
not above the original request in that vendor order (currently `ultra` → `max`
for Astra), with a downward receipt and no claim of native delegation. It does
not copy the CLI's underlying per-agent effort or invent a replacement ladder.
A word no verified catalog model lists is placed by the shared preference order
exactly as on session routes, and the receipt says so.
Both public catalog views project the internal order out, preserving their object
shapes. Native session Ultra remains unchanged and is implemented by the CLI.
For an explicit unlisted raw model, ordinary effort is submitted unchanged with
adapter-sourced exact-submission evidence and unconfirmed capability; no sibling
ladder is borrowed. Raw Ultra without a known generation ladder is an unsupported
option, since a raw call cannot perform the native agent's automatic delegation.

Managed catalogs also carry optional `reasoningEffortsVerified` on `ModelCatalogEntry`:
true records a fully parsed vendor array (including known empty), while false or
historical absence prevents an incomplete catalog from claiming known absence or
authorizing a substitution. Native Codex likewise retains explicit empty arrays
separately from missing metadata on a listed model. The unnegotiated model-catalog
HTTP view omits this new field; the account view retains it. Session adapters keep
their existing unlisted-model effort resolution; raw calls use the rule above.

Manifest `auth_modes` and `capability_profile.auth.preferred_source` describe
possible source availability only. They are not readiness. UI, routing, and
reviewer selection use doctor status, enabled intents, and smoke/conformance
checks; a key/session source that fails doctor remains degraded or unavailable.

External context is a typed policy, not a prompt heuristic. `TaskContract`
records `requested_profile` and `effective_profile` under `access`, plus
`external_context.policy` (`off | auto | cached | live`), `web_required`,
`effective_mode`, and `tool_permission_policy`. CLI passes `--web` into the same
contract that Control API and macOS use. Web policy is a manifest capability
(`web_policy: native | tools | uncontrolled | none`): `native` is a config
surface (codex), `tools` is permissioned tools (claude), `uncontrolled` means
the harness can reach the web but exposes no enforceable switch (cursor,
opencode today) and is incompatible only with strict `off`, while `none` means
no web at all and is compatible with every policy. Ordinary run construction
stores `web_required=false`: `auto`, `cached`, and `live` are optional
preferences, so a route may use web, lack it, or have a native approval deny it
without becoming ineligible or failing the run. Only `off + uncontrolled` is
excluded from the pool; explicit selection fails before the harness starts and
tells the caller to enable web or choose an off-enforceable harness. Per-route
upgrades (Claude has no cached web index, so `cached` runs as `live`) are
disclosed via `policy.web.upgraded` events and recorded in telemetry. Adapters
map the policy to native controls: Claude Code gets explicit
`WebSearch`/`WebFetch` allow/deny arguments, Codex gets its `web_search`
setting, and Cursor has no web switch, so a run lane under `off` refuses it.
Cursor's access arguments are `--sandbox enabled --trust` plus Ask mode for
`readonly`, with `--force` (which also approves Cursor's own web tools) whenever
web is not `off`; `workspace_write` passes `--force --sandbox enabled --trust`,
`full` passes `--force --sandbox disabled --trust`, and `inherit_native` passes
only `--trust`. Ask mode withholds Cursor's write and shell tools, a vendor tool
allowlist rather than a declared OS file boundary. None of these web controls is
a network switch: the vendor API connection stays open and an allowed shell
command can still reach the network. Each spawn records what was prepared for its
route ([route controls receipt](#route-controls-receipt)).

`access=full` (unsandboxed) requested by an operator at a surface additionally
requires `allow_full_access: true` in the USER-LEVEL trust config
(`~/.claudexor/v3/trust/<repo-hash>.yaml`); versioned repo config can never
self-grant it, and the violation is a loud routing error naming the resolved
trust path, not a silent downgrade. A run marked `execution.delegated` is driven
by an external orchestrator that owns the workspace and carries its own
authority: it needs no separate trust record, and its effective profile is still
recorded as `full` on the immutable contract. `claudexor trust` is
the writer for that file (`--allow-full-access`, `--revoke-full-access`,
`--access-default readonly|workspace_write`). Per-harness engine defaults
(`harnesses.<id>.enabled/default_model/effort/web/max_turns/max_rounds/
tools_allow/tools_deny/fallback_model` in the global config) gate pool
membership and seed per-route run specs; knobs a manifest does not support are
disclosed as `ignored_settings` on `harness.started`, never silently dropped —
the Control timeline projection carries the list (the `ignoredSettings` field on
`ControlTimelineEvent`) and lifts the row to `warning`, and human CLI `follow`
appends a warning suffix, so an ignored cost/safety bound is never an invisible
benign start.

Model choice is harness-scoped end to end. A run carries a per-harness
`models` map (harness id → model id); the scalar `model` convenience expands
to the RESOLVED PRIMARY only and is rejected when no primary is resolvable —
it never fans out to a pool. At initial normalization the engine FREEZES each
known lane's config-derived `default_model` and `effort` into the resolved
route exactly like an explicit input, so the TaskContract records them
(`routing_models` + `routing_efforts`) instead of leaving `{}` that a later
retry would re-resolve against changed settings. Exact Retry replays those
frozen values, so a run made on a settings default stays reproducible after
the default changes (QA-035); an inherited native speed is kept the same way
from the source run's frozen routing-time intent (Processing and account catalogs); the resolved map is what route-spec building
reads; per-attempt overrides
(budget downgrade to `fallback_model`, fallback retry) sit on top unless the
caller opts into `strictModel: true`. For a strict `POST /v2/runs` or
`POST /v2/threads/:id/turns`, send `harnesses: [H], primaryHarness: H, model: M`.
The engine keeps that task route on retry, without selecting another harness
or applying a local fallback model. Existing account rotation within `H`,
credential pins, native aliases and budget admission still apply. Before
requiring strict routing, check `GET /v2/agent-capabilities` for `strictModel`
in `runControlKeys`; absent support is not permission to retry without it.
On such a strict run, `reasoningMode: "persistent"` (listed in `runControlKeys`;
a harness declares `reasoningModes`) is Codex's native Persistent mode as the
whole effort choice: `effort`/`efforts` are refused beside it, and it is never
ranked, clamped or dropped. The run gate checks only these parameters and the
transport (exec cannot prove the mode); the serving app-server alone admits it.
On the resolved subscription route its complete `model/list` must hold exactly
one entry whose served `model` slug is the requested model, with the mode listed
(a matching `id` alone proves nothing), and its thread reply must echo model and
mode before `turn/start`; the started turn then carries the `exact` receipt. A
refused, malformed or mismatched answer fails that native try before a task is sent
(`codex_reasoning_mode_unconfirmed`, a `rejected` receipt that submitted nothing,
its `source` the adapter or the serving app-server). The refusal is reported
before waiting for process cleanup; a missing method before `turn/start` keeps its own
`codex_capability_unsupported` beside such a receipt, while a process failure or
Stop keeps its own report. [Missing chat recovery](#codex-missing-chat) must
prove the mode again. Only a Persistent run maps native sleeps, and its sleeps and
steering reach only its own root turn running where they arrive. A final answer
must come from that turn too. If `turn/start` names no turn, an exact fresh
run takes its anchor only from starts accepted by the tracker after dispatch,
excluding rejected repeats of earlier starts. In the same case a resumed run
records the mode but no turn ID. An exact turn that completes
without an attributable answer reports an error instead of earlier narration. Exact Retry
replays it. A `continueFrom` successor must request the mode again; thread turns
and deferred messages cannot carry it.
Raw model operations refuse `persistent`.
The run receipt separates the request, deciding adapter handoff, and reported
model. Selection is not handoff; handoff is not vendor acceptance. The engine
binds a harness change to the dispatched attempt and names its actual predecessor.
A race winner is not a fallback; missing evidence (including old records) is
unknown. Auth mismatch compares the named auth attempt's own last send and report.
A model alias or missing report does not prove engine substitution. A route whose
request must name a model (raw API, `modelRequirement`) has no default of its own:
below the run and the saved default only the operator's instance choice applies (an
instance argument, else that instance's own variable, frozen the same way and judged
like any explicit model). With none of them the lane is refused
`model_selection_required` before any catalog read or request, or omitted by Auto
with typed stage `model`. A blank value was never a choice, and no other model or
route stands in. Sending the instance choice is disclosed by one status line naming
its source and by the doctor's `instance_model` check. Every
explicit model — per-run, settings default, fallback, reviewer — must pass
the harness's model truth source wherever that source can prove absence (live
`models()` inventory, else manifest `known_models`; an authoritative harness
with neither refuses explicit models; an advisory harness forwards, see below):
enforced at settings write (400), run preflight (typed failure with artifacts before any
CLI spawns), immediately before each routed spawn against that attempt's exact
profile, state, cwd, and auth preference, and both reviewer-panel paths. A pinned
profile answers its OWN inventory through the same route resolver the run path
uses, so preflight and spawn always name one account. A profile-less automatic
route is enumerated with the same `auto` the adapter will resolve and the spec
reaches the adapter unrewritten: the gate reads the run's identity, it never
decides it, and an undecidable route is the vendor's refusal to make, not the
gate's.
The same rule decides what a list may refuse with. A list always proves
PRESENCE; whether an absence from it is proof too is the HARNESS's declaration
(`model_inventory_absence`), and it governs the live inventory and the manifest
hint list alike — the hints are one day's memory of the same vendor menu, so
they can refuse no more than the producer can. `advisory` (claude: the picker
is an alias menu of one binary version plus the account's bootstrap rows;
codex: `model/list` carries no provenance and the CLI substitutes a bundled
default list when its remote fetch times out; cursor: `--list-models` is a
fail-soft menu blind to routing variants; agy: an account menu with
no completeness guarantee; copilot: `session/new` config
options are an optional per-session menu over unverified hint rows) makes
an unlisted EXPLICIT model undecidable, so every gate forwards it
byte-identical and the vendor decides.
Each admitting consumer says so once: the settings write persists the model
and its read-back carries the admission in `notes` (the CLI prints it), the
doctor's configured-model row passes with the note in its detail, and the
per-spawn gate discloses a status event; preflight stays silent, so one spawn
speaks once. `validateModel` takes the list, its source and the declaration
with no defaults, and `checkHarnessModel` in the CLI registry is the one owner
of that triple for the settings, doctor and catalog gates. No list is ever
substituted to admit a model, and the automatic reviewer panel keeps its own
skip-at-zero-cost contract whatever the harness declares. The residual is
disclosed rather than guessed at: a vendor CLI refusing a forwarded model
surfaces as an untyped error carrying the vendor's text, and a mistyped model
on an advisory harness costs one spawn.
Every gate reads a live list through core `readModelCatalog`. A producer that
can tell a failed read from an empty catalog (raw-api, through `modelCatalog`)
answers a complete catalog or a typed failure: `no_credential`, `auth_rejected`
(HTTP 401/403), `http_status`, `network`, `timeout`, `malformed` (one invalid
row, or a `total_count` that is not a count or is smaller than the rows
carried) or `incomplete` (a `links.next` page, or a `total_count` larger than
the rows carried). OpenRouter answers its full list when neither `offset` nor
`limit` is sent, which is how raw-api asks. A partial body never becomes a
smaller catalog, and the read uses the credential identity `run()` would use
for the selected profile or environment. A successful empty catalog refuses an
explicit model like any miss, without account or auth advice. A failed read is
no list at all and never reports a model absent. On an authoritative harness
(raw-api) it splits by cause (owner decision 2026-10-29 «А», INV-104): a
missing key or a rejected one (`no_credential`, `auth_rejected`) refuses the
explicit model at every gate with code `model_catalog_unavailable` (run
preflight and the per-spawn gate raise `ModelCatalogUnavailableError`, category
`auth`, not retryable; a per-spawn refusal sends nothing and the attempt keeps
it as its typed failure, never a crashed harness; the settings write answers
409 with the listing problem's `retryable` verdict and `context` (`cause`,
`httpStatus`); the explicit reviewer panel refuses after its one retry; doctor
readiness fails the configured-model row and the capability catalog reports the
configured model invalid). Every other failure (`http_status`, `network`,
`timeout`, `malformed`, `incomplete`) admits the explicit model unverified: it
is sent byte-identical on the same key and every consumer says once that it
could not be verified (the settings read-back `notes`, the readiness detail,
the per-spawn status event, the explicit reviewer panel's `review.preflight`
event). The per-spawn gate never lets such a failure erase what the run already
read: the route keeps its most recent successful typed read with the profile and
the key it was read under, and a later failed read under the same profile (or
the engine default) and the same key is answered by that read, its presence,
absences and rows, so a known window still sizes the request and an unlisted
model is still refused; its status event names the failure and the earlier
read's time. The key is the read's own non-secret fingerprint of the key it sent
at that endpoint (the `apiKeyFingerprint` that also binds key observations), so a
stored secret or key variable replaced mid-run under the same profile id is
another credential, and a read that names no key lends nothing. No other
account's read is borrowed, nothing is read again for it, and it lives only as
long as the run's route. Account or key advice appears only for
`no_credential` and `auth_rejected`. An advisory harness's failed read forwards
the model with the failure named, as its declaration forwards any miss. A
fail-soft `models()` answer keeps the meaning each consumer already gives its
`[]`.
Request-time routing variants are a harness declaration, never inferred from a
model name: `model_routing_variants` lists suffixes the provider accepts on a
listed id, each with its billing effect. Only the OpenRouter instance declares
them: `:nitro` and `:floor` may bill a service-tier rate and `:exacto` bills the
listed price, per OpenRouter's public model-variants documentation (read
2026-10-28 and 2026-10-29). That documentation lets suffixes combine in any
order, with at most one catalog variant and any number of routing variants, so
every declared routing segment after the base id is removed to find the row
whose presence and metadata apply (`m:free:nitro` and `m:nitro:free` both need
`m:free` itself listed). The request carries the original id byte-identical
and the admission note names the variant and its billing effect. Undeclared
suffixes stay admitted only by exact membership. `model_refused_variants`
declares suffixes refused in any position whatever a list says or whether it
could be read: the OpenRouter instance refuses `:online`, which runs provider
web search outside the route's `web_policy: none`, so a failed read cannot
forward it. Generic compatible endpoints declare neither list. The listing
response carries the declared routing variants as `routingVariants`, so a
surface finds a variant id's listed row from the same answer (#146).
Thread ask/plan readiness and inventory use the same durable lane HOME as the
eventual spawn, while non-thread read-only runs retain disposable state.
`/harnesses/:id/models` reports
the truth source honestly (`source: api|manifest|none` — a producer that
answered only hint rows reports `manifest`; a failed live read keeps `source:
api` with no rows and a `problem` (`model_catalog_unavailable`, typed
`context.cause`), which the capability catalog's model summary repeats (its
`claudexor capabilities` text line prints the failed read, not a count) and an
account row keeps on its availability row; rows may carry `origin`,
`resolved_model` and the catalog's declared `input_modalities` and
`max_output_tokens` — with the manifest's `verifiedAgainst` CLI-version
freshness note), and the model-hints-freshness gate warns when the installed
vendor CLI drifts from the verified version.
Candidate diffs additionally pass a typed policy gate: protected-path changes
and critical-risk diffs escalate as `NEEDS_HUMAN` findings. An accepted
escalation blocks the run only when it belongs to the WINNING candidate
(winner-only): a losing candidate's findings stay disclosed as run evidence
without vetoing a clean winner, and a winner with no review evidence record at
all fails closed into the same needs-decision block instead of proceeding as
clean. Explicit per-run `protected_path_approvals` can narrow only the
auto-protected gate/test path portion of that policy. Plans and repo config
cannot carry approvals; operator approval is always supplied on the current
run.

Large synthesis inputs are file-backed: findings + full candidate diffs land
temporarily as `.claudexor-synthesis-input.md` inside the synthesis envelope,
the argv prompt only instructs the harness to read it, and the file is removed
before every diff/gate/review (including native retries). This prevents
`spawn E2BIG` without truncating evidence or polluting the candidate patch.
A candidate without a rendered patch view (#535) is given instead as a bounded
notice, the path of a copy of its changed files and those exact changed paths as
JSON. The copy is taken from its saved candidate tree under the run directory,
never read from its workspace, where a configured gate may have rewritten an
output since the capture; synthesis is told never to edit it, and it is removed
when synthesis ends. A race keeps its candidate workspaces until then or until
synthesis is skipped (a run that ends before synthesis, for example on a review
failure or a cancellation, releases them then), because the copy's Git reads the
candidate's objects there.

Cursor and AGY prompts use the shared CLI loop's one-shot stdin. AGY omits
print flags so its native stdin reader selects print mode; AGY input over a
conservative 128 KiB limit, below the 192,000-byte cut observed on its stdin,
rides exact files in the run's `context/` named by a bootstrap that does not
grow with the input ([INTEGRATIONS](INTEGRATIONS.md)). Claude one-shot uses
text stdin; interactive/image runs retain their sole stream-json stdin owner.
Claude instructions append through an adapter-owned UTF-8 file, removed when
the child ends, never through argv or user-role text (`instructions-file.ts`).
Codex owns one native
`app-server --stdio` JSON-RPC child per native try. Its stdout uses the shared
process reader's opt-in LF framing: U+2028/U+2029 inside JSON strings remain
payload, not frame boundaries. The reader searches each chunk once and joins a
fragmented frame once, at its LF. Natural EOF delivers an unterminated final
frame (a malformed one fails the run); the post-exit drain's forced closure
drops it. Every Codex
adapter run, in any mode or reviewer role, opts in. Raw `/responses` model
operations are HTTP and read no child stdout. The auth-refresh app-server
child, the shared CLI run loop and other protocol line readers keep their own
framing (`docs/BACKLOG.md`, #484 siblings).
The adapter keeps the run
active while a native turn, active goal continuation, or run-owned background
terminal exists. Native thread/turn ids are control handles, not durable engine
truth; the engine store remains authoritative. Stop pauses an active goal,
interrupts the exact stored turn id, terminates only background terminals whose
item ids were observed in that run, verifies quiescence, then reaps app-server.
The managed Codex app-server preamble uses an optional `config/read` for the
effective window override, followed by a bounded, same-environment native catalog
read for the selected model (`app-server-context-window.ts`). Their limits
(`reading-deadline.ts`) count a stretch in which the daemon's event loop is blocked
as one 100 ms tick and poll the pipes once before each tick ends, because Node runs
expired timers before it reads what arrived meanwhile. A second bound on the clock,
twice as long and checked at the same point, ends the wait when every turn of the loop
is slow, and 35 seconds by the clock bound all of these reads together. The catalog's
window sizes (`catalog-windows.ts`) stay in memory, bounded and cleared with the effort
cache. Their key (`catalog-launch.ts`) is taken when the app-server is launched: the
file identity of its program (a relative name is looked up in the run's working
directory, as the launch does), the version it reports, the version of the login file
(`stat` only), then the service addresses in the effective settings. The sizes serve
only a later read that was given up on, never one already seen to fail, only a longer
window, and only while every part of the key is known, unchanged on disk and not
cleared since the launch. They carry no age limit: a size the service has reduced stays
in use until a fresh catalog is read. A login file that does not answer costs at most
two seconds per look. The
reason for requesting no longer window travels beside the strict receipt as
`native_context_window_default_reason`: the Zod readers of released versions drop the
unknown field, while a consumer validating with the published strict JSON Schema needs
the updated one. The thread RPC
owns the raw override, with a write or reply as evidence. The root lifecycle
owns the turn; numeric `modelContextWindow` requires both explicit IDs. The
adapter carries that receipt into the
attempt's `final/telemetry.yaml` and CLI inspect. Native retries clear the prior
receipt; API/MCP result shapes do not change. See [Codex native context
window](INTEGRATIONS.md#codex-native-context-window).

Finality belongs to the ROOT thread (`app-server-threads.ts`): Codex may spawn
native sub-agents whose threads emit their own `turn/started`, items, token
usage and `turn/completed` on the same stdio stream, so a notification is the
run's own only when its `threadId` is absent or equal to the thread
`thread/start`/`thread/resume` returned (per thread, never per turn: a goal
continuation runs several root turns). Resume binds the requested thread id
before sending the RPC. Start buffers notification state effects until its reply
identifies the root, then classifies them in arrival order. Only root frames move
the active turn, the owned command set, the thread's health (`systemError`), the pending final
and the terminal candidate; `started.native_turn_id` is the `turn/start` RPC
result's turn and `completed.native_turn_id` the last root turn. Sub-agent
frames are not dropped: tool calls/results, thinking, file changes and token
usage stay on the timeline tagged `payload.native_thread_id` /
`native_turn_id` / `subagent: true` (their tokens stay in the run's usage), a
sub-agent's agent TEXT is re-emitted as a `status` event
(`code: subagent_message`) and never as a `message` (the same rule the claude
adapter applies to `parent_tool_use_id` frames), its plan progress never
overwrites the root's, and its lifecycle frames are recognized without
becoming finality; the terminal discloses `subagent_threads`. After the root
turn completed, "thread settled" is re-checked on any notification and, in
silence, after the poll interval. A sub-agent's failed command therefore stays
tool-warning evidence beside the root's delivered final instead of escalating
through the deliverable-less tool-error exception. On normal shutdown, an explicit
completed root answer with settled lifecycle and no other failure survives the
Windows-only whole-tree proof limitation. Its unchanged `termination_unconfirmed`
payload records uncertainty separately from answer text; empty survivors prove no
death. If local admission refused the very first `turn/start`, that same Windows
limitation alone does not turn the refusal into a process failure. A status
event records the uncertainty before the caller receives the original denial.
This does not authorize replay after an admitted turn. An independent read
failure, other unresolved reasons, observed survivors and cancellation still
preclude that exception.
Root system errors, required MCP startup failures (including during the final
lifecycle read), failed or interrupted completions and new root turns invalidate
the answer even after confirmed POSIX cleanup. The Windows exception then no
longer applies. Child-thread lifecycle frames never invalidate a root answer.
An inherited pipe has a bounded post-exit drain: complete frames already read
are delivered, while forced closure is disclosed as `payload.output_drain:
"truncated"` on the terminal event of Codex, the shared CLI loop and ACP (a
gate marks its stored output `output_truncated`); output written after the
closure is never read. The drain counts quiet in checks of at most 500 ms, each run
right after the event loop has polled its I/O: a stretch in which the loop was blocked
adds one step, and output that arrived meanwhile counts as progress. The absolute bound
stays on the clock. The bounded reader then suppresses only that closure
(`ERR_STREAM_PREMATURE_CLOSE`): a frame that breaks its size or UTF-8 limits,
any other stream error and a callback failure stay failures. Pipe closure
proves no descendant death; whole-run scope settlement and its separate
receipt still follow.
Native in-turn retry notices use the existing nonterminal `api_retry` status,
and Codex's native configuration and runtime warnings a plain nonterminal
`status`; their wire mapping is documented in INTEGRATIONS' Harness Stream
Reference.
Adapters without a verified prompt transport retain their vendor-specific path.

Once an attempt's changes are captured, and before its checks can rewrite them, its
files for the reader are copied into `attempts/<id>/produced/` (16 MiB each, 32 MiB
together, changed and linked files first): every file the run saved through the
Browser (a PDF, a screenshot, a finished download) and, in a Git workspace, raster
images it changed or linked (PNG/JPEG/WebP/GIF). A copy replaces no file, and where
the volume has hard links its name appears only once it is whole. The delivered
attempt's copies are repeated at the run root and announced, so they outlive the
workspace in the run's file list: `GET /v2/runs/:id/artifacts`, in the macOS app
Artifacts in the Evidence tab (the Artifacts tab shows the project's `/produced`).
A relative link in the unchanged answer names the same path there, but the app does
not open it. The copies stay INTERNAL run evidence (INV-051's two artifact planes):
an image reaches the project with the applied patch; a Browser file is in neither
the patch nor a [directory file result](#directory-execution), whose complete
content these limits do not bound. The artifact route returns a Browser file whole
and as a download from any address that opens it, HTML and SVG as
`application/octet-stream` because a page may have written it; the list's `mime`
only follows the extension.

Browser output goes only into one envelope-owned child,
`.claudexor-artifacts/<envelope-id>/`. A marker kept outside the project binds
that child to Browser output, its collection, capture exclusion and cleanup. The
Browser's own page snapshots and console logs go with the workspace: `events.jsonl`
keeps the first 1,000 characters of each Browser reply (a page's address and title,
the start of a snapshot the agent read), and `final/telemetry.yaml` whether its calls
succeeded. A download is copied there once the browser reports it finished: a failed
or unfinished one leaves no file, and a Browser killed during that copy can leave a
shorter file that nothing marks.

An attempt answers in that child for what it made, changed or removed itself, not for
what a check did before it started. Of the other files there, a later attempt of the run
repeats the copies the one before it has, after its own files and within the same limits.
A run that continues in an earlier run's workspace does not: what the earlier run saved
or left out by size stays with that run. A file that a cut-off attempt left without a
copy, or that could not be read or copied, is tried again by the next attempt or run,
after its own files even if the answer links it, unless it is known to have changed
since. The marker tells those files apart; one that says nothing, as an earlier release
wrote it, leaves every file to the earlier run. An attempt may fail to look at a file or
its folder when it starts or ends. A copy saved earlier then stays the answer, and
`produced_omitted` names the file or folder beside it as unreadable. What is there now is
only held, since nobody can tell who wrote it: checks run after an end. After such a
start, a file known to be new or never saved before is saved all the same. Any other is
named and held by every later attempt or run, until one writes it itself.

A pre-existing `.claudexor-artifacts` root, in any letter case the volume accepts,
and every sibling remain ordinary project/user state: they are captured when changed
and never removed by run disposal, and a file in another envelope's Browser folder is
never copied as this run's output. Before the Browser can run, the envelope owner
record also keeps the original envelope id and whether the workspace is in-place, so
crash/startup disposal finds the same marker and removes the same child, uncopied
files included, before deleting recovery evidence. An artifact marker without valid
recovery identity refuses cleanup: deleting it would orphan the child.

`auto`, `cached`, and `live` permit web tools where the harness supports them
and record whether web was attempted and at what verification strength. Web
evidence comes only from typed web tool calls and engine Browser calls
(`web.observation: {evidence: tool_calls, network: not_measured}`), so
`attempted: false` never means that no network was used. `verified` needs a
typed retrieval, and `verified_content` says what it returned: a `page` for
Claude's WebFetch or a Browser navigation or snapshot whose own Page section shows
a loaded http(s) page without an HTTP error status, or `search_results` for
Claude's WebSearch, which is not a fetched page. The adapter stamps a Browser
result through `browserPageRetrieval` from the whole reply of the pinned Browser
MCP, before the bounded `content_summary` can cut a long one; recorded replies of
that pin back the rule and a pin bump re-records them. A completed web call
without a typed retrieval, such as Codex `web_search` or a Browser page read that
got an HTTP error status, is `dispatched`. A Browser call that read no web page
(closing, clicking, listing tabs, an `about:blank` or `data:` page) carries no
retrieval stamp: it still counts as completed web activity (`satisfied`), so the
policy below is unchanged, while the strength stays `none`. For
ordinary contracts, web is optional: unused, denied, unavailable, or errored
activity remains warning/evidence telemetry and neither decides terminal
success nor starts route fallback. Only an explicitly persisted
`web_required=true` compatibility contract can become `web-unsatisfied` and
use the existing read-only fallback path.

## 5. Auth And Secrets

Native harness auth is preferred. API-key fallback uses the v2-owned `0600`
file store in `packages/secrets`. There is no System Keychain branch in this
store, so a disposable data root contains every managed-secret operation.
The routing/auth policy is subscription/native first where that route is
readiness-proven; API-key refs are fallback secret refs. `auto` probes the native
route first for Codex, Claude, and Cursor in host and scoped/envelope contexts;
only an unavailable or unusable native route (and, for Claude, no verified
setup-token source) permits the verified API-key fallback. Selecting that
fallback emits typed `route.fallback.auth_switched`
evidence with reason `readiness_preferred`, preventing a silent paid-route
switch. Native/subscription runs scrub provider API-key, token, cloud-route, and
endpoint-override env vars unless the selected route explicitly needs one,
preventing accidental API billing or source substitution.

A Codex lane with audio, under Auto and without an account row, may not use the
API-key fallback for any of its sends. The adapter refuses the key for a send
that carries the recording. The lane's sends without it, a long thread's summary
and the Deep Scan reducer, spawn with strict `subscription`, because Codex elects
a payer again on every `run`. A zero remaining paid budget also holds ordinary
Auto sends on a native Codex lane to that login, without changing the diagnostic
policy. Only a fresh verified login on the native route proves entitlement at
reservation and dispatch. Without it the price is unknown, regardless of history. When
the login is gone, the summary falls back to the mechanical collapse and Deep
Scan reports stay unmerged. A built-in review is a separate request without
the recording. When paid fallback is disabled, profile-less Codex Auto checks
that policy again at credential selection, before reading a key. Explicit API
routes and named profiles keep their selected transport.

Set `CODEX_CA_CERTIFICATE` to an absolute path on the host that runs the
daemon, in the environment that starts it. Native Codex inherits this extra CA
path even in `clean` mode. A relative path can resolve in another directory,
such as the sign-in job's artifact directory. If the daemon is already running,
an export before `claudexor auth login` does not change the daemon's environment
or that of its sign-in runner. The `client_pty` attach
path (`claudexor setup attach`) instead takes the value from the connecting
process's environment, and the macOS external Terminal uses the daemon's path
only if its own `CODEX_CA_CERTIFICATE` is unset and its `SSL_CERT_FILE` is
empty or unset. This preserves the Terminal's trust choice: Codex prefers a
non-empty `CODEX_CA_CERTIFICATE` over `SSL_CERT_FILE`.
Claudexor does not read or copy the file, derive this variable from Node's CA
setting, or change provider credential and endpoint filtering.

Every Codex/Claude/Cursor doctor report is also a typed producer of
`auth_sources`: source material availability (`available | unavailable |
unknown`) and route verification (`passed | failed | not_run`) are independent.
Control API DTOs project the same array as `authSources`; setup verification,
CLI `auth status`, and macOS Auth UI consume it. Explicit `subscription` excludes
API-key smoke, explicit `api_key` excludes native fallback, and `auto` preserves
native-first fallback. A point probe may request `fresh` evidence, bypassing
adapter/doctor caches without clearing or replacing shared cached reports.
An ordinary read-only Ask (mode `ask`) with no paid budget left to spend (a
finite $0 from the request or Settings, or an inherited family ledger already
used up) runs its automatic readiness reads (the candidate doctor, the scoped
route probe, model catalog and processing reads, static request admission) with
`diagnosticGeneration: "forbidden"`: every generation smoke (Claude API key and
setup-token, Codex and Cursor API key) is then `not_run`, never `passed` or
`failed`, and the report keeps a separate cache dimension. Non-generative checks
and a ready subscription session are unchanged. A lane admitted on a
vendor-verified native session spawns pinned to it, with no API-key fallback;
each send (a fallback model or continuity summary too) can count as subscription
usage only by that pin on a strict native spawn or a named account's vendor
verification, never by a preference, history or processing receipt alone. When
its readiness admission takes an unbound account from the pool, the first ranked
account whose own status the vendor verified goes ahead of accounts still awaiting
that evidence (a login file or setup-token alone never counts, whatever the
account's kind), and the same verification still prices each send; an explicit
pin and a ready bound account are kept. With no verified row the ordinary
order stands, and routing or the ledger can refuse the route. Accounts `next_up` keeps the ordinary
order ([Credential profiles](#credential-profiles-inv-135-unified-account-model)).
Two refusals stay distinct. Routing can filter: an Auto pool drops a harness
that is neither doctor-OK nor carries an enabled account row, including one
whose only proof was withheld (`not_run`), and with none left the run fails
`harness_unavailable` before any lease, naming each harness's own reasons. The
ledger then refuses an admitted route's send whose billing is unknown or
metered (`finite_zero` at a $0 limit). Plan, Agent, Deep Scan, review and the
manual `doctor` and `auth` probes stay full.

### Sign-in states

| Availability + verification | Meaning |
| --- | --- |
| `available + passed` | Passed the stated check. Only `vendor` confirms acceptance. |
| `available + not_run` | Present, unverified |
| `unavailable + not_run` | Missing login |
| `unknown + not_run` | Inconclusive check |
| `unavailable + failed` | `vendor` logout (Antigravity or Grok) or `local_store` route failure |
| `available + failed` | Wrong or unusable credential, or location refusal |

The stock Grok probe leaves unconfirmed logins unknown. On an exact
`verification_reason: unsupported_location` (#793), offer account management.
The account is signed in. Both macOS and the engine require `available + failed`
from `vendor`. The engine also requires a non-stale status (`isUnsupportedLocationStatus`).
Profile list, snapshot, create and update expose the reason only with
`x-claudexor-profile-reasons: 1` (`Vary`). Older clients retain the old shape
and may suggest sign-in. See [deployment order](INTEGRATIONS.md#harness-stream-reference).

Claude's native `auth status` probe keeps that distinction under transient
child-process or Keychain transport failure: concurrent reads of one exact
store with matching launcher, program, provider selectors and working directory
share one bounded probe, a retry stays inside the
original ten-second budget, and a positive result may be reused only as a
typed, process-local stale observation for at most one minute. A change to a
Claude login profile clears its store's observation and pending probes. Other
profiles and secrets leave them alone. A global invalidation (login lifecycle,
settings change or unknown store) clears all. An external vendor login/logout
may remain visible for the
bounded grace window. Stale evidence is never reported as a fresh passed login
and does not alter profile selection or paid-route policy: an already explicit
pin or durable thread binding may keep its exact config-dir route alive for
this bounded grace, while unpinned pool/rotation selection never consumes it.
This absorbs a probe failure only; it does not claim to serialize the vendor's
OAuth refresh or to repair a revoked credential. A spawn that fails for the
file's format (`EFTYPE`/`ENOEXEC`, including a launch refused before spawning)
is not a transport failure: it is reported once as a probe failure, with no
retry and no stale observation.
Cursor's row status probe (`cursor-agent status` in a row's file-store HOME)
is coordinated the same way: concurrent reads of one row store — keyed by the
auth-selecting `HOME`/`USERPROFILE`/`XDG_CONFIG_HOME`/`APPDATA`, so admission
and a spawn with a lane state HOME share it — share one child, and a POSITIVE
answer is reused as fresh for at most one minute, keeping the instant the
vendor gave it as `last_verified_at`. Age uses a suspend-inclusive monotonic
clock; Linux uptime's possible one-second quantization is conservatively
bounded, so an observation can expire less than two seconds early. Wall time
only stamps the observation; clock steps neither extend nor expire it.
Each caller's wait is its own (#532). An ordinary caller (unpinned admission,
pool and rotation readiness, model inventory, Accounts and doctor) decides
after ten seconds. Run admission probes under the run's cancellation, and only
an explicit pin's probe also carries the pin fact: it and the pin's spawn-time
route check keep waiting for the same child until it answers, the run is
cancelled, or 120 seconds pass. An explicit reviewer seat's account preflight
does the same under the run's or the diff review's cancellation.
The child belongs to the coordinator, is bounded by that pinned wait, and is
stopped as soon as no caller still waits for it; one caller's cancellation ends
only its own wait. It is spawned without the run scope marker of the caller
that started it, so that run's terminal settlement never ends a child another
run still waits for; the host's own markers stay on it, and an engine that dies
leaves it to that custody, like a status child started outside any run. A stopped child can still finish after a newer read of the
store has answered, so only its logged-out answer is kept. A wait that ends
with no recognized answer reports
`did not answer within 10s; login state unknown` (120s for a pin; an unshared
child reports its own `did not answer within 10s (…)`), which is
`unknown + not_run`, never a logout and never a pass — a caller's
cancellation or a kill from outside is a plain unknown, not a timeout. Its stale path serves the other side of routing (the INV-135
#363 amendment): only such a timeout, while the store's last positive answer is
under five minutes old, projects that answer as `stale: true` with
`stale_basis: last_positive_after_timeout`, its `stale_age_ms`, a detail naming
the answer's instant, and no `last_verified_at` or identity. That basis admits
UNPINNED choices only — a bound row, the pool, rotation and `next_up` — never
an explicit pin: a pin that waited out its bound refuses as `Cursor did not
confirm sign-in within 120s`, with no stale basis, while the generic grace
above still serves only a selected route. A logged-out answer
from the store drops its positive, as do Claudexor-handled credential
mutations, which also stop an in-flight child and answer its waiters unknown
at once (a pin waiting through one refuses), and while a Claudexor-managed
Cursor login's credential-mutation window is open (see the profile-login
note under [Design constraints](#design-constraints)) the coordinator
answers live and neither reuses, retains nor leans on any positive; any
other unknown answer never consults it, and no file in the row HOME is read
as a substitute. The
adapter's spawn-time route check applies the same split. The engine stamps
each spec whose row was an unpinned choice (a bound row, the pool, rotation, an
unpinned or automatic reviewer seat) with that row's id in `spec.extra`, and
each spec whose row is an explicit pin (of the run or of a reviewer seat) with
a pin stamp; the adapter never infers either from profile fields. Only an
unpinned stamp starts on a stale positive, after yielding an `[auth] … using
the last positive status answer …` status event (`auth_status_stale`; never
answer text). A pin stamp waits at spawn as its admission does and refuses as
`Cursor did not confirm sign-in within 120s` when no answer comes. An unstamped
spec, such as the continuity summary pass, keeps the ordinary ten-second
decision without leaning on a last positive, and every other unconfirmed row
refuses as `login state is unknown` rather than with login advice. A
model-inventory read, which launches nothing, may still read on it. The
Accounts catalog projection remains stricter for a named account: it reports
unknown status and does not offer catalog reading on stale evidence. This
conservative projection does not change standalone inventory or run admission.
Adapters declare the physical credential transport they support (`config_file`,
`env_var`, `oauth_token_env`, `os_keychain`, `http_header`, or `none`) plus the
containment strategy that keeps it honest. A transport may be platform-scoped;
the same auth declaration also carries the effective profile policy (identity
scope, relocation owner, enabled-row cardinality, and cleanup owner) and the
managed-login stdin class. Current capability producers project that declaration
through vendor-binary readiness and the host terminal resolver as
`setupLogin: null | {mode: in_app | external_terminal}` on both harness status
and the agent capability catalog. An in-app terminal login is advertised only
after the exact helper/backend probe succeeds. Native-session state remains owned by
the vendor: Codex reads a Claudexor-dedicated `CODEX_HOME` with
`cli_auth_credentials_store="file"`, never the operator's ordinary Codex profile
or OS Keychain; Claude reads a Claudexor-owned config dir and its disposable
child HOME bridges only the macOS login Keychain; Cursor declares a single
`config_file` native route — the vendor's own file credential store scoped to
an account row's Claudexor-owned HOME. The host Cursor OS-Keychain login is a
retired transport (INV-135 unified accounts): it is never probed, bridged, or
claimed as a route, and a cursor native session is probed only in an env that
explicitly selects the vendor file store. Claude exposes only its narrow
host Keychain context; Codex keeps its separate vendor credential file outside
every envelope. Antigravity uses the named HOME on every profile. On Darwin
the adapter prepares a private profile-local
`Library/Keychains/login.keychain-db` before the vendor child; an unsafe
profile path refuses the child before it can trigger SecurityAgent, while an
operational setup miss leaves the vendor's config-file fallback available.
The implementation creates the DB first under a neutral bootstrap filename
and adopts the canonical name, avoiding Apple's user search-list side effect
for a direct `create-keychain .../login.keychain-db` call. It never bridges the
host Keychain or copies credential bytes. The agy adapter adds `read_file(*)`
to the profile where possible. Managed subscriptions can drop wildcard grants.
On macOS and Linux a readonly session also names the run's `context/` folder
when resolvable and expressible. From 1.5.22, `workspace_write` adds that rule
for file input, copies or references there, replacing only `allow`. Readonly
copies all three lists and denies commands and writes. A `workspace_write`
session carries all three only for an unsaved grant (1.5.7+). From 1.5.8 it
requests the terminal sandbox unless a saved value conflicts, adding no command,
write or network permission. Before its settings are written, a workspace_write run is refused for a
profile set to strict on an agy older than 1.5.7, and for one that saved
`command(*)` or `always-proceed`, or whose settings cannot be checked, on an
agy older than 1.5.8 (an unknown version counts as older). The grant is saved
only while the file still holds what the run read; otherwise the run stops
before anything is sent ([INTEGRATIONS](INTEGRATIONS.md)).
Linux keeps the config-file/HOME route.
On Windows the credential is an OS-user-scoped vendor Keychain item: the named
HOME scopes mutable vendor state without claiming an independent Google
identity. No route copies a vendor
credential file into an envelope. Separate fallback routes may materialize only
their selected source: Codex API-key auth seeds a temporary scoped `auth.json`,
Claude injects either the stored setup token or `ANTHROPIC_API_KEY`, and Cursor
injects `CURSOR_API_KEY` (its isolated key smoke runs unbridged so it can never
silently authenticate with a host login).

Run params are validated before daemon enqueue. Inline `env`, `secrets`,
`api_key`, `token`, `password`, or similar fields are rejected, so daemon
run requests never turn the command store into a secret store. Secret-setting
endpoints bypass command persistence and write only to the secret store.

Scoped harness homes/config dirs live outside worktree `tree/`, so `git add -A`
cannot capture auth files, sqlite logs, plugin downloads, or transcripts into
`patch.diff`.

Every harness child — across all lane classes (read-only scoped home, isolated
envelope, in-place) — spawns with a normalized PATH from one producer: the
directory of the Node the daemon itself runs on (the notarized app-bundled
runtime in production) is prepended ahead of the guessed managed/system entries,
and no inherited entry is ever dropped. This keeps a vendor tool's inner
`/bin/bash -lc` grandchild — which re-sources login profiles (`path_helper`,
`brew shellenv`) — from resolving an ad-hoc Homebrew Node that macOS's
code-signing monitor SIGKILLs (`Killed: 9`); the daemon proved its own Node
runnable by executing on it. The prepend is skipped when that Node is itself an
at-risk Homebrew build, so a killable runtime never poisons the shell, and
`claudexor doctor` still surfaces the non-gating at-risk-Node advisory.
Codex's direct `model/list` and quota app-server probes use that same producer,
so a GUI-launched daemon can discover models and quota from the CLI it found
during login. Host toolchain PATH is composed before a scoped HOME patch;
credential homes and provider-variable scrubbing remain specific to each probe.
The same runtime environment producer supplies an absent OS login name from
`os.userInfo()`, preserving supplied identity and later environment
patches. It never derives the name from a profile or scratch HOME.
The shared `spawnProcess`/`runCaptureRaw` helpers start every child as a fully
piped background process through one spawn shape (`backgroundSpawnShape`,
`runtime-env.ts`). On POSIX the child is detached: it leads its own session and
process group, so a cancel signals the whole tree. On Windows it is not
detached, so libuv's `windowsHide` adds `CREATE_NO_WINDOW` (Windows ignores that
flag beside `DETACHED_PROCESS`): the child owns an invisible console, and every
console program it or its descendants start without flags of their own (shells,
`git`, MCP servers, the native program behind an npm wrapper) inherits that
console instead of opening a window. A descendant that detaches again or asks
for a new console is outside it. Outside a daemon run Job (see [run process scope](#run-process-scope)), the Windows tree kill is
`taskkill /PID <root> /T /F` (`process-tree.ts`), which follows parent links and
needs no process group; the child also joins libuv's kill-on-close Job, so it
normally ends with the daemon process. Its descendants never join that Job: they
end through the harness itself or the tree kill.
Ordinary capture, including deterministic gates, still waits for `close`.
Only the optional Codex catalog can end its I/O when the bounded reap reaches
an unconfirmed direct child. This reports uncertainty without an exit event;
the launch's registration and close handle still belong to the actual `close`.
A consumer passes `windowsConsole: "none"` to keep `DETACHED_PROCESS` and no
console at all: agy does so for its runs and `--version` probe, because its
print mode treats an openable `CONIN$` as interactive, and console programs an
agy run starts may still open windows. Claudexor's own `git` calls keep the
console-less start they always had, so they open no window; Git for Windows'
`cmd\git.exe` launcher gives the real git a windowless console of its own, so a
credential or host-key prompt there waits until the call's timeout, as before.
Codex's quota and `model/list`
app-server probes, the install `--version` proof and the `login --help` probe
start their direct child with `windowsHide` only. So do the daemon-hosted
no-Terminal sign-in children (URL disclosure and the device-code app-server):
their runner and worker are detached and have no console to share.
Interactive sign-in (`profiles login`, the Terminal/ConPTY setup runner),
`setup attach` and vendor update keep their own terminal policy.

### Account resources and explicit resets

`QuotaRegistry` also owns independently observed balances, spending, reset inventory
and diagnostics. Versioned resource observations share the global SQL event ledger;
quota windows keep their strict schema and their existing admission/supersession owner.
Resource facets carry a successful observation time, a separate last attempt, source,
and freshness. A missing or failed facet preserves its last known value as stale;
unknown amount/count is null, not zero. Amount strings retain provider units,
nullable currency and provider-reported `decimal_places`. Reset offer/grant
`description` is display copy; `clears` retains native scope identifiers. Diagnostic
codes retain provenance while their detail explains the state, including false/unknown.
For named Codex profiles, a modern reply without payer proof, a conflicting
workspace or a login change during a poll clears financial facets, including
reset offers. An unconfirmed poll cannot replace a previous full quota reading.
Before Codex reported `ordinaryUsageAllowed`, numerical usage still counted
toward exhaustion and the saved reserve. It still does for a matching workspace
and unchanged payer, or for the older wire format without an `accountId` field
on an unchanged profile store. An explicit null ID in a legacy reply permits
the existing informational resource display, not a numerical quota update.
An accepted legacy poll replaces the full inventory: if only image usage was
measured, text usage becomes unknown, not a fresh reading of the old ratio.
Neither legacy format proves eligibility for credits.
A missing facet from a confirmed reply never inherits a previous payer's data.
Transport failures still leave last-known values. Display does not authorize spending; see the
[admission path](#native-credit-admission) that leaves the quota ratios,
availability and ordinary `next_up` unchanged.

`cursor-quota-source` uses the bound vendor file store (macOS HOME, Linux XDG,
Windows APPDATA; config stays CURSOR_CONFIG_DIR). Source-derived layouts are not
native-platform proof. Existing demand/pacing emits bounded `usage_http` receipts;
Retry-After starts at response receipt. USD minor-unit resources (scale 2) never
admit runs; `no_source` means no quota-window source, not no account resources.

The operation catalog advertises `view=resources` on quota and atomic Accounts
reads; `resources_freshness` combines the freshness view (including its Codex reset-credit
compatibility label), typed resources and a model/request-kind echo on passive GET
(wire contract: INTEGRATIONS). Unselected quota reads keep the strict legacy shape. A refresh body
may select one exact `target` (harness and profile id), including a named default
or a disabled portable profile. It uses the existing refresh coordinator and pacing
floor, retains other accounts, and cannot join a cycle that did not cover its target.
Claude's ordinary usage read includes spending and granted-reset inventory. Separate
prepaid and session-refill reads run only during existing foreground cycles, with the
same subject's pacing owner. A prepaid eligibility refusal affects the balance facet,
not account authentication. Background polling adds no supplementary request fan-out.
The internal observation's `resets_resolved_ids` names programs authoritatively read
in that cycle, including explicit null from that program's reader. An omitted or
malformed body is unresolved. Merge drops resolved-absent offers and retains unread
ones without inventing an error; retaining any unread offer keeps the single facet
clock stale. Coverage is not a public snapshot field. The event ledger stores the merged
complete row and replay installs it, while legacy partial rows still merge as deltas.

An API key's own spending limit is a resource source of the same owner. `openrouter_key`
reads OpenRouter's documented key read (`/key` under its API base) for each key a request can send now: the
instance's default key (its key variable, else its own managed secret slot) and each
enabled registered `api_key` row of that harness, resolved by the adapter's request-key
owner. The default key is the unregistered API-key route: its row's target has
`profile_id: null` and it is never an account row. Every API-key row carries
`credential_fingerprint`, a domain-separated truncated SHA-256 of endpoint and key. A
read whose key changed while it ran is dropped, an observation for another key never
merges into the previous key's facets, and publication withholds a stored row whose
fingerprint no longer matches the key a request would send: a replaced key reads as not
yet read, a removed key has no row. The app counts, per account, the changes of its
binding (its row's key, or whether it has a row): committed quota snapshots that change
it, and the app's own acknowledged writes of that account's credential (a stored default
key; a profile enabled, disabled or removed), which count even when the readback that
would show them fails. A quota read that omits resources (the legacy projection, read
when capability negotiation fails) is no evidence about them: the shown rows stay and no
binding changes, while an observed empty list removes the rows. An exact refresh or reset
reply read with another key, or one that
adds or drops the account's row, stands only if that count is unchanged since the request
began, even when the binding came back: a late reply for a replaced or removed key cannot
bring its figures back, a refresh begun after the app's write can install the new key,
and another account's commit or write, a failed write, or a display read that admitted
nothing never outranks it. Changes made outside the app are seen only when committed.
The spending row keeps
`capped` (false is the provider's explicit absence of a per-key cap, never unknown, zero
or unlimited money),
the provider's decimal `limit` and `remaining`, and `used` for its UTC `window`: the
provider's `key_limit` budget spend when that budget has the cap's cadence, otherwise
the window's usage counter unless BYOK spend also counts toward the cap. `resets_at`
comes only from that budget's reported instant. The source runs only in explicit full
or exact refreshes: it adds no quota subject, absence, poll demand or routing input, and
a failed read stays on the facet. Only clients that negotiate `includeApiKeys` receive
these rows (wire contract: INTEGRATIONS).

`POST /v2/account-resets` is a direct control operation backed by the command store,
independent of inference queue capacity. Its required Idempotency-Key binds the exact
request, canonical native account fingerprint, selected grant/program and native request
id before dispatch. The native reset starts only after `flushed()` covers that
intent; an unavailable barrier returns the retained `unavailable` receipt without
native I/O. Keep the original body and key through an HTTP timeout, even if no
receipt id arrived. `GET /v2/account-resets/:id` reads the durable receipt. Outcome and
resource readback are independent: confirmed reset survives failed readback. Codex
same-key `already_redeemed` confirms its operation; Claude `already_used` does not.
An unknown Claude outcome never automatically submits another native POST. Distinct
explicit keys are independent requests; there is no new account-wide lock or scheduler.
Receipts retain the key binding outside ordinary inference command pruning.

Only an effect or possible effect makes old observations historical. Confirmed no-effect
outcomes preserve fresh quota when readback fails. Post-reset readback drains the old
cycle, moves the durable account cutoff before the new read, and retains history if that
read fails. Journal order distinguishes fresh reads sharing the cutoff's millisecond.
The engine never infers a new balance or remaining reset count from a consume response.

### Credential profiles (INV-135, unified account model)

Every routable credential binding of a harness is a named registry row; the
effective platform policy says whether that row represents a profile-isolated
identity or an OS-user-scoped binding:
`credential_profiles` in the global config holds durable NON-SECRET entries
`{profile_id, harness_id, display_name, credential_kind, isolation_locator |
secret_ref, enabled}`. There is no separate "default"/"CLI login" account
type. `config_dir_login` rows point at a Claudexor-owned scoped vendor-state
root (`CLAUDE_CONFIG_DIR` / `CODEX_HOME` / the Cursor file-store HOME / the agy
HOME / the Grok profile HOME with `GROK_HOME=<HOME>/.grok`, canonical absolute
path); the effective platform policy may keep the
physical credential at OS-user scope. The Claudexor-owned LEGACY native dirs
are legal locators —
the startup migration registers a detected claude/codex default-store login as
the ordinary `claude-default`/`codex-default` row without moving bytes; the
vendor's ordinary host stores (~/.claude, ~/.codex, the host Cursor Keychain,
~/.grok) stay outside the owned root and are never locators.
`oauth_token`/`api_key` rows point at a namespaced
secret-store name (`claude_oauth:work`, `anthropic:acc2`, …) — the namespace
is REQUIRED (the schema refuses a bare engine-default slot like `anthropic`,
which would silently alias the engine-default secret), and each adapter binds
the ref's base to its own provider slot so one provider's key is never sent to
another. Two rows can never share one `isolation_locator`; that prevents two
rows from sharing Claudexor-owned state, but does not claim that an external
OS-user credential is independently relocatable. Readiness is the doctor's separate `CredentialProfileStatus`
projection (`GET /v2/credential-profiles`, `claudexor profiles`), never
durable config; every adapter's profile probe enforces the SAME slot binding
as its run route, so a misconfigured profile reads `unavailable` instead of
being admitted and refused mid-run.

**CONCEPT-CHANGE(INV-067, INV-135):** a registry row is the uniform product
account object, but its isolation and cleanup semantics are the adapter's
effective platform policy. Windows Antigravity exposes one OS-user credential,
so at most one row may be enabled. Create and enable enforce that bound inside
the locked config mutation; disable always remains available. A legacy config
with multiple enabled rows still loads, but targeted routing, setup, quota, and
pool `next_up` return the typed `credential_profile_ambiguous` state without
probing or choosing a row. Disabled rows whose effective policy binds one
shared OS-user credential stay visible as `unavailable + not_run` and are never
vendor-probed, so one shared credential cannot paint several rows as distinct
live accounts. Disabled rows with profile-isolated credentials remain outside
routing but retain their live readiness probe, so Accounts can show whether a
stored login is still usable before it is re-enabled.

The startup migration is a crash-recoverable per-harness state machine
persisted at `<config>/migration/accounts-unified.json` — deliberately outside
`config.yaml`, so a downgraded engine's strict parser never sees it. Phases
`reserved → registry_written → continuity_migrated → completed` are each
restart-idempotent; an INCOMPLETE record refuses that harness's runs typed
while other harnesses keep working. Continuity migrates as one unit (INV-137):
thread sessions and lane checkpoints rewrite from the null engine-default
subject onto the row id, durable lane homes rename, and the legacy null quota
subject retires with no replay alias. `native_credentials_enabled=false` maps
to `row.enabled=false`, and the deprecated key is kept mirrored for the
downgrade window (the row is the authority; its Enabled PATCH updates the
mirror). The supported downgrade path is the engine's own rollback —
`POST /v2/accounts-migration/rollback` / `claudexor profiles
rollback-migration [harness]`, where omitting the harness reverses every
migrated harness — run BEFORE installing an older engine whose
canonicalizers refuse the native locator. The CLI refuses an explicitly empty or
blank harness before contacting the daemon, so an unset shell variable cannot
widen the rollback. The run gate's instruction names the blocked harness. The
daemon writes that instruction without knowing its reader's lifecycle owner, so
its restart advice names both: `claudexor daemon stop` for a standalone daemon,
and the owning application for an externally owned one, which refuses that
command (`daemon_lifecycle_external`). That account-registration rollback
cannot undo the SQL engine-store migration or lower its semantic floor.
`claudexor auth login <harness>` is
bootstrap sugar: it ensures the `<harness>-default` row (claude/codex on their
native dirs; cursor on an isolated file-store dir) and signs into it; a
cancelled or failed login keeps the cold row with its Sign-in affordance.
`--display-name` labels a new row on `claudexor profiles add`; every other
`profiles` verb refuses it with a usage error instead of ignoring it.

Every Cursor account rides the vendor's own FILE credential store: a
`config_dir_login` cursor row selects `AGENT_CLI_CREDENTIAL_STORE=file`
inside its Claudexor-owned profile HOME (`~/.claudexor/profiles/cursor-<id>`),
where the CLI's auth store is keyed by `HOME`/`USERPROFILE` (macOS),
`XDG_CONFIG_HOME` (Linux), and `APPDATA` (Windows) — all pinned to the profile
HOME for the login, the status probe, and every profiled run. Mutable
config/session state relocates separately: `CURSOR_CONFIG_DIR` and
`CURSOR_DATA_DIR` name the run's lane/envelope HOME, or the profile HOME of a run
without one. A thread's ordinary Agent turn is of the second kind, except that its
config folder is made for the run and links its lane's chats. Lanes are per row, so
two rows never share a chat. No token is ever
copied between stores, no env ever receives a host-Keychain bridge, and
`CURSOR_API_KEY` is scrubbed from profiled native
runs — the named identity is exactly its file store or a typed refusal.
The Cursor status receipt distinguishes a successful server `getMe` response
with typed `userInfo` from the vendor CLI's token-only fallback after a server
error. Only the former supplies vendor verification; bare authentication booleans,
legacy text, and stale observations do not become current server proof. Unrecognized
vendor output keeps its existing readiness classification and unknown billing.
The Accounts-only Cursor probe receipt also carries an optional email parsed
from the CLI's narrow typed status grammar. Projections reuse
the status invocation they already need; no credential file is read, no raw
status output is persisted, and no extra subprocess is launched for identity.

The orchestrator is the ONE resolve owner. There is no user-settable "Active"
account: Enabled controls ordinary pool membership, and the opt-in
[rules for single accounts](#rules-for-single-accounts) can only narrow it. The
per-harness EFFECTIVE account is resolved by the owner-locked order (INV-135):
(1) an explicit per-run/per-thread pin (`credentialProfileId`) is STRICT: an
unknown/disabled/harness-mismatched id is a typed refusal before spawn, a fresh
exhausted quota window without [native-credit admission](#native-credit-admission)
refuses typed (`subscription_window_exhausted`, with the reset time if known).
A pin never silently rotates. A saved `headroom_threshold`
below 1 also binds a pin (owner decision, 29 October 2026), and so does an
account's own weekly reserve. The refusal keeps
the same code and states its basis in `failure.yaml` `quotaRefusal.basis`, the
problem context `refusal_basis` and the `route.profile.headroom_exceeded`
event `basis`: `owner_reserve` when usage reached a saved reserve while the
provider still reports quota left or when a weekly reserve cannot be checked, `provider_window` for a provider-reported
spent window, and `provider_cooldown` for a provider rate-limit cooldown or a
typed limit observed on the pinned try (Agent, ordinary Ask, `--attempts`
convergence and Plan, before or after progress; Plan ends that try typed without
a retry or continuation, and only when its stream itself failed while the limit
was still the last word: agent work after the limit means the vendor retry
recovered, and context exhaustion, an empty plan, a work_report contract
failure, a typed request refusal, a final login refusal, a later typed non-429 API
failure, a thrown terminal or cancellation keep their own cause; a limit observed
after that failure is again the last word). A provider block outranks the reserve
whatever the threshold. A multi-candidate terminal keeps the basis only when
every candidate shares it, and a window, usage or threshold only where all
agree; its reset stays the latest. Authentication and billing refusals keep their own
channels; `next_up` names a pool stopped only by saved reserves. A pinned Cursor
row waits for its own status answer under the run's cancellation instead of
deciding at the ordinary probe budget (see [Auth And Secrets](#5-auth-and-secrets)).
(2) An unpinned THREAD turn stays
on its durable bound account, which the daemon derives from the thread's own lane
evidence (latest live session, else lane checkpoint, per harness) and hands to
the run as `threadAccountBindings`; a binding whose row became
disabled/deleted/revoked/exhausted moves to a pool sibling with a typed
`route.account.lane_switch` disclosure, never silently. A `rotation_eligible`
list limits new choices and rotation but does not end a healthy binding. Some
[account rules](#rules-for-single-accounts) do: `manual`, the extra-usage skip,
and a weekly reserve that is reached or cannot be checked.
(3) Otherwise the quota-aware POOL of enabled+ready subscription rows selects
the account (`route.account.pool_selected`). Ready means fresh except the bounded
Cursor rule and Antigravity's ordinary unbound Auto Ask (#785), including new
daemon requests that retain their own work. The pool probes each eligible row
once and ranks with current local evidence afterward. Raw-model selection on a
harness whose login proofs can never be reused (Claude) ranks first and proves
rows in that order instead (`account-readiness-order.ts`): the comparator reads
no login, so the first selectable row admitted is the one a proof of the whole
pool would choose. If none is, the remaining rows are proved too, so the
terminal is unchanged. A check without a verdict doubles the next batch. Only a
confirmed quiet
timeout permits a dated row. Its last vendor-confirmed sign-in must be less
than 90 seconds old at handoff on the same profile, owned store and executable.
That one handoff supplies the requested Ask; continuity can use a cached or
mechanical summary but cannot generate a second turn on that basis. Existing
pins, continuations, durable bindings, non-Ask paths and withheld $0 entitlement
keep their rules. Logout, unconfirmed process stop, partial output, owner reserve,
provider cooldown or usage refusal cannot authorize this handoff. An
inconclusive probe is named as such, without a quota reset promise. In the
default order (the opt-in one is [below](#account-order-weekly-reset-first))
candidates rank by fresh model-applicable headroom
descending, unknown/stale quota after known-positive headroom but before
exhausted (stale quota never authorizes routing), deterministic profile-id
tie-break; a row under an observed live block (a reactive vendor-limit
cooldown or spent window: the A4 reader) ranks exhausted with its release
instant. Selectable ordinary rows come before
[reserve](#rules-for-single-accounts) ones, so this order and the marks work
within one role. Two live observations add one ordering key among the selectable
rows: a marked row ranks after every other selectable row of its role for that
requested model, a row's newest mark counts, oldest mark first, and a mark never
excludes a row
or makes the pool exhausted. Model operations pass a model-substitution
observation (see [Caller-owned model operations](#caller-owned-model-operations));
Agent Runs, reviewer seats, model operations and the `next_up` projection pass a
pre-progress refusal observation, recorded when an unpinned Agent try on a
subscription row reported a typed `started` session and then ended in the structural rotation branch's own
evidence (a terminal non-transient death with no agent progress, deliverable or
mutation) without a typed vendor limit, which is already a cooldown, or when an
auto model operation's provider refused it with a definite HTTP 4xx before
generation (sign-in, timeouts, conflicts, rate and quota limits, server failures
and typed request faults record nothing). An adapter's
own pre-spawn refusal and an explicit pin never record one, and the vendor's
wording is never read. It is keyed by harness, row and requested model (the
harness default model is its own key), lives in daemon memory for one hour, and
clears when a later try on that row and model makes agent progress or ends
cleanly, when a model operation is served there, or on a credential-generation
change. A try binds its row's credential
generation before it spawns, so an outcome after such a change neither records
nor clears a mark; while a login of that harness holds its credential-mutation
window the generation is no number at all, so a try bound before or inside the
window never records or clears one (#363). Among selectable rows that are
otherwise equal with unknown headroom, the row that most recently SERVED the
requested model ranks first, before the profile-id tie-break (INV-135). Service
uses the predicate that clears a mark — typed agent progress or an error-free
delivery — judged per try against the row the try bound before it spawned. The
vendor's model label is never compared with the request (aliases and picker
labels answer under resolved names), so a substituted model still counts as
service of the requested one; a try whose own events name another row or a
non-subscription route serves nothing and retracts the fact it wrote. The fact
lives in the engine store's `account_last_service` table: one current row per
harness, account, requested-model key and credential-binding digest (kind,
secret name, locator, creation time — a rename or Enabled toggle keeps it),
ordered by an acceptance sequence the single writer allocates, never by the
wall clock. The credential-generation changes that void a row's other evidence
delete its facts after the generation moved; a failed delete is logged and
leaves at most a stale preference. An Enabled PATCH, even one that changes
nothing, voids the same verdicts and moves the same generation, so a try bound
before it records nothing after it, but it keeps the binding's facts. Agent Runs (both lanes) produce it; run
admission, reviewer resolution, the `next_up` projection and a model
operation's Auto account choice read it once per ranking; model operations
never produce it. The daemon builds one
account-evidence graph per engine-store lifetime, injected into every reader and
writer: global recovery keeps it and closing the store retires it. A credential
changed outside Claudexor's lifecycle keeps its preference; each reader's own
negative evidence (Agent pre-progress refusal or model substitution) can demote
the row, as above. When the default route is not ready
and no registered row admits a lane, the refusal names every row with its own
observed readiness (`<harness> has no ready account (<row>: <detail>; …)`)
instead of the default route's doctor advice, so login advice appears only where
a row's probe positively reported logged-out; `next_up` names unready rows the
same way. Where supported, [native-credit admission](#native-credit-admission)
comes after every selectable ordinary account for the same model. With neither,
an empty or exhausted pool is a TYPED TERMINAL (`route.account.pool_exhausted`,
then `credential_pool_exhausted` with the pool's earliest known reset). Only the EXPLICIT `api_key` preference
moves the exhausted pool onto the paid API-key route (billed as
`managed_api_key`; the adapter's typed key refusal is the backstop), the same
principle as kind-aware `limit_action: auto` resolving a metered subject to
`fail`: `auto` never switches an exhausted pool to an API key. Harnesses with NO registered rows keep
the legacy default-subject ladder (unmigrated stores); an excluded legacy login
(`native_credentials_enabled: false`) can only be served by the explicitly
requested paid route, so nothing silently falls back INTO a disabled login. The resolved row becomes
the typed `credential_profile` on every `HarnessRunSpec` the run builds and keys
the lane's read-only home, so the resolution flows to spec, preflight, continuity
and session recording. An explicit profile is STRICT in the adapter: exactly the
row's transport or a typed error event, never default credentials (claude:
config-dir login / stored token non-bare / stored key; codex: scoped `CODEX_HOME`
login / scoped key `auth.json`; cursor: scoped file-store HOME login / namespaced
key; opencode, copilot, raw-api: secret-ref keys only). Adapters stamp
`credential_profile_id` beside `credential_route` on stream events so quota and
retry evidence stays profile-attributable; the run's `auth_route` receipt carries
`profile_id`, projected by the Control API as `authRoute.profileId` without
re-derivation. A vendor session has one current holder row, recorded in the
attempt's `session-capsule.json`; a verified transfer can change it. History lookup uses
the full `(harness_id, profile_id)` identity for source, target and capsule
relocation, and a disabled holder stays readable for transfer independently of
dispatch admission. The engine boundary re-verifies every cached session against
the RESOLVED account; a pool switch either MOVES the session file into the next
row's store through the adapter's `continuity` (claude, codex) and resumes it, or
starts a fresh vendor session with a continuation packet. `claudexor profiles login
<harness> <id>` runs the vendor login in the named binding's scoped environment
through a [daemon setup job](#design-constraints).
Credential custody stays an effective platform fact: a scoped HOME
may select Claudexor-owned vendor state without representing a separate OS-user
credential.

Removal is daemon-owned and mirrors registration: `DELETE
/v2/credential-profiles/:harness/:id` (CLI `claudexor profiles remove`)
removes the binding's Claudexor-owned state or managed secret FIRST — its
confinement-checked scoped login dir (fenced to the `profiles/` tree PLUS exactly the migrated
row's recorded legacy native locator from the migration record, never a
general native-tree class) or its namespaced secret, NEVER the vendor's
ordinary host store — and only then takes the registry entry out through the
same locked global-config owner. `removed: true` therefore means the binding is
gone and its effective policy's Claudexor-owned state or managed secret has
been removed when present (D-U4). When the credential is vendor-owned at OS-user scope, the receipt
explicitly reports it `left_unchanged` while the Claudexor-owned HOME and row
are removed; this is not a logout claim. A cleanup failure is a typed RETRYABLE
error (`credential_cleanup_failed`, 503) that leaves the row registered for a
clean retry — never a removed-with-warning receipt the startup
auto-registration would resurrect (`cleanupWarning` survives in the schema as
a deprecated wire-compat field and is never emitted). Removal
refuses with a typed 409 while a login job for that account is active. It also
refuses (409 `config_error`, before any cleanup) to remove the last
`rotation_eligible` entry while another enabled, non-`manual` account exists: an
empty list admits every account, so the deletion would widen automatic routing.
A migration rollback has the same guard and checks every selected harness before it
reverses the first. The same
daemon mutation clears every legacy scalar thread pin carrying that profile
id, clears its harness's `rotation_eligible` entry and account rule, marks matching harness/profile
native-session caches stale, and removes profile quota snapshots; deleting a
MIGRATED row additionally retires its legacy aliases — the null quota
subject, the `<harness>-default` lane homes, and the migration record — in
the same lifecycle operation, so deletion
cannot leave a route that fails on the next turn or resurrect a session if the
id is recreated. Dependent partition-state
invalidation happens before registry removal; any unhealthy project partition
returns typed 409/recovery-required, leaving the profile retryable.

Selection precedence is turn > thread-sticky > thread binding > pool:
a turn's explicit `credentialProfileId` (CLI `--profile`) beats the thread's
durable `credential_profile_id` (PATCH /v2/threads/:id); when both are null,
the thread's lane-derived account binding resolves first and the quota-aware
pool serves unbound runs. The API-key fallback is a route, not a synthetic
account row or count. Accounts are SYMMETRIC: the
listing (`GET /v2/credential-profiles`, `claudexor profiles`) projects every
credential row with its `enabled` flag (pool
membership) plus the additive `accountPools` key — the per-harness pool
authority. Its `next_up` is informational: the first candidate in ordinary
pool order (step (3) of the resolve order above) for the configured default
model, computed by the same routing owner without any request's choices. A
run's own pin or thread binding, model, mode, paid budget or auth preference
can still pick another row or route (a zero-paid ordinary Ask puts a
vendor-verified row first, see [Auth And Secrets](#5-auth-and-secrets)), and
`next_up` is never a forecast for another model. The separate read-only
`GET /v2/accounts/routing-evidence` carries live pre-progress refusal marks,
temporary model capability marks, model-scoped credential refusals (on request), and the last-served facts of the registered rows, each scoped to its requested model,
and leaves the legacy listings unchanged. Its `kind` is
`profile | api_key_route | none`. The pool authority is also served alone by
`GET /v2/account-pools`, whose catalog presence is the unified-accounts
feature marker old clients detect. The legacy `harnessAccounts` key stays on
the wire as `[]` for strict old clients, and its legacy `next_up` union never
receives new kinds (old decoders throw on unknown discriminators). This is
ONE projection so no surface re-derives the symmetry. Every row's `enabled`
toggle is `PATCH /v2/credential-profiles/:harness/:id` (CLI `profiles
enable|disable`); for a migrated row the PATCH also updates the deprecated
`native_credentials_enabled` mirror for the downgrade window.

Accounts separates display acquisition, live quota composition and explicit refresh.
Ordinary profile and account-catalog reads share one process-local observation owner
(`cli/account-observations.ts`): one coalesced cold attempt per binding, including a
failed attempt. TTL expiry and repeated views never repeat it. The profile's current
registry fields and quota evidence are composed at each read; the last observed
verification remains visible with its check time, never renewed by viewing it. Credential-state
invalidation, a harness install or update through the daemon (that harness's
observations and the Accounts harness statuses) and an explicit atomic Refresh
request new evidence. Catalog payloads retain original timestamps, including null
when the adapter supplies none. This
cache is display-only: real run and model admission keep their own admission-grade checks
(at most a dated positive under its exact key, see [caller-owned model operations](#caller-owned-model-operations)).
The ordinary response does not claim fenced `next_up` authority. Display-only
`GET /v2/quota` owns shown quota values. Explicit Refresh/Retry and exact post-login
verification use `GET /v2/credential-profiles` with `snapshot=true`: one epoch contains
profiles, readiness, Git capability, quota, `next_up` and its quota-event cursor.

The atomic response starts a dedicated observer at exactly that cursor. Its
quota marker or a rejected/lost cursor expires `next_up` authority, but keeps
last-known quota visible with a stale reason and observation time. Independently,
the always-on per-location global stream lets a live Accounts/Quota subscriber
coalesce a marker into one display-only quota read plus at most one trailing
read. With no subscriber the trigger is dropped and the next subscriber performs
its initial read. This is event-driven recovery, not a timer or an automatic
vendor resnapshot loop. Registry hydration, display hydration, and foreground
atomic refresh are separately single-flight and generation-fenced; a later
mutation may update stable registry fields without reviving old `next_up`.
A failed atomic refresh preserves rows, identity, Enabled, and last-known quota,
marks readiness non-authoritative, and exposes the failure plus Retry instead of
an empty projection.
External thread create/PATCH calls with an explicit pool are rejected unless
the profile id exists for every pool lane. Run preflight probes the selected profile for every lane even when the
default harness doctor is already OK, before any adapter starts:
`verification: failed` refuses even with `availability: available`, while an
intentional presence-only API-key probe may remain `not_run` (shown unknown,
then adapter-enforced). Each harness
may declare ONE typed `profile_policy`
(`limit_action: auto|fail|ask|rotate`, priority-ordered `rotation_eligible`,
`headroom_threshold`, default `1`: accounts remain eligible until 100% usage;
explicitly configured lower thresholds remain effective; the opt-in
[`order`](#account-order-weekly-reset-first) and
[account rules](#rules-for-single-accounts)). `auto` is the STORED
DEFAULT and resolves by the limit
subject's credential kind at decision time (`effectiveLimitAction`, ONE
resolver shared by the engine and every projection): `rotate` for a
subscription (`local_session`) subject, `fail` for a metered API-key or
unknown route — a spent subscription window fails over out of the box, while
a metered limit stays a budget fact. Explicitly persisted `fail`/`ask`/
`rotate` keep their exact meaning and stored files are never rewritten; only
the interpretation of an ABSENT key changed (this supersedes the earlier
"rotation is opt-in" default — CONCEPT-CHANGE(INV-135)). Two separated
signals drive it (never prose, never
plain network errors): `profile_headroom_preflight` — before spawn, the
selected profile's freshest quota window applicable to the effective model
at/over the threshold, or its own OBSERVED live block (a reactive rate-limit
cooldown or spent window judged by the schema's availability projection —
stale-but-live evidence included, since a cooldown instant is absolute clock
truth, and matched by the FULL subject key including `credential_route`, so
the api-key default and the native-session default of one harness never
conflate on their shared `subject_id=null`), emits typed
`route.profile.headroom_exceeded` evidence, and `rotate` swaps to the next
eligible profile with `route.profile.rotated` provenance; and
`vendor_limit_rejected` — a TYPED vendor rate-limit that terminated a
no-deliverable, no-mutation try (`rotation_retry_eligible`) rotates the next
try onto a NEW vendor session under the next profile, each profile at most
once per attempt — the no-deliverable/no-mutation rule scopes only that
FRESH carrier: after progress the same typed limit still hops, but the next
try carries the work (see "In-run continuation" below). A third, STRUCTURAL
branch of the same predicate
(`structural_pre_progress_failure`) rotates a try that ended in a terminal
NON-transient death before the agent demonstrably did any work — no typed
limit needed and never narrowed by error-text matching; agent progress is the
typed marker set (thinking/tool/file/patch/compaction — deliberately not
`message`/`error`, so vendor failure prose can never block it), transient-
retryable deaths stay with the same-profile retry machinery, and an observed
mutation (workspace diff or any `file_change` event) fences only the `fresh`
carrier; native, moved and packet carriers continue the work after progress.
In a thread, the session a `fresh` hop opens is first told the whole thread
(INV-137, see `POST /v2/threads/:id/turns`).
After progress, the account-wide denial of the account a hop just moved the work
to, before any work there, moves it on as well (see "In-run continuation").
Adapters keep a failed result's prose out of answer material: a non-success
terminal result rides a `status` event, never a `message`, and an errored attempt
with no typed final has no deliverable (`acceptedTryOutput`). Rotation evidence
reads that same owner, so refusal prose in mid-stream `message` events (Claude's
disabled-organization shape) never suppresses failover.
Credentials never change inside a running spawn; a
rotation INTO a spent or still-cooling profile is refused by the same
headroom-plus-cooldown check. A reactive decision reads the quota registry's
current projection once, after its readiness and current-subject probes, and
uses that one value for selection, the exhaustion event and the typed terminal
(#457): a reset, replacement or clock-aged window recorded after the attempt
began is seen, while a stale but live spent window still blocks. Run admission
reads the registry's admission projection (`readAdmission`), which ages a
snapshot only by its own label, the five-minute observation TTL and an account
reset cutoff. Headroom readers then judge each window at their decision
instant (`quotaWindowFreshness`): an elapsed short window is neither a breach
nor headroom, and a weekly reserve observed in the same read still binds until
that read's TTL ends. Nothing becomes fresher than its observation and an
expired window is not new free quota. Accounts `next_up` (the passive read and
the atomic snapshot, whose admission read comes from the same refresh cycle as
its response and cursor) and model-operation account selection use the same
admission projection, so `next_up` never names a row run admission refuses; the
quota display, the Accounts cards and refresh demand keep aggregate freshness.
A refusal reports one limit's window, usage and recheck time. An active,
applicable `reopening: "unknown"` in the registry or current try takes priority.
Otherwise use the registry's provider block, then the try's typed limit, then
the breaching window (provider-spent first). Omit other windows' usage and
leave undated limits without a reset. Within a snapshot the earliest release
determines the window and its kind. Recheck then, as other windows may still
block the account. A typed usage refusal with no reopening time (#558) is
not known to be a window a timer reopens: Codex's one code also covers a
workspace out of credits. It enters the existing reactive cooldown under the
engine-owned identity `cooldown:reopening_unknown` with no measured usage
(`used_ratio: null`) and no vendor reset (`resets_at: null`), so the row is
blocked only for that cooldown's own bounded default and its end is a recheck
instant, never a reset. While active and applicable it decides the account's
verdict whatever else blocks the account: another window's reset, a vendor retry
delay or a vendor reset day keeps its meaning for that window alone and promises
nothing about the account. Unlike the generic refusal, no quota read retires or
moves it (#318): an empty, unknown or measured read does not show that the
refused usage or credits returned. Its own recheck alone admits the next demanded
attempt; nothing probes the vendor, and demand at that instant is not serialized.
Raw Codex text uses the same undated recheck for explicit credit, workspace or
organization usage refusals; ordinary window dates remain diagnostic. Explicit
API-key, project or organization spending limits are billing failures with no
further hold.
Cursor's vendor `ActionRequiredError: You have an unpaid invoice` refusal also
uses this block, labelled as a profile recheck after a prior invoice refusal and
naming no payment or reopening date. A late invoice holds after a login change only
on the same unchanged registration. Other typed billing failures (a `billing_error`
status, in practice Claude's credit or payment refusal) keep their own billing
remedy and impose no Cursor hold. A Claude payment refusal still blocks
[Extra usage](#native-credit-admission). Both end the operation without retry,
account rotation or model fallback. No work moves to another paid account.
Mixed terminal diagnostics keep each failed attempt's guidance without
advising a blanket replay.
No transport retry replays the refused account,
a reviewer seat's included, even when the refusal's words also read as a broken
stream. A vendor-dated window with no such refusal
beside it keeps its existing code and reset. A pinned account refused this way,
on its own try or at a later preflight, never carries
`subscription_window_exhausted`, which every reader takes as "waiting cures it"
even without a reset. Its failure record
has `code: null`, `category: harness_unavailable`, `resetsAt: null` and
`quotaRefusal.basis: provider_cooldown`, beside the try's `vendorFailure` when a
try ran; the thrown refusal, its `ControlProblem.code` and `resumable.limitCode`
name the existing term `vendor_limit_rejected`, which is deliberately not a
`RunFailureCode`, since an old strict reader would drop a record with an unknown
member. In a pool, such a member counts as cause `unavailable` rather than
`quota` and leaves the pool's reset unknown even beside a dated member, and the
Accounts `next_up` text for that pool promises no reset. When no
target survives (all spent/excluded/wrong-kind), the engine emits typed
`route.profile.rotation_exhausted` with each rejected profile's reason and
headroom or cooldown evidence (with its earliest known release instant); the
UI surfaces the exhaustion instead of implying a switch. Inside an attempt the
event also names each candidate's own failed tries (`attempt_failures`) and the
ordered list of every failed try (`pool_attempts`). Every terminal that is not
a clean completion, decided by its actual outcome axes, publishes that one
list across all of the run's attempts (a best-of synthesis included):
failure terminals (candidate, convergence, read-only chain and deep scan,
including those after review, arbitration, final verification or delivery, a
delivered report that still fails, the run's own Delegate child-drain or
post-drain budget failure, and a terminal-facts preparation failure); D8
blocks with a succeeded lifecycle (review blocked, checks failed, work-state
veto); and cancellations. It rides the `RunFailure` field `poolAttempts` in
`final/failure.yaml` where the terminal writes one, and `pool_attempts` on its
`run.failed` or `run.blocked` event, with one rendering appended to
`safeMessage`, `summary.md` and the returned summary: per try its row, requested
model, phase (`pre_start`, `pre_progress`, `after_progress`), typed category and
its own redacted error text. A cancellation keeps the cancel as its own
statement, and the list never mints a failure record. A cancel that lands after
the strategy's last checkpoint is decided at the terminal commit, which states
it the same way: both summaries are rewritten, and a block or failure record the
replaced verdict wrote is removed, unless it carries capture facts: that record
stays under the cancellation's own category and this same statement (see the
capture contract). A block's own check, review or work-state cause is never a row. Only a physical try has a row: a selected
successor whose own model, processing or billing preparation failed before its
send was admitted, a cancelled or budget-stopped try and a request refusal have
none, while an adapter that fails on entry keeps one. A try's row is recorded
before workspace capture; a cancel or deadline that lands during that capture
still stops the attempt with no successor, probe or retry, while the try's own
pre-progress refusal observation (#363), judged on the captured workspace, is
still recorded. An attempt rebuilt after a
post-stream failure, continued by its one-shot continuation, or a synthesis
that threw after its tries while the run went on, keeps every earlier try. An
Ask attempt (chain step or deep-scan explorer) owns its tries' rows from launch
until its record joins the list, as an Agent attempt does, so a step that throws
after its tries settled (rotation's next lane home, finishing the attempt) still
names them, once; only a persistence or process failure inside a still-running
try can end the run before that try's row is recorded. A row deleted mid-run keeps its entry. Classification, retry and rotation
never read it; records written before the field existed decode with an empty
list. Exhaustion is also a
TYPED terminal: a reactive rotation-eligible failure with nowhere to go
terminalizes the attempt on `credential_pool_exhausted` (category
`harness_unavailable` — nothing malfunctioned) only when the triggering
subject carries limit/unusable evidence. Earlier or untried accounts cannot
replace its structural failure with a quota claim. Normal finalization lifts
`code` and `resetsAt` onto `final/failure.yaml` in every lane before transient
retry (race unanimity, convergence last-result, read-only chain). A typed limit
that ends a try AFTER progress reaches the terminal the same way: the
`resumable` block names the cause (`vendor_limit`, `pool_exhausted`,
`pinned_limit`), the typed code, `resetsAt`, the vendor's window label and
whether the evidence named a window. `resetsAt` folds the EARLIEST known reset WITHIN the pool —
the triggering subject's own observed limit included; a limit-evidenced member
with an unknown reset makes it null — deliberately the within-pool opposite of
the across-candidates LATEST rule. At preflight under `rotate`, the selected
subject's OBSERVED live block with no eligible alternative refuses with the
same typed terminal before spawn; a bare headroom breach with no alternative
still proceeds (proximity is not proof the window is spent).

Account observations are collected independently of rotation policy. A bound
observer sees normalized native events before the caller consumes them and
finishes even when a caller exits early. Candidate, read-only, planner, reducer,
reviewer and continuity-summary dispatches use that same boundary; raw model
catalog and inference calls bind the same authority before provider work.
An unresolved typed terminal auth or capability refusal enters the daemon's
bounded, in-memory `CredentialUnusableLedger` until it expires or a managed
credential change clears it. Its scope follows what the vendor's
typed category proves, with one owner (`credentialStreamRefusal`) for the observer
and the differential probe: an auth rejection, or a denial of subscription access on
the observed subscription route that the adapter proved (`entitlement_denied`: the
vendor's exact `oauth_org_not_allowed` code, its recorded result, or the stdout
result's exact `oauth_not_allowed_for_organization` or `verification_required` API
code, #318), covers every model of that exact subject and route and never another
route, row or harness. A verification hold keeps its own code as the observation's
`detail`; the engine attaches no login guidance to it, while Accounts still renders
the row like any unverified one (`Not verified — log in`, a `Log in` action). A login,
like the hold's expiry, makes the row eligible for a retry, not known repaired, and
no quota read lifts it (only `auth_revoked` yields to newer authenticated quota). Any
other capability refusal covers only the model the run requested, including prose the
parser's fallback files under the same category, which keeps its diagnostics and retry
class. The ledger records a credential-wide refusal even if the run named no model.
It skips a model-scoped refusal without a model name. The run keeps its own diagnostics, and the
pre-progress ordering mark its own conditions. One refusal speaks for a try
everywhere: the login's final one, else the broadest scope, the latest among equals.
A pin records evidence without rotating. A transport failure, a cancellation or a
login refusal its try outlived is no auth verdict; served usage can recover an
intermediate refusal. The differential probe reads typed stream and local/poller
evidence only when rotation needs it, retains the `route.profile.credential_unusable`
event and terminal provenance, leaves stream recording to the bound observer and
spawns no generation.

Only independent stream and local-probe failures enter this ledger. Poller rejections
stay in the quota owner, so that no second copy outlives recovery there; current
diagnostics, including rotation's sibling rows, derive them from the same current
route and successful-contact evidence as account admission.

`CredentialGeneration` is the shared managed-lifecycle authority. Dispatch captures
subject, effective route, requested model, generation and ordering, and both
recording and success clearing respect that binding: old-generation results cannot
affect a newer login, and a success from an older dispatch cannot erase a newer
dispatch's refusal. A negative observation made after the last successful contact
stays meaningful even from a session that started earlier. The ledger keeps negative
observation boundaries within its memory and expiry bounds, including after a
success hides the current refusal, so a later-arriving concurrent refusal cannot
restore only part of that evidence. Readiness suppresses the merged refusal only
when one successful contact covers both its dispatch order and observation time:
the combined maxima of several would fabricate a recovery that never happened. The
bounded collection counts retained contacts, not only account keys. Only an observed
model heals a model-scoped refusal by default; the request does not prove which
model was served. A completed Claude model operation with usage and an explicit
adapter match under its still-current catalog can also heal a refusal for the
requested selector. The same dispatch and observation time cover both identities.
Credential mutation windows still make observations ineligible while the
vendor may be changing the store. External native changes that lifecycle did not
observe remain a limitation until a covering vendor observation or expiry.

The pure `composeCredentialProfileEvidence` owner combines local readiness,
applicable hard refusals and authenticated quota evidence for admission, catalog,
Accounts and `next_up`. Accounts retains its compact status and detailed reason,
identity and last-known quota. Only credential-wide failures affect an unqualified
account row; `next_up` considers the configured model. A row's live model-scoped
refusals reach Accounts only as dated evidence through the opt-in routing-evidence
read (`credentialUnusable[]`), selected by `modelScopedCredentialUnusable` with the
same rule a run of that model applies. Only expensive probes are
cached: the next read composes a new refusal, recovery or expiry without
re-probing every account. Local verification failure stays local. A covering
successful full-reader vendor observation may supersede an older auth refusal
without losing that recovery when its numeric quota ages. Its original
contact time remains visible; it cannot heal unrelated model restrictions or a
locally failed probe. Bound served-model proof also respects dispatch ordering.
Passive window notifications alone are numeric evidence, not proof of recovery.

Hard credential evidence, soft pool ordering, quota windows and poll pacing stay
separate. The bound native observer is the single quota intake owner; projected
run events never write a second profile-less observation. Numeric measurements
and explicit cooldowns from an already-running session stay observable through an
unrelated managed login or a mutation window: the generation fence governs auth
refusal and recovery, not whether an ongoing session may report its quota. Run
refusals never become poller `auth_revoked` absences or retire last-known numeric
quota. A session already running when its profile is signed into another identity
can still report the old identity's numbers under that profile; full-reader
reconciliation stays authoritative for the changed store, and those passive
numbers may briefly affect ranking but never certify authentication. Raw model
operations keep a separate dispatch-generation check for their single
terminal cooldown observation.
A profile-level refusal does not suppress quota discovery:
the Claude poller retains its existing present-token rejection memo, so external
replacement remains discoverable.

Preflight headroom refusal applies to PINS only under the unified model
(rotation never moves a pin); reactive `vendor_limit_rejected`/structural
rotation moves POOL-SELECTED rows onto the next ready pool sibling, never a
pin and never across credential kinds. The LEGACY default subject (a harness
with no registered rows — an unmigrated store) participates under the same
policy (auto-balance): with a RESOLVED `rotate` (explicit, or `auto` on a
subscription route), a fresh default-store headroom breach starts the run on
the next eligible SUBSCRIPTION profile (`route.profile.rotated` with
`from_profile_id: null`), and a typed vendor limit on a profile-less attempt
rotates only when the attempt's pre-spawn route estimate was `vendor_native`
— a metered default hitting a limit is a budget fact, not a subscription to
fail over from (`auto` encodes exactly this: an api_key or unknown subject
resolves to `fail`). The default subject never rotates into an `api_key`
profile (the cross-kind BLOCK generalized). Explicit `fail`/`ask` leave
default-user behavior untouched. The per-harness `limit_action` is
wire-patchable as `profileLimitAction` on `GET/POST /v2/settings` (the app's
tri-state auto-switch control: Off=`fail` / Auto / On=`rotate`), and `order` as
`profileOrder`; the rotation list and headroom keep their stored values.

#### Account order: weekly reset first

`profile_policy.order: weekly_reset_first` (INV-135, owner decision 2026-12-25)
is an opt-in per harness: where the engine itself picks an account, the one
whose seven-day quota window resets soonest goes first, so quota is used before
it expires. Without the key or the
[bonus option](#rules-for-single-accounts), each path keeps its own order within
a role: headroom in the pool, the configured list in a rotation.

It only reorders accounts the path already found eligible. An explicit pin and a
usable thread-bound or preferred account stay on their account. Readiness, live
blocks, `headroom_threshold`, credential kinds, paid keys, the verified $0
preference, the choice of a spent account for native credits and every budget
gate are the same in both orders. With goal `auto` it can also change which
harness is chosen, because the router compares the quota slack of the account
already picked in each one.

| Path | Order within one [role](#rules-for-single-accounts) under `weekly_reset_first` |
|---|---|
| Pool: runs, reviewers, model operations, `next_up` | rows without a mark by date, then undated ones, ties in the default order; marked rows, oldest mark first; exhausted rows |
| Rotation after a typed limit or a structural pre-progress failure | accounts without a mark, then marked ones, each group by date, then the configured list |

`rotation_eligible` says which accounts take part in both paths; the pool never
reads the order inside that list, and here a rotation uses it only to break ties.

A run that named no model goes on after progress with the model its try attested,
and the continued try names that id when the chosen account's catalog lists it.
The rotation after progress therefore dates the weeks and reads the marks for
that model (`continuesOn`). The run's original model selection still determines
eligibility. Under the weekly order, an otherwise eligible target with a known
quota block or reserve breach for the attested model gets no date and follows
even the marked targets. If all targets are in that group, list order decides.
There is no extra usage or catalog read: if the chosen account turns out not to
list the id, its try names no model although the accounts were compared for it.
Before progress, a rotation compares each account by its own default model.

One owner (`weekly-reset-order.ts`) derives the date from the account's latest
full usage poll: the soonest reset still ahead, compared as an instant, among
measured windows whose declared `window_seconds` is exactly 604800 (no name or
plan is consulted) and that apply to the request's kind and to the model id it
sends. A week counts only when its reset lies less than seven days after the
poll's `observed_at`; when the vendor names whole seconds, that time drops its
fraction too. Codex answers "a week from now" on every poll of an unused account
(#343), and every poll stamps `observed_at` before it asks, so that answer is a
full week away; Antigravity sends no reset for such a week. What a run reports on
the way (stream events, Codex rollouts, the Claude statusline) gives no date: it
is stamped on arrival, seconds after the vendor named the reset, and would make
an unused week look started.

A poll past the five-minute freshness limit still gives this date and nothing
else, since the end of a started week does not move. It proves no headroom. An
account has no date, and waits behind the dated ones,

- when the poll's freshness is `unknown`, which in the admission read marks every
  reading from before a reset the engine recorded for the account
  (`quota.resources.invalidated`): a reset made through the engine, also one
  whose outcome was not confirmed, or a Codex login on a row that held a credit
  balance;
- when the registry says the poll dates no week for this request (`datesNoWeek`,
  a field of the in-process admission read that reaches neither storage nor the
  wire). There are two cases. Neither changes Enabled, blocks, credit consent or
  the balance, but a [weekly reserve](#rules-for-single-accounts) reads the same
  poll: an account that has one takes no new work for those requests until a
  newer poll. When a login window of the engine opens or closes, on any harness
  and also for a cancelled login, the polls stored so far date no week for any
  request, since they may show the previous user's. That covers the rows the job
  [counts as changing](#rules-for-single-accounts), and on Windows every
  Antigravity account, since those share one store. A Codex poll that denied
  ordinary usage dates no week for a text request once that denial is too old to
  block, and also when the poll was recorded too late to block at all; an image
  request keeps the date, because its windows are its own;
- while the poll, or a later reading from a run, shows an applicable window at or
  over `headroom_threshold` whose reset is still ahead or unknown: usage only
  grows inside a window, and once that reading is stale the pool no longer holds
  the account back for it;
- while the registry holds an applicable typed refusal with no reopening time
  (`rate_limit.reopening: unknown`, #558) that was met no earlier than the poll.
  The refusal's own block shows nothing about the usage. Every producer of such a
  refusal names neither a reset nor a delay, so the block ends five minutes after
  it was recorded, which is how the engine knows when that was. The record stays
  as evidence after that, since no read retires it. It goes when its snapshot is
  a day old and holds no window whose end is still ahead, sooner only when an
  Antigravity row's binding is replaced, and the poll from before the refusal
  then dates the week again.

A later poll lifts each of these. A limit that names no reset without that type,
as Claude's do, leaves an ordinary cooldown: the account is paused, and when the
pause ends its last poll dates the week as before. A reset or sign-in made outside
the engine is seen from the account's next poll.

Weekly ordering never makes the registry repeat a full write. After restart,
ordinary admission still ages the last full reading. A [weekly reserve](#rules-for-single-accounts)
can use a confirmed repeat. For ordering alone,
`quota.poll.undated` records a poll time and which requests must ignore its date
(`any_request`, `ordinary_usage`, or null to restore it). The registry marks polls
it holds at either end of a login and Codex denials recorded too late to block.
When figures repeat, it saves a mark only for a withheld or restored date or to
record the first poll after a refusal with no reopening time. Only the weekly
comparison uses that time after restart. Without a saved repeat, a week just
started in the original poll's second or a reserve breach reported between polls
can leave the account undated until the next poll. A failed mark-only write is
logged and retried at the next login, mark or successful projection marker;
stopping sooner can lose it. Marks fold to one per account, leave with its
readings and are skipped by engines that do not know them.

`next_up` shows the pick of an ordinary run of the default model, and the text of
`claudexor profiles` and `claudexor accounts` names the order beside it.
`GET /v2/account-pools` and every `GET /v2/credential-profiles` return that order as
`accountPools[].order`, from the same calculation, only to a request with
`X-Claudexor-Account-Order: 1`; without the field the order is unknown. A model
operation can still take another account, because its catalog and capability
marks also decide. `route.account.pool_selected` adds `weekly_resets_at`, the
picked account's date or null, only under this order and only for an ordinary
pick: a spent account taken for approved native credits was not ranked by a date
and its event carries no such field.

The CLI key is `harness.<id>.profile_order`; `GET/POST /v2/settings` carries
`profileOrder` (`default` | `weekly_reset_first`) per harness. `profileOrders`
lists the accepted values for each harness with a usage poll (`agy`, `claude`,
`codex`), which is what the app offers in the harness's Settings row; a write to
another harness is refused, since nothing there could date a week, and a key
written into its config by hand changes nothing. An engine without the setting
omits both fields. Writing `default` deletes the stored key; an engine without
the setting refuses a config that still has it.

#### Rules for single accounts

`AccountRules` (`account-policy.ts`) owns four opt-in `profile_policy`
settings (INV-135). Proven shared allowances always count once.

| Rule | Harnesses | Automatic choices | Explicit pin |
|---|---|---|---|
| `accounts.<id>.role: manual` | `claude`, `codex`, `cursor`, `agy`, `grok` | never picked; a thread bound to it moves on with the usual disclosed switch | works |
| `accounts.<id>.role: reserve` | the same | Ranks after all ordinary accounts. A usable thread binding stays. If [recovery from a missing Codex chat](#codex-missing-chat) retires it and no other binding remains, the next turn uses the usual pool order. | works |
| `accounts.<id>.weekly_keep_percent`, 1–100 | `claude`, `codex`, `agy` | no new work once that much of the week or less is left, or while that is unknown | same refusal |
| `skip_extra_usage: true` | `claude` | skip accounts known to have Extra usage enabled, keep those with unknown status | pin overrides the skip, never grants permission to pay |
| `prioritize_expiring_bonus: true` | `claude`, `codex` | the expiry of a weekly bonus reset is a date to order by; no reset is redeemed | no effect |

Roles cover managed logins (`config_dir_login`) and Claude setup tokens.
Only managed logins report the usage needed for a weekly reserve.

The pool and rotations rank eligible accounts with one comparator
(`compareAccountOrder`): ordinary before reserve, then accounts without a live mark
(a recent refusal, substitution or overload for the model) before marked ones, then
the soonest date, then the path's own order. The date is the end of the week under
`weekly_reset_first`, the bonus expiry under `prioritize_expiring_bonus`, and the
sooner of the two when both are on. So a marked ordinary account still precedes a
clean reserve one, and a reserve account's date only ranks it among reserve
accounts. In the pool, marked accounts are not dated: they take turns, oldest mark
first. A rotation reads marks only when a date order is on, and compares dates
within each group.

**Weekly reserve.** The latest full poll must show fresh usage for every
applicable 604800-second window. A later run reading can only prove a breach.
After restart or in standalone review, only this rule may use an identical
poll's repeat time (`usage_at`) for up to five minutes. All applicable windows
must still pass `headroom_threshold`. Stored times decide provider exhaustion.
A repeat cannot unlock native credits.

A missing week stops new work. Allow for poll lag and ongoing runs. Provider
blocks outrank reserves for admission. In Auto, a ready login's `owner_reserve`
bars credits through rotation, even on a binding outside the list. The first
paid send rechecks holds on visited logins except rejected ones.
A Codex pin checks only its login and shared allowance. A Claude pin still
requires [pool exhaustion](#native-credit-admission) to spend.

**Bonus reset.** Only a granted, active, unspent reset that clears the week
and names its expiry counts, for five minutes from the poll.

**First send.** Daemon runs capture the chosen login's `bindingGeneration`
in memory at selection (pin, thread binding, pool or rotation), before model
preparation or session transfer. Before CLI launch or the first Codex
`turn/start`, the engine rechecks registration, login, eligibility and quota.
Renaming a row is harmless. A detected login change blocks even a pin.
For Claude, the check follows the pending writer record and precedes the
move's `launched` marker. A refusal here can still restore the original holder.

A new turn, fallback model or retry after interruption requires fresh admission,
even on the same row. Within one invocation, role and weekly reserve changes
leave the assignment intact. Codex still checks provider limits on handback.
Credit consent and budget checks remain separate.

Direct image requests recheck the selected login, account rules and image quota
before and after the dispatch record is flushed. The POST needs neither a
text catalog nor text credits.

**Shared allowance.** Only Codex's `account/rateLimits/read` proves a common
user and workspace. Email, plan, organization or workspace alone is insufficient.

- The highest weekly reserve applies to all, even if saved on a disabled row.
- Only enabled sharers supply the strictest role, worst reading, known extra
  usage and earliest bonus expiry.
- After a typed limit, rotation skips other logins on that allowance.
  Before the first send, even on credits, the engine checks for new proof
  that the recipient shares a limit seen in this attempt. A structural
  failure alone leaves sharers eligible.
- A recorded reset retires all earlier readings for that allowance.

Each row keeps its login, readiness, credential refusals and credit consent.
Clearing the rule, deleting its row or losing proof ends an inherited reserve.
`claudexor profiles` and the app flag enabled sharers. `shared_with` includes
disabled peers.

**Sign-in changes.** The daemon indexes open login windows on save and replay.
While a login is open, shared proof, extra usage and bonus dates stay visible
for independent accounts. A named login affects its row. An unnamed Claude Code
or Codex login affects the unique row at the default folder. Without that
proof, or on Windows Antigravity, it affects the whole harness. Authentication
and payment retain their harness-wide checks during unnamed logins.

Opening and closing the window, even on failure, clears those facts for
affected rows. Each keeps its own role and reserve. Former sharers lose
bonus dates until polled again. A Claude or Codex poll can take four to five
minutes, longer under limits or failures. Named Claude Code logins from
the CLI now use the same setup job and terminal attachment.

**Standalone review.** Diff and sealed reviews recheck settings and enabled
Codex logins at dispatch. Account rules, either switch, supported
`weekly_reset_first` or multiple enabled Codex subscriptions trigger read-only
journal access, even if the file appeared during preparation. Only opted-in
harnesses and proven Codex sharers supply readings. An absent journal leaves
weekly reserves closed. An unreadable required journal fails review. Review starts no daemon, refreshes no vendor quota and has
no live login generations, marks or credit grants.

On a pin, a weekly reserve alone gives `subscription_window_exhausted` with
basis `owner_reserve`. Only then does `route.profile.headroom_exceeded` add
`weekly_keep_percent`. Even at 100%, a provider block keeps its basis and
a binding collective threshold (e.g. 0.8 with no weekly reading) keeps its value.
Model pool refusals list holds in `heldAccounts`. A pin or late catalog check
adds only a full reserve, which prevents new work even after a reset. Outside
shared outages it adds no pool cause or date, even on catalog or family rechecks.
Accounts shows it on spent windows too. With `prioritize_expiring_bonus`, ordinary
`route.account.pool_selected` adds `bonus_expires_at` (or null).

`quota.policy.poll` stores each row's extra-usage state, bonus expiries and a
one-way digest of the confirmed allowance. Only a fresh usage poll repeating the stored
figures supplies `usage_at`. The event stream withholds the payload. Rules survive
an Enabled toggle and leave the config in the same write that deletes the account
or rolls back its migration. Clearing a rule removes its key.
See [the wire contract](INTEGRATIONS.md#account-order-and-rules) for
settings, discovery and the downgrade steps.

### Exact working content

INV-146 (which retired INV-062) treats credential-shaped text like any other
text. Nothing on the working path refuses, masks, omits or withholds content
because it looks like a key, a bearer header, a PEM block or a JWT, or because
its file is named `.env`, `credentials.json`, `*.pem` or `secrets/…`.

- **Ingress.** CLI, `POST /v2/runs`, thread turns, live and deferred messages,
  interaction answers, MCP and ACP accept prompts, instructions, output
  schemas and test commands as typed by their strict schemas; there is no
  `inline_secret_rejected` code. The task contract (`context/task.yaml`), the
  command journal, served job params, thread history, `run.created` and the
  command-list preview carry the exact text, so Exact Retry, Run Again,
  continuation and later turns read back what was sent.
- **Events and answers.** Harness events are journaled with their working
  content exact; the answer, plan, read-only report, deep-scan reducer output,
  retained output and SSE frames are the bytes the harness produced. Every
  journal writer (the run's `events.jsonl` through `harnessEventPayload`, and
  the planner, read-only, deep-scan and reviewer attempt journals through
  `appendHarnessEvent`) passes the event through one typed seam,
  `maskHarnessEventDiagnostics` in `@claudexor/core`: it masks an event's
  `error`, an error event's text and every value of its native payload except
  the model's own `partial_output` (a failed raw-API completion's bounded
  partial text, kept exact and never adopted as the answer), and the diagnostic
  payload keys (`vendor_failure`, `stderr_tail`, `stderr`, `launch_advisory`,
  `provider_error`, `error`) and nothing else; a source scan
  in its test fails if a writer bypasses it. Adapters do not mask working
  content either: the ACP adapter removes only the managed token it injected
  and masks only the raw lines of the agent's JSON-RPC error frames (every
  other raw frame stays exact); the Claude adapter masks a native
  API failure's prose where it is not an error event (the CLI's synthetic
  API-error turn and the result's status copy), while a successful answer and
  the partial output of any other non-success result stay exact; the Codex
  adapter masks the text and native fields of an in-turn retry notice and of a
  native warning where it creates them. Claude
  `AskUserQuestion` questions, headers, option labels and descriptions, and the
  worker output a Codex access question quotes, reach every answering surface
  exactly, whatever their length; answers are keyed by the native question
  text, and free text reaches the CLI byte-identical. Tool calls keep unmasked targets (command, path, query, URL) within the adapter's existing bounds, and
  tool results keep unmasked summaries of their output (`content_summary`, and
  a failed tool's own `error_summary`) within each adapter's existing bound and
  whitespace normalization: for a completed tool that summary is the only copy
  of its output Claudexor keeps. The work report's required inputs stay
  exact in telemetry and run facts, a planner's own `plans/<harness>.md` copy
  is its exact text, and the gate argv disclosed to a candidate is the argv the
  gate runner executes. Masking never replaces the only copy of working
  content (model-authored or user-provided material) in an answer, event or
  record. Engine and vendor diagnostics (errors, stderr tails, auth and probe
  output, vendor failure text, retry and entitlement notices, native warnings)
  are not working content: `redactSecrets` masks them and they may be retained
  only in masked form (the run telemetry's web and tool-error summaries are
  masked copies of the journaled tool results). When Cursor cannot confirm that a shell command ended, the
  complete native result it keeps (`native_result`: the command and its
  output) is that record and stays exact like the tool target.
- **Results and patches.** A Git capture's exact result is its pair of trees,
  kept as Git objects in the project object store (the capture contract under
  [Design constraints](#design-constraints)); verification, delivery and revert
  work on those trees. A patch is a view of them, with no second masked copy:
  when one renders, `attempts/<a>/patch.diff` and `final/patch.diff` hold it,
  `patch_sha256` is its digest, and review and synthesis read it. Without one
  there is no such file, and they read a copy of the changed files taken from
  the candidate tree. A result recorded without a Git result (by an earlier
  release, or a non-Git capture) keeps the legacy reading: its exact patch is
  the whole result, and review, synthesis, gates and apply read that one patch.
  Produced files are copied into `produced/` by size, place, name and symlink rules
  only; one that was not saved (over the 16 MiB file or 32 MiB combined limit,
  unreadable or changing while read, not copied, not a regular file, a symlink,
  outside the workspace, another run's Browser file, or a name with a backslash,
  which no run address reaches) is recorded as `produced_omitted` (`path`, `bytes`,
  `reason`) in `attempt.yaml` and the final work-product meta. One `summary.md` line
  ("Files not saved") names the delivered attempt's first five and the record that has
  the rest; a run that delivers no attempt has a line for each, a failed continuation
  included. An unreadable or uncopied file, or one with such a name, outlives cleanup
  at its `kept_at`: in the live project, where the run's own folder then stays until
  the user removes it and a Revert leaves it alone, or in the isolated workspace, held
  for inspection until the run's `discard` decision. A hold that may not outlast a
  crash gives `left_at` instead, and `hold_failure` says what it lacks. A check or a
  later attempt can still change such a file: a record written after that gives
  `left_at`, and its `hold_failure` says that the file changed. A file that is gone, or
  a linked path that cannot be looked at, has no address. A copy that cannot be
  repeated, in the next attempt or at the run root, names the attempt's own copy.
- **Apply binds to the exact result.** One resolver serves deferred Apply,
  apply/check, `accept_clean_patch`, the `accept_risk` binding, thread
  contribution checks and RunFacts eligibility, and each binds the identity of
  the exact result: a Git result (`meta.git_result`) binds its digest v1
  (defined in the capture contract under [Design constraints](#design-constraints));
  a result recorded without one (by an earlier release, or a non-Git capture)
  keeps the legacy binding to the digest of its exact patch. A Git result's
  delivery or revert whose objects are in neither the user's repository nor
  the project object store refuses typed (`result_objects_missing`) before the
  tree is touched. `meta.patch_sha256` is set only for a rendered patch, and a
  Git result's rendered view must match it. A delivery the owner refuses for a
  typed reason (`result_objects_missing`, `pr_unrendered_result`, a
  publication scan code, a composition or target refusal, a store fault)
  answers that reason as the 409 problem code on `POST /v2/runs/:id/apply` and
  `accept_clean_patch` the same way, and a refusal with no typed reason
  answers `delivery_refused` on both; `apply/check` returns it as `refusal` in
  its 200 body and thread apply in its receipt. Only a result record that is not
  there (ENOENT, ENOTDIR) reads as no result: one that is there but cannot be
  read (EACCES, EIO) answers 503 `artifact_read_failed` on apply, apply/check,
  `accept_clean_patch`, `accept_risk` and thread apply, before any tree is
  touched, and a thread history row marks its apply coverage `unavailable`. A refusal whose write stayed
  also carries `treeMutated` in its problem context and one `requiredActions`
  entry naming its recovery. Both routes journal a refusal as a failed delivery
  command, so a replay with the same `Idempotency-Key` answers the same code,
  context and actions and records nothing again. For a Git result, a `branch`,
  `commit` or `pr` delivery that fails after writing (its checkout, its proof,
  or the commit or ref update after it) is such a 409 refusal, where the last
  release answered a commit-class write failure with HTTP 200 `applied:false`,
  as a legacy patch's delivery still does. The gate checks work-product
  integrity before the override-pending permission. A Git result's objects
  enter the project object store during capture, so disposing its isolated
  envelope never loses its exact bytes.
- **Review and context.** `DIFF.patch`, `USER_INTENT.md` and the other packet
  files are exact; sealed packets are verified by manifest and digest, not
  scanned. Reviewer workspaces and context packs include credential-named and
  credential-shaped project files; root and symlink containment, the
  `.git`/`node_modules`/runtime exclusions and the candidate inventory still
  decide what crosses. A Git result without a rendered patch view has a bounded
  notice as its `DIFF.patch`; its reviewers read the exact changed files in
  their copy, which comes from a copy of its saved candidate tree and never from
  the workspace, where a configured gate may have rewritten an output since the
  capture. Its checkout conversion is the one the result itself defines: the
  attributes of that tree alone (`--attr-source`) with Git's built-in defaults,
  in a private Git directory that reads the capture's objects, so neither the
  workspace's `.gitattributes`, `.git/info/attributes` or `.git/config` nor the
  user's global or system configuration and attributes reach the copy, whenever
  they changed. A filter driver is configuration the result does not carry: a
  file whose attributes name one is copied as its stored blob, as the rendered
  patch view shows it. So a Git LFS pointer, an encrypted blob or another
  filtered file is reviewed and synthesized as stored: a clean review says
  nothing about the content it stands for, and no smudged copy is kept for
  review. `--attr-source` needs Git 2.40 or newer: with an older
  Git the copy fails and names every changed file unavailable (`git_failed`),
  so such a review cannot pass clean. A symlink there is exact content (its target
  may be an unchanged file the copy does not hold), and a changed file that could
  not be copied or read is named, so the review cannot pass clean. Each copy is
  checked for room first and a reviewer's is cloned where the filesystem can; a
  copy that cannot fit, or a disk that fills on the way, names those files
  (`space_insufficient`, a partial file removed) instead of ending the run. The
  first copy from the saved tree names each file it could not hold with its own
  typed cause (`space_insufficient`, `git_stalled`, `git_signal` or `git_failed`)
  to the reviewers and to synthesis alike. That copy holds every file or, when it
  fails, none: reviewers and synthesis then get the named files and nothing to
  read, never its directory, which may be gone, unlistable or hold what the failed
  copy could not remove. A copy that cannot be removed when its reader is done
  stays where it is and ends no run; a best-effort diagnostic,
  `<copy>.cleanup-error.json`, says why, and when that record cannot be written
  whole either (a full disk), the leftover stays with its cleanup unconfirmed.
- **Execution.** Gate commands are not refused for their text; Codex
  approval reviews are offered for credential-shaped commands and paths inside
  the run's cwd and granted roots (size and root checks remain).
- **Attachments and served files.** Uploads and attachments are checked for
  digest and size, not name or content. Run artifacts,
  `/v2/projects/:id/outputs` and `/v2/runs/:id/produced` serve exact bytes
  under their path and size caps.
- **What still guards credentials.** Engine-owned credentials stay in their
  physical stores (scoped homes outside every worktree, INV-063; Claudexor
  secrets and account homes under the runtime root), behind daemon
  authentication, explicit grants, read-only/trust policy, root and symlink
  containment and digest integrity. Importing an arbitrary host file
  (`upload-import`, the MCP document source) keeps its path-class guard,
  because that boundary can reach outside any authorized project. Policy risk
  still rates changes to credential-named paths as critical for review.
- **Leaving the machine.** Local `apply`, `branch` and `commit` are allowed
  without any scan. `pr` is gated by the publication scanner (below). A Git
  result's `pr` passes the same gate on the tree it would deliver. A Git
  result without a rendered patch view is refused typed (`pr_unrendered_result`)
  before any scan, import, verification or mutation; scanning such a result
  for `pr` is a follow-up.
- **Historical runs.** A run written under INV-062 may carry
  `persisted_patch: redacted`, `exact_patch_object` and `secret_like`. One
  resolver still binds deferred Apply, apply/check, `accept_clean_patch`, the
  `accept_risk` digest binding, thread contribution checks and RunFacts
  eligibility to that private exact object, answering the typed 409
  `patch_exact_bytes_unavailable` when it is missing; the MCP read tools still
  project its `secretLike` disclosure. Masked copies are never restored.
- **Raw API.** A raw patch proposal with secret-like content is not refused;
  scope, preimage and digest evidence are enforced unchanged.
- **Capture refusal.** A capture that cannot observe the changes (a thrown
  capture, a non-Git folder without a baseline, a `diff` that cannot read a
  file) remains a refusal under its own name: `capture_refusal` on the attempt,
  phase `workspace`, run reason `capture_refused`, `manual_cleanup` for live
  effects, nothing rolled back. A directory output that cannot prove
  containment or be read fails the same way in phase `artifact_security`: its
  receipt names the typed cause and the redacted, bounded diagnostic, no file
  payload is published, and an in-place folder stays for inspection
  (`manual_cleanup`). When the run's final capture of an isolated copy refuses
  (also the capture after a convergence infrastructure error), the copy with its
  authored files is kept for inspection like an isolated Git source (`retained`,
  per-attempt address and custody below, its path named in the receipt and next
  actions, no exact result to apply or revert). When retention setup fails the
  refusal is `manual_cleanup` with `retentionFailure`, and the receipt names the
  stage from the custody record itself: custody written but the run's address
  not, so setup is incomplete until crash recovery restores that address (an
  unreadable address holds the run for GC and is reported), or custody not
  written, so the copy is held by this process only. A per-try or post-review stability
  capture that a later capture supersedes keeps nothing (`discarded`). A directory
  run's Browser files are still copied; its receipt names only the kept tree.
- **Nested repositories.** A patch cannot carry another repository, so an
  untracked folder holding its own Git repository that the worktree's
  `.gitmodules` does not declare is left out of the candidate capture and of
  the in-place turn snapshot instead of failing them. The capture names it,
  top-relative, as `excluded_nested_repositories` on the attempt and in the
  final work product's meta; a declared submodule is captured as its commit
  link. An isolated envelope is not kept for such a folder: its bytes go with
  the envelope.

### Publication scanner

`pr` is the one delivery that sends bytes off this machine, and the one
content check. `packages/delivery/src/publication-scan.ts` drives the pinned
open-source scanner Betterleaks 1.10.1 (MIT). The pin
(`packages/delivery/src/publication-scanner-pin.ts`, which also locates the
executable) lists, per platform
(darwin, linux, win32 × arm64, x64), the official release archive digest and
the extracted binary digest. Delivery never downloads; only the explicit
preparation step below does. The executable is, in
order: the file named by `CLAUDEXOR_BETTERLEAKS_PATH` (the only candidate when
set; a relative name is made absolute first, and that path is both checked and
run), the copy bundled beside the engine bundle under
`native/betterleaks/<platform>/`, or the provisioned copy at
`<config root>/tools/betterleaks/1.10.1/<platform>/`. Explicit and provisioned
copies must match the binary pin. A bundled copy must match it too, or be the
release's signed copy of it: macOS signing rewrites the executable, so its
`provenance.json` names the pinned upstream digest and records the digest of
the bundled bytes. That record lives in the same release-owned resource tree as
the engine code, so it catches a wrong or altered staging, not someone who can
already rewrite the engine bundle. A present bundled copy that does not match
is refused, never skipped in favour of another candidate.

Distribution. `packages/delivery/src/publication-scanner-provision.ts` is the
one owner of proving an official archive: it copies the archive into private
staging while hashing those bytes, extracts exactly the binary and `LICENSE` from
that copy and checks the binary pin and the MIT license. Its module runs from
source with Node's type stripping as well as from the shipped package, so CI, the
release build and an installed CLI execute the same proof. `scripts/lib/betterleaks-stage.mjs`
is the one staging step on top of it: it writes `betterleaks`, `LICENSE` and
`provenance.json` into a distribution's `native/` tree. The engine-resource
build stages darwin-arm64 and darwin-x64 for the universal macOS app and its
update closure; release builds sign them in place with the other native helpers
and then record the signed digests. Before a candidate run uploads release assets,
`scripts/verify-packaged-publication-scanner.mjs` checks that the signed ZIP and
the closure carry the same accepted scanners and runs the runner's copy through
`locateScanner` and `scanPublication` through the shared source TypeScript
adapter, so the Apple-silicon executables extracted from the ZIP and closure
run, not the bundled engine JS or a public PR. A clean control stays clean, and
inert generated credentials in deleted history, a commit message and the PR
body (inputs of `pr` delivery) and in the tracked tree (a CI scan input) are
each found by rule and place. The closure builder accepts only those two
and, with `CLAUDEXOR_REQUIRE_BETTERLEAKS=1` (release and macOS CI), requires
both. Each per-target SSH runtime archive carries only its own target's build
under `lib/native/betterleaks/<target>/`, which `verify-remote-runtime-archive.mjs`
checks. The release and remote-runtime SBOMs list every bundled scanner with
its upstream source and digest. The npm packages have no per-platform payload
and carry no scanner: an npm-installed CLI prepares the provisioned copy once with
`claudexor scanner prepare`, or uses `CLAUDEXOR_BETTERLEAKS_PATH`. With no matching
scanner `pr` refuses `publication_scan_unavailable`, naming that command; local
apply, branch and commit are unaffected.

`claudexor scanner prepare [--from-archive <file>]` is that step: it downloads
the pin's official asset, or, with `--from-archive` and no network, takes an
official archive the user already has. It is
local: it writes only `<config root>/tools/betterleaks/1.10.1/<platform>/`, never
installed package files, and contacts no daemon. An engine with the same config
root and no explicit path finds the copy through its own resolver at its next
`pr`, with no restart or environment change; the receipt's `resolution` states
what this environment's lookup order would run, an explicit path or bundled copy
included. It prepares nothing on another machine: an SSH runtime bundles its own
build. `scripts/provision-betterleaks.mjs` runs the same code from a source
checkout, for CI before its dependencies are installed.

The proof runs in a unique sibling staging directory (`.<platform>.staging-*`)
before anything becomes visible: both digests, a regular executable file, the
license and, for this host's own platform, the offline `version` probe. A local
archive is copied there and never extracted where it lies, so a browser's
quarantine mark on the user's file does not reach the binary: the pin, not the
download route, vouches for those bytes. The complete payload then appears in one
directory rename. A verified complete payload already there is reused without
rewriting it (no download and no archive read, `already_prepared`). Anything else there, a binary without its
license included, is left untouched and refused `scanner_install_conflict`, whose
remedy is to remove it and run the command again. A preparation that loses the
rename to a concurrent one verifies the winner and reuses it, or reports the
conflict. The source script's `--dest <file>` keeps its explicit contract instead:
after the same proof it replaces the binary at that path and the `LICENSE` beside
it, whatever is there, and a refusal or an interruption before the replacement
leaves the old files. Each name is renamed into place from a unique sibling
staging directory, the license first, so the pair is not one atomic step and a
concurrent writer of the same path is not fenced.

SIGINT, SIGTERM and SIGHUP cancel the download or file copy and end the owned
`tar` or probe child (SIGTERM, then SIGKILL after five seconds), whose exit is
awaited before staging is removed. The last cancellation check and the rename are
one synchronous block: a cancellation accepted before it never activates
(`scanner_prepare_cancelled`), and one arriving after it finds the activation done
and reported as prepared. Other typed failures are `scanner_download_failed`,
`scanner_archive_unreadable`, `scanner_archive_mismatch`,
`scanner_extract_failed`, `scanner_payload_invalid`, `scanner_install_failed` and
`scanner_platform_unsupported`. Limits: a SIGKILL or a crash can leave a staging
directory, which the resolver never reads and nothing collects, so delete it by
hand; nothing is synced to disk, so a copy torn by a power loss fails its digest at
the next resolve or preparation instead of being trusted. A reused payload gets
the same checks except the archive digest, since no archive is at hand.

For `pr`, `deliverUnlocked` materializes the exact candidate tree, creates the
commit object it will publish (unreferenced until adopted) and calls
`gatePublication` before any branch, index, ref or push. A Git result's `pr`
(`verifyAndDeliverResultUnlocked`, #535) does the same with its delivery
pair's post tree, the result composed onto the current target, after the
fresh verification; a Git result without a rendered patch view is refused
`pr_unrendered_result` before any scan. The outgoing range is
bound to the push destinations, the URLs `git push origin` sends to
(`git remote get-url --push --all origin`: the `pushurl` entries, or every
`url` when none is set, with `pushInsteadOf` applied). Each is read now with
`git ls-remote <url>` (never prompting), the tips that exist locally are
reduced to independent commits, and that destination's range is
`<commit> --not <those tips>`; each distinct destination is scanned. The fetch
URL, another remote's refs and stale remote-tracking refs do not shrink it, and
an unreadable destination refuses with `publication_scan_failed`, naming the
URL's position, never the URL. After a clean scan delivery pushes exactly that
commit object (`git push --no-follow-tags --recurse-submodules=no origin
<commit>:refs/heads/<branch>`), so a branch ref moved in the meantime cannot
substitute other bytes, and then records the branch's upstream. The scan covers
that range in Git history mode (so earlier unsent commits are in scope,
including a secret added and later deleted) plus, in directory mode, the same
range's commit messages, the branch name, PR title and PR body. `git log -p`
shows no diff for a merge, so history is read with `--diff-merges=remerge`
(Git 2.36 or newer): each two-parent merge shows only what it changed beyond
Git's own automatic merge (a conflict resolution or an "evil" merge), never
content its parents already carried, so merging the destination into a branch
does not re-flag what the destination already published. Git has no remerge
view of an octopus merge; those merges alone are scanned again for what they
add over their first parent, which can re-flag content a non-first parent
already published. An older Git rejects the option and the scan fails
(`publication_scan_failed`), never reads as clean. The PR body
is copied once into a private file; that copy is both scanned and handed to
`gh`. Flags are fixed: an explicit config (the default rules, with 1.9.0's
default path prefilter supplied so the Bun lockfile exemption 1.10 added does
not apply; a supplied prefilter replaces only the default one, upstream
`config/config.go` `extend`), an empty ignore file,
`--ignore-gitleaks-allow`, `--validation=false`, `--redact=100`,
`--exit-code 0` and a JSON report. A darwin-arm64 engine adds `--regex-engine
stdlib` (#810): Mac runs of earlier release bytes ended both clean and
known-positive Git scans early, one with `CODESIGNING Invalid Page`. RE2's
run-time-generated Wasm code is the plausible cause, not a proven one. The
same pinned binary and default rules therefore run on Betterleaks' Go
standard-library backend, with no new permissions; a scanner that still fails
is a failed scan, never retried in another mode. History is read through a neutral root whose
`.git` file points at the repository, so the outgoing worktree's
`.gitleaksignore`/`.betterleaksignore` is not loaded; `BETTERLEAKS_*` and
`GITLEAKS_*` environment variables are dropped. During its Git history scan,
the pinned release does not activate the repository's local configuration. Each history
pass reads through a private Git directory Betterleaks creates. It uses a
generated config and copies available HEAD and other ref-state files, packed
refs, refs, reflogs, reftable metadata and shallow boundaries. Linked worktree
entries add the same ref metadata and `gitdir`/`commondir` records. A regular
worktree `.mailmap`, if present, is copied as well. Objects stay in their
original store and are read through an alternate. Every inherited `GIT_*`
variable is dropped and global and system config are disabled in that Git
process. The private view does not load local Git config, hooks or
`info/attributes`. Only the scanner subprocess receives temp variables pointing
inside the scan's private work folder. The same cleanup covers both after
a timeout, subject to the operating system releasing open files.
Claudexor never passes `--trust-local-git-config` or `--unsafe-auto-load-config`.
That release ends with exit 1 when Git writes an error, when Git exits nonzero or
by a signal without writing one (an out-of-memory kill), when the scan is
interrupted, and when the repository layout cannot be isolated. The pinned
scanner rejects repositories that declare Git's partial-clone format extension
and does not fetch missing history objects. On exit 1 from a history scan,
Claudexor suggests a complete clone to partial-clone users without guessing the
cause. The scanner can still write the findings it collected, so its exit
status, not the report, is the completeness
proof: only exit 0 with a JSON list is clean, and a report beside a nonzero exit
is discarded. Up to 1.9 a silently killed `git log` left exit 0, and Claudexor
proved the stream with a `GIT_TRACE2_EVENT` trace; 1.10 drops that variable
from Git's environment, so the trace check is retired with the upgrade rather
than kept as a check that could only fail. Limits: the completeness proof is
the pinned build's own Git handling, read from its source (release commit
`39d5bdcf`, `sources/git.go`, `cmd/root.go`) and exercised with an interrupted
`git log` on macOS, not on Windows Git. The scanner also refuses Git metadata
that exceeds its copy budget (including 512 MiB total or 100,000 entries).
A finding refuses with `publication_scan_findings`; a missing or
unpinned binary with `publication_scan_unavailable`; a nonzero exit, timeout,
missing, empty, non-list or malformed report with `publication_scan_failed`.
The delivery receipt carries `publicationRefusal` (code, detail, and for
findings rule id, place, line and commit, never the matched text), and the
run Apply route and the `accept_clean_patch` decision answer 409 with that
code, journaled as a failed delivery command. Nothing local is changed by a
refusal. Betterleaks redacts the matched value but reports a file path or
label as given, so every distinct place in the findings (and every tracked
path a failed tree check names) is itself scanned by the same pinned scanner,
one private file each: a place it flags is shown as the value-free
`withheld location (sha256 <12 hex>)`, and when that check cannot run every
place is withheld; rule, line and commit stay, and the result is never clean.
The working file and its path are untouched. A name carrying a value the
scanner does not recognise on its own is shown as is. The repository's CI and release workflows run the same adapter from
source (Node type stripping) before dependency install, over the event's
commit range (merges and commit messages included) and the complete tracked
tree; a release in publish mode also scans the reviewed annotated tag's
message (`scripts/publication-scan.mjs --tag <name>`). In the tree scan,
attributes committed in the scanned tree (such as `export-ignore`) do not
apply while the runner's own Git configuration (such as core.autocrlf) does,
and the tree's root `.gitleaksignore` and `.betterleaksignore` are scanned as
ordinary files, never loaded as ignore lists.

Betterleaks applies its own coverage rules: some binary, archive and lockfile
content is skipped and low-entropy placeholders may not match, so a clean scan
is not proof that nothing sensitive is present.

Deliberate limits. A real secret placed in a prompt, attachment or project
file is ordinary task material: it reaches the selected model and stays in
local run records like the rest of the work, as with other agent tools.
Publication is the one content check. Vendor session transcripts are outside
Claudexor's records.

## 6. Main Execution Paths

Every public CLI mode (`ask`, `plan`, `agent`) and the
interactive REPL enters through the managed daemon and `/v2`; the CLI starts it
when needed and fails loudly if it cannot. There is no second in-process CLI
run/thread authority. The daemon remains the single scheduler and SQL row
writer while the mode pipelines below retain their distinct mutability.
The existing queue distinguishes `model` operations from `non_model` jobs
(Ask, Plan, Agent, maintenance and other commands). Admission has three axes:
`runtime.max_concurrent` is a GLOBAL cap across both classes;
`runtime.max_concurrent_non_model_jobs` and
`runtime.max_concurrent_model_operations` constrain their respective classes.
Each accepts a positive safe integer or `unlimited`. An absent key has no
implicit finite ceiling, including for library embedders; `0`, negatives,
fractions, unsafe integers and `null` are invalid. A previously saved finite
`max_concurrent` or explicit embedder `maxConcurrent` keeps its global meaning.
It is never silently converted to an Agent-only limit or discarded as an old default.

One queue and runner lifecycle remain. The scheduler selects the next eligible
job when another class or thread is blocked, preserving ordinary eligible order
and existing Delegate-child precedence. Same-thread turns stay serialized;
Delegate retains its eight-child, depth-one, single-overflow contract under both
class and global saturation. Compact queued/active identities carry only the id,
class, thread and Delegate fact; admission never scans retained command history.
Every runner, including a model's route preparation, dispatch and result
settlement, remains in total activity and the shutdown/replacement drain.
Cancelling a running operation does not release its permit before settlement.

Strategy width remains independent: `runtime.max_parallel_candidates` defaults
to 4 active best-of candidates or scouts, `runtime.max_deep_scan_width` to 8
scouts, and `runtime.max_council_members` to 4 distinct members (minimum 2).
These three settings remain finite positive safe integers. Removing an admission
ceiling does not change requested strategy widths, account quotas or provider
retry policy, and it is not a physical resource guarantee or an automatic governor.

All six keys live in user-global `config.yaml` (the selected
`CLAUDEXOR_CONFIG_DIR`); their environment overrides are listed in
[INTEGRATIONS](INTEGRATIONS.md#environment-reference). Environment wins over YAML.
Caps and their source are captured once at startup. Config changes do not resize,
preempt or cancel running work. Settings and CLI report `runtime.concurrency`
configured/effective values, source (`default`, `config`, `environment`,
`embedder`, or unknown when a reader lacks evidence), and `restartRequired`.
`default` identifies absence; a saved or environment `unlimited` is explicit.
An older engine's missing class/source fields remain unknown, never zero or 24.
The independent strategy widths remain present even when admission is unlimited.

Daemon status preserves total `active`, `queue` and `running`, adds class counts
under `admission`, and reports effective `capacity`. A model operation's optional
`admission` is a synchronous observation of that exact job: queued/active and
known global-limit, class-limit, busy-thread or stopping blockers. It is not a
provider-dispatch claim or a durable receipt. After runner settlement the live
admission observation is null; older engines omit the field. The CLI control-service
projection reads it alongside the current operation state without another poller.

Runtime caps remain file/environment settings, not writable through
`POST /v2/settings`. Unrelated settings writes preserve absent keys and every
explicit value, including old 24 and explicit unlimited. Use managed replacement
after work drains to adopt changed caps; external environment changes are visible
only at next launch. The number-or-unlimited payload requires a compatible client;
protocol major 3 alone does not make a finite-only decoder compatible. Updating
first-party clients is coordinated with the engine release: engine 4.0 requires
application 4.0. The existing `appUpdateRequired` path keeps the old working
engine until the app is updated; no numeric sentinel hides unlimited from an
old client.

### Readiness projections

`claudexor doctor`, `models`, and `auth status` are also thin projections of the
daemon's typed `/v2/harnesses` and `/v2/harnesses/:id/models` readiness services;
requested harness filters reach the producer instead of probing unrelated adapters.
Default-shape `/v2/harnesses` reads and `GET /v2/agent-capabilities` share one
status-projection cache policy (`cli/src/status-projection-cache.ts`): a computed
sweep serves for 15 seconds, concurrent and in-window readers share one
computation, a changed global config file recomputes at once, and the daemon's
credential mutations, setup-login transitions and harness maintenance invalidate
it. Past the window a `/v2/harnesses` read still waits for a full sweep: its rows
carry login evidence and no observation time. The catalog's sweep runs every
harness's doctor and model truth (11-19 seconds on a large install, 2026-11-14),
so the catalog holds its last composition for five more minutes: a reader in that
span gets it at once, dated by its `generatedAt`, and its read starts the one
recompute that replaces it. No timer sweeps; with no reader nothing runs. A failed
recompute leaves the held composition under its own `generatedAt`, and the next
read starts another. The first read after start, after an invalidation or a config
change, and any read past the held span wait for a new composition. The window
stacks on its inputs' own caches: by default a doctor report is reused for 90
seconds when OK and 15 seconds otherwise (`core/src/doctor.ts`), and model
inventories keep their own windows, so an out-of-band change such as a vendor CLI
login or install outside the daemon reaches `/v2/harnesses` within about 30
seconds from non-OK to OK and 105 seconds from OK to broken, plus sweep time; a
held catalog answer can be up to five minutes older than that and says so in
`generatedAt`. Auth-readiness refresh clears that harness's doctor evidence, not
these projections, so its result reaches the next sweep. A `fresh` harness read
bypasses the window; the catalog has no fresh form, and `claudexor capabilities`
composes it in-process.
`claudexor trust` and `secrets` likewise project `/v2/trust` and `/v2/secrets`;
only the daemon owns user-level trust files and the selected managed-secret backend.

### Ask

Creates a run directory, writes a `TaskContract`, runs one adapter with
`intent: explain`, `access: readonly`, writes `final/answer.md`,
`final/summary.md`, and a `report` WorkProduct. There is no patch/apply control.
Ask may run with scope `none`: the macOS app with no project selected, MCP
`claudexor_ask` with `noProject: true`, or `claudexor ask --no-project` (refused
outside Ask and beside `--thread`/`--resume`, whose turns keep their thread's
scope and never register the invoking directory). The harness cwd is an empty synthetic directory at `~/.cache/claudexor/no-project`, while artifacts live
in the user-level store `~/.claudexor/v3/runs/<run_id>/`. If routing or the harness
fails, the run still writes inspectable failure artifacts
(`context/context_error.md`, `final/failure.yaml`, `final/summary.md`) and emits
`run.failed`.

Ask also tracks normalized tool lifecycle. `tool_result.is_error === true`
keeps the failed tool's own output in the event payload as an unmasked
summary (the adapter's existing bound and normalization; the run telemetry's
error summary is a separate masked copy) and blocks a green verified claim
unless verified recovery exists, but a produced deliverable can still be terminal
success with warnings. A command result's optional `command_outcome` is separate
from its tool-call `status`: when it does not report an observed exit (the
command was moved to a background shell, its timeout elapsed, or the outcome is
unknown), the result is not a finished command, never recovers an earlier
failure, and is not itself a tool error, so it neither discards nor downgrades a
delivered answer. A later `status` event with `payload.code:
command_outcome_refined` names the same call (`tool.use_id`) and carries its
refined `command_outcome`: a vendor-reported completion of a background command
without an exit code (`completion_reported`, #546), never anything that claims
an exit. It replaces what the transcript, the ACP call and the continuation
packet say about that command, never changes the call's status and is not a
result, so it recovers nothing either. The attempt's telemetry keeps each report
as a command fact (`reported_command_outcomes`, the latest reports and their true
count) apart from its tool errors: a reported `error` or `aborted` adds no tool
error, warning, terminal failure or ranking penalty, because a deliberately
stopped dev server may simply have finished correctly. Optional web
denial/error is warning evidence and does
not trigger route fallback or terminal failure; a read-only route is judged on
its answer and the ordinary harness/contract axes.

### Ask --deep-scan (research sweep)

Runs a bounded read-only swarm (`intent: audit`, default width 4, capped by
`runtime.max_deep_scan_width`, default 8; see [Main Execution Paths](#6-main-execution-paths)).
The CLI `claudexor ask --deep-scan` maps here. Each explorer writes a per-attempt
event stream and a findings markdown artifact (`findings/<attempt>.md`). In a
thread, every explorer starts a session of its own, told the whole conversation,
and records none. Sweep final artifacts include `final/report.md`,
`final/explore-findings.yaml`, and `final/omissions.md`. Partial explorer failures are recorded as omissions when
at least one explorer succeeds; if all explorers fail, the run emits
`run.failed` with `final/failure.yaml`.

**Synthesis reducer (#27 / D-6).** When two or more scouts succeed, the sweep
does NOT concatenate their reports. After the scouts finish, ONE bounded
synthesis reducer runs — a single `intent: synthesize` attempt on a
synthesize-capable scout route. It is read-only and file-backed: the raw scout
report files are pointed at by absolute path (the argv-size law — reports ride a
file, never argv), reserves a budget lease like any attempt, and is bounded by a
hard timeout. Its job is to deduplicate claims, surface disagreements with
per-scout attribution, and preserve every scout's omissions. The reducer's merge
becomes `final/report.md`; the raw scout reports remain as per-attempt
artifacts. The reducer is emitted as a normal attempt (`synth`) in the run
telemetry roster, so its route and cost are visible. If a caller
`--output-schema` is set, it validates against this FINAL reduced aggregate, not
the first scout.

The reducer is honest about failure: on reducer error, timeout, budget denial,
or when no scout route can synthesize, the final artifact is an explicitly
labeled raw scout bundle (a marker heading, the scout reports verbatim, the
honest roster denominator) — never a fake synthesis. A single-scout (width-1)
scan skips the reducer entirely. The typed outcome is recorded on
`RunTelemetry.deep_scan_synthesis` (`succeeded` = merged, `failed` = honest
bundle with a reason, `skipped` = single report).

### Agent

#### Directory execution

`execution.workspaceKind: directory` keeps the Agent strategy and `scope.root`.
It never initializes Git or requires a full-tree copy. With `--workspace-kind directory`,
repeat `--scope-path <relative-path>` per input, omit for none or use
`--scope-path .` for all. Selection limits inputs and capture. Native permissions
apply. Live writes record selected preimage hashes and output bytes. Observed
changes can add outputs with unknown preimages. Empty or partial observations
cannot prove `noChanges: true`.

Direct work in the source folder (`execution.isolation: live`, `--in-place`) has no copy timer.
Each isolated `envelope`, including best-of with `--in-place`, uses the project's
or one-shot runtime `workspaces/<task>/<attempt>/tree`. It saves the `scopePaths`
baseline, copies it without per-file flushes and rechecks the source.
Power loss can leave inspection copies incomplete. Direct `retainForContinuation*`
calls do not flush working files. An isolated `continueFrom` run prepares a fresh copy.

Starting 5 s after attempt directory creation, then every 30 s, the timeline and
CLI `follow` show best-effort `harness.event` statuses from `claudexor`
(`phase: workspace.directory_preparation`) with slot, stage and scan or copy
counts. Unfinished preparation reports cleanup start and outcome immediately,
without deletion counts. On failure, `workspace.settlement_failed` names the
cause and directory even if Stop came just after the handoff marker.

Stop skips new entries and waits for current I/O and cleanup. On failure,
the engine checks for Stop just before removing the attempt directory.
Stop received by this check, even during cleanup of a partly copied file, releases
the isolated copy's unused reservation. A later Stop leaves settlement unchanged.
If closing or deleting that file fails, that error replaces the write error.

Candidates record preparation errors in `harness.completed` and `attempt.yaml`
even on Stop. Synthesis records the error only in the event. A primary candidate
refusal with `ENOSPC` is also in `failure.yaml` and normally in the summary,
which Delegate or a journal error during finalization can replace. A stopped
child can lose its error records if the parent times out and closes the child's
budget during cleanup. With `--attempts` or `--until-clean`, preparation
precedes all attempts and can report cancellation alone.

Before execution, each copy emits `workspace.prepared` from its baseline.
`WorkspacePreparedPayload` gives the resolution root, file, directory and symlink
counts and all selected and missing paths, JSON-quoted and unclipped in text.
Only this record identifies missing inputs. The timeline and CLI warn on empty
copies or missing paths and report other copies as info. A copied empty directory
or link counts as present. A missing path may become new output. Each executor
prompt carries the notice as of copy creation. Live work omits it.

The local macOS turn card shows the same title, text and severity as an engine
notice, one block per copy, pinned by a generated parity fixture. Live and
replayed events supply it, or the snapshot timeline row on restore or reattach
when streaming resumes after the snapshot. Remote (SSH) cards use the remote
stream and run details. They store only bounded receipts by location and run ID,
so identical IDs cannot mix transcripts. Remote runs have no executor transcript.
Receipts accumulate per visited run until location teardown, without eviction.
The collapsed warning says "Input warning". Engine notices leave the reason
card intact on failed turns without output. Transcript block and row bounds
apply, with an `events.jsonl` pointer. Each overflow counts once as an earlier
hidden block. The same local and remote notice mechanism shows
`workspace.previous_run_unconfirmed` once per run ("Previous run warning") if
an earlier process may remain. Thread history rows omit both notices. Settled
cards show them only after live follow or detail load. Both remain in the
run timeline and CLI `follow`.

Read-only live directory Agents keep the source root and existing harness HOME
selection, but skip write-oriented input inventory, baseline hashing and output
capture. They return an answer without a file manifest or delivery payload.
Delegated runs retain scoped HOME; ordinary in-place runs keep native HOME selection.
Scope metadata and native adapter access enforcement remain unchanged. Readonly
run facts use `noChanges: true` for the absence of a write-backed result, not a
filesystem comparison proving the absence of changes. Writable live and isolated
directory work keep their existing preparation and capture.

Saved bytes are stored once per run and copied with their holes
(`packages/workspace/src/file-copy.ts`). An independent copy (isolated tree,
captured blob, delivery and verification targets, review candidate and reviewer
workspace) of a file that may change is a bounded stream from a handle opened
without following links; only an engine-owned immutable blob may instead be a
copy-on-write clone (a Linux reflink through `copyFile`; Node has none on macOS).
The stream leaves the all-zero 4 KiB blocks of a sparse source unwritten (an
allocated file is written in full), writes no more than the length it checked
room for and checks that length on the written file. From 1 MiB a copy starts only
when free space at that moment covers the file's whole length plus 64 MiB; with
free space unknown, copies of 64 MiB or more are refused. The check is an
observation, not a reservation: concurrent copies (other attempts, runs or
programs) can still exhaust the volume, and a copy that then runs out of room
ends typed and removes its partial file. It is deliberately conservative: a
sparse file can be refused where it would have fitted. Too little or unknown room
and a mid-write `ENOSPC`/`EDQUOT` are `capture_space_insufficient` at every step
(baseline creation, review preparation, Apply, final verification and
cancellation; `EFBIG` is its own cause), except the reviewer workspace's Git
baseline, which stores a compressed object of every candidate file without a space
check (60-second Git limit) and fails the preparation as a Git error. A reviewer
copy that cannot fit names those files `space_insufficient`, so the review cannot
pass clean. The destination decides which unwritten ranges stay holes (APFS fills
gaps up to about 16 MiB; on Windows/NTFS the copy is not marked sparse), and an
HTTP download is a plain byte stream. A block count is read as allocation only
where it is evidence (`allocatedBytes`): POSIX `st_blocks` is the allocation, so a
hole-only file holds nothing; Node 24's libuv (1.51, 1.52) reports
`AllocationSize >> 9` on Windows, zero also for MFT-resident data, so there a zero
for a non-empty file means unknown (no holes assumed, its length reclaimed). Native
Windows is not tested; the rule is checked on modeled platforms.

Within one run the engine's immutable names (envelope baseline blobs, attempt
captures, `final/files/content`, the review evidence packet and its persistent
record) hold one verified payload per digest: the run's `WorkspaceManager` keeps an
in-memory index of the names it created or verified (`content-index.ts`, nothing
on disk or discovered from directory names, gone with the run) and links them;
without hard links (or across volumes) each name gets one independent copy. A
writable or caller-visible file is never linked to saved bytes: every writable copy
writes them. A file is hashed before it is kept, so a
repeated file needs no staged copy; one keeper per digest stores it, and keepers
of other digests do not wait. An inode is reread only when it changed since it was
verified: its identity is learned after this process removed its own staging name,
and only for the inode and content time seen when its bytes were known, so a later
write is reread, never trusted. A ctime moved by anything else (a chmod, a link
made elsewhere, the review evidence cleanup between convergence rounds) costs one
more read of that blob. An in-process review links its persistent evidence through
the run's index; a standalone review verifies every blob in full. A name whose bytes
changed is never linked, and one that went away is skipped for the file's own
source. Review copies are built only for a panel that will read them. A try's
capture only hashes; the final capture stores the bytes. The post-review stability
check hashes the same footprint and writes nothing: a file that changed while it
was read is a changed result, and a check that cannot read it ends the run
`capture_refused` with that cause. Saved baseline bytes that differ are "Baseline
bytes no longer match"; a read or copy that failed keeps its own typed cause.
Verification and review copies are not flushed. A verification check reads each
blob once for integrity, however many states name it; materializing its copy reads
the bytes again.

A `final/files` publication that cannot complete records no `files` WorkProduct
and removes what it created; its commit point is the work product and a durably
landed `output.ready`. When that line reached `events.jsonl` and only the daemon
journal after it failed (`emitLanded`'s `written` callback tells the two apart),
the manifest and the bytes it names stay, since the file replays the line; only
the work product is taken back. The attempt's capture and any delivery receipt
stay. A clean success then ends `failed`/`capture_refused` (phase `workspace`) with
the typed `captureFailure`. Any other cause (cancellation, an executor, review,
arbitration or budget failure, a review or check block) keeps its phase and leads
both `failure.yaml` and the returned summary; the refusal and the kept copy follow.
A finished run whose own report vetoes it (needs input, incomplete) keeps that
reason, remedy and continuation, which lead its `failure.yaml` (phase `workspace`),
its `run.blocked` `failure_ref` and its summary. A final verification that blocks
a run leads with its own statement on both lanes (phase `verification`). Its
typed cause is not kept on the decision, so a copy that ran out of room still
blocks like failed checks: the advice is to free the room first, then accept the
risk for that exact result, after which Apply rebuilds and rechecks the copy (it
refuses while the copy still cannot be made, and an unproven copy is never
authorized). A refused publication offers the kept copy for inspection only.
Without Stop, insufficient space to prepare a workspace ends the strategy
with `capture_refused` in phase `workspace`. For directories this covers the base,
`owner.json`, scoped home and copies, with the system's `causeCode` and cleanup facts.

A directory delivery that runs out of room answers the public receipt's typed
`refusal` (`space_insufficient`, the path it stopped at), `appliedPaths` (writes it
completed) and `treeMutated` (the target changed, possibly with none completed). A
verification copy without room is `applied_cleanly: null`, never a conflict, and
Apply and `apply/check` refuse it by one rule: an accepted risk authorizes only a
copy that was materialized, and never means the verification succeeded (the run's
view reads `verify_pending`). `accept_clean_patch`, the CLI and the macOS client
state the same facts in prose (`deliveryEffectsStatement`); the typed receipt is
Apply's. Apply journals the receipt in its idempotent command first, with the
delivery's coverage of this manifest beside it (never on the wire); the delivery
state and audit follow. A state that could not be written answers
`delivery_state_unavailable`, stating the delivery's own writes, refusal, detail
and `treeMutated` first; a same-key replay records it from that coverage
without writing a file, auditing again or rewriting an unchanged state; a replay
never records over a later decision. A receipt that could not be journaled answers
`delivery_receipt_unavailable` and leaves the command open. The state counts the
delivery's writes and the selected changes it found the target already holding
against this manifest, after the run's own automatic delivery (the work product's
`applied_paths`, bound by `manifest_sha256`), so a delivery that completes an
earlier partial one reads applied; a refusal that wrote nothing marks nothing. A run
whose automatic delivery reached the target but whose result could not be published
reads applied only from that receipt's `manifestCoverage.complete`: a change kept
in custody for its unknown preimage leaves it not applied.

Writable directory work produces a `files` WorkProduct. Its `files.manifest` and
`meta.manifest_sha256` address a complete file manifest in the existing run
artifact tree, including source/execution roots, selection, completeness, modes,
symlinks and full content references at `final/files/manifest.json` and
`final/files/content/<digest>`. The source root is the tree the selection was
read from: a delegated run's bound `execution.workspaceRoot`, otherwise the
project. A best-of winner therefore delivers back into that tree, and an apply
aimed at any other tree is refused. Completeness refers to the declared footprint,
not to an unobserved whole source tree. Null preimages mean proven absence;
`unknown` cannot authorize overwriting an existing target. Copied inputs remain
available for fresh verification, and new outputs outside the initial selection
are retained. The artifact endpoint streams exact manifest-referenced bytes;
bounded previews are not delivery payloads. Each artifact lookup reads the current
WorkProduct and checks the UTF-8 manifest text against its recorded SHA-256.
After full schema validation the bulk worker may retain one digest-keyed lookup
of exact artifact paths, hashes and sizes. Its limits are one million unique
paths and 256 MiB of accounting (UTF-16 strings and per-path overhead). If the
index would exceed either limit, the worker retains only the digest. Later
requests for that digest fully validate and scan the manifest without trying to
build the index again. The slot stays in memory even when idle, until a lookup
with a different digest replaces it or the worker exits. Alternating results can
therefore require a full parse on each lookup.
Each lookup resolves the current artifact address through the run-root path
checks. The serving request checks the open file's size and full digest before
sending 200.
Apply uses the existing command authority,
target mutation lease, verifier and per-file preimage checks against the original
source root. File contents, modes, directory entries and symlink targets retain
their filesystem meaning; special entries or unsupported filesystem operations
fail explicitly. Copy delivery supports apply, not Git commit/branch/PR modes.
A partial selection records `appliedPaths` in `final/delivery_state.yaml` and
keeps `applyState: not_applied` while changes remain. Only complete delivery
sets `applyState: applied`.
Explicit `discard` closes remaining copy delivery without applying or reverting
anything. One decision gives up everything the run still holds: a best-of
directory run can hold a refused candidate's kept copy beside its winner's
pending files, and both are discarded before the decision reports success (the
files flip first; a source release that then fails is reported, leaves the rest
held, and a repeated decision completes it). Releasing a source ends its custody
first and removes its files best-effort, so the answer reports custody released,
not files deleted. An applied or direct result stays as
it is. A conflict preserves unrelated target edits; if application stops after
some entries changed, the receipt names the applied paths and retains the rest.
It is not a whole-tree atomic transaction. Direct effects are already in place
and have no promised full rollback. Binary, large, GUI-created and file-only
outputs are evaluated from their recorded files, never from an empty text patch.

#### Git execution

`claudexor agent` defaults to `agent`. It is a one-candidate orchestrator/envelope
run: the harness works in an isolated workspace, Claudexor captures the git diff,
emits artifacts, and live project mutation happens only through explicit
delivery/apply.

An Agent whose effective access is `readonly` is the answer-producing narrowing
of that path: it skips Git/worktree preparation, snapshots, patch capture,
synthesis, delivery, and patch WorkProduct emission, while preserving the answer,
summary, telemetry, and native session. Patch-convergence controls (`attempts` or
`untilClean`) are incompatible with readonly and refuse typed before provider or
workspace work; they are never ignored or silently redirected.

Project envelopes live under
`~/.claudexor/v3/projects/<project-sha256>/workspaces/<task>/<attempt>/tree`,
which is the harness cwd. Isolated-thread and delegated execution keep this
project namespace: `owner.json` records `execution_root`; recovery, adoption and
release use the base recorded by its scoped HOME. Adoption keeps that path;
a missing execution root never redirects cleanup to the project.
Explicitly ephemeral roots (`scope.ephemeral`) use
`~/.claudexor/v3/one-shot/workspaces/`, beside their run trees. Legacy envelopes
remain readable and swept in their old namespace, without migration.
The checkout must contain the complete base commit. Missing partial-clone or
sparse-checkout objects, or shallow-source branches needing them, refuse workspace
preparation with the missing content and remedies: supply it or run in-place.
Claudexor fetches nothing. Failed Git status refuses preparation, never proves clean.
Failed/stopped preparation removes only directories it created; scoped isolated
bases wait for settlement and the release below. Removal failure retains the
refusal, names leftovers and records the fault. Stop reaches all preparation,
including thread worktrees and directory scans; one waiter cannot stop shared
store initialization. `harness.started` marks entry into the execution path.

Preparation Git, snapshots and copies carry the run's stop. Hooks and filters
(`core.fsmonitor=false`) join its scope or `thread-preparation:<job>`. A deadline
opens the latter first, Windows before Git preflight, ordinary POSIX turns
before checkout or initialization. Preparation settles before handover. Raw-record seeding stays
inside envelope preparation, before handover, for candidates and synthesis.
A caller Stop cancels preparation and releases its lease uncharged. A failure
without that Stop stays failed with its existing unknown-cost settlement.
Completion keeps the step's unconfirmed termination; `preparationSignal` carries
it to the terminal, whose `held` lists paths still present.

Resources retain their pre-spawn record (`threads/<id>/preparation.json`,
`early` until thread mutation; `owner.json`; unreadable records hold too).
Before mutation, `repository` saves the original Git common directory and inode.
Cleanup follows the worktree's repaired `.git`, then saved identity, then the
legacy project path; missing or replaced authority refuses before removal.
It saves that authority for preparation and purge before deleting `.git`.
`complete` precedes settlement, not handover. Failure settles first; live or
unreadable members hold. Generation-bound `cleanup_basis` preserves ordinary
`platform_limit` cleanup or successful `handover` across removal faults.
New holds and live children override it; `complete` or absent `held` is no basis.

One signal-free release serves creator, Retry, turns, purge, barrier, store prune
and startup sweep (also bases held past their barrier). Complete/early records
go alone; moved branches stay. Cleanup faults are retryable
`preparation_cleanup_failed`; platform-limit removal faults stay held without
claiming proof. Readers refuse held trees (HTTP 409). On Windows, Stop during
the baseline probe starts no Git child; a started user-lock step finishes first,
bounded by its watchdog. Direct exit and natural pipe closure give
`confirmed/not_provable` (`tree_only`); confirmed stops and ordinary failures
release under that limit. Unconfirmed stops/crashes without a basis require
operator confirmation. A late observed exit stamps PID and POSIX group holds;
`held.at` is not exit time, and other membership uncertainty still holds.

`gc preparations` (`GET /v2/maintenance/preparations`) lists roots (purged threads too)
and read errors. No links, `.` or `..`; other tree/config-root spellings require
the recorded spelling on restart. A permitted saved ordinary cleanup/handover
is `saved_cleanup`, not machine proof.
`gc release-preparation` requires Idempotency-Key and inspected digest.
`delivery.preparation_release` durably records generation-bound consent before effects
if needed; proof or `saved_cleanup` adds none; `confirmed_at` keeps prior consent.
Release holds the owner
(thread without queued/running turns, base turn or prune lock).
Receipts (generation, stop, basis, outcome) replay by key.
Restart's `interrupted` is unknown. Current children, measured scope members,
live creators, unreadable recorded identities and writer PIDs born within the
record's window refuse. A sole PID-only hold with unknown birth may be
operator-confirmed even after Restart, never machine-proven.
Later requests or owner release continue cleanup; historical
`termination_unconfirmed` stays.
Residual (INV-144): an uncaptured process that closed our pipes, left the group
and hides its environment cannot be seen.

Proven work product is the git diff in that worktree, a
declared run artifact, or the text answer. Capture reads only the physical execution root, whatever
its spelling: a project under `/tmp` is captured normally, while a write outside
the root, such as an absolute `/tmp/...` host path, does not enter the project
patch automatically and is not by itself proof of delivered project work.
Capture neither refuses nor redirects such a write; the access profile decides
whether the harness may make it.

A `git_patch_envelope` producer (raw-api) cannot read the tree, so its envelope
is projected into one hash-bound `RawContextPacket`, built at dispatch so it
describes that exact request: each try (a retry or an account hop included)
sizes its own packet, and a patch is accepted only against the packet its own
try sent. A convergence round (`attempts`, `untilClean`) asks such a producer
for the run's candidate intent, as one agent attempt does, never `repair`,
which it does not play: the round gets the same packet and patch protocol. The
run keeps one delivery base (`base_commit_sha`, the envelope's base), while each
dispatch describes the exact tree the candidate holds at that moment
(`base_tree_sha`, read through a scratch index as capture would record it). The
file list, blob identities and contents all come from that tree: each delivered
file is its blob's exact bytes, read from Git in one `cat-file --batch`, in the
repository form a patch applies to (the form `git diff` shows), so a file whose
line endings or filter Git converts on checkout arrives as the tree stores it,
and a blob that is not UTF-8 text is omitted as `not UTF-8 text`, or refused when
mandatory. The worktree is read only to choose and budget paths; the manifest
states each delivered file's blob figures and why any other is left out. So a later
round, or a raw round after a native one, reads what the earlier round left, new
files carry their own blobs, and identity and content are one object. The patch applies only
if the worktree still holds that exact tree (`raw_patch_base_mismatch` otherwise); capture stays base to
candidate, so the final result holds every round. The envelope records what it accepted
in per-worktree refs of its own repository: `refs/worktree/claudexor/raw-accepted` names a tree
of only the paths accepted patches wrote, as last written. Before a patch's first byte reaches
the worktree one transaction writes `raw-pending` (that tree with this patch's paths; renamed
or deleted ones leave) and `raw-pending-result` (the exact tree the patch leaves); another
then makes the pending tree accepted. A file either names beyond the base enters the next
round's tree and the envelope's captures by exact path while it is still a file, even when an
ignore rule matches it, so the result, Apply, Revert and the next round carry it; each view
keeps its own exclusions (nested repositories, so a file inside one stays out; in the capture,
the generated `CLAUDE.md` bridge). In a persistent thread each turn starts from the worktree's
record and files, and only the adopted winner's record replaces it. The record goes with a kept envelope, so a fresh manager, an
adopting `continueFrom` successor and the settlement and crash-sweep change checks see the
file too; no other ignored file, a gate's or a native round's, enters, even one a later patch's
ignore rule comes to match. A record that cannot be written, or a pending one an earlier patch
never completed (unless the worktree holds exactly its result: that promotion is finished
first), refuses the patch as `raw_patch_requires_isolation` before anything is written; a
patch that fails past `git apply --check` is refused the same way, its pending record still
naming what it wrote. A record that cannot be read is never read as nothing accepted: the
capture refuses (`capture_refused`, source kept), and the change checks count it as a change;
Git before 2.43 (no `show-ref --exists`) cannot tell a failed lookup from a missing ref and
reads it as absence. A refused patch is the attempt's
typed failure (`RunFailure.code`), never a crashed process or a same-prompt retry.
The code names what is wrong, not whether a request was sent: a patch intent
without its packet (`raw_patch_missing_evidence`) and an over-window request are
refused before any request, every other raw refusal after an answer, whose usage
stays the attempt's evidence. Codes the model's own patch caused
(`raw_patch_apply_failed`,
`raw_patch_outside_scope`, `raw_patch_stale_preimage`, `raw_patch_path_traversal`,
`raw_patch_binary_unsupported`, `raw_patch_truncated`; category `harness_error`)
reach the next round through the ordinary revise prompt; the isolation, evidence,
digest and base codes (category `internal`) end convergence, as an over-window
refusal does. A round refused with a correctable code applied nothing, so it has
no result of its own (INV-047): the identical-result check behind
`stuck_no_progress` skips it without resetting the accepted results' history,
and the repeated-failure stall counts it under its typed code, never as a repeat
of the kept result's gate verdict. It still spends one of the run's rounds, so
`--attempts`, configured round caps, time, money and cancellation bound
correction exactly as they bound any round, and the same code twice is a
repeated failure like any other. The project's
`context` config binds it:
`mandatory_files` are delivered complete, exempt from the ordinary 256 KiB
per-file and budget omissions, and a mandatory path that is missing, unreadable
or absent from the bound base tree refuses the attempt before any request
(`raw_context_mandatory_unavailable`); a credential-like name or content is no
such cause (INV-146). `include`/`exclude` select the
optional files. The request's capacity comes from the one catalog read the
per-spawn model gate makes under that try's credential, the same read that
admits an explicit model, and the request sends the key that read checked: a
key replaced while the packet is prepared is first read, and sent, by the next
spawn. The adapter derives the capacity from those rows without
reading again: the window of the requested model's row (a
declared routing variant resolves to its listed row), an output allowance (the row's `max_output_tokens`, else
16 384 tokens, never more than half the window; no `max_tokens` is sent), and the
framing outside the packet (instructions, user text, patch protocol, attachments
as sent, about 1 600 tokens per image; native video, audio and PDF are
provider-priced by duration or pages, left out and disclosed). With a known window the whole rendered
request is sized to it: optional files are dropped deterministically from the end
of path order and listed in `omissions`, and mandatory content that still cannot
fit refuses before any POST (`raw_context_exceeds_window`, naming the files,
their estimated sizes and the window). An unknown window keeps the 200 000-token
selection ceiling on optional file contents, labelled `assumed_ceiling` in the
packet's `budget` record and never a model fact; mandatory files are still sent
whole. A window is unknown only when that read has no row or field for the
model, or failed with no earlier successful read under the same profile and key
in this run (see [Routing](#4-routing): a failed read answered by such an
earlier read keeps its window; a missing or rejected key refuses before any
packet is built). A refusal at dispatch does not send that try's request and is
the attempt's typed failure, never a crashed harness. Every figure is a
ceil(characters / 4) estimate, never a tokenizer count;
the `budget` record and one status event per spawn disclose it, and the adapter
re-checks the final rendering against a known window before sending. The same
facts are typed for surfaces, never read from the sentences: that status event
carries `raw_context` (the request's estimate beside the packet's `budget`),
the attempt keeps the last try's as `raw_context` in telemetry, and the run
summary projects the final attempt's as `rawContext`. The adapter emits that
event just before its POST, so `raw_context` describes the request as prepared;
it does not prove the provider received it (a connection that never opens still
leaves it), and no surface calls it sent. An over-window refusal's
failure record carries `rawContextShortfall` (the window, the packet with every
optional file omitted, the framing, the output allowance and every mandatory
file's estimate, largest first; the parts sum past the window) with its typed
next actions, while `safeMessage` keeps the complete sentence. A patch
answer cut at the provider's output limit (`finish_reason: length`) that is not a
complete proposal is the typed `raw_patch_truncated` refusal carrying that cause;
a cut text answer stays the answer and says it may be incomplete.

Git admission follows the semantic run shape, not a blanket mode rule.
`GET /v2/run-applicability` (with the absolute `repoRoot` query) returns the
live Git capability plus the engine-owned `in_place | isolated` × `read_only |
agent_convergence | agent_other` matrix computed by the same predicate the run
preflight uses. An isolated thread materializes its persistent Git worktree on
the first mutating turn. Read-only Ask, Plan, and Agent turns reuse that worktree
when it already exists; before then they read the stable project directly and do
not initialize Git. Git-backed Agent write envelopes use the same idempotent initializer: `git init` plus a
deterministic baseline commit (author `Claudexor`) make worktree diffs honest
from the first run. Claudexor never creates or edits the project's `.gitignore`;
repo `.claudexor/` is user-owned config and runtime stays external. The action
is announced via a `project.git.initialized` run event in the timeline — never
a silent mutation. Exception (INV-075): a root equal to the user home
directory or a filesystem root — or one that cannot be classified (no safe
home resolves, or the root itself does not physically resolve; both fail
closed) — is refused with the typed `git_boundary_root_refused` error before
any mutation, carrying cause-specific required actions: the home and
filesystem-root refusals offer a project subfolder or a self-run `git init`
plus a first commit, while an unclassifiable root names its classification
failure and its own remedy; a home that is already a healthy repository is
respected untouched. Both operands are classified on their PHYSICAL
resolution (realpath of the raw spellings, exactly git's own `-C`
resolution), so a symlinked spelling of the home cannot slip past the guard
and a home that fails to resolve physically refuses fail-closed. Ordinary
non-git roots keep the announced auto-init only when a Git-backed shape was
selected; explicit directory execution does not take this path. If a
non-transactional Git step fails after
repository metadata may have changed, that same event carries `partial:true`,
the failed stage, and the proven progress before the workspace failure; CLI and
Control timeline render the incomplete initialization as a warning instead of
hiding it behind the terminal error.

Supported non-Git shapes remain available: Ask and Plan do not require
Git there, and explicit directory Agent execution supports both live and copied
workspaces. The legacy live Agent convergence path retains its copied baseline
when directory execution was not selected. A Git-backed shape instead refuses
before a provider starts when the
executable is missing, is Apple's developer-tools launcher stub, or fails its
probe. Direct `/v2/runs` keeps eager admission. A thread turn is persisted first,
then runs the same preflight in the durable daemon job immediately before
provider execution, so its typed problem survives reload and Exact Retry can
replay the unchanged target and options after Git becomes available.

Read-only turns provision a scoped harness HOME (and no new worktree) so native state —
plan files, session rollouts, transcripts — never lands in the operator's real
home. Codex and Claude config-directory logins keep transcripts in the
resolved account's registry store (or the default native store), so those
sessions survive the scoped home. Claude API keys and OAuth tokens instead
use the supplied `CLAUDE_CONFIG_DIR`: its lifetime matters. Cursor keeps a chat in
its config folder. On an account login every turn of a thread goes on in the lane's:
an ordinary Agent turn keeps its account's HOME and settings and has only the lane's
`chats` linked into the config folder of its run. On an API key such a turn uses the
host's own Cursor folder, so there a turn after one of the other kind starts a new
chat from the packet. A delegated thread keeps every turn in its lane. A one-shot ask/plan
gets a DISPOSABLE throwaway home deleted after the run. A read-only turn of a THREAD instead gets a DURABLE per-lane home under
`projects/<project-sha256>/lanes/<threadId>/<harness>-<profileOrDefault>/home`
(a lane = thread + harness + credential profile). Without a profile, Claude's
API key and setup token use separate subdirectories, `claude.unnamed.key/home`
and `claude.unnamed.token/home`, so retiring `claude-default` cannot delete
those new sessions. Auto launches use the source selected at admission, including
on model fallback. If the source becomes unavailable, the adapter refuses before
launch rather than use another credential with that session. Preflight may leave
an empty default directory. These directory names do not create account IDs.
Older mixed directories stay in place; back up
those lanes before removing a migrated login. `lanes/` is a sibling of `workspaces/`
and outside every worktree (INV-063). The lane home persists across turns so
the harness's recorded native session is reachable for Codex app-server
`thread/resume` / `claude --resume` on the next lane turn (INV-034); it is
removed only by thread purge, credential-profile deletion, or the orphan-lane
retention sweep, each of which refuses a link above the directory it deletes
and only unlinks one in its place. The in-place candidate of a delegated thread's turn (readonly
Agent included) runs in the same lane home, re-keyed to the account the
attempt actually resolved, so Ask, Plan, and Agent turns of one lane share it;
an in-run account hop moves the spec and the recorded home and account
together, on success and failure paths alike. Ordinary in-place Agent turns keep
the operator's HOME and take from the lane only what lets Ask and Plan resume their
session (`laneConfigEnv`): its `CLAUDE_CONFIG_DIR` for a Claude key or token, with or
without a profile, and its chats for a Cursor account. An in-run account hop replaces
that too. Missing Claude transcripts on those routes cause thread hydration instead
of a dead `--resume`. On a config-directory login Claude Code's own refusal decides
(see [missing Claude chat](#claude-missing-chat)).
Best-of and other disposable candidates keep their
per-attempt envelope homes. Read-only Deep Scan scouts also use temporary homes
and do not take a scoped key or token session from the lane. A missing profile
ID by itself identifies neither the store nor the credential.

Convergence modes also default to isolated envelopes. The CLI-only `--in-place`
is reserved for explicit stateful external adapters, such as Terminal-Bench
containers where runtime state is the deliverable and cannot be merged from a
patch. It is not surfaced in the macOS app and is not the default mutation path.

Chat thread turns run IN-PLACE: a mutating Agent turn executes directly in the
execution tree (the live project for an `in_place` thread, or the thread's
persistent worktree for an `isolated` thread — the orchestrator's internal
run-input carries this as `executionRoot`). A read-only turn uses an existing
isolated worktree directly, or the stable project until the first mutating turn
materializes that worktree. Thus the next turn sees the work, and the routed
harness resumes its own native CLI session, which already holds the delta, with
no continuation packet. A session bound to another folder cannot follow, as when
an Antigravity or Cursor thread leaves the project for its worktree: that turn
starts a new one from the packet. A best-of-N race still runs candidates in
throwaway envelopes from the tree's current state and may auto-adopt a verified
winner through the shared preimage-bound protected apply path
([Live-tree mutation paths](#live-tree-mutation-paths), item 3); stale or
conflicting targets leave `adopted:false` without destructive rollback. Blockers
(NEEDS_HUMAN / non-clean terminal) stop
adoption. An isolated thread's accumulated worktree diff is delivered to the
project on demand via `POST /v2/threads/:id/apply`. The isolated workspace is
pinned by a persistent `claudexor/thread-*` branch (not a dangling commit);
successful delivery advances that branch. Trash retains the thread and its
branch for 30 days and exposes explicit restore/purge routes; once
`purge_after` passes, restore is refused and the next disk-retention pass
purges the thread (see the thread lifecycle routes and disk retention below).

### Agent --n (race) / --create

Each candidate gets its own `WorkspaceEnvelope`. The orchestrator reserves
budget, runs the harness, captures diff from git, runs deterministic gates,
reviews/revalidates findings when requested, optionally synthesizes a new checked candidate,
and arbitrates. Best-of requests review; ordinary Single and `--create` do not
unless explicitly enabled. `--create` runs the same envelope pipeline with the
create-from-scratch intent (the CLI verb `claudexor create` maps here).
A candidate whose result holds secret-like strings is an ordinary working
candidate: it is gated, reviewed on its exact result (its rendered patch view,
or a copy of its saved changed files) and arbitrated like any other (INV-146). A candidate whose changes could not be captured is excluded when
another working candidate survives. That includes an isolated directory copy
whose retention setup then failed (owner decision): the healthy winner can be
applied, while the excluded candidate's exact receipt (cause, kept copy, the
retention stage that failed) is listed in the run summary and carried as the
error of its `harness.completed` event (full timeline row, bounded CLI follow preview). The
D-16d one-shot continuation reruns in its candidate's copy, so when its final capture refuses
the copy is kept and the exhausted original still leads (`interrupted`,
`context_capacity_exhausted`, unknown changes, never adopted). The continuation's receipt, under
its own attempt id, is the error of its `harness.completed` event and is named beside the
terminal: in the failure message, summary and decision evidence, with the record's capture facts
and inspection action; with a winner, in the summary and any blocked record's next actions. An
all-uncaptured race, an uncaptured in-place candidate, an isolated Git source
whose retention setup failed, or an injected Delegate-belt failure remains
terminal for the race. A winner whose harness failed after it changed files
leads its failure record and the returned summary with its own cause line, then
arbitration's ranking line, unless a review or check block decides the terminal
(summary.md names it as `- Failure:` either way); the phase stays `arbitration`,
and no loser's cause leads.

### Agent --attempts / --until-clean

One envelope is carried forward across repair attempts. `--attempts` stops at
the explicit cap. `--until-clean` has no fixed iteration cap and stops on
convergence, cancellation, budget/quota exhaustion, or no-progress stall after
eligible harness rotation; a finally refused login can end either (see the
transient-failure taxonomy).
Explicit review-off capped repair converges on deterministic gates, policy
findings and work-report completion, with no model review. A loop that ends
`not_converged` on an errored last attempt leads with that attempt's own cause
line and vendor evidence, as an errored race winner does; phase and category are
unchanged.

### Plan

Runs one eligible planner read-only with an explicit "plan, do not implement"
instruction wrapped around the goal (so the model produces a plan instead of
trying to build it and dumping code when writes are blocked). The canonical
`final/plan.md` holds the goal, plan and open questions. Multi-harness plan
critique belongs to Council's draft-then-merge strategy; Plan never enters the
code-review pipeline or carries reviewer/protected-approval controls. A
canonical plan also writes `final/work_product.yaml` with `result_kind: plan`
and zero file changes, so a surface reports "plan only — no files changed" rather
than a green "succeeded" over nothing. A follow-up turn implements it via the `planRunId`
field: Implement freezes the plan (sha256 recorded on the turn) and delivers it
to the executor as a server-owned file reference. The plan lifecycle — typed
open questions, server-derived readiness, plan freeze on Implement — is
plan-owned, not a permanent top-level app sidebar concept.
If budget settlement fails after Plan or Council produces text, the run fails
but keeps the text in `final/diagnostic-plan.md` and in retained output. It
publishes no canonical plan, question artifact or work product, so that result
cannot be implemented or answered as a plan.

### Ask --deep-scan (single report, width 1)

Runs one selected compatible harness read-only with `intent: audit` and writes
`final/report.md` (deep scan at width 1 — no swarm fan-out).

## 7. Control API

### Native credit admission

**Consent.** The config package keeps grants for managed Claude Code and Codex
logins (`config_dir_login`) in a private `account-credit-grants.json` file.
`credit-admission.ts` reads it afresh for the request's client, registration,
payer and revision. The global config lock serializes grant and registry writes.
Revocation keeps a disabled row with a new revision. A verified replacement
retires the previous payer's binding and grants, even without a reported balance
or an enabled grant. A delayed enable with the old off revision is rejected even
if the original payer later returns. An unnamed login resolves the registry
row by its managed default store, never by a reserved profile name. The quota
journal can preserve a pending retirement across restart. If its first write
fails, the in-process fence stays and the locked grant-file retirement still
runs. Pending retirement blocks credit admission, not ordinary routing or
explicit revoke. If neither store records the change, restart protection is
unconfirmed. Profile removal retires grants before publishing the registry
change and requires a readable grant store for these login rows. Unreadable
consent disables credit controls and admission; display reads never write.
Grant and revoke leave `config.yaml` unchanged.
See the [wire and downgrade contract](INTEGRATIONS.md#account-credit-consent).

**Claude Code.** The engine rechecks a run, thread turn or
[raw text operation](INTEGRATIONS.md#claude-code-model-source) before launching
Claude. The sign-in, poll and grant must agree on the account and organization.
The payer needs a usage poll from this daemon generation, at most five minutes
old and never future-dated. A replayed reading or status line cannot qualify.

- Enterprise and unknown plans cannot receive grants. The poll must show
  a spent window with a future reset, ordinarily `five_hour` or `seven_day`.
  A spent `weekly_scoped:Fable` window with its own future reset can also
  count for the exact Fable model requested. Max and Ultra include Fable.
  On Team, only a matching window that has started and has its own future
  reset proves inclusion. All other model limits still apply.
- The same poll must show Extra usage enabled and finite amounts satisfying
  `0 <= used_credits < monthly_limit`. If reported, Extra usage utilization
  must be finite and satisfy `0 <= utilization < 100`. A disabled reason, a
  known empty balance or a provider refusal blocks the paid launch. Personal
  plans also need a fresh positive prepaid balance. On Team, the member's
  remaining monthly allowance permits an attempt when the organization
  balance is hidden. Anthropic can still refuse it. An empty shared balance
  or organization denial blocks this hidden-balance path for five minutes
  from the observation, across members and daemon restarts. A newer positive
  balance can qualify directly. The quota journal retains only the organization
  digest and denial time for this check, never authority to spend. The adapter
  associates each live observation with its launch in memory. A late refusal
  can still block the original organization after a new login or a failed
  poll. If the launch identity was unknown, a later poll cannot supply it.
  A failed write keeps the live block and retries on the next poll, but a
  restart before that write succeeds can lose it.
- Every Claude subscription eligible for automatic selection, reserves
  included, must be out of quota for this model. Unknown quota blocks payment,
  even on a pin. A dated spent window on another login counts until reset,
  even during throttling, unless the login changes or a newer reading shows
  recovery. That older reading cannot authorize payment on its own account.
  A missing login can also mean an unreadable credential store, so it is not
  proof of exhaustion. A paid launch checks the selected login's own picker,
  including its live default if `--model` is omitted. An unresolved default
  cannot qualify. A current refusal or substitution of either the selector
  or the resolved model blocks payment. Claude still receives the original
  arguments; a workspace override or the provider can select a different model.
  For an omitted model, `default` or `best`, only the selected login can use
  its resolved Fable week as proof. Other logins need an exhausted account-wide
  window because their selectors may resolve differently.
  A ready thread binding counts even outside the automatic list. Restored
  included usage takes priority at the next choice.

The [account rules](#rules-for-single-accounts) still apply. `skip_extra_usage`
excludes automatic credit selection. A pin overrides the skip but cannot spend
without its own grant and an exhausted automatic pool. A weekly reserve on the
payer or a harness threshold below 1 blocks credit admission even on a pin.
The check governs new launches. Claude can start billing during an existing
launch, including on requests it repeats internally.

**Codex.** `account/rateLimits/read` puts `accountId` and `ordinaryUsageAllowed` on
the response, not in a bucket. The Boolean proves the backend workspace and user
matched the active login; the account ID and balances alone do not. The registry
binds that proof only when the workspace matches the unchanged managed store.
Credit admission needs explicit `false`, a fresh positive balance and an ordinary
spent text window from that poll. `false` can block ordinary text at a lower
measured ratio, without creating a window. That denial keeps its original
five-minute freshness bound across restart. It still applies while the row's
payer is temporarily unknown; a verified different payer does not inherit it.
A newer confirmed `true` for the same payer can clear it without erasing a
spent window. Legacy replies add no denial. A verified spending block or
depletion vetoes older or simultaneous evidence for that payer even if the
reporting login is disabled. Each login needs its own newer positive poll.
Depletion requires both credit flags false. Polls require a zero balance.
Native notices also accept null and successful managed raw HTTP replies may
omit the balance header. Both must postdate that login's poll for the payer.
They mark the last amount and time historical without reporting a debit.
The live veto survives a failed write. Replay restores historical balances
without payer proof. External sign-in changes can go unseen.

On a named Codex text lane, the engine can refresh funding before a new lease:
a later repair round even after included usage, a queued Best-of candidate or
Deep Scan scout, a later Ask or Plan candidate, and a separate continuation or
synthesis. It keeps the selected harness, requested model, Processing intent
and strategy inputs. Auto prefers recovered included usage. Before keeping an
unpinned thread's bound account, the engine checks current local quota, reserve,
and credential refusals after its login probe. If selection opens the pool, it
reuses that probe result. A pin stays on its named row.
Named Claude lanes go through the same selection. Their login probe is a child
process. When no account of the pool answers it, the later launch is refused (#953).

The engine compares alternatives under the current paid policy, including after
re-admission's login probe. Under `when_unavailable`, a verified included
alternative that remains eligible blocks credits except on the selected primary.
A current poller revocation disqualifies that exact native login despite an
older successful probe, unless newer matching authenticated evidence clears it.
Disabling the unnamed default login alone does not exclude a named account.
Repair can take its existing fallback; fixed slots cannot. Funding refresh does
not repeat the generation-capable doctor. If synthesis cannot be admitted,
Council keeps its drafts without a merged plan, Best-of keeps the candidates
for arbitration, and Deep Scan publishes the labeled bundle of scout reports.
After a typed limit, an in-attempt account rotation checks ordinary accounts
of the same harness first. Before a paid hop it reuses the lease policy with
current local facts: an initial attempt remembers the ranked pool before the
strategy limits its width; a later lease uses its own alternatives. A refusal
keeps the typed pool failure and does not start a new cross-harness retry.

Managed Codex text sends recheck funding at `turn/start` or the raw dispatch
barrier. Native quota notices received while awaiting dispatch feed that check
before the send without reordering the event stream or ingesting them twice.
The ordinary native check uses the saved reserve for the named profile and
applicable text window, including fresh 100% usage without a reported reset.
Built-in review and continuity summary sends also check their saved reserve and
do not borrow a grant. The paid check applies limits to both the requested and
native-confirmed models when they differ, and refuses a substitution established
by the account's catalog. The native run send also repeats the lease's
`when_unavailable` comparison against current local evidence before reserving
budget or recording admission. A late veto stops the send without probing an
alternative, changing the route or converting included usage to credits.

**Spending limits.** Provider refusals and independent model limits still bind.
`paid_fallback: never` or a zero run budget blocks explicit credit use on either harness.
A positive finite run limit allows at most one unknown-cost paid unit in
flight. It does not cap provider credits: sequential sends can still spend them.
If the debit remains unknown, a run with that limit fails budget verification
even if it saves output, such as a [diagnostic plan](#plan). Without a run limit,
the debit remains unknown but does not fail budget verification by itself.
See [integration receipts](INTEGRATIONS.md#account-credit-consent) and
[read-only recovery](INTEGRATIONS.md#caller-owned-model-operations).

### Processing and account catalogs

The optional Processing contract follows the
[single advisory rule](DEVELOPMENT.md#processing-preference). Model calls carry
`options.processingPreference`; Agent inputs carry `processingPreference` through
the captured task, helpers, reviewers, children and continuation. Adapter-owned
preparation resolves the actual account's native control before ranking and budget
reservation. `serviceTier` remains an exact native override. Requested cognitive
model and native variant stay distinct, and the per-spawn model gate validates
the actual account's chosen variant. Result/event Processing receipts separate
request, submission and observation; sessions may remain mixed or unknown.
Codex's Processing cost owner qualifies ordinary native Fast against the
subscription allowance described in the [Processing rule](DEVELOPMENT.md#processing-preference).
The same paid-policy resolver prepares routing, reviewers and final native
execution; final preparation recomputes the billing basis for the actual
credential route rather than retaining another route's included verdict.
The prepared `ProcessingCostBasis.kind=included` describes prospective allowance;
its optional `debit: "unobserved"` states that the route reports no actual debit.
Execution events carry that same basis: controllable cash stays exact while the
reported total stays unknown until an actual cash receipt, and token valuation
alone never proves zero cash. Without a preference, each governed spawn passes
the receipt its work unit already chose as the optional `chosen` field of
`HarnessProcessingSpec`. Only the Codex adapter honours it today, so a Codex
retry, rotation or continuation keeps that intent instead of reading the next
account's native setting; other adapters ignore the field and keep reading each
account's own setting. Routing freezes the intent per routed harness lane in
`context/processing_intent.yaml` (`RunProcessingIntent`) before any attempt, and
every governed spawn and rotation of the lane passes it. Exact Retry carries it
across runs: for a request with `retryOf`
and no preference, the daemon runner reads the source run's record and hands it
to routing as the run input's `processingIntent`; the retry records that
original (with its provenance), not its own fallback, so a retry of a retry
keeps it. A source without the record (an older run) inherits afresh. A new
command, including a new thread turn, chooses its own initial intent.

Existing catalog endpoints provide an opt-in `view=accounts` declared in the
operation catalog. It includes every enabled compatible account with its
availability/problem and its own catalog, provenance and observation time; one
failed account does not erase siblings, and manifest hints or cached observations
never acquire a new provider timestamp. Explicit profile selection narrows only
that account, execution keeps its own current readiness and model admission, and
legacy queries keep their strict response shape.

The operation descriptor's `view` parameter is the negotiation marker. Raw
`/v2/model-sources` metadata is enriched only with `view=accounts`, including
`processingPreferences`, `accountCatalog`, a source's structural
`imageGeneration` facet (absent means no image operations) and, with
`includeInputClasses=true`, its `inputClasses` (empty when none are declared);
Agent capability rows expose their contract separately. Account model responses carry `source` or
`harnessId`, `accounts` and `partial`; each row keeps `credentialProfileId`,
`availability`, `problem` and a nullable catalog. A missing catalog sets
`partial:true`, and a quota-blocked account may still have a readable inventory.
Catalog union serves discovery, not an inference entitlement or a capacity
assembled from different accounts. A network failure stays unknown, not proof of
absent authentication. Native array-only inventories have no observation receipt
and use a null observation time; manifest hints stay identified as manifest data.

### Prompt-cache lifetime

`promptCacheTtl: "5m" | "1h"` on `POST /v2/runs` and `POST /v2/threads/:id/turns`
(CLI `--prompt-cache-ttl`) chooses the native prompt-cache lifetime of every
session a run starts on a harness that translates it. Omission is Default: no
native control is set or removed, so vendor defaults, profile settings and the
inherited environment keep deciding. An adapter declares the exact values it
translates in `capability_profile.prompt_cache_ttls`; `GET /v2/agent-capabilities`
projects them as `harnesses[].promptCacheTtls` (empty when undeclared), and
`runControlKeys` lists the request key, so a caller gates on the routed harness
row instead of a harness name and keeps the key off engines that lack it.

The value is frozen into the task contract (`context/task.yaml`
`prompt_cache_ttl`). Continuations follow the `continueFrom` rule in the
[Control API](#7-control-api) map. Exact Retry replays the
recorded request and re-injects the frozen value when that request omitted it.
Routing forwards the value to every task-producing lane, the continuity summary
pass and reviewers only where the adapter declares it; elsewhere it is an
`ignored_settings` disclosure on `harness.started`, or `review.preflight` for a
reviewer. Delegation-belt children carry the parent's value in their own
request (`CLAUDEXOR_DELEGATION_PROMPT_CACHE_TTL` hands it to the belt), and
their routing applies the same rule. Best-of synthesis emits no
`harness.started`, so an undeclared synthesis harness runs without the lifetime
and without that disclosure.

The Claude adapter sets both `CLAUDE_CODE_PROMPT_CACHE_TTL` and
`CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` (main conversation and every other
request bucket, Claude Code 2.1.242 or later). A process variable outranks the
profile's lifetime settings; `FORCE_PROMPT_CACHING_5M` still outranks it. The
adapter never removes forcing or disabling controls. It discloses, once per
session, the ones known to govern instead: with the CLI's own truthy parsing,
`FORCE_PROMPT_CACHING_5M` against a requested `1h`, `DISABLE_PROMPT_CACHING`, and
a per-family `DISABLE_PROMPT_CACHING_<FAMILY>` only when the session asked for
that bare alias. A CLI whose init frame reports a version before 2.1.242 is
disclosed the same way; an unreported version proves nothing. Profile settings
files and managed settings are not inspected.

Each Claude attempt records a `PromptCacheTtlReceipt` in `final/telemetry.yaml`
(`attempts[].prompt_cache_ttl`): `requested` (the lifetime routed to that
session; the captured intent stays in the task contract), `submitted`
(configuration, not provider proof), `reason`, and `observed` with `write_5m_tokens` and
`write_1h_tokens` summed from the result usage's
`cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`. The
split describes what that usage reports, not which request buckets it
aggregates. A result without the split makes the attempt's counts unknown;
zero writes are `none`, not disabled caching. Lifecycle, outcome and cost never
derive from the receipt, and `inputTokenUsage` keeps its three keys.

### Caller-owned model operations

#### Image generation and editing

`ImageCallRequest`, uploaded with `purpose: "model"`, uses `requestKind=image`
(omitted stays text). Kind joins stored parameters and same-key identity; the
existing command, queue, flush barrier, custody and whole-digest ACK serve both
kinds, without another scheduler or resource purpose. Request/result schemas own
verbatim edit bytes, explicit options, requested/observed model, unknown cash and
usable images beside rejected siblings. Rejected or absent images mean a failed
command with a ready result; viewing/sending remain caller actions. Codex image
model ids are hints, not entitlement or an allowlist: explicit models pass unchanged,
without the text catalog. The shared resolver selects source/model/account apart
from the conversation model; only fresh confirmed auth refusal revokes the bound
credential generation. Subscription never falls back to API. The adapter records
its wire anchor/bounds, sniffs magic bytes without decoding and derives a turn-id
header from the operation id, claiming no provider deduplication.

Large edits parse twice and validate base64 on the daemon thread; near-cap requests
can delay other clients. Admission quota refusal is `subscription_window_exhausted`;
provider image exhaustion is `image_generation_limit_reached`. Aggregate byte limits
use `image_request_too_large`/`image_response_too_large`; an oversized individual
edit image returns `invalid_request`.

Live model enumeration is qualified by the adapter's declared credential routes:
a declared producer is used only on a known supported route, otherwise manifest
truth applies. Codex account enumeration is native-session-specific, so API-key
and unscoped legacy queries keep their manifest source instead of borrowing a
subscription catalog. A failed supported live inventory stays unverifiable and
never falls back to a convenient manifest to admit a model; under advisory
absences, an unverifiable answer or manifest miss sends the explicit model
unchanged (above). Authenticated raw sources declare
`inventoryAbsence` on `ModelAdapter`: omitted means authoritative, while Codex
declares advisory, so a successfully read catalog lacking an explicit model
permits the exact Codex request and failed catalog acquisition stays a typed
failure. Auth and model-scoped quota still participate in account selection. An
authoritative miss keeps its own cause; a pool containing model/general
unavailability never inherits a quota-only reset promise from other accounts.

Claude's producer is the prompt-free `initialize` handshake of the installed
`claude` binary (`harness-claude/src/model-probe.ts`): one stdin frame, the
picker rows of the `control_response` (`value`, `displayName`, `resolvedModel`),
exit on EOF, never `--model` (the CLI echoes it as a row), `--setting-sources ""`
and `--strict-mcp-config` (no hooks or settings echo). The raw-model source
removes every `ANTHROPIC_*`, `CLAUDE_CODE_USE_*` and `CLAUDE_CODE_OAUTH_*`
variable; Agent discovery scopes now drop those selectors too, except a credential
scope's own key. Agent doctor/readiness (config-dir) ignores inherited selectors,
while an Agent run keeps its own and re-proves the login at start. Scopes (owner decision 2026-09-24): a `config_dir_login` profile is
probed under its own config dir and keychain bridge, an `api_key`/`oauth_token`
profile with its own credential in its runs' env var under a scratch HOME (cache
keyed by profile id, never a secret), so the account view carries the account's
own rows; the unscoped listing runs credential-free under a scratch HOME with
non-essential traffic off and describes the binary alone. The probe resolves the
binary exactly as the spawn layer does (a caller's PATH patch replaces the
normalized PATH). Rows carry `origin` (`live`: picker selectors and their
resolutions as pinnable exact ids; `hint`: the frozen `CLAUDE_KNOWN_MODELS` ids
appended so presence never shrinks below the manifest) and diagnostic
`resolved_model` (the row id travels). The answer is total: any failure yields the
hint rows alone, reported as `source: manifest` with its frozen `verifiedAgainst`
stamp, not a live `api` claim. One cached single-flight capture per scope and
binary identity (realpath, inode, size, mtime; `harnessBinaryIdentity` in core)
lives an hour, a failure a minute, so an in-place CLI update is re-read without a
daemon restart. A login, logout or credential change keeps a profile's scope key
while changing its account, so every credential invalidation the daemon observes
(setup-job login windows, profile and secret mutations, the accounts-migration
rollback) drops every cached answer before configuration and quota reads that
can fail. A capture that began earlier stores nothing and leaves
a newer capture in place. A credential profile whose secret is missing answers the
hint rows without a probe or a cache read. The same invalidation owner
(`bustCredentialStatusCaches`) runs on every committed settings save, whatever it
changed, and on any harness's login window, and the clear has no scope, so the
credential-free binary answer goes too: the next read
of each scope spawns one prompt-free `initialize` child again (ten-second bound,
no generation; a profile scope's child also runs the vendor bootstrap its rows come
from). The cache is the daemon process's own and nothing re-reads it on a
schedule. After a change the daemon does not observe, such as an external
logout, `models()` keeps the previous rows until its first call past the hour, an
observed invalidation, a changed binary or a daemon restart; its `fresh` bypass
serves only a direct adapter caller, since no daemon models route accepts it and
no Agent read passes it. Raw Claude Code catalogs and Extra usage checks use
their own prompt-free capture (`ownedCapture`), bypassing the stored answer
and any pending read from a previous login. If the Fable week alone can
change the funding decision, the selector is also checked before the lease.
The account view adds a retained observation of its
own with no expiry (`accountObservations`): it keeps those rows past the hour until
an observed invalidation, harness maintenance, an explicit Accounts refresh
(`snapshot=true`), a changed profile row or a restart discards it, and a refresh
inside the hour retains the adapter's still-cached rows again.
The `--help` effort memo, the readonly-flag probe and the
`--version` read behind the snapshot-trust gate use the same identity and follow
a run's PATH patch, so every question about "the binary this run executes" asks
that binary. Two stated bounds: the memo is one slot (a patched run alternating
with host-keyed callers re-reads `--help`, one bounded spawn per alternation),
and a relative patch PATH entry resolves as the daemon sees it, so a binary
reachable only through a project-relative entry falls back to the snapshot ladder.

The opt-in Claude Code raw-model source (`CLAUDEXOR_CLAUDE_MODEL_SOURCE`,
`harness-claude/src/model.ts`) is the one exception to a single provider
generation (INV-014). An operation is bounded by one launch of the user's
unmodified `claude` binary, and only that CLI may retry, continue an interrupted
reply or correct structured output inside the launch. Claudexor never launches
it again, retries generation, switches the model, compacts or runs the caller's
tools. The source is off by default and offers no processing preferences. It
admits only a `config_dir_login` profile, the managed claude.ai sign-in made
with Claudexor's own login commands. The adapter refuses an `api_key` or
`oauth_token` profile as `auth_required` before any probe or launch, but the
daemon filters those profiles earlier (`model-account-admission.ts`): a pin
surfaces `model_account_unavailable` and Auto excludes them. The model path reads,
injects and forwards no token and removes every inherited `ANTHROPIC_*`,
`CLAUDE_CODE_USE_*` or `CLAUDE_CODE_OAUTH_*` variable (any case), so no key,
profile, endpoint, cloud route or model override can stand in for that sign-in.
The daemon's Claude quota refresher is a separate reader and still reads each
config dir's OAuth token transiently (see Design constraints). Right before the
launch `claude auth status` runs again with the same launcher, working directory
and environment as inference. `harness-claude/src/model-launch.ts` owns passive
executable identity and raw inference capture. The adapter compares that identity
across discovery, the version check a cache option or a PDF needs, login and the
dispatch write; a change invalidates the proof.
Use an absolute path for overrides: a relative path may resolve differently in
the daemon and the launch directory. A logout or
a login other than claude.ai stops it as `auth_required`, an unreadable or only
cached verdict as retryable `credential_probe_failed`, and an `apiProvider`
other than `firstParty` as `credential_source_unconfirmed`, all before dispatch.
A launch whose `init` reports an `apiKeySource` other than `none` has its reply
withheld under that code.

Each step launches `claude -p` once with stream-json input and output,
`--tools ""`, `--strict-mcp-config`, `--setting-sources ""`,
`--disable-slash-commands`, `--no-session-persistence` and `--max-turns 1` (two
for a structured reply, which adds a fixed `--json-schema`), with compaction,
model fallback and auto-memory turned off through the CLI's own environment
settings (the stream, not the setting, decides whether they held), in one stable
empty directory under the native state root. The system prompt (transport rules, the
caller's functions and leading instructions) is written to a mode-0600 file in
a per-call directory there and deleted after the launch. It is a transient
on-disk copy of caller content outside the model request resource; a crashed
daemon's leftovers are removed at the next start once their owning process is
gone (`reclaimClaudeModelScratch`). History is stateless (no `--resume`): one
user frame holds each canonical record as one JSON line (U+0085, U+2028 and
U+2029 escaped) and each image or PDF as a base64 `image` or `document` block right after its own
part, and with unchanged rules and functions the prompt prefix stays identical
as history grows. On stock CLI 2.1.355, 2.1.357 and 2.1.358 against a loopback
provider the CLI places three of the provider's four prompt-cache breakpoints:
two on its system blocks and one at the end of the request, behind an
environment section it appends after the user frame. While the system prompt is
whole, none falls on the history, so growth alone never makes it reusable.
`options.cachePrefixMessages` puts the fourth on the last block of the last record
the caller will repeat, and the CLI forwards it unchanged. There is no room for a
second one, and each frame would be a turn of its own, so the prefix cannot be
split into several.

Leading system and developer records are joined into the one system prompt.
`options.cacheSystemMessages` cuts it after that many of them with the line
`__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__`, at which
[the CLI splits the file](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts#cache-the-static-part-of-a-custom-prompt)
and which it removes. The CLI then marks the end of each part and no longer its
own identity block, so its breakpoints stay three. Ahead of them all comes its
[attribution line](https://code.claude.com/docs/en/llm-gateway-protocol#system-prompt-attribution-block),
a block of its own that changes in every launch. Anthropic documents that its
endpoint drops it before it reads the prompt, and a step inherits no other
endpoint. JSON escapes every line break in a record, so caller text cannot form
the boundary line. That line is documented from 2.1.275, but the count of
breakpoints was seen from 2.1.355, so only that version or a later one is sent it,
never with caching turned off and never without a record after it, since there
would be no second part to mark.

On a direct connection the CLI marks the first part `scope: "global"`. That part
is the caller's own text, so every split launch also sets the documented
[`CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`](https://code.claude.com/docs/en/llm-gateway-protocol),
over an inherited value too. On a stand that answered as `api.anthropic.com`
neither part then had a scope, and the `ttl` of every breakpoint, effort, adaptive
thinking and the limits the CLI states stayed the same. The request loses the
field that manages earlier thinking (there is none to manage), the one that asks
for diagnostics, the display setting of thinking, the effort repeated on the
environment section, the `DeferredToolPlaceholder` tool and eleven of its fifteen
`anthropic-beta` values. Tools or system prompt thus differ from an unsplit
step's, so a conversation that starts or stops splitting writes its whole prompt
again once. One of those values is `extended-cache-ttl-2025-04-11`. Anthropic
[has not required it](https://platform.claude.com/docs/en/release-notes/overview)
for a one-hour `ttl` since August 2025, but Claude Code's
[gateway page](https://code.claude.com/docs/en/llm-gateway-protocol#requests-and-defaults-by-connection-method)
still names it. A `ttl` is only a request: whether a subscription then writes for
an hour has not been measured, and `promptCacheTtl` in `appliedOptions` returns
what its usage reported. The last breakpoint moves from the environment section to
the caller's last block. There the next step can find a history that only grew, by
up to 19 blocks, even without `cachePrefixMessages`, which still ends the repeated
records ahead of a tail that changes. The CLI also stops reporting thinking
estimates; a reply that breaks off while thinking is then known only by the tokens
its result counts.

The provider refuses a one-hour entry after a five-minute one, while the CLI picks
its own lifetime by login and drops to five minutes inside a launch when usage
credits start. A step with `cachePrefixMessages` or `promptCacheTtl` therefore
states one lifetime for all breakpoints (`CLAUDE_CODE_PROMPT_CACHE_TTL`, read since
Claude Code 2.1.242). `cacheSystemMessages` alone adds no breakpoint to the CLI's
own, which agree, so it leaves their lifetime to the CLI. `modelStepCache` in
`harness-claude/src/prompt-cache.ts` is the one owner of these choices.

Native controls the daemon inherited stay in force, on Windows in any spelling of
their names. `FORCE_PROMPT_CACHING_5M` outranks the caller's lifetime, as in the
CLI, and a caller that names none follows an inherited one. `DISABLE_PROMPT_CACHING`
also removes the caller's breakpoint, and so does `DISABLE_PROMPT_CACHING_<FAMILY>`
when the requested name, the model it resolves to or another alias of that model
names the family, or when the selected catalog does not resolve the alias. Beside a
`CLAUDE_CODE_EXTRA_BODY` with a `cache_control` of its own a step places no
breakpoint and does not cut the prompt, since the provider refuses a fifth; the
lifetime a caller names still governs the CLI's own. An administrator's
[managed policy](https://code.claude.com/docs/en/managed-settings) outranks the
environment of a launch, also with an empty `--setting-sources`, and the adapter
neither reads one nor works around it. On the stand a policy that set
`CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` to `0` or to an empty string brought the
global scope back, one that forced five minutes left the caller's one-hour
breakpoint behind five-minute ones, which the provider refuses, and one that turned
caching off left only the caller's breakpoint. INTEGRATIONS says which options to
leave out under one.

Only Claude Code 2.1.355 or later, the first release seen forwarding a breakpoint,
is sent one; an older or unidentified CLI gets the request it would get without the
option, and the catalog's `supportedOptions` lists only what the installed version
is proven to honor. A later CLI that places a fourth breakpoint of its own would
exceed the provider's limit, so the loopback case (`model-cache-loopback.test.ts`)
is the one to repeat on a new release. The caller-side contract is in
[INTEGRATIONS](INTEGRATIONS.md#claude-code-model-source). No real cache hit or
subscription usage has been measured, and
`cacheKey` is accepted and not applied. The CLI can also declare a reserved
`DeferredToolPlaceholder` beside `StructuredOutput` without listing it in
`init`; it counts as a tool violation only if it runs.

This source checks login and runs a prompt-free `initialize` under the profile's
config dir. It uses no stored picker result or in-flight Agent probe. Concurrent
source reads can share one capture for the same profile, known credential
generation and observed program version. A request carrying credit approval
owns its picker read from the first pass, even when it considers included
usage first. At selection and again before dispatch, including after the
journal flush, this request checks the picker against the current payer even
if the model fits included usage. An external sign-in can change the payer
without changing the generation. If both identities are unknown, only
included usage can qualify.
Each caller gets its own catalog and the selector resolutions from that
read. Their digest participates in the
internal catalog binding even if all public rows stay the same. The catalog carries
`provenance: "claude_cli_initialize"` and the capture's start
as `observedAt`. Only `live` picker rows count; hint-only rows answer a
retryable `catalog_unavailable` and a logout `auth_required`. Entries state no
input modality and list the installed CLI's `--effort` ladder, unverified for
the account. Neither the picker nor `init` states a context window or output
limit. The CLI's own context-usage control request is not read: before a
generation it answered the same default window for `opus`, `opus[1m]` and an
invented model name (2.1.358, loopback provider), and sent token-count requests
to do so. The answering model's `modelUsage` row states both, and the adapter
returns them as `modelLimits` when it is the model's only row and carries a list
price: a model the CLI does not know gets default numbers. `x` and `x[1m]` are
one model with two windows, so a row naming another selector than the request
selected is not used; a bare one is, since 2.1.358 names the selector only where
the windows differ. `firstInputTokens` in it is the provider's input count, cache
reads and writes included, for the launch's first main-chain response, while
`usage` totals every internal correction. The adapter states it
only when no other turn, retry, resume or compaction is visible, all frames of
each response agree and the visible responses add up exactly to the launch's
total. It belongs to that one result and is not retained. The daemon removes
`modelLimits`
before it publishes the immutable result bytes unless the operation was created
with `includeModelLimits=true`, a choice bound to its idempotency identity.
`harness-claude/src/model-limits.ts` keeps the last ones in memory per login,
exact model (context selector included), credential generation and launcher. A
catalog read opens a login's next epoch, so a step that ends after its sign-in or
program changed returns its own limits and replaces none. The
next read repeats them with `limitsObservation`, which either catalog view shows
only for the same query flag; without it those numbers are null, whatever
`includeAdmission` says. They take no part in the
catalog signature, so learning a window ends no operation selected before it. A
row shows that the picker lists
the model for this login, not entitlement or a successful generation, so
`inventoryAbsence` is advisory: an explicit model the picker omits is still sent
unchanged, after accounts that list it. A selector the first ready login lists
costs three login checks: one to admit it, one inside its single catalog read
and one just before the launch. For a selector it does not list,
such as `opus` where the picker names `opus[1m]`, each step admits and reads
the further logins until one lists exactly that name and serves it. If none
does, the request goes unchanged to the preferred or first ranked one as
`unlisted_fallback`. Within that selection a login whose check does not admit it
(signed out, another sign-in method, no verdict) is asked once per credential
generation, and later picks read that exact status. No admitting answer is kept,
and a new selection or a check for another account after a failure asks again.
Through dispatch, quota checks include
the model the selected picker resolved, so `default` can meet an Opus window.
The native rate-limit reader reports measurements and refusals to the same
credential binding even if no terminal follows. Windows are dated as their lines
arrive on stdout. Within one launch, each refused scope keeps its latest reset.
A terminal quota refusal is
`subscription_window_exhausted`, with the reported reset, scope and constraints
when available. `quotaWindows` preserves simultaneous scopes and resets; the
longest reported wait heads the problem. An organization disabling subscription
access or a required verification can refuse the login for every model as an
`entitlementDenial`.

A text reply is the text of one provider response, the last attempt when the CLI
retried the request (`api_retry`), and `result` must equal that text or its last
block. Responses are never joined: after a cut the CLI asks the model to resume
(an `isSynthetic` user turn), and the next response may continue or start over
without the stream showing which. That reply is withheld as `incomplete` with no
message or tool call, although the cut and resumed requests may already have
used quota. Two responses on any other boundary, any other `result`, an
unreadable line or a second result are withheld the same way. A text reply
completes only on `end_turn` or `stop_sequence`. A structured reply (functions
offered and `toolChoice` not `none`) is read only from the CLI's native
structured-output carrier, whose fixed schema does not enforce each function's
own parameters: the adapter checks the top-level shape, declared function names,
object arguments and required properties, derives deterministic call ids and
refuses `strict: true` on an offered function as `unsupported_parameter`. It
completes only on `tool_use`, `end_turn` or `stop_sequence`. For managed logins,
a missing `result` frame gives `cancelled` or `provider_failed` even after
compaction. With a `result` frame, a compaction boundary gives `incomplete` with
`context_overflow` unless `apiFailureProblem` identifies a subsequent failure.
Size refusals also give `context_overflow` for
`terminal_reason: "prompt_too_long"` (HTTP 400) or `"blocking_limit"` paired
with `api_error: "prompt_too_long"`. The CLI's size check excludes the system
prompt and covers only the next request. A mid-stream break can trigger a resend
without an `api_retry` frame, and compaction may send a summary request.
`blocking_limit` therefore requires one intact result with explicit zero input
and output counts, empty `modelUsage` and no response, retry, compaction or
unreadable line to establish `not_started`.

The adapter sums the CLI's top-level input, cache reads and writes into
`usage.input_tokens`. Usage can span requests and omit helpers listed only in `modelUsage`.
Cost provenance gives disclosed responses, retries and resumes, the last input
and distinct responding models when they differ. `total_cost_usd` estimates
value only if all `modelUsage` rows give `costBasis: list`. Cash stays unknown.

Only a CLI launch that never started proves `transport_not_delivered`. After
refusals, compaction, integrity and turn checks, a non-cancelled `is_error: true`
result with `terminal_reason: "api_error"`, absent or null `api_error_status`
and a [known transport symptom](INTEGRATIONS.md#claude-code-model-source) gives
`transport_unknown`. Only an immediately preceding synthetic root error for the
same session and single user message can supply a network code.
An API error or missing result after output is `incomplete` with generation
`started`, never retryable. A failed retry, announced compaction, cut capture,
conflicting results or counted tokens preclude a finding of `not_started`.
Any positive input in `usage` (including either cache write lifetime) or token
in a `modelUsage` row counts. A raw step owns its whole session. A fully read
content refusal (`stop_reason: "refusal"`) is `failed` under its own code and
never retryable, whatever its result counts. Remote URLs, non-`auto` image
detail, any file but an [inline PDF](INTEGRATIONS.md#claude-code-model-source) in a
user or tool message, other part types and images outside the CLI's declared types
and limits are typed `unsupported_input`, never stripped;
`processingPreference`, `maxOutputTokens`, `temperature` and `serviceTier` are
refused as `unsupported_parameter`.

Codex's account rows and per-model effort come from one `model/list` read of the
installed CLI (`harness-codex/src/effort-probe.ts`): a prompt-free `app-server`
child with a ten-second bound and no generation, which may fetch the list remotely
under that home's credential. Discovery, `models()`, processing preparation and a
run's effort resolution share one cached answer per (`CODEX_HOME`, binary identity),
at most 64 entries. A live answer lives ten minutes and a failed probe's recorded
snapshot one minute. There is no single flight, so concurrent reads of an empty
entry each spawn a child, and probes that overlap with no drop between them keep
last-answer order, so a slower failed probe can replace a live answer for its
minute. A login or credential change keeps a home's key while changing its account,
so the same invalidation owner (`bustCredentialStatusCaches`) drops every entry
before the configuration and quota reads that can fail, and harness maintenance
drops them too. A probe running across that drop still answers the caller that
started it, which asked before the change, so that one call can carry the earlier
account's rows or ladder into a listing or a run, as a cache hit just before the
change would. It stores neither its answer nor its failure, so it cannot reach a
later reader or replace what a newer probe stored. The drop has no scope, and the
owner runs on every committed settings save and on any harness's login window, so
the next read of each home spawns a child again. The cache is the daemon process's
own and nothing re-reads it on a schedule. After a change the daemon does not observe
(a vendor login or logout it did not run, an account change on the vendor's side), a
live answer stays until its first read past the ten minutes, an observed invalidation,
a changed binary or a daemon restart, and no daemon route forces a fresh read. The
account view's retained observation keeps those rows past the ten minutes on the
terms stated above for Claude, and a refresh inside them retains the adapter's
still-cached rows again.

The engine also accepts a raw model step independently of Agent Runs. It
dispatches at most once (INV-014): one provider generation or, for the opt-in
Claude Code source above, one launch of the user's CLI. `ModelAdapter` in core
and the model-operation schemas define caller-owned
messages, function tools, tool choice, generation options, account selection,
native continuation and the observed result. The caller keeps its system prompt,
conversation, tool execution and cognitive loop; no Run, Thread, plan, workspace,
review loop, model fallback or internal compaction is created.

The Codex transport in `harness-codex` uses a selected managed ChatGPT profile,
the official CLI for an expired-token refresh and the raw account's model
catalog. Discovery varies with the declared client version, so a missing row
proves no minimum-version or entitlement refusal. The transport declares ITS OWN
verified level, `CODEX_HTTP_CLIENT_VERSION` (`http-client-version.ts`), raised to
a newer selected Codex CLI and never below the constant. The native fixture stamp is a different fact from this HTTP minimum and from
the selected vendor program version. Installing a newer selected CLI CAN raise the HTTP
catalog's declared client version and change which model rows the same account
sees; that visibility is not proof of entitlement or generation. The account
view carries each catalog's declared `clientVersion` and source, plus
`sourceProgram` for the program path/version that supplied the observation. Selected-account discovery can negotiate `includeAdmission=true` with
`requestedModel` for those facts and `admission: {requestedModel,
inventoryAbsence}`, which permits an attempt without a synthetic model row or
generation claim; the basic query omits admission metadata. The
constant moves with a recorded catalog fixture pair (`fixtures/models-http-*.json`)
whose shared rows must stay identical. Refresh work is serialized per canonical
managed home; a cancelled caller cannot release another past a still-live
refresh, and each caller rereads current authorization. Selection hands its
exact-profile catalog to the invocation, which rechecks the account fingerprint; credentials are never cached across operations, a catalog only as a dated positive below, and an
unknown fingerprint keeps fresh discovery and cannot authorize native
continuation reuse.
Raw model selection and run start (the admission pass, the account preflight,
billing verification and reviewer seats; mid-run rotation still probes
physically, and an Antigravity answer there can only retire a dated proof)
share one admission-grade positive login observation per store
graph (`model-login-readiness.ts`), keyed by the exact profile and locator, the
adapter's non-secret store versions, credential generation, and
`observeHarnessProgram` identity/version. Unknown identity never authorizes reuse.
Positive hits under the shared doctor TTL (`CLAUDEXOR_DOCTOR_TTL_MS`, default
90 seconds) never renew the physical date. The Antigravity adapter instead
always probes physically. Only the confirmed quiet probe timeout preserves
its prior dated proof without republishing it; Accounts refresh still reports
unknown and never treats that date as a fresh success. Any other answer but a
success retires it, and so does a check that threw, unless its caller left it
or a credential or program change ended it: an abandoned check is no denial.
An Antigravity Accounts quota cycle's `/quota` or `/model` read retires it only
on the vendor's own refusal or authentication rejection, ordered by when the
read began, and never dates one. A result across a store/program change
cannot renew the old proof. The [INV-135 pool rule](#credential-profiles-inv-135-unified-account-model)
rechecks the exact dated binding, current eligibility, usable credential and
quota just before the one Ask handoff; it does not re-run the login or prove
subscription entitlement. Display projections, eligible sets and winners are
not reusable admission evidence.

Only identical in-flight raw I/O is shared. Catalog keys additionally include
account/capability fingerprints, an opaque digest of current authorization,
and the declared client version. Keys contain no tokens. Unknown or different
identities never join and never cancel each other; completion/error removes
entries. Each waiter has its own lifetime: one leaving preserves others, the
last leaving aborts, and shutdown or a change of that read's own credential
generation or harness program ends it (a default-subject change moves no
registered row's generation). A login probe or catalog read ended by a
credential change (a login probe also by a program change; nothing is repeated
at shutdown) runs once more under the new identity (any login lifecycle moves
every row's generation), so its caller still gets an answer; nothing from the
ended read is used, a read that ended with its own answer keeps that answer,
and a second change during the repeated read still fails its operation
`auth_changed`. A successful Codex catalog read may answer later raw-model selections
under the same catalog key and the stat versions of the owned `auth.json` and
`config.toml` for the doctor positive TTL from the start of the physical read
(`model-catalog.ts`, owner decision 2026-11-18). A hit keeps the original
observation date and records no `catalogTransport` step. A failed catalog read,
failed account authorization, unknown or changed identity, or program replacement
invalidates the fact. An HTTP or terminal stream refusal of a listed model or its
account also invalidates it. An account-wide authentication refusal on an image request
drops the text catalog. Image quota and image-model entitlement leave it available.
A malformed request (HTTP 400), rate limit or server failure on a generation leaves
the catalog available. Dropping the fact fences publication by reads already in flight.

Within the 90-second default TTL, a caller can join a GET begun before a refusal.
Concurrent GETs publish in preparation order, which can differ from wire order and
leave an earlier success reusable after a refusal. A late refusal for a replaced
principal or an input-specific HTTP 403 can discard a usable catalog and cost another
GET. A program change during preparation can return one obsolete, uncached answer.

A pin and its run-start probe keep the pin's own
wait and never join an ordinary probe. After each wait a consumer judges again only the
account it waited for (`liveAccountRefusal`: enablement, a revoked or unusable
credential, and live usage against the headroom threshold read at admission, as
a strict pin of that account is judged; refusals, substitutions and capability
marks are re-read by the catalog stage). It keeps the catalogs it selected and its
exclusions: a change about another
account neither restarts the selection nor re-reads a catalog, and an account
whose read failed is not tried again. A pool refusal reports the causes of its
own decision, so an account blocked now reports that block rather than an
earlier refusal of the same selection. Model-constrained reads bind to the
catalog revision at selection, including GET admission and alternative-account
checks. A newer, different read of the same account can make the binding stale;
a selection cannot return on a proven stale binding. Identical reads can share
the revision, and unknown generations do not prove a change. A display that
names no model needs no such binding. Generation also reserves and releases its
own slot. An observed Claude CLI replacement voids a selected Claude catalog
before inference, even if the picker read has already completed.
The public catalog GET may reuse a dated positive login probe. It reads the catalog
physically and cancels on HTTP disconnect. Accounts retains its display observation
until invalidation. Refresh checks the login physically, and the first catalog read
after Refresh also acquires physically. Either read can join identical
physical I/O already in progress. Accepted durable model operations retain their own
lifetime, independent of the connection that created them. The Codex `/models`
request and response body share a 60-second transport limit; expiry yields
`catalog_unavailable`, never an empty successful inventory, and Auto continues
its normal candidate search. A DNS failure, missing route, connection refusal or
connect timeout produces `catalog_unavailable` with `context.cause: network` and the
connection's `errorCode`. A socket `ETIMEDOUT` qualifies only when the failing syscall
was `connect`. A deadline that aborts the read preserves any such connection error the
transport reports as it settles. The public catalog GET returns the same retryability
and problem context as the operation receipt, including `poolCause` on pool exhaustion.
Only a successful read can answer a later selection.

Operation receipts carry optional `preparation`; HTTP GET exposes it only with
`includePreparation=true`, so strict earlier clients keep their DTO. It contains `totalMs`, `steps`
and `process`, frozen at dispatch or a pre-dispatch failure. Each step records
`count`, `totalMs`, `maxMs`: `payloadRead`, `payloadParse`, `admission`,
`loginProbe`, `loginReady`, `catalogRead`, `catalogTransport`, `selection`,
`reserve`, `adapterAuth`, `adapterBody`. A step's `totalMs` is the summed waits
of this operation: concurrent probes can sum above the elapsed `totalMs`, and a
wait that joined a shared read measures only its remaining part. `catalogRead`
covers the adapter read; its nested `catalogTransport` measures the vendor
fetch/body wait, including a shared read. `loginProbe` counts physical login
probes this operation launched or joined directly. A login probe inside a
shared Claude catalog read contributes to `loginProbe` only for the operation
that initiated the read. Joiners measure their wait in `catalogRead`.
`loginReady` counts readiness reused without a probe. Steps overlap and must
not be summed.
Process `eventLoopActiveMs`/`eventLoopIdleMs` use the same utilization source as
loop-facts; `childLaunches`/`childLaunchMs` measure launches including synchronous
leader identity capture. These process deltas include other concurrent work
and are not per-operation CPU attribution. No body, token or account path is
recorded. Older receipts omit the optional timing object.

In Auto even recovered quota beats credits. Within each tier, listed accounts
precede advisory misses. A soft observation (a live pre-progress
refusal, or a served-model substitution of a non-preferred account) moves that
account/model behind both groups, and a temporary capability mark behind the soft
ones, because a soft observation may belong to one request.
`preferredProfileId` orders accounts within a group; it cannot override a mark,
a refusal or a listed alternative. History is the one exception: an unmarked,
unrefused preferred account to which a message's native continuation is bound
stays first even when its catalog omits the model, because that history replays
only there. A marked or refusing one yields, and the selected account rejects
the history locally with `invalid_continuation`. The resolver retains catalog hashes for invalidation. The adapter owns the dated
catalogs used by later raw-model selections.

A pre-generation Codex HTTP 400/404 that identifies an unavailable model
returns `model_capability_refused`. An explicit vendor `model_not_found` after
dispatch also retains the model-scoped unusable verdict read by Agent and
model selection. Recognized wording and `model_not_supported` use capability
marks and the shared pre-progress observation without disabling the account.
Eligible unclassified refusals keep their own error code and initially record
only the observation. Both paths bind evidence to the account and requested
model so an older refusal cannot undo newer service.

Only `retryOnOtherAccount=true` authorizes one separate, identical Auto request
on an eligible unmarked account. Pinned operations and history bound to the
refusing account receive no grant. The [host contract](MODEL_CAPABILITY_ROUTING.md)
defines the qualifying failures, correlation, mark settlement, episode start
(`modelMarks[].since`) and remaining alternatives. An explicit
[content refusal](MODEL_CAPABILITY_ROUTING.md#content-refusals) ends the request
without changing account evidence or granting a retry. Each operation still
dispatches at most once (INV-014); the Claude Code source counts one CLI launch,
inside which the CLI may repeat requests.

The process-local capability ledger has a four-hour TTL
(`MODEL_CAPABILITY_TTL_MS`). Expiry admits one concurrent probe. Service clears
the mark, a capability refusal renews it, and an uncertain or cancelled probe
delays the next probe by four hours. A content refusal leaves the existing
deadline in place. An in-flight probe sorts last. Another operation may still
dispatch on the last eligible account without owning its probe.
Correlated retries prefer any unmarked comparator over all capability rows,
including expired marks. Changed catalog content, account identity or managed credential
generation clears marks early. Codex computes a separate opaque capability
fingerprint including the token's plan claim: a plan change does not change
`accountFingerprint`. It is an engine-internal invalidation token that public
catalog responses omit. Changes are recognized on the next live catalog acquisition; the Accounts
display cache stays separate from execution admission.
Overlapping requests bind the credential/catalog generation; late outcomes cannot
recreate an invalidated mark or erase newer evidence. A login holding the
credential-mutation window makes the generation unknown, not changed: operations
are served, nothing is recorded, cleared or confirmed, and marks keep ordering. The ledger is bounded to
512 subjects/attempts and forgets evidence on restart.

Operations created with `captureRoutingEvidence=true` retain selection and
differential evidence in their receipt, detail and result; routing evidence read
with `includeCapabilities=true` exposes the temporary marks beside existing
routing observations. Both are opt-in, so strict clients of the earlier shapes
keep validating. The
[host contract](MODEL_CAPABILITY_ROUTING.md) specifies the request, refusal,
receipt and Accounts fields, compatibility signal and invalid-retry handling. The real daemon/control-API fixture in `model-services.test.ts` verifies
A's exact HTTP refusal, B's service, the status mark and strict pin behavior;
the same SQL daemon with a mocked adapter covers unrecognized refusals (service
elsewhere confirms a mark, a second refusal marks nothing, every excluded failure
class leaves ordering unchanged) and the soft-before-mark fallback order.

The Codex transport's single inference POST, like the Claude Code launch,
follows a committed dispatch receipt and a completed `flushed()` barrier. A
barrier failure or cancellation while the adapter still
waits inside that callback sends nothing and keeps `not_started` with the attempt
stamp and route; once the callback returns, an uncertain outcome stays unknown.
The JSON body is compressed before that receipt (zstd level 3,
`Content-Encoding: zstd`), as the vendor's own client does on this endpoint,
unless `CLAUDEXOR_CODEX_REQUEST_COMPRESSION` is `off` (or `0`, `false`, `no`);
catalog and image requests are not compressed. The bytes as sent stream with their Content-Length and are what
the delivery facts count, so a smaller body is fully handed off sooner and more
of the remaining upload failures read as unknown. `request-delivery.ts` observes
public callbacks on the existing dispatcher; its lazy `dispatcher-accessor.cts`
preserves native cold initialization, proxy, TLS and pool ownership. It asks the
dispatcher for two timeouts on this request only, whatever the dispatcher's own
values: 300 s for the response head and 300 s for the response body. They are
the HTTP library's clocks, not wall-clock deadlines, and an expiry is the
library's report, not a measurement of what the provider sent. On HTTP/1.1 both
are counted in the library's own ticks, and a stretch in which the daemon's
event loop is blocked counts as one tick, so a blocked daemon postpones an
expiry by about the length of the block. The head clock starts with the request
and restarts whenever the socket pushes back and when the last body byte is
handed off; while the body is still being written it ends the request only if
the socket is still backpressured. Such a call reads as an incomplete upload
when body bytes remained to hand off and stays unknown otherwise. The body clock
restarts on every chunk of the response. On HTTP/2 the values are the stream's
idle timeout in both directions, on the runtime's ordinary timer, which keeps
counting while the event loop is blocked. Their phases follow the undici of the
dispatcher that sends, and native fetch's own dispatcher is Node's, not this
package's pin: from undici 7.29.1 the head value runs
until the response head and the body value after it, with the HTTP/1.1 codes;
before it the body value runs throughout, the head
value is unused and an expiry carries another code. An unknown dispatcher keeps
its own limits. A call that the head timeout ends after the whole body was
handed off, or that the body timeout ends, stays `transport_unknown`:
`errorCode` in the problem's context carries the library's code and, for those
two codes, the message names the library's timeout and the engine's setting in
words that clients must not parse.
Proof of non-delivery yields `transport_not_delivered` with one of three bases:
`connect_failure` (the dispatcher reported an error before it began writing the
request, whatever the error's code; a dispatcher that wrote before its
`onConnect`, or an interceptor that withheld that callback, would make this
false), `incomplete_upload` (the upload broke before
the whole body was handed off) and `http_408` (the peer's statement that it did
not receive a complete request, with the refusal's own request id, vendor code
and retry hint kept; an intermediary answering 408 after the origin accepted the
whole body would make this false). `ModelOperations` refines the
terminal to `not_started` only after publishing that proof, keeping the
attempted-send stamp and route; an error after writing began with no chunk
observed, full handoff, unobserved transport, crash and publication failure stay
unknown, and no adapter retry is added.
Canonical instruction messages keep their roles and ordered text parts in
Ouroboros history. Because this subscription backend rejects `system` messages in
`input`, Codex's wire projection maps each canonical `system` message to the
high-priority `developer` role; existing `developer`, `user`, `assistant` and tool
messages keep their roles and order. Callers that provide both canonical `system`
and `developer` roles share the provider's `developer` level on this route; the
caller's history keeps the distinction. The string-valued
`instructions` field is always empty here, and its field limit is distinct from
the model's token capacity. Responses SSE is translated structurally, including
image blocks, original tool IDs and complete native output items. Unknown
model/window/usage/cash stays unknown; `maxOutputTokens` and `temperature` are
explicit unsupported options, not silently dropped, and CLI compaction percentages
do not reduce catalog capacity. Outside Codex and the opt-in Claude Code
source, installed harnesses expose only Agent capabilities.

Catalog `inputModalities` is declared metadata (the `ModelCatalogEntry` field
states its semantics), not an admission gate: unless the caller asks for proof
with `inputRequirements`, a text-only list or a missing model row never stops a
request on modality grounds. The provider decides whether to accept input the
selected transport can carry. Catalog metadata does not prove that the model
received or understood a particular input.

The optional `inputClasses` field on `ModelAdapter` lists the inline content the
adapter verifies and forwards: the attachment input-class shape plus the message
roles that may carry it, with `max_count` counted across the whole request,
history included. It is negotiated on the account view of `model-sources`
([caller instructions](INTEGRATIONS.md#caller-owned-model-operations)), and the
adapter enforces that same object. Codex validates inline user and tool audio in
`response-content.ts` and forwards it in place as Responses `input_audio` with
the canonical data URL of the recording, in message content or a
`function_call_output`. No path lookup, remote audio fetch, transcoding or tool
execution is involved. The supported formats and limits are in the caller
instructions; they bound decoding in this adapter rather than the size of a
provider request or the cost of parsing the model-purpose resource. Claude
`model-prompt.ts` emits native image and PDF blocks immediately after each
numbered part in the caller's ordered records. Its PDF version floor comes from
the Agent declaration and is checked on the launcher bound to the model step.

`ModelCallRequest.inputRequirements` is the caller's explicit demand for
positive proof before generation, negotiated by the same descriptor. One core
function, `inputRequirementsShortfall`, owns the comparison: the catalog must be
a `provider_http` read listing the requested model exactly once and declaring
every requested modality verbatim. Unknown (`[]`) is not proof, and a pinned
profile must still answer for the caller's `accountFingerprint` (`auth_changed`
otherwise). Selection asks it for each candidate after the recheck, credit and
listing checks, on a catalog read without dated-positive reuse: Pin refuses,
Auto passes over the account in its usual order, and the pool refusal is
`input_requirements_unmet` with `unmetAccounts` only when no other cause
remains. The Codex adapter asks the same function of the catalog it dispatches
with, so a direct `invoke` enforces the requirement too; the account and
generation recheck before dispatch is unchanged. The capability alternative scan
carries the modalities, so `retryOnOtherAccount` names only an account that
proves them, and the retry digest binds the requirement. Without the field
INV-104's advisory absence and unknown metadata apply and no catalog read is
added. The Claude Code picker is not `provider_http` and gives no account
fingerprint: it cannot prove requirements, even for images. Proof does not
change the dispatch bound above (INV-014).

The optional top-level `nativeContinuation` carries live transport state in the
same private request/result resources, apart from historical assistant
`codex.responses.v1` output items. Omission preserves stateless result shapes;
null starts an empty caller-owned turn. `codex.turn.v1` binds the first successful
`x-codex-turn-state` response header to the actual source, profile, account and
model; matching calls replay it unchanged even after an incomplete body, and
changed or unknown route identity starts empty without refusing generation. The
caller keeps it through tools, steering and compaction within a live turn and
clears it at a new turn or cold restart; there is no daemon state map, checkpoint
token, automatic retry, or token in public receipts and usage.

Historical assistant `codex.responses.v1` items replay only under the exact
account, profile and model that produced them, so the binding stays truthful when
the vendor answers with another model. A turn the same account served with
another or an undisclosed model is sent through its canonical content and tool
calls with the original tool IDs instead. A message with nothing to send that way,
a changed or unknown account, or a continuation of the wrong format or payload
shape refuses with `invalid_continuation` before dispatch. That projection drops
an assistant turn's native item boundaries, phases and encrypted arguments; the
original payload stays in the caller's history. The live transport continuation
binds to the model the terminal response named, so a turn another model answered
is not replayed under the requested model, and an unknown model leaves it unbound.

`ModelOperations` reuses daemon commands, idempotency, queue capacity,
cancellation and terminal state. Model runners obey their class and explicit
global limits ([Main Execution Paths](#6-main-execution-paths)); permits last
through runner settlement, cancellation included, but not the result-digest ACK
wait. They are not Agent Runs. Commands hold content hashes and resource refs,
not conversations. Model uploads use `ResourceStore` atomic finalization and
exact input delivery (INV-146); they cannot become Agent attachments. Create and
dispatch read request bytes off the request thread; result GET is synchronous,
so ACK cannot interleave. Engine authorization never enters the payload.

Result GET returns exact digest-bound bytes without acknowledging them. A client
accepts custody before ACK and recovers a lost local reply through the same
operation identity. Request bytes are released at terminal state, response bytes
after ACK and unacknowledged responses 30 days after readiness; existing
maintenance reclaims crash residue, then calls the daemon's `pruneHistory`
owner (including cancellation-set cleanup) through both runtime compositions.
That reclaim and the response-expiry timer list the payloads still in custody
through the resource state index, so the listing reads the ready resources only,
not the released and expired rows the table keeps. A recorded response expiry stays the release
timestamp through delayed cleanup and restart, while an ordinary ACK uses its
actual release time. Redundant uploads on an idempotent create are released
without touching another live command's input. Outside the Agent history cap, a
settled model receipt, its command idempotency binding, its stream event copies,
and its unreferenced model-purpose upload/resource rows leave 24 hours after the
later of termination and response acknowledgement/expiry (while unacknowledged
`ready` responses keep their 30-day custody window); until then a same-key create replays without
another generation. Later reads answer `model_operation_not_found` (a released
request `resource_not_found`), proving neither non-dispatch nor cost; new bytes
under the old key are a new request. A provider
refusal, a never-dispatched operation and an unknown outcome after engine death
are separate facts. A crash after response bytes are published but before the
terminal SQL commit keeps an unknown outcome; uncommitted bytes cannot certify a
completed response and are reclaimed as crash residue.

Callers may request `captureEffortEvidence=true` on the model-operation POST,
discovered through its query descriptor, to retain the adapter's typed
`effortResolution` receipt. Omission and false strip only that field before
immutable result publication, preserving strict legacy result bytes. The literal
true choice is part of command parameters and idempotency identity: a rejoin keeps
it, and changing it under the same key conflicts. GET returns the stored bytes and
original digest for ACK without projection. The choice never changes the
inference request, real provider `appliedOptions`, dispatch or generation count;
historical results are unchanged.

Callers may independently request `captureFailureEvidence=true` on the same POST,
discovered through its query descriptor. Omission and false keep the legacy
command identity and strict result shape; true is bound to the idempotency key
and cannot change during a create rejoin. It is transport evidence intent, not a
generation option. For failed, incomplete or locally rejected processing,
the optional private `failureEvidence` in `ModelCallResult` holds every byte
returned to the reader, encoded reversibly, plus the original exception, causes
and aggregate members. SSE, non-success inference HTTP bodies and post-dispatch
fetch errors share one capture owner. An absent response contributes zero body
bytes. For the Claude Code source the reader is the launch's stdout capture: the
exact stream-json bytes, including a reply Claudexor withheld, with stage
`claude_cli_stdout` (`claude_cli_launch` when the CLI never started); stderr
appears only as a redacted tail of at most 500 characters in the problem
context. `bodyComplete` means observed reader EOF, independently of provider
terminal framing; an unreceived suffix is never claimed captured. Successful
completed results carry no duplicate wire. The evidence follows the existing
result resource, GET, ACK and expiry; only compact structural diagnostics enter
the problem, event ledger and status.
For a failed or unknown stream whose reader saw bytes, compact problem context
also carries `timeToFirstChunkMs`, `lastChunkAfterResponseMs`,
`silenceMs` and `largestSilenceMs`; `lastEventAfterResponseMs` and
`eventSilenceMs` measure the last parsed SSE event, so a later comment heartbeat
or unfinished frame advances only the chunk clock. All offsets start at response
headers, not request dispatch. They are measurements, not an idle watchdog or
retry signal: a missing terminal frame stays `transport_unknown` under the
existing custody/no-blind-retry rule.
Coherent provider terminal facts precede message conversion: unusable completed
or incomplete output keeps its provider outcome and usage, with null message,
`response_rejected`, `response_received` dispatch and failed operation lifecycle.
Provider failures keep their typed problem even when irrelevant output is
malformed. A caller must distinguish this known rejection from unknown dispatch;
neither authorizes an engine retry or a never-sent/free claim.

An opted-in advisory request may return `processing_unavailable` with context
`generationStarted: false`, `processingFallback: "standard"` and
`processingRefusal: "capacity" | "unsupported"`, only for a non-success HTTP
response: HTTP 429 `resource_unavailable` on submitted Flex, or HTTP 400
`unsupported_parameter` for `service_tier` on submitted Fast/Ultrafast/Flex. An explicit
native `serviceTier` override never becomes an advisory fallback. The operation
still records the physical send and `response_received`: the proof concerns
generation, not dispatch, and a Standard follow-up is the caller's separate
request and reservation. No engine retry is added; generic auth/quota failures,
timeouts, unknown outcomes and in-stream failures provide no such proof.

The operation catalog and generated endpoint reference define the protocol.
Auto prefers a suitable prior profile. A typed catalog refusal excludes that
account for the rest of the selection epoch. Auto tries the next compatible one.
Pins return their refusal without rotating. The pool handles quota read failures
without a separate retry planner or store. Cooldowns need a vendor reset or retry
delay to avoid an invented reopening time. Claude Code's undated cooldown applies
only to the refused window's models.

Pool refusal alone proves no quota limit. Model calls in Auto report
`subscription_window_exhausted` for quota (`poolCause: quota`), `auth_required`
for missing logins (`auth`) and `credential_pool_exhausted` for both (`mixed`),
keeping the quota `resetsAt`. Only ready accounts date the pool. Unknown, empty
or disabled pools give `poolCause: unavailable` and null `resetsAt`. Only then
do proven limits add `quotaResetsAt` (earliest reset, null if any is undated).
`signInAccounts` orders eligible logins (no keys or tokens) by `state` (`required`
before `unknown`), then `credentialProfileId`. Run and rotation failures keep the
message, `code`, `resetsAt`, `quotaRefusal`, `credentialReadiness` and `nextActions`.
Only model responses expose `poolCauses`, `quotaResetsAt`, `signInAccounts` and
`heldAccounts` as fields.

If all catalog connections fail, retryable `catalog_unavailable` carries
`poolCause: network`, `errorCode` and untried accounts' known `poolCauses`.
DNS failure (`networkScope: "shared_endpoint"`) ends catalog reads and account
picks for this operation only. Shared outages keep model-specific refusals and
admission causes in `poolCauses`. Confirmed local logout counts as `unavailable`,
an unspent 100% reserve as `quota`. Prior fallback reads keep priority and live recheck.
Adapters verify accounts before catalog use. Generation needs a bound account
and an available probe. Blocked handoffs and generation refusals never restart
discovery. Route, proxy or credential failures affect one account. Legacy selected-account
reads check quota without generation. The opt-in view lists enabled
[inventories separately](#processing-and-account-catalogs).

A failed or interrupted operation, or one cancelled before starting, names its
requested model as problem context `requestedModel` when known; `route.model`
stays provider-observed or null. Execution names the model of the request bytes
it read, none if they do not parse. A terminal before that read or without an
execution receipt (queued cancel, unreadable input, restart recovery) names the
params `requestedModel`, kept outside idempotency identity: create's parsed
bytes, or an unverified raw `claudexor.enqueue` claim. A queued cancel reports
`model_operation_cancelled` with dispatch `not_started` and no response; records
without the name read as before. An older release refuses a root this one served
([semantic floor](#upgrade-backup-and-restore)); only an older build of the same
version could open it, and it reports such operations as not found.

A terminal response may disclose a model other than the requested one, with no
error and nothing in the account's quota. The result then carries the optional
`modelMismatch` fact (`requested`, `observed`), set only for a completed or
incomplete response whose known observed model differs by exact id, or by the
adapter's own verdict. Claude Code reports the final provider response's model
and resolves aliases through the catalog that selected the account. A context
suffix such as `[1m]` is ignored; a dated id can match an undated one, but two
different dates cannot match. The adapter returns `null` on a match and omits
the field when it cannot tell. Outcome, message, usage and custody are unchanged, and the engine
neither retries nor discards the generation. Accepting it or creating another operation is the
caller's choice. The same composition point records a
`ModelSubstitutionObservation` in the daemon's in-memory
`AccountObservationLedger`: bounded (64 rows per kind), newest-wins per verified
account fingerprint (falling back to profile id) and requested model,
kept 30 minutes (observation retention, not a vendor reset time), never cleared
by a later success, voided with the shared credential generation at the unusable
ledger's call sites, and never recorded while a login of that harness holds its
credential-mutation window (#363). The same ledger holds pre-progress refusal
observations (1 hour, cleared on matching service) and raw-model Auto provider
overload/server-error observations (clamped vendor `retry-after` up to 15
minutes, or 15 minutes when undated, cleared immediately on matching service).
While an observation is live, Auto selection for that model ranks the account
and any profile sharing its verified `accountFingerprint` after every other
selectable account without a capability mark, oldest observation first, so a
fully marked pool takes turns; it never excludes an account, never writes quota,
and never exhausts a pool. A pin resolves first; a bound preferred account yields
on live refusal or overload/server-error observations, not on substitution. Agent
Runs do not pass substitutions.

Catalog `provenance: "provider_http"` means the adapter read and validated a
successful upstream HTTP catalog response at `observedAt`; reuse keeps that time.
Other provenance values, including `claude_cli_initialize` (a local capture of
the installed Claude CLI's model picker) and historical diagnostic strings,
certify no provider contact. The control API forwards these adapter-owned fields without
turning loopback reachability into upstream evidence, and catalog failure returns
the typed problem, never a refreshed timestamp on an earlier catalog.

The daemon is the durable scheduler. `DaemonServer` requires an injected durable
command authority and has no in-memory command-record fallback. The HTTP control API is a live viewport and
artifact/delivery facade. Every implemented operation is declared once as a
code-first **route descriptor** — a plain entry in the control-api operation
catalog (`packages/control-api/src/operation-catalog.ts`) carrying method, path,
one-line summary, mutability, auth boundary, applicability plane, and
request/response schema names.
That catalog is the single source of truth (Zen #4): the daemon serves it at
`GET /v2/operations`. `node scripts/gen-endpoints-doc.mjs` writes two
projections: the canonical inventory below, from the route guards actually wired
in the control-API source, and, from the built catalog's descriptors, the
machine-readable endpoint map for external agents at
`docs/reference/endpoints.json` (method, path, mutating flag,
applicability, summary, auth, located parameters, and request/response/error
schema names referencing the generated JSON
Schemas in `packages/schema/generated/`). README and INTEGRATIONS link here
instead of maintaining duplicates. A freshness gate (`scripts/docs-truth-check`)
fails when the descriptors and the actual wired route guards drift apart in
either direction, so an added or removed handler cannot silently escape the
catalog. Field-level semantics live in the schemas themselves: every control DTO
carries `.describe()` documentation that lands in the generated JSON Schema
files.

`applicability` groups an operation under the resource plane it acts on —
`global`, `project`, `thread`, or `run`. Collection and create routes inherit
their family even without an instance id (`GET`/`POST /v2/projects` are
`project`, matching how the run and thread collections are classified), so a
context-aware consumer can filter operations by the selected resource.

`requestSchema` names the JSON request **body** DTO only. Strict non-body inputs
— GET query filters (`fresh`/`all`/repeated `harness`, the credential-route
model filter, the setup-job list filter, the trust `repoRoot` scope) and SSE
resume cursors (the `Last-Event-ID` header, plus the run stream's `lastEventId`
query alias) — are declared separately in each descriptor's `parameters`
(name, `query`/`header` location, required/repeatable, enum or generated
schema reference, and one-line semantics). A machine consumer can therefore
build a full valid request, including resumable streams, without guessing.
The control API validates request bytes as strict UTF-8, rejects malformed
percent-encoding in the path with a typed `400 malformed_request_path` (never a
`500`), projects request-schema violations into structured `fieldErrors`
(JSON Pointer → messages) with a single-line human summary rather than a raw
validator dump, and validates the per-run SSE cursor as a nonnegative integer
`seq` before opening the stream. Its HTTP server keeps idle keep-alive sockets
for 65 s (longer than clients' idle-reuse windows, such as httpx's 5 s, which
would otherwise race the server's close), allows 66 s for request headers, and
does not bound the receipt of a request body, so a large upload during a busy
period is not cut. The PUT writes its bytes on the libuv pool, and the request
thread can answer other control requests while that write is in flight.
Concurrent PUTs share the process's pool write gate with the engine's other pool
writes ([Main thread and disk waits](#main-thread-and-disk-waits)); it leaves
pool threads for DNS and other filesystem work, and a PUT holds a slot only
while one of its writes is in the pool, not while it waits for the body. None of
these limits applies to responses or SSE streams.
Once stopping, it closes each kept-alive socket as soon as its response finishes,
so the longer keep-alive window never delays shutdown.

HTTP handlers stop at entry when the client has already disconnected. Run detail
checks again after addressed lookups and before its cursor/artifact projection;
yielding run pages and thread projections stop before further expensive reads.
A normally consumed request body is not a disconnect: Node may mark it destroyed
while its response socket remains live. Already-running synchronous work cannot
be interrupted, and disconnect does not undo a mutation already admitted.

An admitted continuation whose predecessor record or run directory disappears
before execution fails with `continuation_predecessor_unavailable` (404, not
retryable), before orchestrator or harness startup. It never becomes a fresh run.

Authenticated `GET /v2/daemon/status` reports current heap usage and limit, RSS,
external bytes, heap arguments and the first normal-admission memory snapshot
(null until admission opens). It works in recovery-only mode. Sampling forces
no GC and loads no retained commands. SQL supplies the job count, the scheduler
the live counts. The last completed ten-second `loop` window (initially null)
reports delay p50/p99/max (10 ms sampling, idle p50 near 10 ms), busy share
and GC pauses (count, total and maximum). A blocked timer leaves it stale and
extends `windowMs`. The first window starts when the daemon arms the timer.

A maximum delay or late close ≥1 s logs `loop_stall` with these facts, RSS,
heap used and main-thread user plus system CPU (`threadCpuMs`, null if
unavailable). Low CPU can reflect scheduling, paging or a wait. Log-only details:

- Codex keeps two independent maxima, each null without a sample ≥1 ms.
  Both use fixed names (`other` for unlisted methods or item types, null for
  absent item type). `fileChanges` gives the length of the `changes` array
  on a fileChange item, otherwise null.
- `longestCodexMessage` times synchronous JSON parsing through dispatch or
  failure, including nested work. It gives UTF-8 bytes without framing and
  elapsed `phasesMs` for stages reached. Parsing includes validation. Initial
  `autoReview` precedes `approvals`. Replies use `rpc` and the pending method
  if known. After `quota`, `notification` groups root handling (including
  root-only review), steering and enqueueing. `checkedFilePaths` counts file
  approval checks attempted, including move destinations and the first
  refused path (zero if none, null outside file requests). `quotaWindows`
  counts windows mapped on arrival (zero for credits alone, null if skipped
  or interrupted).
- `longestCodexMapping` times shared root and subagent event conversion,
  excluding queue wait and delivery. The Codex `run.stream` total includes
  arrivals and conversions of any duration, counting each section separately.
- Store maintenance reports kind and age of the oldest active request
  (`activeMaintenance`) and kind and duration of the longest completion
  (`longestMaintenance`). Each completion counts once, on reply, exit or
  the first loop close that sees its end stamp at or before the loop's
  monotonic cutoff. Missing samples are null. Worker stamps cover non-SQL
  work too, excluding queue and reply transit. Exit without an end stamp
  contributes no duration.
- `worstSyncInWindow` lists the three longest labeled spans. `longestDisk`
  lists up to three removal, rename or fsync calls by duration, site and
  completion time. The log keeps the eight largest `work` totals and separate
  `ioWork` totals, omitting classes below 1 ms and their disk samples. The
  write counts toward the next window. Samples overlap and cannot account
  for all busy time.

The root owner writes JSON stages and `[time] message` lines to `claudexord.log`
(16 KiB per record, 256 KiB per generation). Opens check parent privacy, owner,
type and link count, with nonblocking flags where supported. Each oversized
legacy file gets its own discard receipt. Rename replaces `.1`. A later write retries
a failed rename or reopen. `claudexord.rare.log` and its `.1` (256 KiB each)
retain stalls and Stops across quota rotation. `daemon logs` shows the current
main tail and up to 40 lines across both rare generations (`rare_tail` in JSON).
Read errors name the generation.

The status `store` facts report flusher state, interval, last barrier and lag, WAL bytes,
open obligations, busy waits, request-thread COMMIT timing since the store opened
([SQLite engine store](#sqlite-engine-store)), integrity and current import
progress. A field is null when its owner cannot observe it; pending integrity is
not a successful check.
The `routes` array in `timing` adds completed response/disconnect count and p50/p99/max latency
by HTTP method and operation-catalog template, both `lifetime` (since process
start) and `window` (the last completed loop window). SSE latency includes the
stream's whole lifetime. Unknown URLs/methods share `OTHER <unmatched>`; raw
URLs, query values and identifiers are never retained. At most 256 route keys
retain aggregate lifetime/window histograms and the same breakdown for each
observed outcome (served, not_found, disconnected_at_entry, disconnected or failed).
The fixed-capacity microsecond histograms have two significant digits;
maxima are measured directly and rounded to a microsecond. Before the first
window, window metadata and per-route windows are null; an empty completed
window has count zero and null latencies. The status request itself is counted
when its response finishes, so it appears in a subsequent read.
The `worstSync` array in `timing` retains only the 32 longest instrumented synchronous sections
since start (descending, later samples win ties), with operation, duration and
timestamp. Labels cover `store.begin_immediate`, `store.commit`, `store.external_write`,
`scope.persist`; `control.run_detail` and `control.run_summary` remain accepted
so clients can parse status from engines that report those synchronous spans.
`process.identity_capture`, `run.telemetry_write`, `metrics.harness_write`,
`file.write_text`, `file.capture_write`, `daemon.log_line`, `retention.inventory`,
`retention.candidate` and `prune.terminal` name the synchronous
work that stays on the main thread by design ([Main thread and disk waits](#main-thread-and-disk-waits)).
Detail and summary report worker queue/projection wall time in `bulk`.
For each instrumented class, `timing.work` reports lifetime and last-window
counts, sums (`totalMs`) and longest sections (`maxMs`). Each section keeps
its I/O time but excludes nested work, including separately reported COMMIT.
After an await, only a new section counts. Classes cover control handlers,
vendor frames and raw completions by harness, journal appends and landing
callbacks, catalog parsing, child launch (lookup and identity capture),
Codex login output parsing, inventory, candidates and pruning.
In `worstSyncInWindow`, several spans can describe the same pause. Command
pruning splits full elapsed time (including SQL and COMMIT) into `phasesMs`.
Upload binding steps carry only the `uploads` phase label.

The log's `ioWork` covers selected sites. `totalMs` sums calls and `maxMs`
times one call or step. The SQLite method determines the class.
`store.sqlite_read` counts get, all and each iterator step (iterate, next,
return) separately. `store.sqlite_exec` covers prepare misses, exec, rollback
and `run` even with `RETURNING`. `store.unlink`, `store.rename`
and `file.fsync` time removal attempts, renames and flushes. `process.sync`
names the longest synchronous probe or child call by `site`, including group
identity reads on Darwin and Windows. `file.walk` includes metadata checks,
reads and hashing within measured scans. Disk waits can occur without fsync.
`store.external_write` appears only among longest spans.

Scope persistence measures synchronous serialization, not its asynchronous file writes. These
samples may overlap and do not identify the cause of a delay. A `store.external_write`
sample gets a separate log line only when it enters the lifetime `worstSync`
list of 32 spans. The line reports purpose (`blob_body` or `import`), byte count
and the available timings for metadata,
`O_DSYNC` open/write/close and publication. The status schema is unchanged.
`store.commit` also exposes lifetime `p50_ms`/`p99_ms` using the same histogram precision.
Older engines omit the new optional fields. The catalog still points to the
same `ControlDaemonStatus` response schema.
No memory, loop, timing or store measurements impose automatic admission thresholds.

The authenticated read-only `GET /v2/daemon/route-health` answers, for the
last seven days before the request, how each route fared, a route being one
harness crossed with one effective access profile: the terminal product runs
created inside the window, counted as succeeded, failed, cancelled (cancelled
or interrupted) and other, plus for every route its three most frequent
failure groups, keyed by the typed failure category, sub-code and the first
line of the display-safe message (redacted, at most 160 characters). The
harness is the run's settled route harness from telemetry, else its failure's
harness (an older record's only when it was the run's one proven lane, or a budget
denial refused it), else its sole attempted harness, else its primary harness, else `unknown`; the access profile is the
one the engine passed to its routes (telemetry, else the task contract), else `unknown`,
and the retired `external_sandbox_full` counts as `full`. Routes are sorted by
harness, then access. The answer is computed on demand from the retained run
records: no store and no background job. The window is a creation cohort
because creation is the indexed order of the public run page: the scan walks
that page newest-first and ends at the first record created before the window
start, at the end of the retained records, or after 2,000 records, so reaching
an older record proves every run of the window was seen (a finish-time window
would need a new store index or an unbounded sort). Only the bound makes the
answer incomplete (`complete: false`, `incompleteReason: "scan_bound"`; the
counts then cover the newest runs read): the engine keeps every terminal
command record for at least thirty days, longer than the window, so an
exhausted listing is complete. A run still active, or one that finished after
`generatedAt`, belongs to a later answer. Each selected run contributes only
its route facts, read in the shared bulk worker (one `route-facts` job per
run, yielding between runs) from at most four engine artifacts: telemetry,
the task contract only when telemetry names no effective access, the failure
record, and the work product only when a deep scan skipped synthesis (it names
the scout that produced the report), each capped at 1 MiB. The event journal, budgets and the rest
of the run card are never read, and an artifact that is absent, malformed or
over the cap counts as absent. The lifecycle comes from the daemon job state,
so a run whose artifacts are unreadable still counts under its real
lifecycle. A process-wide cache holds the facts of the runs the last answer
read (at most 2,000), each valid while its lifecycle, finish time, job error
and run directory stay the same; every answer replaces it with its own runs,
so a repeated poll reads only the runs new to it. Route-facts jobs are not
timed in `GET /v2/daemon/status`, whose bulk kinds stay the closed set older
strict clients validate. Disclosed limits:
runs of removed projects are not served and cannot be told from runs that
never happened; a run whose tree retention already deleted before a scan
cached its facts keeps its lifecycle and job error but reports `unknown`
access and, when it failed, an `unknown` failure category, and an artifact
over the cap degrades its run the same way. No threshold or alarm is derived
from the counts. The operation catalog lists the read, so a client discovers
it; an older engine answers 404, which `claudexor doctor` prints as
unavailable while it prints the summary line and the routes with failures of
a current engine (`route_health` in `doctor --json`). Doctor reads it after
its other sections, and any other failure (an HTTP error, a lost connection,
an answer that does not match the schema) keeps those sections and prints
route health as unavailable with that masked cause (`route_health: null` and
`route_health_problem` in `doctor --json`; the problem is null after a 404 or
an answer). A route line keeps its counts; its rounded failed share reads
`<1%` or `>99%` where rounding alone would show 0% or 100%.

#### Engine store identity

`POST /v2/handshake` returns top-level `storeId`, the durable engine store's UUID (stable across restarts, absent when unavailable), only to a request sending `X-Claudexor-Store-Identity: 1`, so older strict same-major clients keep the legacy shape; a run 404 is meaningful only together with the same `storeId`. Likewise `capabilities` only to a request sending `X-Claudexor-Capabilities: 1`: `[{name: "run-deadline/1", stopGraceSec, boundary}]` on Linux once the daemon's startup boundary probe finished (`boundary` is `cgroup` or `marker`), an empty list elsewhere.

A run lookup and its admission can name that store, so another store's answer cannot pass for absence. `GET /v2/runs/:id` adds `context.storeId`, the store just read, to its `http_404` problem whenever that store has an identity. To preserve strict clients' wire shapes, only with that header do run and thread-turn creates (including [claimed starts](INTEGRATIONS.md#start-claims)), their retries and `rerun_with_feedback` name the accepting store: top level on a handle, in `context` on a pre-run refusal. A task-group receipt always does. An admission whose store has no identity is still accepted and claims nothing, and so is one whose start could not be read back. A caller keeps the receipt's store and compares it with the 404's. A different or missing store leaves the run unknown. The same store proves only that it retains no such record, never that the run did not start, because retention can remove a record. `claudexor inspect` reports the answering store in its message and `context`. The CLI and MCP send the header, so the CLI's `--json` and NDJSON results, MCP launch and continuation results and `claudexor_thread_turn` handles carry the accepting store. Other run-scoped 404 routes do not name a store, so only this lookup and the [start lookups](#7-control-api), whose answers always name their store, can speak for a store's absence.

Retained task-group reads are composed by `sqlControlReadSources` and
`readTaskGroupRuns`. The `taskGroupPage` method of `SqlCommandQueries` selects group membership
before projection, through the canonical `command.task_group_id` column, its two
partial indexes and descending `(created_at, id)` keysets. Membership ignores the
letter case of the group UUID; answers echo the caller's spelling. It selects at
most `limit + 1` scalar rows from the
existing served-generation authority, without prompt, result, question-body or
artifact hydration, a full-history traversal, or a count. Selected jobs reuse
the body-free `readRunObservations` snapshots used by wait-many. A member's run
ID is null until actual binding; its accepted job ID remains addressable.

The served view hashes the set of partition name/epoch identities. A cursor
binds that view, group, lifecycle filter, durable store and last returned key.
An actual visibility change invalidates it; relinking the same project identity
does not. Byte pagination advances only past returned members and refuses an
unreturnable first member; the page adds each member's JSON once and reserves
the largest cursor. CLI/MCP/HTTP are thin one-page projections of this
owner.

Wait-many (`observeRunAttention`) publishes one completed pass at a time: a
pass's facts and its attention indexes are computed together, `waitMs` bounds
only the wait between passes, and the deadline asks for one last full pass
instead of interrupting a read. Between the first and the last pass it re-reads
only the handles named by the engine store's post-commit notices
(`ObservationNotices`): command and interaction commits name their job
and run ids after COMMIT, never for a rollback. A host without that feed is
polled. Pruning, archive and generation changes publish no notice; the
deadline's full pass reports a target they hide. A stopping daemon aborts the
read and answers `503 daemon_stopping`.
Observation tokens are SHA-256 digests of the observed facts. The bounded wire contract and reconnect example live in
[Integrations](INTEGRATIONS.md#observing-and-directing-an-existing-run).
The `current_served_generations`/`retained_only` qualifiers describe current
visibility, not a permanent roster. Reads add no execution or approval authority.

<!-- BEGIN GENERATED ENDPOINTS (node scripts/gen-endpoints-doc.mjs; do not edit by hand) -->
- `GET /healthz`
- `GET /v2/account-credits`
- `PATCH /v2/account-credits`
- `GET /v2/account-pools`
- `POST /v2/account-resets`
- `GET /v2/account-resets/:id`
- `POST /v2/accounts-migration/rollback`
- `GET /v2/accounts/routing-evidence`
- `GET /v2/agent-capabilities`
- `GET /v2/credential-profiles`
- `POST /v2/credential-profiles`
- `DELETE /v2/credential-profiles/:harness/:profileId`
- `PATCH /v2/credential-profiles/:harness/:profileId`
- `GET /v2/daemon/route-health`
- `GET /v2/daemon/status`
- `GET /v2/filesystem/directories`
- `GET /v2/global/events`
- `POST /v2/handshake`
- `GET /v2/harnesses`
- `POST /v2/harnesses/:id/auth-readiness`
- `GET /v2/harnesses/:id/models`
- `GET /v2/maintenance/gc`
- `POST /v2/maintenance/gc`
- `GET /v2/maintenance/harnesses`
- `POST /v2/maintenance/operations`
- `GET /v2/maintenance/operations/:id`
- `POST /v2/maintenance/operations/:id/cancel`
- `GET /v2/maintenance/preparations`
- `POST /v2/maintenance/preparations/release`
- `POST /v2/model-operations`
- `GET /v2/model-operations/:id`
- `POST /v2/model-operations/:id/ack`
- `POST /v2/model-operations/:id/control`
- `GET /v2/model-operations/:id/result`
- `POST /v2/model-operations/lookup`
- `GET /v2/model-sources`
- `GET /v2/model-sources/:id/models`
- `GET /v2/operations`
- `GET /v2/projects`
- `POST /v2/projects`
- `DELETE /v2/projects/:id`
- `GET /v2/projects/:id/events`
- `GET /v2/projects/:id/file`
- `GET /v2/projects/:id/outputs`
- `GET /v2/projects/:id/outputs/<path>`
- `GET /v2/projects/:id/registration`
- `POST /v2/projects/:id/release`
- `POST /v2/projects/:id/relink`
- `GET /v2/quota`
- `POST /v2/quota`
- `GET /v2/recovery/partitions/:id`
- `POST /v2/recovery/partitions/:id/export`
- `POST /v2/recovery/partitions/:id/quarantine`
- `POST /v2/recovery/partitions/:id/validate`
- `POST /v2/resources/:id/release`
- `GET /v2/run-applicability`
- `GET /v2/runs`
- `POST /v2/runs`
- `GET /v2/runs/:id`
- `POST /v2/runs/:id/apply`
- `POST /v2/runs/:id/apply/check`
- `GET /v2/runs/:id/artifacts`
- `GET /v2/runs/:id/artifacts/<path>`
- `POST /v2/runs/:id/control`
- `GET /v2/runs/:id/deadline`
- `PATCH /v2/runs/:id/deadline`
- `POST /v2/runs/:id/decision`
- `GET /v2/runs/:id/events`
- `GET /v2/runs/:id/events/:id`
- `POST /v2/runs/:id/interactions/:id/answer`
- `POST /v2/runs/:id/messages`
- `GET /v2/runs/:id/produced`
- `GET /v2/runs/:id/produced/<path>`
- `POST /v2/runs/:id/retry`
- `GET /v2/runs/:id/run-again`
- `GET /v2/runs/:id/time-limit`
- `PATCH /v2/runs/:id/time-limit`
- `POST /v2/runs/lookup`
- `POST /v2/runs/next-message`
- `GET /v2/runs/next-message/:id`
- `POST /v2/runs/wait-many`
- `GET /v2/secrets`
- `POST /v2/secrets`
- `DELETE /v2/secrets/:id`
- `GET /v2/settings`
- `POST /v2/settings`
- `GET /v2/setup/jobs`
- `POST /v2/setup/jobs`
- `GET /v2/setup/jobs/:id`
- `POST /v2/setup/jobs/:id/cancel`
- `GET /v2/setup/jobs/:id/events`
- `POST /v2/setup/jobs/:id/extend`
- `POST /v2/setup/jobs/:id/input`
- `POST /v2/setup/jobs/:id/reconcile`
- `GET /v2/setup/jobs/:id/snapshot`
- `POST /v2/start-claims/:id/runs`
- `POST /v2/start-claims/:id/settle`
- `POST /v2/start-claims/:id/threads/:id/turns`
- `POST /v2/start-claims/runs`
- `POST /v2/start-claims/threads/:id/turns`
- `GET /v2/task-groups/:id/runs`
- `GET /v2/threads`
- `POST /v2/threads`
- `GET /v2/threads/:id`
- `PATCH /v2/threads/:id`
- `POST /v2/threads/:id/apply`
- `GET /v2/threads/:id/export`
- `GET /v2/threads/:id/export/:id/items/:id`
- `GET /v2/threads/:id/history`
- `POST /v2/threads/:id/purge`
- `POST /v2/threads/:id/restore`
- `POST /v2/threads/:id/retire`
- `POST /v2/threads/:id/retire/abandon`
- `GET /v2/threads/:id/retirement`
- `POST /v2/threads/:id/trash`
- `POST /v2/threads/:id/turns`
- `GET /v2/threads/:id/turns/:id/prompt`
- `POST /v2/threads/:id/turns/:id/retry`
- `POST /v2/threads/:id/turns/lookup`
- `GET /v2/trust`
- `POST /v2/trust`
- `POST /v2/uploads`
- `DELETE /v2/uploads/:id`
- `GET /v2/uploads/:id`
- `PUT /v2/uploads/:id/bytes`
- `POST /v2/uploads/:id/finalize`
- `POST /v2/uploads/imports`
<!-- END GENERATED ENDPOINTS -->

Endpoint semantics beyond the inventory:

Control, model calls and harness maintenance share the RPC dispatcher via
`DaemonLocalClient` without socket or timer. Loop stalls delay replies. Both
transports use JSON and preserve status, code, safe context (including
continuation heads) and actions. Validation returns typed 400. CLI, stdio,
runtime replacement and startup proof use sockets. RPC timeout (default 10s)
gives `503 daemon_busy`, connection failure, closure or invalid reply
`503 daemon_unavailable`. Both allow retry. A lost reply leaves a write
unconfirmed. The transport never resends it.

Read-only discovery rechecks a closed socket once. A bare 503 or refusal
with uncertain ownership means busy. `stopping: true` or `daemon_stopping`
confirms shutdown. After a socket reply (even `store_busy`), only explicit
`daemon start` can replace a departed owner. Catalog reads share one
connection. Login checks only reattach.

The daemon clears its pointer before listening, publishes it atomically and
confirms loopback over the socket. Engines 6.11 and 6.12 omit the address and
write in place. Public health cannot prevent bearer delivery to a reused port.
Corrupt or unreadable pointers retain `control_pointer_invalid` and the path.

- `POST /v2/runs` with `continueFrom: <runId>` continues a terminal run of this
  daemon — stopped, limited, cancelled, interrupted or finished — as a new
  run, the next link of its continuation chain. One shared admission rule
  (`continuationRefusal` in `@claudexor/schema`) answers typed:
  `predecessor_unknown` (404, also another daemon's ids), `predecessor_live`
  (409), `continue_from_with_thread` (400; a thread continues through its
  turns), `continue_from_unsupported` (400; only a single-candidate Agent or
  an Ask run can carry the predecessor's session — not plan, best-of,
  attempts/until-clean, deep-scan or council) and `continuation_superseded`
  (409, context `head` = the newest link of the chain). The daemon applies it
  inside the enqueue RPC immediately before acceptance, so the accepted
  successor command is the durable claim: while the predecessor's command
  record is kept, its successor claim is exempt from command pruning, preserving
  one accepted successor across every ingress and restart. After the predecessor
  record is pruned, its id is unknown and the successor can be pruned on a later
  pass. A successor refused before
  its run started holds no claim, one that ran and failed stays the head.
  Exact Retry and `rerun_with_feedback` replay the original request (a source
  that held a run-deadline/1 deadline is refused instead), so for a
  successor that ran they answer the same `continuation_superseded`: the
  caller continues the head instead. Omitted `mode`, `scope`, `execution`, `harnesses`, `primaryHarness`, `model`,
  `models`, `strictModel` and `promptCacheTtl` come from the predecessor before request defaults; an explicit
  `strictModel: false` opts the successor out of the predecessor's strict routing. Setting either
  `harnesses` or `primaryHarness` inherits neither; setting either `model` or
  `models` inherits neither. With no caller model choice, the first try pins the
  model attested by the carrying attempt's last native try only when the target route lists that id,
  ahead of a changed settings default. Without a per-try receipt, a completed legacy attempt can
  use an unambiguous model report from its last accepted process's event span, not the shared native
  session ID or first model in the attempt aggregate. Otherwise the inherited request/default applies.
  The receipt discloses the actual `observedModel`; terminal telemetry compares
  it with the composed first try's requested model, including an inherited pin.
  An explicit `promptCacheTtl` replaces the inherited lifetime, but the request
  has no spelling for Default, so a successor of a run with a lifetime keeps one;
  going back to Default takes a new run.
  Nothing else is inherited (a successor restates `reasoningMode`);
  `prompt` is the
  caller's continuation text — empty only here. The first try of the
  successor's first candidate attempt is planned through the in-run
  continuation planner from the predecessor's session capsule and terminal
  `resumable` facts: `native` (same account, resume by id), `native_moved`
  (the session moved into the successor's account store), `packet` (a fresh
  session briefed by the evidence index) or `fresh` (the predecessor did no
  work: the index carries its work order). Another harness, a session bound to
  another or an unrecorded folder or missing from the store the successor reads,
  and `continueCarrier: "packet"` leave only the last two. Native Continue sends
  a notice (cause, undelivered input) and the caller's text. After
  `agy_own_input_unread`, explicit native Continue and its retries carry the
  full work order as uncertain input until an accepted start. Each intervening
  run that copied the capsule without starting the session needs a
  first-try `run.continuity` receipt linking the same conversation and profile
  to the exact source run and attempt. A crash after copying the capsule but
  before that receipt can leave the session resumable without the full order.
  Finished work with confirmed delivery needs only the caller's text.
  Empty follow-ups get a neutral notice, including on packets and after a
  rejected native first try falls back to a packet.
  When recorded work was, or may have been, done outside the run's folder, a
  process that does not resume a session of that folder is told to work there,
  whether the previous process or only earlier work ran elsewhere, and where that
  work's newest saved patch is, when known; neither its notice nor the evidence
  index then calls the workspace unchanged. Whichever harness continues, the run's
  folder is compared with the real one recorded for the predecessor's session
  (`resumeKeepsCreationCwd` adapters only; a link put in its place later is another
  folder), else with the path its capsule or workspace names, else with its
  inherited project scope root; without a recorded folder a link retargeted since
  then goes unnoticed.
  The chain's work order (predecessor's work order + continuation text) is recorded as
  `context/work-order.md`. An earlier continuation's caller text without a
  confirmed first-try delivery is carried as an uncertain reference to reconcile,
  never blindly replay; the receipt reports `inputDelivery: "uncertain"`.
  Delivery is confirmed only by a continued first try (a later fallback's
  included) whose receipt joins its own accepted start on attempt, process
  session id and event order; a mismatched handshake, a later start or a
  reviewer/repair process without a receipt proves nothing.
  Other uncertain inputs stay separate across run successors and unstarted
  in-run retries, including a stopped ancestor's admitted steering message
  without delivery proof, until a newer run of the chain has started a
  continued try with them. These quotes share a 2,048-character
  budget filled newest first; every cut gives the shown and complete character
  counts and an absolute path to the complete text. The engine reuses the saved
  work order when it contains that text, otherwise it saves a context file.
  That try's `run.continuity` receipt names the actual
  source run, attempt and profile in `from` (an ancestor when the requested head
  left no carrier; `continueFrom` keeps the requested head) and `workspace`
  `same_root` / `different_root`;
  its later tries continue in-run with the predecessor's sticky `acted` and
  evidence sources for the whole predecessor chain (steering delivery, retained
  answer, unresolved tools and artifact paths). A later native rejection or
  typed-limit hop whose session cannot be moved re-briefs from those sources
  as well as the successor's own run, so a
  failed first try never falls back to a context-free replay. A later attempt
  of the same successor (an Ask `fallback_model` or required-web fallback, or
  the D-16d checkpoint continuation in Ask and Agent) never re-plans or moves
  the predecessor's session again: its first try is a fresh session re-briefed
  by the evidence index over the chain's sources plus this run's earlier
  attempts (a checkpoint carries only the exhausted try's last typed final as
  its report, so a checkpoint continuation's index keeps every other output
  recorded in this run once: earlier tries of the exhausted attempt and that
  try's other narration and earlier native-turn finals, whatever their words,
  never the report's own block with its keyed fragments and exact adjacent
  forms, or the unkeyed streamed blocks it exactly repeats), and its
  receipt names the attempt of this run that carries its
  latest work, else the planned predecessor. An attempt's own model (a fallback model or budget
  downgrade) is never replaced by an inherited one; synthesis and repair never
  re-plan. The predecessor's carrying session is its declared terminal source,
  serial or concurrent: the session its `resumable` block names (none when the
  block names none), else a completed run's final attempt. Only a run without
  either (a host restart, an older run) falls back to recorded execution facts:
  the newest attempt with an accepted start (not refused by its own identity
  handshake) that made progress, else the newest started one, with its
  capsule, or no native carrier when that attempt has none; a later attempt
  that never started, or started and did nothing, cannot evict it. Without any
  recorded start: the seeded native first try, or the run's only capsule;
  several unrecorded capsules stay unchosen. Directory order and capsule mtimes
  are not facts. A serial Ask chain's terminal `resumable` belongs to a
  completed winner (which leaves none when its work is done), else to the
  newest started attempt whose own recorded activity progressed (the same run
  log facts), else to the newest started one: a later attempt of a continued
  run inherits the chain's `acted`, which keeps `packet` available but is not
  that attempt's activity, so an idle fallback never evicts the session that
  worked. Concurrent candidates keep the first-declared block. The usable
  carrier is a separate question from the evidence the successor must still
  receive: a native resume adds, labelled as not part of the resumed session's
  history, the recorded output and tool calls of every other attempt of that
  run (each attributed to its attempt), the steering delivered only to them and
  [replies the session may lack](#questions-to-the-user). The notice lists
  undelivered steering once as uncertain input. Only a packet of this run
  that briefed the session excludes earlier attempts, which happens to a successor's
  attempts alone (a successor runs one candidate, attempt after attempt).
  Event timing never decides lineage, so another candidate of a concurrent
  run is that separate evidence, never the session's history. A packet keeps
  the final answer (`final/answer.md`, labelled with its attempt) first and
  then the recorded output it does not represent (other attempts, the winning
  attempt's earlier native tries and the winning try's own other narration,
  an earlier native turn's final included), each block once under
  its attempt and try (process session), never the try's last typed final
  (the one carried), whose block includes its keyed fragments and exact
  adjacent streamed forms; a try without a typed final is represented whole,
  since its joined narration is the answer. Identity decides, never words:
  equal or contained text of another attempt, try or turn stays, as does every
  block when the represented try is unknown.
  The tool rows of a source with several attempts name their attempt.
  Workspace: an
  explicit `execution.workspaceRoot` or live isolation wins; otherwise a
  predecessor whose isolated envelope was kept (below) is continued IN that
  envelope — same path, files and base, one cumulative patch. Delegate-belt
  children start from the project base even when their predecessor has a kept
  envelope; that predecessor's custody stays retained. A successor that
  fails before adoption remains the head: continuation walks its ancestors to
  the nearest retained envelope and available session/evidence. An Ask head
  leaves the retained tree available for a later Agent successor. Adopting that
  ancestor's tree or explicitly selecting the same retained root reports
  `same_root`, even when the Ask ran at the project base; the word describes the
  tree, so a session bound to the project base still takes the packet there.
  Predecessor
  references are recorded in `context/continuation.json` before announcement;
  a failed head's `resumable` projection names its inherited carriers; a head
  inherits only when, by the planner's own rule (`ownsContinuationSource`), it
  holds no terminal block, no carrying session and no recorded work. Without
  an ancestor's terminal block, its retained custody supplies the cause, or
  `host_restart` is derived from that ancestor's interrupted state. `GET
  /v2/runs/:id` projects `continueFrom`, `resumable` (the engine's terminal
  block with the CURRENT workspace overlaid; a run the daemon found running at
  its restart gets a derived block, cause `host_restart`, naming the source
  the successor's planner would use, from the planner's execution facts that
  run detail's bounded event fold keeps or, for a list row, the run's own log
  read once per cached summary, and its custody; neither lists `native` for a
  `resumeStore` session without a recorded file, as earlier blocks did), `continuity` (the per-try
  receipts; run detail only —
  list rows omit it) and `retainedEnvelope` (root, disk use, cause).
  `continueFrom` appears in `GET /v2/agent-capabilities` `runControlKeys`.

### Thread continuity

- Threads are the chat/session-first conversation SSOT (run lineage + native
  harness sessions). A thread declares a `workspace.mode`: `in_place` (default)
  mutates the live project tree; `isolated` keeps a persistent git worktree per
  thread once a mutating turn materializes it; `delegated` runs every turn in
  the caller-owned `workspaceRoot` bound at creation (External-orchestrator
  workspaces, above). It also carries sticky routing — `primaryHarness` and
  `eligibleHarnesses` — that its turns inherit; `PATCH /v2/threads/:id` renames /
  archives a thread (title + open/closed state) and switches the sticky
  routing. Its optional `folder` label is daemon-owned and persisted with the
  thread; the client derives folder sections from those labels rather than
  keeping a second local folder store. A PATCH that changes only `folder` is
  filing, not activity: it keeps the thread's `updatedAt`, so the list order
  and the CLI `--resume` target (the most recently updated active thread of
  the project) do not move; any other field still bumps it.
- `POST /v2/threads/:id/turns` enqueues a follow-up run anchored to the thread.
  Mutating Agent turns run IN-PLACE in the execution tree — the live project for
  an in-place thread, the thread's worktree for an isolated thread, or the bound
  workspace of a delegated thread. Read-only turns reuse an existing isolated
  worktree or read the stable project without materializing one (a delegated
  thread's read-only turns read its bound workspace) — so the
  routed harness resumes its own native CLI session and the next turn sees the
  work. A best-of-N race runs candidates in isolated envelopes and auto-applies
  the winner to the execution tree. When a turn runs on a lane that has not seen
  the whole conversation (a lane switch or an A→B→A gap), or whose saved session is
  bound to another or an unrecorded folder or missing from the store it reads, the engine hydrates it
  with a bounded continuation packet in a file of that attempt alone (`context/THREAD.md`
  for a run's first one, `context/THREAD-<attempt>.md` for any other; its text
  inline in the prompt on a lane that opens no files) and discloses it via a typed `session.continuity` event + a `continuity` field on
  the turn record (INV-137). Replies the session may lack from its checkpoint turn
  come first and name their log: any turns told after them are newer. With no
  intervening turns the disclosure stays `native_resume` with `packetTurns: 0`.
  Lanes started side by side (Council, Deep Scan, best-of) each get the turns
  they lack and emit an event of their own; the turn's one field keeps the disclosure
  of the lane given the most, and a packet that failed outweighs every other lane's.
  Of the candidates of one harness, only the first resumes the thread's session, and
  another's is recorded only when it wins. No explorer of a Deep Scan resumes it.
  Unread HEAD and dirty-file counts stay unknown in the
  packet's workspace anchor. A socket request with only a `threadId` creates a turn
  at launch. Every thread run must bind to its turn before a harness starts.
  If binding fails, the run fails and the runner records a refusal on the unbound
  turn when the store is writable. The thread's `run_ids` list gives execution
  order even when HTTP reserved a turn before a socket run started.
  Each earlier turn in that order carries its answer (`final/answer.md`, a Deep
  Scan's `final/report.md` or a Plan's `final/plan.md`), read where its run was recorded:
  a relinked project keeps it while that run's command is retained.
  A cancelled turn or a turn interrupted by a context or turn limit carries
  recorded output as unfinished. So does a failed turn with no answer.
  The engine publishes plans by renaming a complete file. An answer or plan
  already written before a crash remains available. For unfinished output,
  thread packets and `continueFrom` both use `final/retained-output.md` or
  reconstruct it from `events.jsonl`. If neither holds text after a Stop or limit,
  the packet can still use the text file named in the terminal receipt.
  The packet labels the output as evidence
  and leaves the outcome unknown if the terminal facts cannot be read. With
  no text it points to the log for any commands the assistant ran. A successful
  turn without an answer says that no output was recorded.
  The packet links the latest plan and shows its readiness. A turn implementing
  a plan names its frozen copy. Recent prompts and outputs keep their whitespace
  up to 4 KiB each. The start and the parser's chosen Open Questions
  block each get half when both are long, wherever that block appears.
  An unfinished turn keeps its newest text. Cuts preserve whole UTF-8
  characters and name the complete file outside the allowance.
  The [questions to the user](#questions-to-the-user) and their answers precede the output.
  When a session moves to another account (Claude or Codex), the turn
  discloses `native_resume` and names the previous profile in `lane_switched_from`.
  The per-try `run.continuity` receipt names the carrier. An Agent or Ask
  switch before any work starts a new session with the whole thread, using
  a cached summary or short entries without another model pass. A later
  evidence packet resends that prompt or supplies the missing history.
  Only the session that delivered the selected result with full thread context
  advances its checkpoint, after child settlement and a committed `succeeded`
  lifecycle. An Agent result can consist entirely of file changes. Checks and
  review are separate. Failure (including budget failure), interruption and
  cancellation never advance the checkpoint. A saved answer still travels
  with the next packet. If a resume opens a different session before work
  starts, for example in Plan, the engine can retire the rejected binding and
  its checkpoint. The next fresh session gets the prior conversation by packet.
  For a packet's `lane_switched_from`, the engine uses the last successful
  delivery in run order, even if its checkpoint is gone. It checks the selected
  attempt of that run using the receipts already located for the packet.
  A failed Plan cannot replace the previous answer. Gaps in run order or
  missing evidence can leave the source unknown. This lookup never binds an account.
  Other participants, including Council drafters, receive the selected answer
  on their next turn. A checkpoint follows its session across a move.
  The engine records a resumed session at start. It keeps a new session once
  it answers or works. A packet failure normally lets the turn proceed with
  `fresh` and `degraded: true`. The event includes the reason. The CLI and the app
  say earlier messages could not be passed to the model. A move preserves
  the warning. The affected session gets no new checkpoint, and a new
  session that missed the packet is not saved.
  Older engines could mark the turn at session start. On resume the engine
  checks the selected attempt of that marked run. If another harness or session
  answered, the packet includes the marked turn itself and later turns. A matching
  session id survives a change of account. Without a session id, different
  named accounts count as a conflict only at the thread head or if both
  still mark that turn. Missing evidence and gaps before the mark can
  prevent recovery.
  Past the 24 KiB verbatim budget, older turns collapse. A summary covers those
  that would collapse without any clarification. Recording a clarification adds
  no summary call or cache miss. The cache uses the format and
  ordered turn ids. A single read-only Ask pass on the lane's own harness and
  credential route has a hard timeout. It gets up to 2 KiB each of prompt and
  output per turn, keeping the end for unfinished output. Its summary keeps
  up to 8 KiB. Each UTF-8 cut adds a `…` outside the allowance. The cache ignores
  summaries predating report and plan support and skips writes on incomplete reads.
  On timeout or when unavailable, the engine uses short entries of up to
  200 UTF-16 code units per field, with a separate allowance for open questions.
  Clarifications get up to 600 bytes per entry. Unfinished entries keep the end
  of the output and name the file on a cut. A summary is followed by the entries of
  its turns with clarifications or no final answer, then of the turns that
  clarifications displaced. Both forms set `summarized`. The file keeps all
  entries of the chosen form. An inline packet limits the summary and the short
  entries to 8 KiB each. It counts older entries omitted and names the log with
  their newest questions. Only turns in the packet need their output rendered.
  A `planRunId` body field implements an approved
  plan from an earlier turn: Implement freezes that plan (sha256 recorded on the
  turn) and delivers it to the executor as a server-owned file reference, so the
  agent runs against the frozen plan rather than a bare prompt. `POST /v2/threads/:id/apply` delivers an isolated thread's accumulated
  worktree diff to the project; in-place threads write the project directly and
  never need it, and a delegated thread's workspace is never delivered.
- <a id="codex-missing-chat"></a>**Missing Codex chat.** On a managed
  subscription, a bare invalid request or invalid params reply to
  `thread/resume` before `turn/start` can trigger a check after server exit
  and full output drain. A bare method-not-found on optional `config/read`
  is harmless. A positive or inconclusive `thread/read`, conflicting activity,
  Stop or stream-only evidence prevents recovery. The adapter checks names in
  the selected store's `sessions` and `archived_sessions`. A matching UUID,
  link, read error, directory change, fourth subdirectory level or more
  than 100,000 entries leaves absence unproved.
  On a confirmed first-try miss (`resume_session_missing`), Ask and Agent
  can restart once on that account through normal admission. Each fresh
  launch in recovery needs a local whole-thread packet, even on another
  account or Ask model. A lost send reply stops recovery for inspection.
  After disconnect, continuation or repair requires a confirmed start and
  that turn's own work. Ask cannot replay it on a fallback model.
  Single-try runs and Auto without a named account stop and retire only
  that binding for the next turn. So does Plan, and in a pool the next
  planner then gets the request. The Windows tree-proof limitation alone,
  with no observed survivors and the warning intact, stops them all.
  Solo Plan keeps the last planner's guidance even when an earlier planner
  missed required web evidence. Other cleanup uncertainty prevents recovery.
- <a id="claude-missing-chat"></a>**Missing Claude chat.** Unless told otherwise,
  Claude Code deletes a conversation that was idle for 30 days. On a
  config-directory login its `--resume` then exits 1 before any request, with
  `No conversation found with session ID: <id>`. The same words cover a
  conversation stored twice or out of reach for now. So the adapter reports
  `resume_session_missing` only when a fully read exit refused exactly the
  requested id, that account's `projects` folder is there without a link in
  it, and no project folder holds the transcript. Any other refusal fails the
  try as before: this recovery leaves the binding alone, though in Ask a
  fallback model, where one is set, may still answer in a new session. A moved
  project needs none of this: Claude Code finds the only transcript of an id in
  any project of the store.
  The [recovery](#codex-missing-chat) is the same but for one thing. Claude Code
  takes the message with its launch, so there is no separate send to watch: the
  new session follows the ordinary rules of a first try. It can be retried, move
  to another account or, in Ask, use the fallback model, each time with the
  whole-thread packet. A PDF in the refused message was not sent either.
- `POST /v2/threads/:id/trash` moves a thread into recoverable trash for 30 days
  (`trashedAt`, `purgeAfter`); a trashed thread refuses edits and new turns, and
  a turn already running finishes normally. `restore` returns it to its
  pre-trash state until `purgeAfter` (afterwards `410 thread_trash_expired`).
  ([Conditional retirement](#thread-export-and-conditional-retirement) is the one
  path that purges without Trash, against an exact export.) `purge` requires trash
  (`409 thread_not_trashed`) and answers `409
  thread_busy` while ANY turn of the thread is queued or running, because an
  Ask/Plan turn can run inside the lane home purge deletes; trash and restore
  delete nothing and never refuse a busy thread. What purge deletes and keeps
  is listed here once; DESIGN_SYSTEM (the Delete Now dialog) and the FEATURES
  row refer to it. Purge commits the `purged` state first, which takes the
  thread out of every listing, then deletes the thread's own directories: the
  isolated worktree, with any changes never applied to the project, and its
  `claudexor/thread-*` branch, and every lane home: Ask/Plan and delegated
  thread homes, cached continuation summaries, Claude config directories
  with the in-place Agent transcripts of keys and tokens, and the chats of Cursor
  accounts, in-place Agent turns included. Git drops the worktree's
  registration and then the branch before
  the thread's directory goes, in the repository the worktree's own `.git`
  file names or, without that file, in the project folder's repository.
  Because Git deletes that file with the worktree and a project folder can be
  replaced, the cleanup obligation records the repository asked (its common
  Git directory and that directory's inode) before Git's first change there
  and waits until the record is on disk; until the obligation clears, a retry
  and the startup replay ask that repository, not whatever is at the project
  path by then, and its Git directories are the ones synced to disk. Git
  deletes the registration even when it fails to delete the worktree
  directory (a read-only one, for example): the directory keeps its `.git`
  file naming that registration, and a retry asks the recorded repository
  when the registration was in it and that repository is still at its path.
  What is already gone in the repository asked counts as deleted, and a cleanup in
  which Git had nothing to change records nothing. A repository that cannot
  be reached keeps the cleanup pending, because a repository moved without a
  relink and a deleted one look the same: after a move, `git worktree repair`
  in the moved repository lets the next attempt finish, and a recorded
  repository that later moved away, or was replaced by another directory at
  its path, waits until it is back there; after a deletion that came before
  any record, removing the thread's leftover worktree directory and creating
  an empty repository at the project path finishes it, while a cleanup whose
  recorded repository was deleted stays pending. A thread that never had a
  worktree leaves no Git state to look for. Deletion never follows a
  link: a runtime directory between the config root and the thread's own (such
  as the project's `lanes` or `threads`) that is a link is refused, and a link
  in place of the thread's directory or worktree is only unlinked. A delegated
  thread's caller-owned workspace is never deleted, and its recorded binding
  stays on the purged record. A directory error after that commit (ENOTEMPTY,
  EBUSY, a Windows lock), a Git refusal (a locked worktree, a held ref lock),
  an unreachable repository or a refused link fails the
  request although the thread is already purged and no longer restorable, so a
  client re-reads the list instead of promising Trash, and reads the thread's
  absence as a purge only from a list whose `problems` name no skipped project
  and whose rows it could all decode; nothing is reported deleted while Git
  still records it, and a repeated purge or the next disk-retention pass
  (below) finishes the cleanup once the cause is gone (a locked worktree waits
  for `git worktree unlock`). Nothing makes a partially deleted thread
  restorable again. Project removal can purge a project's trashed
  threads in the same action (see `DELETE /v2/projects/:id` below). Purge does
  not erase the
  conversation: thread, turn, session and checkpoint rows and original prompt
  bodies stay in the engine store, run trees
  follow the run retention below, and native sessions outside the lane home
  stay in the agent's own storage. These include Claude and Codex config-dir
  logins, Antigravity and Grok Build sessions in the account directory, and what an
  ordinary thread's Cursor Agent turns keep outside the lane: always the project
  state and text transcripts under `CURSOR_DATA_DIR`, and on an API key the chats
  too. Purge leaves the project's files untouched.
  (ACP's view of trashed threads is in INTEGRATIONS.)
- A turn refused before run start retains a sanitized `ThreadTurn.enqueue_error`
  (API `enqueueError`) with its message, machine code, retryability, failure
  time, bounded actions and redacted structured context. Clients show the
  message and actions. Causes include the full-access trust gate, preflight,
  enqueue failure, `plan_not_ready` (open questions without an explicit
  override), `delegated_workspace_unavailable` (missing bound workspace),
  `workspace_still_in_use` (a process an earlier run left in the folder could not
  be confirmed stopped), `access_default_changed` (the project's default access
  changed after that folder was checked) and `daemon_restarted_before_start` (an
  accepted command interrupted before start). Stopping a queued job also records a refusal. It
  carries the Stop's reason code (`user_cancelled` if it named none) and commits
  with the job's cancellation. Plan readiness is enforced at run start through the same durable
  path. Missing or unreadable mandatory files report the execution root and
  affected paths. The caller must repair the files before retrying.
- Turn create and Exact Retry require `Idempotency-Key`. Replaying a key returns
  its recorded outcome. Changing the request under that key returns
  `409 idempotency_conflict`. With a fresh key,
  `POST /v2/threads/:id/turns/:turnId/retry` replays the saved command for the
  same refused tail turn through fresh preflight. It requires a settled job
  with replayable parameters and a turn with no run bound. Purged threads
  and released inputs keep their own admission errors. First command acceptance
  clears stale pre-job refusals. A bound run clears the error; a later refusal
  replaces it, but a Retry stopped in the queue keeps the one it was for. See
  [thread recovery](INTEGRATIONS.md#refused-turns) for HTTP and stored-turn retry
  fields.
- Run-level `POST /v2/runs/:id/retry` is Exact Retry for any settled run that
  held no run-deadline/1 deadline (one that did is refused
  `409 run_deadline_replay_refused`: Run Again, or a new start with `deadline.at`): it
  creates a new command/turn, links `retryOf`, reuses the immutable original
  request, and performs fresh normalization/preflight. Retained terminal
  product commands follow the global age/cap policy and continuation exemptions
  in [SQLite engine store](#sqlite-engine-store). There is no separate prompt-byte
  budget that shortens Exact Retry's retained-command lifetime. `GET
  /v2/runs/:id/run-again` instead returns an editable draft and explicitly
  lists server-owned fields omitted from that draft. The CLI projects these as
  `claudexor retry` and `claudexor run-again`. Durable idempotent replay is
  resolved before mutable resource, Git, or harness preflight: once a request
  was accepted, a later environment change returns the original command/run
  handle rather than replacing history with a new refusal. A project root that
  was never registered is a caller fix, not an unreadable replay index:
  `POST /v2/runs` and Exact Retry answer typed `404 project_not_registered`
  (`retryable: false`, required action: register the root with
  `POST /v2/projects` or declare `scope.ephemeral`) instead of the retryable
  `503 idempotency_status_unavailable`. The lookup also preserves canonical
  `409 idempotency_conflict` and `400 invalid_idempotency_key` refusals. Other
  lookup failures retain the retryable 503 and same-key recovery: their safe
  cause and `lookup_before_preflight` / `lookup_after_preflight` stage travel
  in the existing problem context, with the preflight error separately retained
  when that second lookup failed. Neither failure proves no prior acceptance.
  If no command was
  accepted, a replay may reuse its one persisted runless turn only while that
  turn is still the conversation tail; the recovery boundary refuses a
  historical orphan before enqueue. Already accepted commands remain valid and
  bind in daemon command order even when later turn bubbles exist. If command
  retention has removed that authority while its turn is already bound, replay
  refuses instead of executing a second unbound run. For an already-dispatched
  plain turn with no retained claim, resource admission still reports a released
  attachment before duplicate-dispatch refusal; neither path commits a new hold.
  Thread recovery mutations are serialized per thread, bind a turn to at most one run, preserve
  frozen-plan hash/override provenance on Exact Retry, and emit decision/rerun
  audit side effects only for the request that first accepted the command.
- `POST /v2/runs/lookup` and `POST /v2/threads/:id/turns/lookup` are the
  read-only twins of those creates for a caller whose create answer was lost.
  The same body and `Idempotency-Key`, canonicalized exactly as create replay
  (continuation inheritance included: once retention removed the predecessor,
  `410 continuation_predecessor_not_retained`), are read against the command and
  turn bindings without admission, preflight, enqueue, turn creation or a start
  wait. A read answers HTTP 200 `ControlStartLookupResponse` naming the store it
  read: `found` is the job handle as it stands (`runId` null before a run) with
  any recorded refusal as `problem`; `turn_only` is a retained turn binding
  without a retained command (refused before enqueue, or its command pruned),
  with the turn's exact `runId` or null and its `enqueueError`, whatever the
  conversation tail; `not_found` says only that this store's partition retains
  no binding. It proves neither that the original was never accepted nor that a
  new create is safe, and no lookup falls back to creating. Conflicts, malformed
  input, `404 project_not_registered`, `404 thread_not_found` and the retryable
  `503 idempotency_status_unavailable` keep their typed problems; a store
  without identity, or one replaced during the read, answers
  `503 store_identity_unavailable`. An engine without the routes answers a bare 404.
- [Start claims](INTEGRATIONS.md#start-claims) bind one key to a normalized
  request in its partition generation. A retained exact plain acceptance can
  become a read-only observation, never a new admission. The transaction that
  records the claimed command or turn consumes the claim; command admission
  records the turn's first job ID in that same writer, independent of command
  retention. Replay checks exact target and generation before returning it.
  Settlement uses the same writer to seal future admission for an open claim
  or a turn whose first dispatch is provably absent. It can seal a claim
  without rewriting a retired thread. Passive observation never decides;
  explicit Retry has its own key and admission.
  Claim replies and work separately need a [flusher barrier](#sqlite-engine-store).
  Stop can end the job's wait without canceling the shared proof or releasing
  work. The indexed sweeper retains the decision for its idempotency window
  and while it still fences an original command or possible same-key admission.
- `GET /v2/trust` + `POST /v2/trust` are the user-level trust surface: the GET
  enumerates per-repo trust files (`~/.claudexor/v3/trust/<repo-hash>.yaml`, each
  stamped with its `repo_root` provenance so the list is human-readable; legacy
  pre-provenance files show a null root). A scoped GET does not walk that
  directory. Its `source` is `default` only when no trust file exists at that
  repo's path, and `file` whenever one does, including an empty, comment-only
  or unreadable file whose values read as the schema default. A path that
  cannot be checked also reports `file`. A caller can therefore tell a missing
  grant from an explicit refusal, and granting on `default` never overwrites a
  file the daemon could not read. Older daemons and the unscoped list omit
  `source`. The unscoped list reads the directory
  off the request thread. The POST accepts `repoRoot` plus
  `allowFullAccess` and/or `accessDefault` (strict — unknown fields are 400) to
  update one repo. Versioned project test commands are canonical typed argv,
  never implicit shell text. Their external grant binds the project/config/
  command digests, resolved executable/script bytes, and access profile;
  changing any component prevents spawn. CLI trust commands use this same
  boundary (`trust --grant-test '["pnpm","test"]'`). This backs the macOS one-click remedy on a
  trust-refused turn and the Settings trust section (list + revoke).
  Two distinct authorities feed the deterministic gate set (QA-010): a run
  request may also carry **explicit per-run operator test commands**
  (the run request's typed `tests` field / CLI `--test '["npm","test"]'`), canonical
  typed argv that become `trust_required:false` gates for that run's own
  envelope. The operator authorized them by passing them, so they run without a
  trust grant — that is the honest rule for a Create run, whose fresh project
  (and its test script) does not exist until the run produces it, and which
  therefore has no versioned config commands and no trust file to grant. Only
  the versioned *project* commands (loaded from `.claudexor/config.yaml`) carry
  `trust_required:true` and need the external grant above; the two sources merge
  in `resolveContractGates`.
- A succeeded-but-blocked run carries a minimal typed `requiredActions` list on
  `ControlRunDetail` (stable machine ids from the single status-projection owner:
  `resolve_review_block` / `fix_failed_checks` / `record_operator_decision` for a
  risk-overridable block, and the non-overridable `provide_required_input` /
  `complete_incomplete_work` for a work_state veto). Clean, already-decided, and
  failed runs carry none — a failed run's remediation rides the failure
  `nextActions`, and the vendor's own typed failure, when the harness keeps one,
  rides `failure.vendorFailure` as opaque evidence that carries no remedy.
- `POST /v2/runs/:id/decision` records a typed operator decision on a blocked run:
  `accept_risk` / `override_needs_human` commit the auditable result-digest-bound
  decision and its idempotency binding in the owning partition generation before
  ACK. The run artifact
  `arbitration/operator_decision.yaml` is only a compatibility projection for
  artifact-only CLI reads; the apply gate reads the stored decision. A same-key
  replay reads that stored authority before the thread's current idle gate and
  repeats the lookup inside the serialized mutation to close a concurrent-record
  race;
  `accept_clean_patch` delivers; `rerun_with_feedback` enqueues a follow-up;
  `revert_run` uses an immutable external content-addressed anchor and restores
  only recorded postimage bytes that still match; overlapping later user edits
  are refused instead of overwritten. The anchor remains reachable independently
  of Git garbage collection. `action: taken` with `reason: captured_result` is
  the caller-owned acknowledgement for a terminal `kind: patch` result it has
  already captured: it is idempotent, records the mutable delivery-state
  overlay and audit reason, refuses `run_taken_non_terminal`,
  `run_taken_continuable`, `run_taken_needs_decision` and `run_taken_not_patch`, and leaves the engine copy
  under the existing age/keep-last retention window.
- `GET /v2/runs/:id/produced` and `GET /v2/runs/:id/produced/<path>` serve the
  project's PRODUCED outputs — the repo `artifacts/` dir, the macOS workspace
  Artifacts-tab source — distinct from the run-internal `GET /v2/runs/:id/artifacts` tree.
  Artifact listings and the review-findings projection are point-in-time
  snapshots that tolerate vanish races (ENOENT/ENOTDIR) as partial snapshots,
  never a 500 — a poll concurrent with reviewer-workspace churn serves the
  survivors; other errnos stay loud. `.git` entries are never enumerated
  (name-based skip — gitlink FILES are skipped too, not only `.git`
  directories), nor, in a run's own tree, is an output file that an attempt is still
  copying (`attempts/<id>/.produced-<uuid>.tmp`); both remain fetchable by explicit
  path.
- `GET /v2/runs` returns a BOUNDED, newest-first, keyset-paginated page of run
  summaries (QA-052), not the whole retained registry. `limit` (1..1000, default
  200), `state`, and an opaque `cursor` are strict and typed — a typoed or
  malformed value is a typed 400, never silently ignored. Ordering is
  `(createdAt desc, id desc)`; a page returns `nextCursor` + `hasMore`, and
  `cursor` is comparison-based so keyset traversal survives concurrent
  inserts/prunes with no duplicates or omissions. Ordering, `state` filtering,
  and page slicing all happen on raw records BEFORE any summary is materialized,
  so per-run artifact fingerprint/projection work is bounded by page size rather
  than total retained records. Each cold summary and its artifact fingerprint run in the bulk executor;
  the page awaits one summary before submitting the next. The LRU remembers file identities for delivery, tombstone, continuation
  sources, every local/ancestor retained-envelope pointer and its addressed custody
  file, plus ancestor roots/tombstones (GC can reclaim an ancestor without a
  pointer). Unchanged polls only stat that set; any dependency change rebuilds it.
  Active runs also track mutable artifacts, including the task contract and
  structured-output conformance receipt; terminal artifacts are otherwise frozen.
  The bare call returns the newest 200 with a cursor to page the rest.
- `GET /v2/threads` projects every thread in store order and validates the response
  once. Its inbox bit resolves only head command ids (batches of 1000), then reads
  attention artifacts only for succeeded heads, including operator decisions.
- Retained-command RPC reads require one strict addressed selector: a job/run
  `id`, a set of `ids`, `turnId`, `threadId` (optionally active only), `threadIds`,
  active commands, direct Delegate children, transitive Delegate descendants,
  a predecessor's forward continuation chain, or a keyset page. Empty, omitted,
  mixed and unknown selectors are typed 400 refusals. Selection precedes public
  projection inside the daemon. Single-id and latest-turn reads retain full
  params for detail and Exact Retry; collections carry only the typed summary
  whitelist and the existing 240-character prompt preview, with no full
  prompt, instructions, arbitrary params or full results. Thread selections also
  include their direct Delegate children for turn cards, even when the child
  has no thread id. A page crosses RPC
  with at most `limit+1` records; HTTP keeps its existing summary and cursor
  contract. SQL uses addressed indexes and bounded keyset pages before projection.
  The transitive cancellation cascade stays uncapped; traversal runs inside the
  daemon before serialization. Continuation preflight and synchronous enqueue
  inspect the addressed predecessor and successor chain before acceptance,
  without materializing retained command history.
- `claudexor settings show|set` is a thin client of `GET|POST /v2/settings`.
  Validation, persistence, cache invalidation, and the returned effective
  `ControlSettingsSnapshot` come from the daemon; the CLI has no second config
  writer or model/effort validator.
- The macOS Settings surface treats each execution location's `GET /v2/settings`
  as an explicit `idle | loading | loaded | failed` projection. Engine-backed
  editors exist only in `loaded`; a missing or failed snapshot is never replaced
  by editable client defaults. Load publication is fenced by location, gateway
  identity, connection generation, and a newest-request token. `POST /v2/settings`
  remains the write authority and its returned snapshot may establish `loaded`
  only when no newer GET owns that location. App-local controls such as
  Connections and Appearance remain available while engine settings are loading
  or retryable.

`GET /healthz` is the only unauthenticated route; it is loopback-host guarded
and returns liveness only.

### Bounded thread history

`GET /v2/threads/:id/history` pages turns by address. Its strict contract in
`packages/schema/src/thread-history.ts` serves the catalog, JSON Schemas,
CLI/MCP and Swift Kit. ACP replay accounting and explicit workspace inspection
still use legacy detail’s full `turns`, `sessions` and `thread.runIds`. History
reads neither the archive nor the legacy projector and skips per-turn detail loads.

The query accepts `limit` (1–20, default 20), optional `expectedStoreId`, and at
most one of `cursor`, `beforeTurnId`, `afterTurnId`, `aroundTurnId`. No selector
opens the newest page or jumps to latest. Before/after use the client's actual
mounted edge after eviction, exclusively. Around includes the addressed anchor
and proceeds backward, then returns rows in ascending ordinal. A foreign edge is
404, not a neighboring thread's page. Empty threads have an empty array and both
coverage flags false. A before-oldest empty page has `hasNewer` and an inclusive
reverse cursor back through the oldest turn; after-newest symmetrically has
`hasOlder`. No replay cursor is minted for empty membership. Validation (400),
absence (404), stale scope (409), purged thread (410), and read failures (503)
are failures, never empty successes.

The SQLite owner selects scalar keys through the unique `turn_thread(thread_id,
ordinal)` index with `LIMIT limit+1`. Only emitted turn bodies and bounded prompt
parts are decoded. The header returns compact thread fields without `runIds`, the
true latest stored turn ID, its gap-free `latestOrdinal` (null for an empty
thread), and its admission/refusal (including a queued job handle),
head-run lifecycle facts, and at most 16 sessions with `sessionsComplete`. The
session preview also packs to the remaining header byte budget; full session
inspection remains on legacy detail. Header extraction currently uses
SQLite JSON projection: no growing lineage array reaches the JavaScript decoder,
but SQLite still parses the stored thread JSON. This residual cost must not be
represented as constant work for arbitrarily large thread bodies.
One observation on this shared arm64 Mac under load (2026-10-26, Darwin 25.4.0,
Node 24.16.0, SQLite 3.53.0, 1-minute load average 10.90): a thread with 10,000
run IDs (`run_` plus 32 hexadecimal digits) had a 390,548-byte body. Its single
compact-header SQL execution took 0.216 ms, excluding preparation; the complete
header read, including preparation, auxiliary queries and compact decoding, took
0.582 ms. The compact thread JSON was 346 bytes. This was one read with no warmup
or repetition on one loaded machine, not a performance gate or an asymptotic
guarantee. No duplicate-header expression index is maintained.

History metadata and exact-apply evidence reads enforce their 1 MiB cap on the
opened file descriptor before allocating or parsing. A limit in exact-apply or
decision-verification evidence degrades that row's eligibility coverage to
`unavailable`, with null eligibility. If a recorded operator decision cannot be
verified within the cap, `operatorDecision` stays null;
`unverifiedOperatorDecision` discloses its action/time with
`operatorDecisionCoverage: "unavailable"`. It cannot waive required actions or
authorize apply. Complete coverage preserves the existing digest-validation
owner, including rejecting a stale decision. Other metadata read failures and
files changing during a read retain their typed errors; per-run owners retain
their original refusals. Failure messages are bounded to 8 KiB after redaction,
with `failureMessageInfo` recording delivered/known-total bytes and truncation,
and the original `rawDetailRef` available for inspection.

Command retention (default cap 500, age 30 days) removes command/run-terminal,
interaction and operator-decision records while leaving thread turns and prompt
blobs. History emits that turn with `runStatus: "not_retained"`, null `run`, and
`primaryOutputStatus: "not_retained"`, rather than failing the page or inventing
receipt counts. Available receipts use `runStatus: "available"`; unbound turns
use `unbound`. The header's `headRunStatus` uses the same enum; a pruned head has
null `headRun` while `thread.headRunId` keeps its address. The existing addressed
artifact owner resolves run directories through the command record, which the
pruner deletes. No retained bounded locator exists after that deletion: history
does not guess a directory or claim that still-present artifact bytes have been
physically reclaimed. With a retained command, canonical answer/tombstone reads
remain unchanged. Indexed plan-answer relations and full prompt parts remain
readable independently of command retention. Store read errors still propagate.

Retained rows carry `runDir` and `authRoute` for file links and route captions.
Opt in with `X-Claudexor-Claude-Turn-Replies: 1` to include up to four Claude
reply previews from the bounded journal tail. The default history shape stays
compatible with strict clients. Only LF-terminated rows have stream addresses.
The same header on an addressed event-part read selects reply text with its
attempt, session, Stop timing and checksum. Older engines return raw JSON.
Each part scans to its event. Full copy verifies a single replay against the
addressed part or reads the remaining parts of that event to its pinned checksum.

The row contract includes `answeredByTurnId`, a bounded `answeredByPrompt` and
`planAnswerComplete`. Schema v5's `turn_plan_answer` expression index addresses
each page plan's answering turns by thread, source plan run and ordinal. The
query selects the first bound, unrefused queued, or retryably refused answer;
only a non-retryable runless refusal is excluded, matching plan-answer admission
and `PlanAnswerSubmission.acceptedTurn`. This remains true for superseded plans.
Acceptance stays in the query, not the partial-index predicate; it examines only
that plan's answer candidates, including any preceding refusals, rather than
unrelated archive rows. Only the selected answer's bounded prompt is read.
Successful reads set `planAnswerComplete: true`, with null answer fields when
there is no accepted relation; missing/oversized evidence fails typed. Relations
are current facts even when the answer is off-page or appended beyond a replay's
frozen membership. Clients can remove the relation-dependent full-detail read.

Cursors are strictly decoded, canonical base64url, at most 2,048 characters and
bound to store, partition epoch, thread, limit and a frozen tail ordinal. Older
and newer edges advance only past emitted rows, never the lookahead probe or a
row excluded by the byte budget. Coverage is relative to that frozen traversal;
`header.latestTurnId` remains current. Use a fresh edge selector or no selector to
include later arrivals. A stale cursor returns `thread_history_cursor_stale` with
`requiredActions: ["resnapshot"]`. Replays preserve their original ordinal
membership across appends and refresh mutable facts. If larger answers now require
more bytes, `replayNextCursor` continues the same membership; every segment returns
the original `replayCursor`. Merge every segment before calling that refresh
complete. No history stream or durable projection table is introduced.

Shared byte bounds are 32 KiB per prompt preview, 64 KiB per answer, 32 KiB for the
header, 832 KiB per serialized row and 2 MiB for the complete minified JSON page,
including escaping and cursor envelope. Packing reserves a maximum row
before decoding it and emits a contiguous traversal prefix. It measures the empty
envelope once, then adds each serialized row's bytes and its array comma; the
8 KiB cursor reserve covers later envelope changes. Final schema validation
measures the complete page once, rather than reserializing a growing page per row.
The reserve is
conservative; `limitedBy` is `turns`, `bytes`, or null. One maximum row always fits.
Run metadata and exact apply evidence have a 1 MiB per-artifact read bound; an
oversized exact-apply evidence has unavailable coverage, never fabricated negative
eligibility. Other oversized canonical metadata retains its typed read error.
Receipt counts and budget evidence use a 256 KiB event tail. Counts disclose
complete/partial/unavailable coverage; an absent log is unknown rather than zero.
The file count is the number of file-kind tool calls, not a diffstat or a number
of distinct paths. Activity transcripts remain explicit per-run expansion reads.

Primary output is selected once per projected run by the canonical owner. The
same selected output feeds readiness (pending/finalizing/ready/diagnostic), keeping
retention and missing-output diagnostics. A patch is an artifact reference, never
inline patch text. `textBytes` counts delivered UTF-8; `totalTextBytes` is
null when the full length is unknown. Do not derive a remainder from raw
artifact bytes. `GET /v2/threads/:id/turns/:turnId/prompt` supplies explicit full
prompt parts for bound and runless refused turns: `offset` defaults to 0,
`maxBytes` defaults to 32 KiB (4–64 KiB), UTF-8 boundaries are preserved, and
`totalBytes`/`sha256` identify the immutable stored prompt. U+FEFF remains
part of those bytes at offset zero and at a later part boundary. Concatenate
through `nextOffset == totalBytes` and verify the SHA-256. Full answers retain the
existing addressed artifact read.

The projection revision producer is `createThreadHistoryRead`: it allocates
`{epoch, sequence}` **before** the synchronous SQL/artifact projection and does not
await during projection. Sequence advances on every observation, including output
publication before terminal commit, operator/apply overlays and retention. An old
projection therefore cannot receive a later sampled revision; delayed HTTP
responses retain their older revision. Epoch is a random serving-owner incarnation
and resets when the attached store graph changes. It is separate from the durable
partition epoch in paging cursors. Compare sequence only within an incarnation;
resnapshot across incarnations. The producer is shared by HTTP, CLI and MCP.

Clients merge by turn id/revision and keep visible content during refresh. A
retry/bind updates that id and ordinal; it is not an arrival. Coalesce thread pings
and lifecycle notifications to one in-flight mounted-range read and at most one
trailing read (INV-136). The existing addressed live-run stream and terminal read
remain the authority for the answer settling while open; never replace that newer
live answer with a delayed page. A terminal delivered during the trailing read
must therefore render without chaining a third history request. The same contract
applies through the remote gateway. The app owns viewport retention, and this
engine read does not authorize background eviction or automatically fetch the
legacy workspace roster.

The macOS app consumes this contract through one `ThreadHistoryStore` per selected
`ExecutionLocationID` and thread ID. Both local and remote requests use
`gateway(for:)`. Open/Jump use no selector; Earlier/Later use the current mounted
edges, never an evicted page's outer cursor. The DTO cache retains at most two
transport pages, 40 rows and 4 MiB; the eager mounted island has at most 20 turns.
Presentation drafts/expansions are separate and do not retain historical DTOs.
Replay coverage follows the mounted IDs and consumes every continuation with the
limit that minted its cursor, including reissued tokens and partially evicted
ranges. Encoded row sizes are cached by ID/revision and reclaimed with DTOs.
Same-thread refresh never clears the painted feed. Cursor/owner resets read around
the reading anchor and follow newer coverage to refill beneath it; a follower
instead requests the newest page and keeps following with no reading anchor.
Recovery revalidates focus and the current reading position after the awaited
read; focus gained during a follower read triggers an anchored read before paint.
An empty boundary page updates coverage without replacing the painted island.
Gestures cancel travel, Jump and recovery navigation, not background facts. A tail
refresh rechecks following after its awaited fetch before changing mounted IDs.
Membership changes also require an unchanged completed-navigation revision and
no newer installed read; superseded responses still merge useful row/header facts.
A Jump overtaken by a newer revision retries its newest read once. Arrivals use
`latestOrdinal` differences, never refresh counts; missing ordinal evidence is
shown as unnumbered “new”. Travel counts arrivals first observed while leaving
following. Show later follows at the tail bottom when it reaches the newest
turn; otherwise it anchors the former last turn at the bottom edge.

The app renders settled prompt, answer, receipt, plan relation and retention
facts from each history row. Its live-run overlay records which history reads
were already in flight when a run detail published; those responses cannot erase
that answer, even when they report terminal state with older output. Stream
changes publish card-visible live facts immediately. Detail snapshots own pending
questions through `lastSeq`; only requests with a newer event sequence override
that list. Covered deferred resolutions clean up the presentation without replaying
covered spend/timeline events, and acknowledged answers cannot be resurrected.
Request sequences and resolved-interaction sets are pruned to mounted runs and
the head. Native prose reports the old selection/focus keys cleared before a
document replacement and on dismantling, so expansion or eviction cannot leave
stale keys preventing following from resuming. Explicit earlier/later travel may
end an evicted selection; presentation drafts remain independent of membership.

A settled reading passage records the visible turn, prose document, character
index and line offset after scrolling or focus/selection pauses following. Width changes restore that passage after layout settles
through the feed's single programmatic scroll path; following still pins the
bottom. Native prose hosts register weakly, without row geometry observers. Full-prompt
sheets clear the inherited feed registry and message identity.
Code wraps within the prose selection host, with a language/Copy header excluded
from plain-text and rich-text copies. Code actions use the native link delegate, and the native
context menu retains selection Copy alongside whole-message Markdown copying.
Tables expose whole-table copying and fading sides only where columns are hidden.
Prompt/answer folds use their content rule, with word-bounded source long enough
for the whole-line clip, a visual last-line fade and the newest turn initially
expanded. Typing in message text restores the registered composer’s saved native
selection (or its draft end before first focus), then delivers the original key
event to the field editor for native input composition. An unavailable destination
leaves the message alone. Tab/Shift-Tab leave clicked prose through the window’s
native key-view loop without making prose an ordinary Tab destination.
Interaction selections/free text live in the located presentation store keyed by
run, interaction and question, survive eviction, and clear on acknowledged answer,
withdrawal, timeout or terminal resolution. Composer/Stop use the page header, not
the mounted slice. Acknowledged PATCH metadata updates that header immediately and
survives reads already in flight. A remote authority replacement retires the old
history projection/store pin before validating the new projection.

The old last-five hydration and per-card eligibility hydrators are removed. A
mounted parent whose page projects missing Delegate children authorizes one
addressed parent-detail load per mounted residence (at most eight child IDs);
ordinary settled cards never cause hydration. Inline families and workspace
membership resolve children from the same execution location, including when
local and remote stores reuse a run ID. The workspace panel separately
reads the legacy full roster only when shown. Accepted turns and changes to the
header's latest-turn membership invalidate it through its own coalescer; routine
replays do not. A new mounted receipt remains selectable while that roster is
catching up. Full prompt parts are fetched only by explicit Copy/Show actions.
Initial loading, loaded-empty and failed history remain distinct from a new draft
conversation.

### Thread export and conditional retirement

`GET /v2/threads/:id/export` reads one thread's exact closure and writes nothing.
The closure is the thread, its turns, sessions and checkpoints, plus the command
graph reached from them through `continue_from` and `delegated_from` in both
directions, with those commands' interactions, decisions, deferred messages and
terminal records. Its manifest (`ThreadExportManifest`) lists each item once:
engine records as JSON documents (`sql`), run trees (`run`), attachment bytes
(`resource`), the thread's lane directory (`lane`) and vendor session material
(`native`), and a `projection` plane holding decoded text beside each `.jsonl.zst`
original. Native sessions come from every try's recorded `started` event in any
journal of the run tree, attempt capsules, the resumable record and session rows;
a capsule alone only knows the latest try. A session's material is found by its
exact id, by name, inside the locations its adapter declares for each store of
that harness; nothing else in a store is listed, no file is opened to attribute
it, and no path is taken from tool text. Distinct copies stay distinct items. A
link is recorded by its own text and never followed, a FIFO or socket is recorded,
and an exact credential store a lane's adapter declares is named, never opened.
There is no content or name masking of anything else (INV-146).

Anything the export cannot carry or prove is a named gap, and a gap makes the
export `partial`: unfinished work or a pending interaction, deferred message,
file publication or operator decision anywhere in the closure, a command the
thread names but retention already removed, a closure command in a partition this
engine does not serve, a missing, expired or unreadable run tree, an attachment
whose bytes are missing or resized, an unreadable start record or a start record
in a journal line over the 8 MiB read bound, a session held in no store, an account
store that cannot be resolved or read (it may hold any session, so a complete copy
elsewhere does not settle it), a harness with no declared format, a corrupt
compressed part, an unreadable lane, a lane whose harness declares no credential
stores, or an isolated worktree. An adapter's
`formatEvidence` names what one recorded real on-disk session proves, and no more:
exact vendor versions, the platforms it was recorded on, the entries it exercised and
the transcript each belongs with. A copy holding an entry without the transcript it
belongs with is `native_session_missing`; a sidecar such as spilled tool output may
itself be absent. A session outside that reach is `native_format_unqualified` with the
reason named: a host platform no recording was made on, another version anywhere in its
transcript, an entry the recording never held, a transcript row that is not a UTF-8 JSON
record or is over the read bound (what it names cannot be checked), a value in its own
transcript naming a store path the export does not carry, or any copy in a lane home,
even beside a copy in a store. Store paths are matched lexically by the host platform's
path rules: on Windows either separator and any letter case, elsewhere only `/` after
the exact store root; those rules read a transcript and qualify nothing. Its bytes are
preserved and the thread cannot retire. Claude is recorded for 2.1.316's transcript and
spilled tool output on Darwin; Codex has no recording, and neither has any other harness,
so a new vendor version or host platform needs a new recording. `disclosures` name known
vendor state no record binds to a session, so it is never mistaken for covered.

`GET /v2/threads/:id/export/:id/items/:id` (export, then item) streams one item's exact bytes
with its sha256 in `ETag`, reading the inode the inventory saw and refusing it if
it changed. A transfer is bound to the current inventory's identity, not to process
memory: the same inventory yields the same `exportId` and item ids, so after a
restart or an eviction the next read rebuilds it and continues. The daemon holds
the inventories of at most 32 threads, each with its whole manifest, its item map and
its source map, for its lifetime: the bound counts threads, not bytes, and its memory cost is
not measured. An inventory observes the closure at its start and again at its end, and the
two digests must agree. Both observations run on the store's one maintenance worker, in its
FIFO with the integrity check, orphan sweep and `VACUUM INTO`: each is one read-only WAL
snapshot, begun after the request and proving its store identity first, so the closure's
SQL scan does not occupy the request thread; a queued one waits behind that work. Record
documents are read on the request thread, one per turn, between the two observations. The
routes yield between reads. Stop ends a journal or transcript read before its next
256 KiB chunk and the caller's wait for a closure observation once the control thread
handles the signal; neither path turns cancellation into a named gap (INV-145).
An export read cancelled by Stop answers
503 `daemon_stopping` (retryable, `reconnect`); a client that left is answered nothing.
Stop ends the wait, not a worker read already running: that read keeps the worker until it
ends and its answer is dropped, a queued one leaves the queue, and only the store's own stop
ends the worker. A failed or interrupted worker read answers 503 `store_maintenance_failed`
or `store_maintenance_unavailable` (retryable) and is never read again on the request
thread. What stays on the request thread is receiving each observation and building,
validating and serializing the manifest: in one measurement at 3,360 closure commands and
3,661 items, the longest pause per manifest was 14–16 ms, against 69–78 ms with the
observations on the writer; how much of it is receiving and decoding the observations was
not isolated. These are examples from one machine, not bounds; they grow with the closure.
An item's `path` is its complete
name and, with its plane, its identity, whatever its length; where a consumer keeps the
bytes is its own, by item id if its volume cannot name that path.
`claudexor thread export` is the in-repo consumer ([its bundle](INTEGRATIONS.md#mcp)); a
bundle without its `receipt.json` never finished.

`POST /v2/threads/:id/retire` is the one conditional path from `active`, `closed`
or `trashed` straight to `purged`; it is not Trash and leaves ordinary purge exactly
as it was. It serializes on the thread's mutation chain, rebuilds the inventory,
reads every exported byte from disk again and compares both digests the caller
computed from what it received (`threadExportDigest`), then commits. The store
rechecks the closure inside the transaction that writes the purge, its `purge_fs`
obligation and the operation's outcome, so any admission that committed first is
seen and any later one finds a purged thread. That recheck is the one closure read
left on the request thread, by design: exact and inside the deciding transaction, it
costs in proportion to the closure, once per decision, refused or accepted (in one
measurement 0.8–1.6 ms at 26 closure commands and 35–43 ms at 3,360: examples, not
bounds). INV-145 covers the observations, not this decision. Neither a global write
counter nor `head_revision` stands in for it: unrelated writes leave a closure's digest
as it was, while a related interaction, continuation or delegated child changes it
without moving `head_revision`. A purged thread, retired or purged
from Trash, admits no new work: the command store refuses a command that names it
(409 `thread_purged`, not retryable) in the transaction that would accept it, and turn
creation, refused-turn retry, Exact Retry and decision rerun answer the same before they
record anything, each after its own accepted-command replay lookup, so a command the
thread accepted still answers its replay. Trash, restore, history and export of a purged
thread answer 410 `thread_purged`. Delivering a run's retained result (apply,
discard, Revert, a live message's receipt) is not new work: those `delivery`
commands are admitted as before the purge, while the result is retained. A
`continueFrom` of a closure's standalone child admitted after the purge is new work
outside the bundle. Acceptance is
recorded on the purged thread, and its cleanup obligation keeps the lane entries
acceptance re-read (item id, sha256, size). Deleting stays with the one purge owner:
on every attempt, a retry after a deletion that stopped part way included, each lane
entry still on disk must be one of those, byte for byte, and a last synchronous pass
right before the deletion confirms none changed since it was hashed; an accepted
entry already gone is expected, and a declared credential store is removed unread.
A changed or new entry leaves the lane in place and the cleanup pending with that
reason, retried by the retention pass and at startup. Stop ends an attempt between
entries, whether the retire request, a retention pass or a start's replay of the open
cleanup made it, and leaves it open the same way, never undoing the acceptance. A lane that
reappears after the cleanup cleared was never exported: purging the thread again
holds it under the retirement with no accepted entries, so none of its bytes is
deleted and the reason is shown, while ordinary purge still deletes such leftovers;
the orphan lane sweep leaves
any thread with an open purge obligation alone. `accepted_pending_removal` and
`removed` are separate states: `removed`
means the obligation cleared after its durability barrier and no directory the
owner deletes remains. Run trees, session rows, native sessions outside the lane
and a delegated workspace are not deleted; runs lose the thread's protection and
follow ordinary retention.

Each `operationId` has one outcome, bound in the transaction of its decision through
the idempotency store: a repeat returns it and evaluates nothing, and a definite
refusal (its problem context says settled) spends the operation, so a delayed duplicate cannot
accept afterwards. `POST /v2/threads/:id/retire/abandon` fences an unanswered
operation the same way, and reports an acceptance if one already happened.
`GET /v2/threads/:id/retirement` with `operationId` reads that outcome from the
thread row, its open cleanup and the operation's binding alone, never the closure;
`operation: null` settles nothing, because a request still in flight may yet
decide it. The read and a repeat of a bound operation use the row's own partition, so
they still answer after the thread's project was removed; a new decision needs a served
partition, so a new operation there answers 404 and binds nothing. A Stop that arrives before acceptance decides nothing, also during the
last record it reads. Catalog
presence of the retire route is the feature marker. Limits: a writer outside the
engine that changes a run-tree, attachment or native byte after its final re-hash
and before the commit is not seen, whatever it does to inode, size or mtime; those
bytes are never deleted by retirement. Lane entries are checked again before
deletion, and a lane writer that keeps an entry's inode, size and mtime between the
last synchronous pass and the deletion it precedes is not seen.

### Plan lifecycle (typed open questions → readiness → Implement freezes the plan)

Ambiguity is plan-owned: a read-only `plan` run ends its report with a
structured `## Open Questions` block that the engine parses ONCE into
`final/questions.json` (multiple-choice `single`/`multi` with `options`, or
free-text `text`). Readiness is DERIVED from that artifact by one server-side
owner — `ready` (block parsed, zero open questions), `needs_answers` (open
questions remain), or `unverified` (no parseable block) — and every surface
consumes the projection; nothing re-parses plan text. Answers are ordinary
turns in the same conversation, not a separate session identity.

`ControlRunDetail` carries `planQuestions` and `planReadiness` from one artifact
read. The CLI uses one validated snapshot per turn for both and for council
membership. Without that snapshot it ends the interview.
Every parsed question accepts the operator's own words as a complete answer;
single/multi options are suggestions rather than a forced closed vocabulary.
The interactive CLI (a TTY plan turn on a thread) offers to answer inline
(numbered pick for `single`, comma-separated for `multi`, free line for `text`,
blank to skip) and submits the composed answers as an ordinary follow-up plan
turn through `POST /v2/threads/:id/turns` — the same lane, no separate answer
channel. The shared CLI choice parser accepts only complete in-range decimal
tokens; a single-choice question requires exactly one. Numeric-prefixed prose
or a comma list supplied to a single-choice question remains the user's whole
free-text answer instead of silently selecting an option. Non-TTY/`--json`
prints readiness + guidance only. The ACP surface
(chat-first, Zed) renders the question set as TURN TEXT (numbered, options
inline, marked which accept multiple picks or free text) and ends the turn
normally; the user's next prompt is an ordinary follow-up plan turn. ACP's
`session/requestPermission` bridge stays reserved for single-choice RUN-TIME
interactions (the SDK 1.2.x has no multi-select/free-text typed input, so the
end-of-turn question batch is rendered as text rather than a faked typed form).

An answer follow-up carries `answersPlanRunId`, a typed relation to the plan
whose questions it answers. The Control API accepts it only for a Plan turn
against the same thread's current head and rejects a second accepted/queued or
retryable answer turn. The relation is persisted on `ThreadTurn` and projected
as `answersPlanRunId`, so the macOS card restores a read-only submitted receipt
after restart or remote reconnect without parsing prompt text. A non-retryable
pre-enqueue refusal remains resubmittable; retryable refusals keep their own
exact-turn Retry path.

Implement is a normal agent thread turn that carries `planRunId`
(`POST /v2/threads/:id/turns`). The server FREEZES the referenced plan: it reads
the plan artifact, records its `sha256` on the turn (`plan_hash`), and hands the
executor a server-owned `planRef` (`{ runId, sha256, path }`) whose file is
materialized as `context/PLAN.md` OUTSIDE every worktree. The engine verifies
the hash before any harness spawns — a tampered or unreadable plan fails loudly
(`plan hash mismatch` / missing plan), never runs against altered intent. Exact
Retry replays the `planRef` verbatim, so a retried Implement can never silently
run without its plan. Both provenance facts ride the turn projection (the
`planHash` / `planReadinessOverridden` fields on `ControlThreadTurn`) so a
reviewer can prove which plan bytes ran and see the override survive reload.
Implementing
while open questions remain is an explicit, recorded operator choice
(`plan_readiness_overridden`), not a silent default;
plans and repo config never carry protected-path approvals — operator approval
is always supplied on the current run.

Planning is solo by default. The **Council** plan strategy (`plan --council`,
optionally `--n N`) turns it into a multi-harness draft-then-merge: round 1
runs N members as parallel planner attempts (each the SAME vendor-native
read-only planner spawn the solo loop drives, in its own lane on a thread turn;
Cursor uses native read-only Ask so the final-message WorkReport remains available), whose
drafts land as file-backed artifacts (`council/draft-<harness>.md`). Each input
also has `attempts/<attemptId>/council-input.yaml` with its attempt outcome, WorkReport
evidence and draft reference. One admitted member then runs ONE merge iteration
(intent `synthesize`), preferring the first accepted draft in primary-first order.
Its prompt points at both files by absolute path; full draft text never rides
the prompt bubble. Only the MERGE output is eligible for the same
[plan publication and budget settlement](#plan) as a solo plan, including
parsing its open questions when a canonical plan is written. Council owns no
new state machine: it is round-1 attempts plus a merge attempt, with a
`council/membership.yaml` projection served on
`ControlRunDetail.council` (requested/drafted/degraded/mergedBy + per-member
role and status) and mirrored on the MCP run/read structured results so a host
can machine-verify the roster without reading local artifacts. Degradation is
disclosed, not silent. On a native WorkReport channel a nonempty draft whose
otherwise valid WorkReport says
`completed` with nonempty `required_inputs` may reach the merger as explicitly
UNVERIFIED input, with its original report and failure preserved (on an
instructed-footer route that attempt does not fail: the draft is an ordinary
accepted input whose `work_state` is `unverified`). Real harness,
required-web, cancellation and terminal context failures are not eligible for
this retention path. The planner attempt stays failed and cannot become a
successful draft merely because the same lane later merges. `drafted` counts
contract-accepted draft inputs; `degraded` also discloses unverified input.
If no accepted draft survives, the first eligible unverified lane may merge;
zero eligible inputs remains a typed failure. The existing merger decides how
to use the ideas and resolve contradictory or missing information. Its own
WorkReport and final-plan checks remain unchanged, and a failed merge never
substitutes a draft as the final plan. Council shares the
explicit-lane admission rule with Best-of: an explicitly named member that is
unavailable (including one with no doctor manifest) fails the run loudly at
routing preflight before any draft, rather than vanishing while a healthier
member drafts. Draft and merge are distinct phases of one primary: a member
card carries only its DRAFT outcome (a merge failure is never attached to a
drafted member), the failure text derives from per-attempt outcomes (a
successful draft is never relabeled failed and its artifact is preserved), and
the merge runs in the SAME admitted route context whose readiness passed for
the draft — not a fresh disposable HOME whose cold native-status probe times
out. `council` is a strategy
FLAG refused off `mode=plan`, and `--n` on a plan is legal only with it (shared
`runStartStrategyViolations` owner). The strategy is engine-owned in
`packages/orchestrator/src/planRun.ts` (round orchestration) and
`packages/orchestrator/src/council.ts` (member selection, merge prompt,
projection).

Plan-only WorkReport guidance applies to solo, draft and merge prompts:
completion describes preparation of the assigned plan, not its future
implementation. Questions about future implementation may remain in a complete
plan; `required_inputs` records information genuinely needed to produce the
current assigned result. The engine never clears that list to force completion.

### Observation and bulk retained reads

Routine observers use `POST /v2/runs/wait-many` for lifecycle and attention,
plus the per-run event stream for progress. Fetch pending interaction rows before
acknowledging their observation token. A terminal lifecycle still carries the
obligation to collect complete output. Full run detail is an addressed read for
inspection, resnapshot or terminal collection; it is not a polling heartbeat.

Each `DaemonControlApiServer` owns one lazily created bulk worker. Health,
handshake and status alone create no thread. Detail projection, child and cold
summary hydration, detail's exact-patch digests, artifact walks/read operations,
and finite SSE seek/replay batches execute there. Only plain request records and
results cross the port; daemon services, the registry and database remain with
their owners. One projection context shares event facts, structured reads,
budget and primary-output work across parent/children/operator validation. The
context ends with the job. Detail and summaries consume one fold of the complete
`events.jsonl`: integrity counts, the last eligible timeline rows with their
total, the last `plan.progress` overall and per attempt, continuity receipts and
the budget accumulators. Each owner folds events in file order. Inside the
worker each run keeps its prefix between jobs: at most 32 runs, 64 MiB by
retention accounting and 8 MiB per run, not an exact heap cap. Reuse checks the
run directory, device, inode, newline-aligned offset and start/end guard bytes.
It assumes the append-only writer; a middle-only in-place rewrite can go
undetected. Identity changes, shortening below the offset or changed guards
refold from byte 0, as do eviction and oversized state. An unterminated record
counts for that answer only. Decision, telemetry, answer, reviews, task contract,
artifacts and live fields stay fresh per request; no complete raw log is kept.
Directory-result artifact lookups have a separate retained slot beyond the
event-prefix budget. See [directory execution](#directory-execution) for its
index limits and fresh verification requirements.
Per-run SSE replay, bounded thread history, interrupted-output preparation and
continuation-ancestry recovery retain their separate direct reads.
Timeline projection validates only the
selected rows, with exact omitted/integrity markers. The final detail schema
validation stays in the worker.
Bounded thread-history receipts keep their explicit artifact and event byte
allowances, partial event-count coverage and typed oversized-artifact refusals.
The shared readers distinguish those limits and preview options in their
request-local memo keys; a bounded receipt cannot replace a complete detail fold.
Thread inbox/head attention uses synchronous main-thread artifact reads for
succeeded heads, with an exact-patch digest only when an operator decision exists.
Detail and summaries fold the complete retained log in the worker; a fold the
worker cannot complete fails that run's detail/summary and jobs queued with it with
the typed retryable `503 bulk_worker_failed`, while the control plane stays available.

The executor processes one finite job at a time. Live SSE waits and HTTP
backpressure stay outside it; Node's HTTP response ordering preserves pipelined
keep-alive order. Detail, artifact and SSE disconnects remove queued work and
discard an active job's result; run lists and thread turn cards stop between summaries.
Stop rejects queued and active reads immediately and requests worker
termination without waiting for projection. A worker crash is a typed retryable
`503 bulk_worker_failed`; the next requested read lazily creates its replacement.
Interrupted-output recovery has one main-thread publication owner: the worker
prepares bytes, and the owner atomically publishes them before detail projection
continues. The worker writes no files. Cancellation cannot expose a partial
retained-output artifact.

Route timing retains aggregate latency plus served/not-found/disconnect/failure
breakdowns. Bulk timing separates queue residence from worker execution wall
time, including scheduling and any retained-output publication; it does not
label those intervals main-thread synchronous work. CPU starvation can still
delay every thread. No worker throughput or operating-system scheduling deadline
is promised.

### Event streaming contract (snapshot-then-subscribe)

The run-detail timeline preserves typed harness text as `textKind`
(`thinking` or `message`) plus `textDelta`. Its `detail` is the full exact
text with original whitespace; `title` may be abbreviated. Only an adapter's
explicit `payload.delta: true` marks a fragment. Consumers can concatenate
consecutive same-kind, same-attempt deltas verbatim without inserting event
separators inside model prose. Complete messages, tool/status events, and rows
without text metadata remain separate; historical rows do not acquire guessed
fragment semantics. Cursor thinking deltas use the native `subtype: delta`,
while its complete assistant flush remains a complete message.
A row's `speechKey`/`speechOp` project the harness event's adapter-issued
`speech`: one opaque key per observed text block lifecycle (Claude is today's
only producer). `fragment` rows stream that block, at most one `complete` row
holds its complete text, and an `abandoned` status row records the harness's
own statement that it will never complete, leaving its fragments as they were.
Rows without a key stay separate, and equal text or equal native ids never
imply identity. `textFinal` marks the typed final-answer row; it carries a key
only when the adapter proved the link, so Claude's terminal `result` is a
separate unkeyed final. The `harness.event` run event carries the same facts as
top-level `speech` and `final`. These additive fields are compatible with
consumers that tolerate unknown properties; older generated JSON schemas with
`additionalProperties: false` reject them. Consumers using pinned strict
validators must update their schemas before reading the new fields.

Every `RunEvent` carries a monotonic per-run `seq` stamped by the engine's
EventLog at emit time (control-api audit appends continue the same sequence).
In the daemon composition root, the lifecycle-significant events — `run.created`
(journaled with the prompt's sha256 digest and byte length in place of the
prompt text), `interaction.requested`, `interaction.answered` (journaled with the
number of answers, never the answers), `interaction.timeout`,
`interaction.withdrawn`, `output.ready` and the terminal
`run.completed|run.failed|run.blocked` — also commit to the SQL event ledger of
its global/project partition generation before live bus publication. Per-token
`harness.event` deltas and every other progress event reach only the per-run
`events.jsonl` and the in-process bus, so scoped event streams replay the run
LIFECYCLE after restart, never token-level progress. Failure to commit a retained
lifecycle event fails its producer or run instead of being swallowed as a live-only
gap: the caller awaiting that line hears it, or the run's next emit or barrier
throws it, and the run's terminal names it when the line was held or in flight as
the strategy returned, threw or was cancelled
([Main thread and disk waits](#main-thread-and-disk-waits) names the lines whose own
failure is dropped, a control audit and the run's best-effort lines, and the lines a
terminal does not restate); progress outside that set
does not enter the SQL sink.
`GET /v2/runs/:id` captures `lastSeq` before reading pending interactions and
projections, which can reflect later events. Apply updates above that fence.
For journal-only text on `GET /v2/runs/:id/events`, resume and deduplicate by
explicit `seq` only. A positional SSE ID on a `malformed` line can match a
later terminal's `seq`. Resolve questions by interaction ID. The live writer
reports its last landed sequence from memory. The bulk executor handles
other cursors, including legacy and oversized lines.
Never attach a later cursor to earlier projection bytes.
Replay seeks backward through `events.jsonl` in bounded batches. Legacy line
numbers can require a full count and scan. Like offsets and partial UTF-8
lines, they belong to one file (device and inode). After replacement, replay
resumes after the last explicit `seq` sent or the initial cursor. The stream is
push-driven by the daemon's in-process run-event bus, with a file-tail poll as
fallback. A quiet tail does no I/O: a replay batch goes to the bulk worker only
while the live writer's in-memory seq is ahead of what the client holds, or
when no live writer owns the log or a terminal is in view, and the job lifecycle
is re-read body-free (the `wait-many` observation, falling back to the addressed
status only when no observation answers) after a post-commit observation notice
for the job, on every pass when the host publishes no notices, and while a
terminal waits for its file obligation; a read that no source answered is asked
again on the next pass. A bound run's log exists from `run.created` on, so one
found missing (reclaimed by retention, or removed) is not polled: it is read
again only after a change, when its live writer has moved past the seq it held
at the miss or a bus push or post-commit notice for the run arrives (also one
that lands while the read finding it missing is still running), so a log
restored under a live run is delivered on that change. Once its job is terminal
the stream ends with `event: error` rather than `end`, because no terminal
frame can be delivered: `run_event_not_found`, retryable with `reconnect`, or,
when a tombstone names retention, `run_expired_by_retention`, not retryable and
with no required action, because reconnecting cannot bring that log back. `output.ready` is guaranteed to precede the terminal
`run.completed|run.failed|run.blocked` event in every mode, so a client that
has applied the terminal event provably has the output. The EventLog's
once-only terminal-preparation hook also builds and validates the immutable
`RunFacts` receipt in memory and embeds that exact object in the terminal
event. Once processes and budgets settle, the log drains ordered appends
and stages large SQL bodies. Ordinary events can still land. The prepared
verdict and time stay fixed, with the next sequence after the final drain.

1. SQLite commits the immutable `run_terminal` event and a pending file
   obligation. The deadline closes and a delegated child releases its ledger.
   A crash before this commit interrupts the command without replay.
   Stop skips settled processes but can still hold the next message.
   It omits audit lines during publication.
   A new live message gets `not_active` with reason `run_terminal`.
2. One publisher per run writes `final/run_facts.yaml`, validates the log and
   appends or repairs its terminal line. Replacements use write-through
   sibling temps hidden by `/runs/:id/artifacts` even after a crash.
   Thread export walks the run tree and can list them in a partial export.
   Each pool write takes a slot. Both directories go to the flusher.
   If either is gone, the publisher skips both files and registers neither.
3. SQLite publishes the result, scoped `command.updated` and `run.event`
   copies and the obligation's `materialized` generation together. Until then
   previews remain readable. SSE replays progress and holds the terminal.
   Artifact lists hide the receipt. Decisions require publication. Raw reads
   of `final/` and `events.jsonl` return 409 `run_busy`. Publication ends the
   thread export and retirement hold. Retention and pruning protect the files
   and command until the flusher confirms that generation. Store close bars
   new work immediately. Admitted publishers can finish their transaction
   before the flusher stops. A post-commit refusal leaves recovery pending.

Startup replays open obligations and scans only `interrupted` commands for
missing ones. A result matching `run_terminal` clears a stale
`terminal_recovery_required` on an interrupted run before file repair.
Other published runs ignore it. Failed repairs preserve published SQL results
and obligations. Failed immediate or startup repair leaves a
`run_tree_unreadable` export gap. Only an open obligation can restore a missing scoped terminal.
A same-key `discard` or `taken` retry that reaches the delivery journal replays
the stored publication refusal while the record is retained. An active `agent`
turn in the same thread returns `thread_busy` first.
If publication retries run out, SQLite keeps the verdict and tries to save
`interrupted`. Detail and new subscriptions return HTTP 503. Open streams
and resumes with an explicit cursor and a bound directory replay readable
progress after the cursor, then send one non-retryable `event: error` and
close without a terminal or `end`. Both responses report the recovery code
and, when known, run ID, original lifecycle and cause. A failed detail read
preserves the observed code and known run ID. Restore storage and restart.
SQL, log validation and unstaged bodies can stall requests.

The terminal event TYPE is derived from the validated outcome facts, never
taken from the emitter's original choice. Every non-succeeded lifecycle
(failed, cancelled, interrupted) commits as `run.failed`; a succeeded outcome
that needs an operator decision (review blocked, checks failed, or an
unfinished work_state) commits as `run.blocked`; and a succeeded outcome with
clean axes normalizes to `run.completed` even when the engine emitted
`run.blocked` — preserving a producer-authored block with no machine-readable
cause would demand a decision no axis can justify. The wire type is therefore
a projection of the receipt; consumers read the axes in the payload and never
pattern-match the producer's intent.

Lifecycle and terminal reason remain separate. Reaching a configured hard
wall-clock limit stops the process and therefore commits lifecycle `cancelled`
with reason `wall_clock_exceeded`; the shared presentation owner labels that
"Time limit reached", and ACP returns `refusal` because the user did not cancel
the turn. An explicit Stop commits `user_cancelled` and projects cancelled;
`RunControl.reason_code` (closed enum, validated at BOTH the HTTP boundary and
the raw daemon RPC) additionally types host-initiated stops as
`host_cancelled` (daemon shutdown drain, MCP host teardown, the delegation
budget authority) or `owner_task_gone` (an integrating host whose owning task
died — fabricated by no first-party site), riding the abort token into the
terminal writers through one mapper; the projection labels them "Stopped by
host" / "Owner task gone". `write_mechanism` similarly types how
workspace_write is confined per harness (`fs_sandbox` | `tool_policy` |
`none`) so lane choice by confinement never branches on a harness name;
`fs_sandbox` names the base sandbox, and a native automatic reviewer (Codex
workspace_write `auto_review`) may still admit single actions outside it.
Control API, CLI, MCP, ACP, and macOS consume those typed facts rather than
rewriting every cancellation as user intent; a legacy cancellation with no
reason stays unknown/cancelled instead of receiving a fabricated cause.

Cancellation wins only until the terminal's verdict is fixed: when the
strategy's terminal is held, or, for a Delegate parent still draining its
children, when the terminal is prepared; either way before its bytes are staged
and it commits. An abort observed before then replaces the prepared outcome
with cancellation facts while retaining the independent checks/review/no-change/
work-state evidence already established for the run. A Stop that arrives after
it, during the settlement barrier or while the prepared bytes are staged, keeps
that verdict. Once a terminal has committed to the engine store, Cancel is a
NO-OP: the committed terminal wins, a later abort cannot rewrite the durable
result, EventLog refuses every later terminal emit, and the daemon keeps
reporting the committed outcome.
The `aborted -> cancelled` mapping survives only as the daemon's fail-closed
fallback classification for a malformed runner result with no recognized
lifecycle.

`GET /v2/global/events` and `GET /v2/projects/:id/events` read the retained SQL
event rows for the current partition generation. Live delivery uses that same
retained set: a row superseded before a poll is not delivered. The protocol-3
`ControlJournalEvent` shape and opaque `{v,p,e,s}` cursor encoding are unchanged;
import preserves original epochs and sparse sequences, including a folded-away
last frame. A foreign partition/epoch or ahead sequence is rejected with 409 and
`resnapshot`. The API claims no total order across partitions and has no separate
live-only stream. `thread.entities_upserted` is state in tables, not a streamed
event. Account-reset event copies expire after 30 days while their command
receipts remain retained; model event copies leave with their settled command
receipts 24 hours after post-settlement completion (after the 30-day pickup
window if unacknowledged).

An acceptance is streamed as `command.accepted`: its record without the request, plus
`paramsSha256` and `paramsBytes`. The command accepted in the same transaction holds the
exact request for its run, Exact Retry and every addressed read, and leaves together with
this copy, so the store keeps each request once; a started run states it in
`context/task.yaml`. `run.created` and the live-message receipts name their text the same way.
A stream-only reader therefore no longer sees the request. An acceptance stored by an earlier
engine can still carry the whole `record.params` and neither field, and one cursor can return
the shorter form after an upgrade, so a reader takes both forms. The digest identifies the
request and fetches nothing: a client that needs its own record of what it sent keeps one.

Each connection replays and tails its partition in bounded keyset pages owned by
the store: at most 256 rows and 1 MiB of stored payload per page, sized from the
inline row length or a referenced body's recorded size before any body is read.
An event above that budget is a page by itself and is sent whole, so one
connection holds at most one page or that one event; no event is dropped or
shortened. A walk reads through the head its first page captured, and the 250 ms
poll starts the next walk. One page read is in flight per connection, the next
frame waits for the socket to drain, a ping is never written into an undrained
socket, and a departed client or daemon stop ends the walk before another read.
Every page checks its position and head against the generation serving now, so
a replaced or retired generation closes the stream even when no event was
delivered yet. Resuming a replaced generation's cursor receives 409 `resnapshot`;
a removed project's partition keeps its existing 404 `journal_partition_not_found`.
Reading, digest checks and parsing of a page run on the
store owner's thread, because the bulk worker holds no database connection;
that work is bounded by one page or one oversized event.

The global partition additionally carries `thread.head.updated` — a
content-free invalidation ping `{thread_id, project_id, revision}` emitted on
every thread mutation from any surface (create, rename, archive, turn-add,
run-terminal). Thread mutations persist to their owning partition, so this
ping is how a single global subscription learns that a thread summary went
stale; consumers refetch the authoritative summary rather than reading state
off the event. `revision` is monotonic per thread so duplicate or replayed
pings can be dropped.

`GET /v2/runs/:id/events` opens at enqueue, heartbeats until binding and
rereads the job on post-commit notice. `follow` resumes via `Last-Event-ID`
and exits 1 after five failed reconnects. Only failed discovery or refusal
of all connections proves the GET unsent. A different terminal ID needs socket
confirmation. Text reflects lifecycle corrections. `follow --json` writes one
event per line. Discovery errors precede the stream and can span several lines.
Text launch commands print the bound run ID before streaming. The REPL skips
this line. Launches check one detail per turn for run and known job IDs,
lifecycle consistency and receipt invariants (including run and task IDs).
Invalid data exits 1. Missing or still-active detail leaves exit to observed
facts or lifecycle. A terminal conflict without a receipt keeps observed
status but valid HTTP facts decide exit, including the work-state veto.
Neither case offers questions or Apply. Only successful turns can prompt again.
For matching states only missing `work_state` carries over (detail, socket, stream).

`GET /v2/runs/:id/events/:seq` (query `offset`, `limit`) reads one bounded part
(at most 64 KiB, never splitting a character) of one event in exactly the line
the stream delivers, with its total size and SHA-256, so a reader whose page
cannot hold that event reassembles it instead of skipping it. It locates the
event in the run's `events.jsonl` by the id rule it shares with the stream,
serves only complete, valid event lines (`run_event_not_found`,
`run_event_invalid`), and answers the retention tombstone like the artifact
routes, including a run reclaimed while it reads; it is no path or whole-log
reader. Its scan yields to the daemon's event loop after every 64 KiB read, but
each part rescans the history before its event, so an N-byte event costs about
N/limit scans of that history.

### Main thread and disk waits

The daemon's main thread does not wait for the disk or for a child process on a path
whose count grows with work: per harness event, per spawned child, per lane start,
per run end, per timer tick. Startup, shutdown, recovery and the terminal commit's
synchronous SQL section are outside this rule, and so is the one deliberate
synchronous capture of a spawned child's identity (INV-144). Work that stays
synchronous for a stated reason names itself in `worstSync`, and the synchronous
sites the rule does not cover yet are listed by name (both at the end of this section).

**Ordered appends.** `orderedAppender` (`@claudexor/util`) appends to files off the
main thread, in call order per file, from one registry keyed by absolute path. An
append queues its bytes, encoded when queued, and returns at once; a batch writes
those encoded bytes, so the bytes it counts are the bytes it writes (two appends
that split one character each write a replacement character, as two synchronous
appends did). At most one batch write runs per file,
and it carries every byte queued while the previous one ran, so batching comes only
from the disk's own pace: there is no timer and no batch size. A batch is one open
for appending (a new file gets mode 0600; a missing parent directory is made only
when the open proves it missing), writes until every byte is written, and a close.
No descriptor stays open between writes, so deleting, renaming or truncating a file
in between needs no coordination with the appender.

When a file's queued bytes exceed the runtime's own
`stream.getDefaultHighWaterMark(false)` (65,536 bytes on Node 24), `append` reports
the file full. The five lane loops (agent, read-only report, planner, deep-scan
reducer, reviewer) read their harness streams through `pacedByAppends`: before the
next harness event is read, the loop waits, for each file it writes that is full,
until the lines queued there before the wait (its own included) have landed or been
lost (`drained`). Lines appended after the wait, by the loop or by another producer
of the same file, do not hold it; if the file is still full, the loop waits again on
its next event. A harness that outruns the disk is therefore slowed through the
stream limits it already has, and the engine adds no constant of its own. Such a wait
is the engine's pace, not the harness's silence: in the four loops with an inactivity
watchdog (agent, read-only report, planner, deep-scan reducer) it suspends the window
as a pending question does (`laneSuspension` over the loop's `AppendPacing`), so a
fresh window starts after the drain, and a harness that stays silent after it still
times out. Every such wait renews the window, however brief: a harness whose
non-progress events (status, retries) are large enough to fill a journal on each
read is not cut off by the watchdog, even when the disk keeps up; Stop and the run's
own deadlines still end it. The reviewer's deadline is a whole-review limit and keeps
running.

Failures are reported per line. When a batch write fails, each append whose bytes
all reached the file has landed. The others fail, together with every append queued
behind them, and nothing is retried, because later bytes would follow a hole or a
torn line. A torn start of a line stays in the file and the next line follows it, so
the two read as one malformed line, as after a torn synchronous append.

If close fails after all bytes were written, every line lands and every active
barrier covering the batch receives the error. Without one, the file holds the
error unless every line was best-effort.

A landing failure goes to its waiter alone, else to every covering barrier in
flight. With neither, the file holds it. The next ordinary append or barrier for
that file consumes a held error once. An aside leaves it untouched. Failures
never poison later calls or become unhandled rejections. The barriers
`settled(path)`, `settledUnder(dir)` (files under a directory) and `settledAll()`
(daemon stop) wait for earlier appends and reject on errors reported to them.
`drained` neither consumes nor reports a failure and never rejects.

**Pool write gate.** Upload part writes, ordered appends and the lane lifecycle
writes below share one gate per process, from `@claudexor/util`: the libuv pool size
minus two threads, never below one, which leaves pool threads for DNS and other
filesystem work. A slot is held around one leaf filesystem operation and released
when it returns: an upload takes one for each of its pool operations (the open,
every block write, the close), the ordered appender one for a batch's open, writes
and close, and a lifecycle write one for each call (a write, a rename, a link, an
unlink, a removal). No slot is held across an await of anything else, so slots never
nest, and an upload waiting for its next bytes from the network holds none. A writer
that finds the gate full waits on the event loop, and cancellation wakes an upload's
wait. When the operator has not set `UV_THREADPOOL_SIZE`, the daemon entry sets it
from the host's available parallelism (at least 8, at most libuv's 1024) before the
rest of the daemon graph is imported, and submits one stat so that libuv creates the
pool at that size at once (a later assignment would not resize it). The entry then
keeps the size in a process global for the gate and removes the variable again, so
harness children and what they start (MCP servers, test runners, a nested daemon)
inherit the user's environment rather than the daemon's pool size. An operator-set
value stays in the environment, and children inherit it. The bound is the size of
that pool, not a policy. Windows caveat, not verified on a Windows host: libuv may
read the C runtime's copy of the environment, which an in-process assignment does
not update there, so the pool may stay at libuv's 4 while the gate assumes the host
size and keeps no DNS reserve. A value the operator sets before the daemon starts
applies on every platform.

**Queued run logs.** Every `Orchestrator.run` writes its `events.jsonl` through a
queued `EventLog` (`createRunEventLog`); an `EventLog` an embedder or a unit test
constructs directly keeps writing inline. `emit` stays synchronous for its caller:
it validates the event, stamps the next `seq` and queues the line. When the line
lands, the log's durable sink (`onPersist`, which in the daemon commits the
lifecycle subset to the SQL event ledger) takes it, then the live observer
(`onPublish`) publishes it, in `seq` order. A sink throw is that landing's failure
and skips publication. `lastSeq()`, `liveRunEventSeq` and `lastRunEventSeq` answer
the last landed `seq`, so a stream fence or cursor never names a line that is not on
disk yet. A line that did not reach the file whole consumes no `seq`, and a `seq` on
disk is never reused. Readers of a live log never miss a stamped line and never wait
for one: `readRunEvents(path)` and `readAll()` return the landed file followed by
the live writer's events that have not landed yet; a line on disk is not repeated,
and a torn last line is replaced by its copy in memory. A path with no live writer
is read raw. The live-writer registry is keyed by the absolute path, as the appender
keys the file, so every spelling of a path names one writer. `dispose` keeps the log
registered as the live writer until its last line has landed or been lost, so no
appender stamps a `seq` from a file that is still short; a poisoned writer (terminal
recovery owed, or an incomplete rollback) stays registered as the path's fence until
recovery releases it.

Three callers await a landing, its sink included, before they go on:

- Run startup awaits `run.created` before it announces the run; a refusal disposes
  the log and fails startup unannounced. It awaits `project.git.initialized` after
  `onRunStart`; a refusal rejects out of startup, and the run terminalizes once.
- An interaction request registers its question with the answer surface, emits
  `interaction.requested` and awaits its landing before it waits for an answer; a
  refusal withdraws the question and fails the request. The answer to an ordinary
  question lands before the agent gets it, and a refusal fails the request too.
- A live message awaits `message.accepted` before any native dispatch (a refusal
  answers `rejected`/`admission_persist_failed` and sends nothing) and its closing
  `message.delivered|refused` row before it returns the receipt (a refusal answers
  500 `message_receipt_unavailable` and keeps the command failed).

Such a refusal reaches that caller alone, and the log stays usable for recovery and
terminalization. Any other landing failure of the run's own lines is held, and the
run's next `emit` or barrier (the terminal's drain included) throws it once to its
caller; the run's terminal names it (below). Out-of-band appends
through a live writer (`appendRunEvent` for a control audit, `appendRunEventLanded`
for a live-message row) are made aside: they neither consume nor throw a failure held
for the run, which the run still hears. A live message hears its own rows' failures
through their awaited landings; a control audit's own landing failure is dropped, as
its catch-all drops a thrown one. The run uses the same best-effort policy for
auth switches, retained output (`output.ready` and status), directory preparation
and release progress, `workspace.settlement_failed` and `interaction.answer_discarded`.
Only these `emitBestEffort` lines and live control audits are best-effort on close.
Awaited live messages remain required.
`interaction.answered`, `interaction.timeout`, `interaction.withdrawn` and
`output.ready` reach the SQL ledger when they land; the terminal's drain covers
`output.ready`.

**The terminal.** Every orchestrated run defers its terminal: a terminal `emit` is
held until `commitTerminal` commits one, and only `emitTerminal` (through
`flushContinuationTerminal` and `commitDeferredTerminal`) commits it. A held terminal
stays pending until it commits; a commit that throws leaves it pending. A verdict's
flush (`flushContinuationTerminal`) first awaits the barrier of everything under the
run directory, before custody settles or the terminal commits: a landing failure of a
line held or in flight when the strategy returned, or held its verdict, rejects the
flush there (`RunEventsLost`), custody untouched. A verdict whose flush or commit
throws, after the strategy returned or after it threw, is replaced by the failure
net's terminal. When the flush failed at that barrier, the net settles custody under
its own facts; when its commit failed after custody ran, custody stays as that flush
settled it, under the verdict's facts. The failure net
(`guardAnnouncedRun`) first awaits the barrier of everything under the run directory,
the run's journal and its side journals. A line held or in flight when the strategy
returns, throws or is cancelled is named in the terminal the net builds ("Run events
did not reach the journal: ..."), never thrown out of the net; a line that fails
after the net's own barrier is not. `failTerminally` and `cancelledResult`
likewise take a failure the run's journal holds before they append their own lines,
for every caller, and state it beside their own cause. The net's own flush awaits
the same barrier before custody but does not reject there: what it meets is either
named by the net already or one of the net's own lines (its output), which its
terminal does not restate. When a landing failure of a line appended after that
barrier (a settlement event) interrupts the commit, the flush that follows commits
the pending terminal, so the run still gets exactly one terminal on disk and in the
store, also when both of the net's own lines fail, and that later failure is not
restated. A strategy that returns without a
terminal gets the guard's fallback terminal, and a throw from that fallback goes into
the net as well. A writer whose terminal never committed is disposed when the run
settles, except a poisoned one, and once unregistered it refuses every emit, so no
in-memory counter competes with the file tail's. `emitTerminal` on
a queued log raises its fence before its first await, so no callback during an await
takes the synchronous terminal path. It then:

1. waits until every ordered append under the run directory has settled
   (`settledUnder(runDir)`, attempt and reviewer journals included);
2. prepares the output (`output.ready` is queued);
3. waits again;
4. freezes the rollback boundary;
5. runs `beforeTerminal`, which reads the complete file;
6. stages SQL bodies while ordinary events may still append, then waits
   again until the log's own queue is empty;
7. commits the verdict and awaits file publication and the public command commit.

Each wait loops on the barrier until the log's own queue is empty, and the step it
guards (preparing the terminal, committing it) runs in the same synchronous segment
as that last check, so no line of the log lands after its terminal and no `seq` is
reused. Only the log's own queue is rechecked: a side journal appended after the
last barrier may still be in flight at the commit, and no reader of it depends on
the terminal.

An inline log without a persistence or staging hook commits before its first yield.
Only a failure before the verdict commit rolls preparation back,
so the rollback only truncates landed bytes past the frozen boundary. A synchronous
terminal `emit` on a queued log with a line in flight throws
`terminal_writes_in_flight`; with the deferral no engine path reaches it.

**Side journals.** The attempt journals of the read-only report, planner, deep-scan
and reviewer lanes (`appendHarnessEvent`), a reviewer's normalized stream (its
prepared-effort receipt in the same order), its `transcript.md` progress bytes and
the panel's `reviewer-progress.jsonl` go through the ordered appender. Their lines
carry no `seq` and no sink, so their readers await a barrier instead:

- a sealed reviewer's progress bytes settle before the sealed text replaces
  `transcript.md`;
- `reviewCandidate` resolves only after its reviewers' files have settled; a
  review that fails keeps its own error, and a file's failure travels as its cause;
- after a try, the in-run continuation settles the run directory before its carrier
  and input readers read the journals (`afterTry`), and a planned later attempt
  settles it before its evidence index is built (`openContinuity`); those readers
  read the files raw, not through `readRunEvents`;
- daemon stop lets every queued line land before the journal closes; a failure
  nobody awaited is logged there and never keeps the journal open.

A reviewer's `metadata.json` is rewritten when a recorded value changes, not per
harness event, although adapters stamp their route facts on every event.

**Lane start, run end, deletes, identity, watchdog.** `WorkspaceManager.create()`
awaits its directories, harness home, `owner.json`, clone marker, Claude bridge and
custody record off the main thread; `owner.json` is written as soon as the base
directory exists, and this process's own start time is read once. Run-end artifacts
(an attempt's answer, patch and record, the scope facts, the final patch, work
product and summary) are awaited writes that replace a file whole: the text goes to
a temporary sibling, renamed over the file (an existing file keeps its mode), so the
daemon's own readers see the old text or the new one. Patch publication keeps its
reuse check, link and rename order, and publications of the same bytes in one
process run one after another. Between the object's rename and the target's link an
object has one link, as an unused one has, so a retention pass skips an object while a
publication of it is in flight in this process. Keeping an unfinished run's envelope for
continuation at the run end awaits its auth strip, its disk-use walk (one listing or
entry at a time), its custody record and the run's pointer. The depth-first
`removeTree` awaits each `fs.promises.rm` with the caller's retries, preserving
synchronous order without filling the libuv pool with sibling deletes.
Root entries go last, with `owner.json`
(`released.json` for released orphans) alone at the end for crash recovery.
Envelope disposal, failed clones, delivery verifier clones, transient capture
scratch, temporary Codex homes and read-only lane homes use this order. Disposal
prunes an empty task directory with non-recursive `rmdir`, preserving siblings.
If pruning races a new attempt, `create` retries both directory creations.
`registerChildProcess` returns its synchronous identity capture and the spawn
sites reuse it, so the identity helper runs once per spawned child; the signal path
still reads the leader's identity fresh. The Git watchdog's progress probe
(object-directory growth and free disk space) is one awaited probe with at most one
in flight; the interval and stall bound are unchanged, and the stall rule reads the
last completed probe.

**Synchronous by design.** These stay on the main thread and name themselves in
`worstSync`: `process.identity_capture` (a spawned child's identity),
`run.telemetry_write` (`final/telemetry.yaml`), `metrics.harness_write` (the shared
read-modify-write of `harness-metrics.json`), `file.write_text` (a remaining
synchronous text or JSON write, which creates its directory only when the write
proves it missing), `file.capture_write` (a chunk of a Git child's output streamed
to its capture file: the capture projection is synchronous and the child's output
has no other backpressure), `daemon.log_line` (a daemon log line through the
bounded writer, which rotates with synchronous calls) and, for the parts of a
retention pass whose check and removal are one step (lanes, empty directories, anchor
objects, the final recheck of a run), `retention.inventory` and `retention.candidate`.

**Measured scans.** `file.walk` includes PATH search, explicit program paths,
launcher checks, session discovery, context inventory, the Browser output folder
(`openOwnedFolder`, `closeOwnedFolder`), capture size estimates and Codex
retention checks. Child lookup and inspection cost about 22 synchronous
calls per child. Caching is deferred.

**Not covered yet.** Other synchronous sites scale with the work and mostly
lack labels. They include a read-only lane's temporary home (`readOnlyHomeEnv`),
the alternates append and shallow-clone copy in `isolatedCloneAdd`, in-place
artifact removal (`removeDirectory` of `ArtifactOwnership`),
Browser marker updates, output copies and links (`persistCandidateOutputs`,
`publishWinnerOutputs`), run and reviewer directory creation (`createRun` of `ArtifactStore`,
`createReviewerArtifactContext`), per-usage rewrites of reviewer `metadata.json`
(text writes carry `file.write_text`), measuring disk use after capture refusal
or an unsaved output, and hashing a whole upload part at first finalize after
restart. On any harness, the engine reads the last 64 KiB for a terminal's `asked_user`
and `unaccepted_move` flags. When the respective flag is false and no marker
contradicts it, the engine skips the full scan. Otherwise `threadReversalCorrections`
reads the log synchronously for a reversal. Question lookup uses `eventRowsWith`,
searching 256 KiB at a time and parsing only the relevant lines. Claude's writer proof separately
reads the run's journals, continuation sources and prior thread turns. Repeated
checks over growing histories can read a quadratic total number of bytes.

**Trade-offs.** On a saturated disk a lane slows to the disk's pace instead of the
whole daemon stopping. A process crash can lose progress lines that had not landed
yet; the lines a caller awaits (`run.created`, `interaction.requested`, the answer to an
ordinary question, the live-message rows) and the terminal land first.
A torn partial line stays a
malformed line, as before.

### Daemon lifecycle (signals, orphans, crash GC)

The engine-store migration is forward-fix only. Before publishing imported SQL
state, startup advances the existing root-authority semantic floor to the
running engine version. Older engines then refuse that root with
`root_authority_floor_regression`.
Keep preserved journals, SQL evidence and run artifacts; an older backup must
not automatically replace later work. Logical partition recovery and physical
whole-store recovery are described under
[Legacy import and recovery](#legacy-import-and-recovery), and a complete
pre-upgrade backup under [Upgrade backup and restore](#upgrade-backup-and-restore).

SIGTERM/SIGINT, the `claudexor.shutdown` socket RPC and startup failure all enter
`DaemonRuntimeShutdown.beginShutdown`. It fences admission and starts cancellation
before logging the request. It drains committed run transitions, storage, workers
and queued run appends before closing the SQL store. An unobserved append
failure is logged and still allows the store to close. Awaiting-user interactive
login runners survive ordinary Stop and reconcile on restart. Only explicit
cancel signals them.

A stop deadline or leaked-handle timer tries both open logs when it fires.
At close the daemon reserves space in rare history (main on failure) and
releases both writers. A late timer fills its matching inode and bytes in either generation.
Eviction drops the receipt. Exit proceeds when I/O returns, even after a partial
write. `daemon logs` hides the reservation. A failed start reports its cleanup separately.
Runtime replacement uses a separate internal socket operation. In one turn the daemon checks
its queued/running/in-flight command authority, the composition root checks the
setup authority, including terminal jobs whose process termination remains
unconfirmed, and only an idle result enters `beginShutdown`, whose
synchronous prefix fences setup, Control API, and daemon admission before any
shutdown await. Every trigger shares that order: the daemon participant calls
`DaemonServer.stop()` before it awaits an in-flight retention pass. An enqueue with
a new key that still reaches the dispatcher, in process or from an HTTP request
already past the gate, refuses `daemon_stopping`; an accepted key that reaches it
replays its receipt. Once the listener has closed, a socket client gets a closed
connection or `daemon_unavailable`, an outcome the daemon did not decide, and
neither a refusal nor a replay reaches it. The listener closes while the pass
drains and the process keeps the journal and writer lease; a live lease without a
socket stays `runtime_activity_unknown` for a later caller, never permission to
restart. Busy is a retryable `runtime_replacement_busy`; unreadable or
missing authority is `runtime_activity_unknown`; either refusal leaves the
serving daemon and every ingress open. A lost, untyped, or incompatible RPC
response may passively prove that the pinned daemon exited, but only an exact
`{ok:true,fenced:true,targetBound:true}` admission receipt grants SIGKILL
authority; uncertainty therefore cannot turn an old or newly busy daemon into a
replacement casualty.
Explicit operator shutdown keeps its forceful semantics. The daemon records its
birth identity in the writer lease at startup; `claudexor daemon stop` then CONFIRMS death
(released lease, gone pid, or identity-verified SIGKILL escalation — a
recycled pid is never signalled) before reporting success. Scripts can trust
that exit code for the pinned generation; canary disposal additionally checks
the current writer lease for a successor. The lease is acquired before the
daemon publishes its socket or Control descriptor, so a present lease without
a reachable socket remains a protected startup window unless its owner is
proven stale. That proof is deliberately narrow: a missing pid, a birth-identity
mismatch, or exact Linux `/proc` state `Z` is stale; a matching non-zombie
owner, malformed or unreadable authority, and any unavailable identity/state
proof remain fail-closed. Recovery never signals the stale owner. Acquisition
moves the exact stale generation to a deterministic, nonempty tombstone keyed
by pid and a digest of its token, then preserves that tombstone so a delayed
contender cannot quarantine a live successor. Acquisition is the only
quarantine mutator and tombstones have no automatic GC. On Windows the
following additional proof applies to generations published under the new lock.

#### Windows root writer lock

Before reading or installing the barrier, the Windows daemon takes an OS file
lock in its private daemon directory via Node's built-in SQLite.
`BEGIN EXCLUSIVE` on `root-writer-lock.sqlite` holds Windows byte-range locks;
the file stays 0 bytes and singly linked with an in-memory rollback journal. It
is not the engine store: never remove, move or replace it. Acquisition uses a
short bounded SQLite `busy_timeout` (`200 ms`) to ride out brief read-probe
overlap while passive probes stay non-blocking (`busy_timeout=0`); held locks
refuse contenders without retrying OS errors, unsafe lock files or junction
directories fail closed without a PID-only fallback, and a missing lock file is
never created over any existing tagged slot. The handle stays open until the
last claim releases or the process dies. A read-only probe prevents a missing or
stale slot from establishing absence while the lock is held.

For compatibility a daemon still occupies the legacy address, publishing each
nested or same-directory custom slot with one directory rename and an empty
canonical lowercase `win32-lock-v1.<pid>.<token>` tag (non-canonical letter case
or duplicate tags fail closed as `lease_unstable`; tag files must be singly
linked). A symbolic link, junction or other non-regular entry at `owner.json`
classifies as `invalid_lease_path` on Windows; regular `owner.json` is not
checked for hard links. Only a successor holding an already-existing
`root-writer-lock.sqlite` under a valid canonical barrier (also verified under
the held lock for direct custom pipes, while unbarriered standalone direct pipes
still work without tag recovery) may recover a slot carrying one unambiguous
canonical tag when `owner.json` is damaged regular bytes (`owner_missing` or
`owner_malformed`) or a matching `pid`/`token` has unavailable birth
(`identity_unavailable`, `presence_unknown` or tagged PID-only
`legacy_process_present`): it re-reads `owner.json` and the tag after
classification so a concurrent replacement, conflict or unsafe slot is never
moved, then preserves the whole slot at its deterministic tombstone
(`writerLeaseTombstonePath`, shortening only when a custom basename exceeds 255
characters), failing with stale-replacement refusal if occupied and propagating
foreign I/O errors. Disagreement of any surviving readable key (`pid`, `token`
or `identity.pid`), a live `identity_match` owner, untagged slots, junctions and
damaged or foreign barriers (which `advanceFloor` also refuses to overwrite)
refuse takeover. While a live writer's endpoint answers, CLI callers attach to
it and any second writer is refused. Once unanswered, `daemon start` and
standalone `ensureDaemon` check `recoverableWindowsWriterLease` under a
non-blocking exclusive lock on the existing `root-writer-lock.sqlite` and
re-verify under `acquireRootAuthority` (waiting within the startup deadline if a
concurrent autostart exits pre-claim while another writer holds that lock),
whereas passive `connectDaemonIfRunning`, `waitForDaemonReady` without a launch,
`rotate-token`, `status`, unaccepted `stop` and external ownership never take
the exclusive lock and stay `daemon_busy`. After a launch, socket refusal plus
a free existing lock and a damaged slot tagged for the previously answering
writer invalidates its saved recovery handshake; the wait cannot start or
recover another daemon. After an accepted `claudexor.shutdown` RPC on Windows,
operator `Stop` passively waits for pinned-generation lock release or lease
absence (POSIX keeps immediate refusal on initial `unknown`); a tag never grants
signal authority, raises the floor, repairs a broken marker or proves child
processes gone. An equal-version pre-lock 6.x runtime admitted by the serving
floor does not inspect `root-writer-lock.sqlite`: live or damaged `owner.json`
blocks it, whereas external deletion of the live slot or replacement with a
readable `proven_stale` record allows it to enter until a higher release
advances the floor. Use one local, canonical data directory.

Windows daemon leases opt into the kernel birth reader and record FILETIME at
acquisition, so a reused PID is rejected by exact identity comparison rather
than treated as a live legacy owner. Core defaults are unchanged. A birth read
that fails at acquisition still writes a PID-only record with the legacy limits
below for untagged generations. A recorded birth that cannot be read later stays
`identity_unavailable` while the pid is present or inaccessible, so on untagged
legacy records it blocks instead of proving anything. Existing PID-only records
cannot acquire a historical identity retrospectively: file timestamps are not
process identity (a clock correction can reverse their ordering). Untagged
recovery requires the independently established operator evidence described
under [Legacy PID-only writer records](#legacy-pid-only-writer-records); neither
age nor timestamp ordering authorizes automatic quarantine. Direct legacy
inspection skips PowerShell. Windows discovery validates the raw lease strictly
(`inspectRawDaemonWriterLease`) before invoking the asynchronous birth reader
(including for valid PID-only records), rechecks the exact owner record and tag
afterwards, and never falls back to synchronous PowerShell. The helper retains
its 30-second bound. Canary cleanup allows two such reads plus overhead for its
lease probe and adds that allowance to its `daemon stop` budget, because the
stop makes the same inspection before its shutdown request.

Above the per-socket lease sits a PERSISTENT root authority for the shared
data root. Before any store or import work the daemon validates/installs a permanent
barrier at the canonical default writer address: the lease directory carries
`root-authority-v2.json` and no top-level owner record, so a pre-fix claimant's
owner parse fails closed forever (it can neither adopt nor quarantine the
address), while fixed runtimes contend on a nested `active` slot inside the
barrier. First migration of an owned flat generation is an in-place atomic
owner replacement (owner record swapped for an unparseable migration sentinel,
marker published, sentinel retired), so the address is never absent and never
carries a dead parseable owner; an already-live pre-fix owner still refuses the
candidate through the shared lease machinery and cannot be retroactively
revoked. The barrier record persists two separate facts, both refused typed
and fail-closed: the writer protocol epoch (foreign epochs refused) and the
semantic-version floor of the last runtime that PROVED it could serve
(strictly lower versions refused; equal versions contend normally). The
barrier survives clean shutdown and is never automatically removed.
`claudexor daemon floor [--json]` reads this record without a daemon, token or
lease, external owners included: `recorded` (floor and epoch), `none_recorded`
(no data root, no record, or a vacant barrier) or `unreadable` (a non-canonical,
linked or foreign address, a dangling or unreadable parent of a missing root,
an invalid record, a foreign epoch, or a served record without a floor or a
vacant one with a floor). It creates and changes nothing. Startup
first acquires that authority and binds/proves the real socket and
Control API with product admission closed. Health, handshake, status, shutdown
and recovery remain reachable in `recovery_only`; product operations receive
`daemon_recovery_only`. Only then may the storage owner open or import SQL and
complete recovery/admission duties. A Stop that arrives while startup is still
binding or proving those transports ends startup as an ordinary clean stop.
Only that Stop's own cancellation counts: the typed `daemon_stopping` refusal
of a listener it stopped, or the startup abort it raises before closing the
transports a proof is dialing. A proof that already decided, such as another
runtime's identity or serving mode, and every other startup failure still exit
nonzero. The current global generation must be ready;
a logically damaged project generation stays isolated while healthy projects
serve. Physical corruption closes product admission for the whole store.
`daemon start` and standalone `ensureDaemon` allow 20s to attach, 90s overall
for launch, `pending` or recovery. External attach gets 10s. A positive Windows
tagged recovery check started within attachment may finish in the overall
deadline (30s birth helper); attachment silence keeps its original bound.
A missing address gets 10s within budget or the rest of an explicit launch.
Caller cancellation wins, then child exit unless another socket PID or live
lease proves a winner. Polling reserves up to 50ms to schedule the last probe.
Silence preserves the last `recovery_only` handshake. A changed or lost
address or token, partial write, negative reply or proven absence invalidates
it until a new handshake. Standalone actions require normal admission.
A null endpoint disables Control only in normal mode. Recovery can override
`CLAUDEXOR_NO_CONTROL_API=1`, rebind SQL/quota/setup and complete admission
in process. During import or recovery the app tracks handshake `servingMode`
in Connecting without fallback.

SQLite checkpoints, retained-row pruning and the existing maintenance worker
replace writable journal compaction; their ownership and durability are defined
below. Startup memory/loop/store measurements remain observations, not an
automatic resource governor.

Termination, local and remote runtime replacement, and the real-harness
battery consume the same strict owner classification. They recheck the exact
generation at the action boundary; classification alone never grants signal
authority, and only an explicitly pinned, identity-matching capable owner may
be escalated. Socket-unreachable plus an absent or proven-stale lease may prove
an idempotent stopped state, while capable or uncertain ownership blocks. The
battery may start through a stale lease because normal acquisition heals it,
but cleanup succeeds only after the main lease is physically absent.

Stdio bridges (`mcp serve`/`acp serve`) end with their pipe; a reparent watchdog
also ends one whose dead host left the pipe open (inherited fds). `acp serve` may
outlast its pipe to [pass on a cancel](INTEGRATIONS.md#acp), which the watchdog
can cut short.
No-project command state, setup and the project registry use the current global
SQL generation. Each registered project's commands, threads, turns and sessions
use `project:<stable-project-id>` with its own generation. Enqueue commits before
ACK; process-crash durability and the separate power-loss barrier are defined in
[SQLite engine store](#sqlite-engine-store). Create keys keep their exact client,
partition, operation and key digest, additionally scoped by owner and generation.
Restart interrupts accepted nonterminal commands; it never automatically replays
a mutating command or provider generation.
The deliberately empty-on-v2-start registry is global. `GET/POST /v2/projects`
list/register canonical local roots and
`POST /v2/projects/:id/relink` moves an existing stable project id. A
registration answer carries `created`: true only when that registration made the
project, false when the root was already registered; an `Idempotency-Key` replay
repeats its retained answer across restart and import, so a
caller can tell a project it created from one it merely found (`claudexor
project register` prints `created` or `existing`). Each project
discloses its nesting relations with other registered roots (`inside` /
`contains`, never a refusal); the list computes them for the whole registry in
one pass, each root checked only against its own registered ancestors.
A registration requested with `X-Claudexor-Store-Identity: 1` also answers the
durable store identity (`storeId`) that served it. A caller holding that
receipt — the confirming side of a paired custody record — can quote it back:
`GET /v2/projects/:id/registration` answers `present` or `absent` (one state
covering archived, missing and never-existed rows; never an existence oracle)
for exactly `(expectedStoreId, expectedRoot)`, and, with an optional
`candidate` folder, the one folder comparison's verdict `same` / `different` /
`unknown` against the registration's recorded root. The comparison is
canonical-root equality first, then the registry's own realpath, and only the
two named directories' own filesystem identity (device and inode, one stat of
each, compared exactly) may prove two resolved spellings the same folder or
distinct objects — a string difference alone is never `different`, a path that
no longer names a directory on either side is not that evidence, an
unresolvable candidate is `unknown` (never `different`), no case normalization
is promised on any volume, and the resolved form is never returned.
The explicit opt-in `folderState=include` (its only value) adds what each side
names on disk now, for a present registration only: `rootFolder`, and
`candidateFolder` when a candidate is named — `directory`; `missing` only when
the path itself is absent and its nearest existing parent resolves to a
directory; `not_directory` for a non-directory at the path or on its way; and
`unknown` for anything else (a dangling or looping link, a permission or I/O
error), never `missing`; each parent is read without its final separators, so
a doubled separator never reads through a link. Links are followed as the kernel follows them, so a
linked ancestor is read physically. These are facts about now that never fold
into `candidateMatch` (an equal spelling stays `same` when the folder is gone),
never answer an unbound or absent request, and are never read by release:
`missing` is not clearance. The route checks every service answer against its
request — the bound record, `candidateMatch` only for a named candidate, folder
states only on the opt-in — and answers `500 invalid_service_response`
otherwise, so no service implementation adds or drops a field unasked.
`POST /v2/projects/:id/release` with the same binding archives the registration
exactly once, inside the same SQL transaction that decides it: it refuses with
the shared thread fence (`project_has_threads`, the thread untouched), and with
`project_has_active_run` while the folder's own served partition holds a live
command or a waiting/held reserved slot, or while any live command's recorded
execution workspace or one-off project root — or any served reserved draft's
captured ones — is not proven `different` from the registered root by that one
comparison (`unknown` holds; unavailability is never independence, recorded
facts that cannot be read included). A reserved slot of a retired generation
cannot dispatch and does not hold; a NAMED project's scope is a registry key,
never a workspace fact, and is never compared. The partition membership
recorded at acceptance is the accounting tie, so a workspace spelling never has
to match to count. A binding that names another store or another root archives
nothing; repeat and unknown ids answer `absent`; a released id is never reused.
Release never deletes a file: the row is archived and the partition journal
moved out, exactly like unregister; run artifacts and the project directory
stay with normal GC.
`DELETE /v2/projects/:id` retires a project — it removes the registry entry and
archives its current partition generation through a SQL status/visibility
transition, retaining its rows and leaving run artifacts to normal GC. The typed
receipt's `archivedPartitionPath` is the logical locator
`partition:<name>@<epoch>`, not a filesystem path. Registering the same root
after archive creates a new project id and generation. Removal is refused with
a typed `409` while any non-purged thread or
live/queued run still references the project. The live/queued-run fence is a
SNAPSHOT, disclosed as such in the receipt (`activeRunCheck: "snapshot"`): the
active-run root set is read once through the in-process command activity
projection and consumed by the synchronous removal in the same event-loop turn.
There is no await where enqueue could interleave between check and mutation.
A run references the project root its accepted request recorded. A run with no
project, including one whose request omitted the scope, references none, and a
started, unfinished run whose recorded scope cannot be resolved refuses every
project removal (`409 active_run_scope_unresolved`).
The exact opt-in `?trashedThreads=purge` (CLI `claudexor project remove <id>
--purge-trashed-threads`) removes the project together with the threads already
in its trash. Any other thread, active or closed, still refuses it
(`409 project_has_threads`; trash it first), and so does the snapshot fence or
any queued or running command of the project's partition, such as a turn, a
thread Apply or a run started under a former root (`409 project_has_active_run`);
a refusal changes nothing. Every purge commits in the same store transaction that
retires the project, with the same cleanup obligation as the thread purge route,
whose list of what purge deletes and keeps applies unchanged. The directories are
then deleted through the one thread purge owner, and the receipt's
`purgedThreads` reports each thread's cleanup as `completed`, once its
directories, worktree registration and branch are gone, or `pending` with its
error, such as a locked worktree, a repository moved without a relink or a
refused link. Daemon startup retries a
pending cleanup; the retention pass, which
finishes leftovers only for registered projects, does not. Only `trashedThreads`
is read: a repeated or inexact value is a `400` before the service runs. Other
query parameters stay ignored as before, so a misspelled name gets the default
removal, which still refuses while any non-purged thread remains.
Activity includes the global and healthy project partitions,
and retention consumes that same prompt-free projection without a self-RPC. The CLI
projects the same surface as `claudexor project list|register|relink|remove` and
auto-registers the current root before a run; no v1 config, thread, or run path
is imported as a project registration. Relink updates project-thread root
projections without changing their partition identity.
The daemon also owns DISK RETENTION (W3.6): a bounded GC pass over
engine-owned runtime artifacts — per-project run trees and standalone
`.claudexor/reviews/diff-*` debris — scheduled 60 seconds after ownership+ready
(never blocking boot), then hourly, with a one-second continuation after a capped
500-tree pass. Shutdown and store recovery stop the timer and drain its current pass.
It enumerates plain hashed project directories under the owned runtime root, including
unregistered and archived projects, plus the two run stores outside project namespaces:
the folderless Ask store (`<config>/runs`, its own keep-last group, never pruned as a
namespace) and the one-shot store of runs on explicitly ephemeral roots (`<config>/one-shot/runs`,
no keep-last, like any unregistered namespace). Native-session references and
`claudexor inspect` read the same list (`globalRunStores`). A private SQL reference read spans all retained
generations (including archived threads and pending interactions); unreadable references
fail closed, and unavailable project generations protect their namespaces. Unknown
project roots are disclosed as their runtime namespace. Cold reference inventory
runs off the main thread on the read-only `claudexor-store-maintenance` worker
(`retention_inventory_step`) in bounded `<= 50 ms` autocommit slices over
`interaction_partition_pending`, `thread`, `session_order`, `turn_thread`,
`deferred_message`, `command_list`, `command_active`, and non-served
`command_partition` windows, finishing every SQL statement before filesystem
reads so WAL checkpoints are never pinned. Connection-local TEMP triggers on the
writer observe row identities during the pass (`command` triggers filter to
`kind IN ('product','delivery')`, ignoring raw `model` writes, and unreferenced
`blob` deletes evict `params_sha` memo entries without counting toward the
100-change pass invalidation cap), adding no durable
schema or writer. Immutable `params_sha` dependencies and terminal
`continuation.json` sources are memoized for the process lifetime (`65,536` cap,
checking `tombstone.yaml` before reusing non-empty ancestor links and hydrating
parsed params back to main-thread refreshes). Deletion-capped passes (`onBatchTruncated`
or native-home `budgetExhausted`) schedule a 1-second continuation, while held,
invalidated, deferred, or native-vetoed passes wait for the hourly revisit.
The files of kept runs are read on that worker too (`run_files_step`, pages of at most
256 runs and one 50 ms budget, so a thread purge or an export waits for one page). One
reader in `@claudexor/workspace` (`run-files.ts`) answers three questions about a run,
with rows and never with a verdict: its identity, age and deletion evidence; the anchor
objects it names; the vendor sessions it can continue and the runs it continued from.
The main thread holds the truth (live records, references, holds): it names the runs
whose records do not already keep them, so an active, referenced or young run costs no
evidence read, and it decides over the returned rows. A stale row can only nominate or
spare. The budget is checked between runs, so a page holds at least one. A failed page
of the run walk ends that walk: what was not read stays, and the receipt is truncated
with the cause. A failed anchor or native page holds every anchor or native file of the
pass and leaves the rest of it running. The next pass reads again, on a fresh worker if
the old one died. Without a worker
(an embedder, a test) the same reader runs inline, one run per turn.
After its async byte walk and retirement preparation, each run deletion rereads
changed SQL owners and mutable filesystem protections, the run's own files included, on
the main thread in the turn of its commit. Combined run/native retention shares one SQL inventory and observer; standalone
native retention owns and closes its own. Quota/event
writes and unrelated metadata do not restart it. References accumulate during a pass
and lifecycle records refresh before the synchronous last proof and expiration marker.
Large change batches yield between reads. A partition first seen during the pass is read
on demand, so a late registration's fresh generation contributes its owners through the
observer instead of failing the pass; a project registered, relinked or re-generated
during the pass keeps the namespaces of every old, intermediate and new root for this pass (their
keep-last and ownership are unknown) while other namespaces progress. A partition entering pending recovery holds the whole pass with its named cause. An unreadable
owner, a generation the pass excluded that becomes a retained owner (its rows were never
inventoried), a registry status change, or a burst exceeding one final synchronous read
page keeps every remaining candidate and schedules a fresh pass. No await separates a candidate's final proof from
its expiration marker. A project's Git object store that ends a pass strictly empty (no
root record, pending lease, object or recent entry) is retired under its prune lock; an
import that raced it recreates the store. The pass releases its observer even after failure. Stop, restart and storage recovery cancel all admitted retention passes, including queued manual requests. Inventory checks cancellation between rows/projects and deletion between candidates/native files; the receipt is truncated and the next pass resumes unfinished work. Upload-binding cleanup, which runs after the pass, checks it between its steps: a scan cut short keeps what it deleted, makes the pass truncated instead of completed (so its stored summary carries the preceding holds like any truncated pass), and the next scan starts again from the first key. A published expiration marker retains its recovery intent until cleanup completes. Patch-cache
retirement rechecks directory identity and current link counts before unlink.
It is also exposed as the schema-first control op
`POST /v2/maintenance/gc` (dry-run first-class, typed receipt disclosing
every deletion AND why every survivor survived); `claudexor gc` is its thin
client. `GET /v2/maintenance/gc` and `claudexor gc --last` read the last durable
non-preview pass without starting cleanup. The engine stores one summary (at most
16 KiB) in its SQL meta after model-resource and upload-binding cleanup, including
failures of those outer steps. Its flusher barrier completes before the pass returns,
and shutdown drains that barrier; persistence failures propagate to the caller.
The summary carries `outcome` (`completed`, `held`, `truncated`, `failed`), start/end
timestamps, freed bytes with `effects` (`measured`, or `unknown` when the pass stopped
before its receipt, or when a committed deletion, a namespace maintenance step or native
home retention stopped partway: the bytes are then only a lower bound, the receipt
itself carries `effects: "unknown"` (stripped from a legacy request's reply) and
`claudexor gc` prints "freed at least", and a failure message names thread purges it
had already done), run keep counts, separate counts of held roots and vetoed native homes,
per-class hold counts with one example and the first continuously held `since`,
and error count/first error. Hold examples carry the available cause and affected owner,
including registration changes, unreadable references, recovery partitions and latched
generation/registry transitions. A failed proof without an owner-specific cause uses
the generic references-changed message.
`last_completed_at` retains the last successful completion across failed, held and
truncated passes; it is null when no completion is known. `failed_or_held_streak`
increments for each failed or held pass, survives truncation, and resets only on
completion. A failed durability barrier preserves the preceding completion and counts
as a failure. Older saved summaries default the history fields; a prior completed
summary still supplies its finish time. `gc --last` prints both history fields so
repeated failures cannot look like fresh successful cleanup.
A clean observed pass clears holds; previews never replace it. A listed namespace
whose registration or delivery changes mid-pass keeps everything it holds, and the
receipt is marked truncated (the hourly revisit picks it up); a namespace that appears only after the listing holds
nothing back in this pass. Such truncation preserves the streak rather than incrementing it; a later clean pass
clears the history. A one-pass registration hold is not by itself a stuck loop.
A queued pass cancelled before it enters the runner writes nothing. A pass that
starts but obtains no inventory preserves the preceding holds, held counts and
`since` while reporting its own failure or truncation. A truncated pass also carries
preceding hold classes it does not report again, retaining their earliest `since`
and the larger previous/current held counts. A pass that runs to its end records
only the holds it observed. Only a pass with no hold,
suppression or error reports `completed`. Permanently `not_pruned` native adapters
and unknown native entries are informational in the native-home receipt, not holds;
unknown entries remain untouched and counted in `kept_unknown`. `held.native_homes`
counts vetoed homes only. Absence is `last: null`. An unreadable stored summary
also returns `last: null` with a diagnostic shown by `gc --last`; it cannot prevent
the next pass from replacing the record. Engines predating this read surface have no GET operation. New POST
hold/truncation fields, `deleted_lanes`, `released_copies` and `kept_copies` require `retention_report`, requested by a lockstep CLI;
GET omits `last_completed_at` and `failed_or_held_streak` unless its query includes
`retention_report=true`, which `gc --last` sends only when CLI and daemon versions match.
Older receipts parse with zero/empty defaults. It deletes ONLY terminal, unreferenced, non-actionable trees past
the configured age (`retention.*` in the global config: runs 30d, reviews
14d, newest N for active registrations and archived registrations whose roots exist,
and the built-in no-project scope): an orphaned namespace has no keep-last owner,
when it has no live registration. Active registrations keep recent history even when their roots are unavailable. Archived registrations whose roots are gone (ENOENT or ENOTDIR) are orphan namespaces for keep-last; their references still protect runs. Other root-availability errors preserve keep-last with a named receipt line and do not stop the pass. Thread-derived root names
do not establish that ownership. All other protections remain: live/blocked records, runs
referenced by any non-purged thread's lineage or retained command dependencies
(queued claims included: continuation predecessors and their full ancestor chains,
Exact Retry sources and frozen plans, plus durable continuation source lists after
command-history pruning), undelivered/applyable
patches or copied-file results, and trees with no terminal evidence are protected
fail-closed. Lane sweeping visits inventoried runtime namespaces, including unregistered roots whose last thread was purged. Healthy registrations and unregistered namespaces use one globally unique thread-ID owner set from the shared inventory; archived and quarantined registrations keep their lanes, and quarantined IDs are read without decoding their bodies. This also protects a late ephemeral thread when the namespace inventory has no root name or a live thread’s root spelling later vanishes. The pass synchronously rereads changed owners immediately before each namespace’s sweep, so unrelated writes do not starve cleanup or multiply global-thread parsing by root count. An invalid shared proof defers lane sweeping with one receipt line, including recovery or unreadable changes during the loop. Project registration changes skip the affected roots and schedule a fresh pass. A per-root ownership failure names only the skipped root. Removed lane directories are counted in `deleted_lanes`; this sweep still skips previews, does not add their bytes to `freed_bytes`, and is outside the run/review deletion cap.

The producer records `meta.capturedNoGitChange: true` only when a complete Git
capture proves that the base and candidate trees are equal. Refused, missing or
directory captures remain unknown, and a false or absent fact (including legacy
rows) keeps a patch actionable; copied-file results remain actionable as well.
Failed-check and blocked-review holds take precedence over the no-change fact.
The caller-owned `action=taken` decision with `reason=captured_result` clears only
the actionable hold for a terminal patch that the caller already captured. Legacy
`kind: patch` rows with `result_kind: none` or `answer` remain eligible for this
explicit decision; `result_kind: files` and non-patch work-product kinds are refused.
It uses the existing `runs_max_age_days` and `keep_last_runs_per_project` window,
with no second retention window, while the engine's copy remains until ordinary
retention removes it.

Residual: needs-decision patch runs (blocked review or failed checks) end only
through the apply or accept workflow. `taken` refuses them with
`run_taken_needs_decision`; it cannot clear those holds. A continuable run is
refused with `run_taken_continuable` and names `continueFrom` as its remedy.
Discarding a retained envelope does not remove the terminal resumable record,
so it does not make that run eligible for `taken`.
For a non-ephemeral run whose registration is retired, `taken` returns 404
`project_not_registered`, so send `taken` before retiring that registration.

A `quarantined` generation and project generations owned by its replaced global registry are retired journal evidence: its rows do not own references or keep unsettled commands active, and completed quarantine does not stop retention. Terminal metadata may still date its old payloads. Archived projects in the current registry remain reference owners. Pending or unknown recovery states hold all run namespaces, with one named partition/status hold per pending generation in `errors[]`: scope roots do not bound cross-project dependencies. Partial file delivery retains that protection; explicit discard
ends pending delivery but does not delete artifacts immediately or bypass other
retention protections. Live `delivery.run.message` steering targets active runs and holds
nothing in retention. Other unsettled delivery commands (`apply`, `revert`, `decision`)
hold their resolved project runtime namespace (plus `oneShotRuntimeDir` when running in
the `global` partition for explicitly ephemeral runs) with a `cleanup_suppressed` hold
while unrelated namespaces proceed; only a scope-less unsettled delivery in a
non-project partition holds all namespaces fail-closed. A
retired run leaves a tombstone projection behind. Tombstone-aware artifact and
admission surfaces answer with typed 410 `run_expired_by_retention`; the HTTP Apply
route's patch prerequisite is the existing exception described below. The
last protection check and exclusive publication of the small prepared tombstone
do not yield. Continuation admission refuses an expired predecessor. If older links expired, it uses the runtime carrier’s evidence reader to find an intact capsule, resumable or output source; ordinary unexpired admission does not scan evidence bodies. Earlier expired ancestors are excluded from file reads and disclosed in the successor notice. Exact Retry of expired evidence directs the caller to Run Again. Exact Retry, frozen-plan and delivery admission
use the same expiration fence. Existing idempotent delivery receipts still replay
at the command layer. The HTTP Apply route rereads the patch before command replay:
repeating the same Apply key after retention removed that patch returns 404, while
the durable command receipt remains reusable. This route behavior predates retention
changes; receipt replay does not promise that an expired artifact is still available.
An expired directory cannot become evidence again. Durable `context/continuation.json` lists are published through a private temporary file, file flush, atomic rename and directory flush. Unreadable reference errors name the file or SQL row and partition. A bad run-local work-product or custody file keeps that run; unreadable SQL or continuity owners hold the pass because their references can cross namespaces. Pending recovery holds run retirement install-wide until recovery completes.
An archived registration with no partition owns no generation and does not hold
its root. A dangling non-null partition id or an active registration with no
partition still holds its root and vetoes native pruning, disclosed as
`missing_partition` or `unbound_active_registration` with root/home counts separate
from run survivor counts.

Private revert/exact-patch anchors are run-owned. After run retirement,
`hasDueRunAnchors` first checks whether any anchor object predates
`runs_max_age_days`; only when due anchor objects exist does the pass scan
`meta.revert_anchor_id`, `meta.exact_patch_object` and delivery-state
`revertAnchorId` across surviving runs in `survivingAnchorIds`. Unreadable
metadata, a blocked inventory or a protected/unreadable namespace preserves every
anchor for that pass. A namespace whose registration changed during the pass, or
whose delivery is unsettled, keeps only its own anchors: its runs still join the
name scan, and every other namespace unlinks its unnamed due anchors. A namespace
created after the listing can name only anchors published, and so touched, during
the pass. `pruneProjectObjectStore` sweeps projects that just retired runs
and up to 50 cold `git-store` repositories per pass, round-robin. Dry runs
leave the cursor in place. Retention requires `git rev-parse --show-object-format`
to succeed and print `sha1` or `sha256`. Otherwise, including on Git versions
that echo the option, it reports an error and skips the store even in a dry run.
An unnamed anchor is unlinked only beyond `runs_max_age_days`, using a fresh mtime
check immediately before synchronous unlink. Every anchor publication, create or
reuse, touches its mtime, and a reuse claims the anchor this way before its Git
I/O; a pair file removed while its custody was pending is published again in the
synchronous continuation after custody succeeds; unlinking a sibling does not renew its age. Patch-cache
names are then pruned at their last link; bytes count only when the inode loses
its last link. Empty engine containers are removed bottom-up with `rmdir`: the
namespace, `runs/` and its `.retiring/` container, `patches/`, `anchors/objects/`,
`anchors/`, `workspaces/` and its task containers, `lanes/` and its thread containers,
and `threads/`. Retirement claim contents remain opaque.
This shallow container map never descends into run content, workspace envelopes,
thread worktrees, lane/harness homes, unknown trees, Git repositories or links.
Tombstones remain. A container must predate the pass start by more than two seconds
(to allow filesystem timestamp granularity); its age and identity are checked
from the snapshot. Only an empty listing permits a removal attempt; `rmdir` supplies
the final emptiness proof if a new entry races with that listing. Removing empty
children does not renew a surviving container's age. Per-directory failures are
counted while siblings continue, and cleanup yields between namespaces. The frozen
`journal-legacy`, `journal-archived` and `resource-store/idempotency` stores remain
untouched (INV-143).

Readers see that expiration while recursive deletion of the previously
inventoried contents runs asynchronously; no directory rename blocks admission.
A durable intent in the parent's private `.retiring` directory binds the source
identity and child names, letting the next pass finish interrupted cleanup within
the same deletion cap. Diff reviews use a private expiration marker and the same
owner. Preparations without a published marker leave the source untouched. A failed physical cleanup is disclosed
and retried, and completed deletions remain in the receipt even if bookkeeping
cleanup fails. The
receipt also carries an advisory `data_root_unrecognized` listing — names of
top-level data-root entries the engine does not own and never touches
(absent, with an `errors[]` entry, when that scan fails). The same pass purges
EXPIRED TRASH: a trashed thread whose `purge_after` has passed goes through the
one thread purge owner (the service behind `POST /v2/threads/:id/purge`) before
run candidates are judged, so the runs only it referenced become ordinary
unreferenced candidates. A thread with a queued or running turn is kept for a
later pass and disclosed in `errors[]`, as is a failed purge; a dry run purges
nothing and previews those threads' runs as unreferenced. Before that, the
pass FINISHES PURGES whose directory cleanup failed after the store commit:
every purged thread whose isolated worktree or lane home is still on disk goes
through the same owner again (it commits no new purge and deletes what is
left); a cleanup that fails again is disclosed in `errors[]` and retried by the
next pass, and a dry run only lists them. The receipt's `purged_threads` names
the purged (or would-be-purged) expired trash and `purge_leftovers` the
finished (or would-be-finished) purges; like `data_root_unrecognized` both are
opt-in (`trash_purge_report`, sent only by a lockstep CLI), the startup pass
requests them for its log line, and `claudexor gc` prints them.
NATIVE HOME RETENTION uses each adapter's `nativeHomeLifetime` contract. The
same pass applies the run-age window (30 days by default) to Codex rollout files,
Claude sessions and Antigravity conversations under the engine's owned default home
(Antigravity has none) and every registered config-dir profile, including
disabled profiles. A full reference inventory precedes deletion: all non-purged
SQL thread sessions across retained generations protect their native session IDs
across all homes of that harness, and so do the typed session capsules and resumable
record of every run that is unfinished, ended inside the window, or is named by a chat, a
waiting question or unfinished work (`openRunIds`), with those of the runs it went on
from. A chat also keeps all that is linked to its runs by continuation or delegation, in
both directions, because its export follows the same links. A run past the window that is
continued while the pass is under way may still lose its conversation and then starts from
its record, and so does work that waits longer for its limit than the window lasts. A finished run past the window that nothing like that names is a record: its answer,
result and journal stay as long as the run does, its conversation does not, and who
continues it gets a new session told from that record. Where the adapter has no
`continuity` (Antigravity) it could not tell that a conversation is gone, so there every
retained run keeps its own. Archived threads and pinned
account continuations retain that protection. Missing artifacts have no reference;
malformed or unreadable references, linked artifact directories, unavailable
project bindings, pending recovery, a command in an unrecognized state, or active/unconfirmed setup work prevent
native pruning. Running work whose run directory is not bound yet holds nothing:
its predecessors are referenced without a run directory, so their
capsules and resumables are read, and a session younger than the age window is kept. SQL rows and filesystem inventory yield to admission. Active and
queued product work protects its named sessions and continuation sources, without
holding unrelated cold sessions. The pass rereads changed SQL owners and each active
or newly changed command's output files before unlink; this includes a capsule
published without another SQL update, or work that starts and finishes during the
scan. Durable continuation addresses include sources outside the hashed run layout.
Native references accumulate in a live set. The adapter normalizes IDs initially
and whenever the set grows. The pass reuses terminal ancestry and rereads active
output files. A late reference protects the inventoried group. References span
all homes of the harness. If no recognized filename in this home's inventory
identifies a new reference, the pass is truncated. An imported file may already
have supplied its header under another name. The next pass takes the ID as an
initial reference. Each unlink synchronously rechecks setup, references and file
identity. An unreadable owner keeps the remaining files and the receipt includes
completed deletions. A run inside the window can retain its session even after it no longer
needs resume. Capsules, resumables and thread rows name the latest try of an attempt:
the session of an earlier try or of a reviewer, which only a run journal names, goes
after the window for every vendor, and a later export of its thread names the gap.

Codex can unlink only one-ID `sessions/YYYY/MM/DD/rollout-…-<uuid>.jsonl`
files and their `.zst` forms. For group age and the pre-unlink file check,
a dated rollout with another UUID in its prefix still belongs to the group
of its final hyphen-delimited UUID. Native `<thread>_<rollout>` pairs and
imported names outside that pattern supply no age evidence for either ID.
With candidates and budget, GC reads bounded headers from rollout-prefixed
files in the dated session layout and from UUID-bearing `.jsonl` or `.jsonl.zst`
files three directories below `sessions`, as found by continuity. In
`archived_sessions` it checks both name forms at the root and up to three
plain directories below it, including imported paths used by export. Codex 0.169.0's
first newline-terminated JSON record identifies the session and may name a base
by its filename ID in `session_meta.payload.history_base.thread_id`.
Named bases survive the pass even if their forks retire. The receipt counts each
old candidate file once when a readable header first names its group as a base,
regardless of where unreadable headers occur in the scan. Directly referenced and recent files keep
their original counts.
A sole unreadable file may retire alone if it meets the usual age and ownership
rules and no readable header names it as a base. Its retirement marks the pass
truncated if another eligible file must wait. Unreadable headers hold the home
only when they defer eligible files. Persistent damage can keep cleanup on hold
for that home until the affected headers are repaired. File I/O and identity-check failures still
appear as errors. A linked rollout path vetoes pruning.
These deferrals appear in `native_home_veto` with their reason. A changed file
or directory marks the pass truncated.
Before each unlink the adapter checks inventoried directory metadata and every
surviving part in the candidate's age group. Native appends preserve a completed
header. In-place header rewrites, changes with indistinguishable directory metadata, and forks
published between their directory check and unlink can escape detection. The
same race applies while recording the parent directory's metadata after unlink.
Each pass removes at most 500 native files and promptly continues when capped.
Credentials, configuration, SQLite state and logs, archived sessions, unknown
filenames/layouts and symlinks remain untouched. One SQLite file is not a store of its
own: `thread_history_1.sqlite` is Codex's index of its conversations for paging, computed
from the rollout files, and Codex never removes a conversation from it, not even one whose
files are gone. Once every home is pruned, the pass (`tidy`) removes from it the rows of every
conversation that has no file left in `sessions` or `archived_sessions`: one transaction to
a conversation with the four deletes of Codex's own `thread/delete`, then the freed pages,
2 MiB at a time. SQLite's locks carry this beside a running Codex, and what is alive keeps
its rows. A conversation is removed whole or not at all: one whose file comes back from
another account is indexed anew by Codex, without a hole. The work runs on a thread of its
own that rests after each conversation as long as it worked, at most ten minutes for a home in
one pass, and ends early while a reader still needs the write-ahead log; an index left unfinished marks the pass
truncated and the next one goes on. A stop does not
wait for that thread. `freed_bytes` takes what the files are shorter afterwards, never less
than nothing; a preview does not estimate it. An index below 1 MiB, one of another schema
(another name) and one the pass cannot read stay, the last with an error. Codex's other SQLite files are **not pruned: no proven
independent row/file lifetime contract**.

Antigravity conversations in a named profile HOME follow the same window and the same
reference inventory, through the vendor's own `agy conversations clean --yes <id…>` (CLI
1.5.19 or newer; an older one keeps the home and says so). A conversation is as young as
the last write to its database, its log or anything in its `brain/<id>` folder. Up to 50
ids go in one call; each is looked at just before it, and a fresh reference proof follows
with no await before the call. The vendor passes over a conversation that a process has
open; one that is written and closed again during the call itself is not seen. It removes
the database with its index entry, and those of the conversation's sub-agents, and leaves
`brain/<id>`; the engine removes that folder only after a call that finished and only where
the database is gone. After a call that failed or was stopped those folders are left and
the receipt names them; no pass collects them later. Without a named profile the CLI runs
in the person's own HOME, which the engine never prunes.

Claude sessions in the owned default home and every config-dir profile follow the same
window and inventory. A session is `projects/<folder>/<id>.jsonl` with the `<id>/` folder
beside it, in every working folder's directory that holds the id, and is as young as the
last write to any of them. After a fresh reference proof every file of it is looked at once
more and its transcripts are unlinked in one synchronous step; the folders follow. A session
with an unsettled or unreadable record of a move between accounts stays. Memory, plugins,
settings and names of any other form stay. The CLI's own daily sweep (30 days unless the
account's own settings say otherwise) runs beside it; it takes the small files kept by
session id elsewhere, and because it sees idle time only it can also remove a session that a
thread still names. The engine never passes it a shorter period.

In both, a link or anything but a plain directory on the way from the home to the store holds
that home: it could lead to the person's own conversations. What cannot be read stays and is
an error of the receipt, which counts every removal as it happens. Cursor and OpenCode are
**not pruned: their native session/index
relationships have no proven independent pruning contract**. ACP is
**not pruned: the protocol supplies no vendor-independent native storage contract**.
The adapter is the owner of those declarations; the engine never guesses a format.

The opt-in `native_home_report` request returns `native_homes` with per-home
retirement counts, deleted paths, errors, and a reason for retained/unsupported
formats. Cleanup runs for older clients too; only the disclosure is negotiated.
The lockstep CLI prints those reasons. Dry-run performs the same proof and previews
the bytes without unlinking; it accounts for runs/threads that this pass would
retire. This does not delete conversation records or promise full account-home
reclamation: unsupported vendor databases and still-referenced sessions remain.

STOPPED ISOLATED WORK IS KEPT for `continueFrom` (A9): a daemon-owned,
single-candidate, mutating Agent run records `live` custody of its isolated
envelope (`continuation-custody.json` in the envelope base, written before
any harness runs). Retention settles with the final run outcome, after review
and budget reconciliation: any non-success terminal, or a `succeeded` run
with a `needs_input` / `incomplete` report, keeps the envelope when there is
something to continue (a diff, a session capsule, or a tree that differs from
its base), the envelope — tree and scoped home — is kept (custody
`retained`, the run-dir pointer `final/retained-envelope.json`, a
`workspace.retained` event; disk use is measured once and projected as
`retainedEnvelope`) instead of disposed. Terminal deferral is released even
when settlement or its terminal artifact update throws; such a failure is first
disclosed once as `workspace.settlement_failed` (attempt, envelope, root, stage
`custody` / `dispose` / `retain` / `resumable`, redacted cause), a warning on
the run timeline and a CLI follow line, while the run outcome stands, nothing is
retried and the tree may remain. A diagnostic that cannot be written changes
nothing, and a journal failure after the envelope was kept is the run's own, never a
failed settlement. Settlement starts once the run directory's lines have settled; a
line lost before it leaves custody to the failure net.
A disposal that acts first discloses a best-effort `harness.event` status line
— the engine's own marker, `source: claudexor` and
`phase: workspace.release_started`, the slot named only by
`released_attempt_id` with its `envelope_id` — emitted from inside the release
after the kept/no-op choice, so a kept envelope's no-op disposal announces
nothing. The settle's moment decides what a Stop can still do. A non-custodial
settle (`kept.settle`) publishes the marker while the run still owns
arbitration and `output.ready`, where a Stop still cancels the run; the
synthesis and convergence `finally` blocks publish it the same way for their
own envelope slots, where `released_attempt_id` names the slot (`synth` or
`converge`), never an adapter attempt history row; the
custodial settle (`settleCandidateEnvelope`) publishes it after the verdict is
frozen, right before `commitDeferredTerminal`, where a cancel may still be
accepted but no longer changes the run's recorded outcome — the marker is a
dated fact about the cleanup's start, never a promise of what a Stop would
do. MCP `claudexor_run_wait` and CLI `follow` deliver it to a waiting client
like any other journal event, as recorded and without guaranteed delay; run
detail (MCP `claudexor_run_result`) carries no timeline, so it does not
appear there.
When keeping a home, Claudexor removes its seeded Codex API-key `auth.json`
and Claude Keychain bridge link. The adapters recreate them at next launch.
Adoption transfers custody in place. A predecessor pointer that could not
be removed becomes stale as soon as the holder changes. Apply or `discard`
releases the copy. Retention preserves its holder's run tree. After
`runs_max_age_days`, retention also releases a copy proven to hold nothing
beyond its checkout: no Git object of its own, loose or packed after the clone, and a
tree unchanged against its base by the check that decided to keep it. Where the
project's Git objects it borrows are gone, with the folder or without it, Git cannot
make that comparison, and a tree still at its base commit, with no changed and no new
file, is enough; a staged rename, copy or deletion does not show there, and it holds no
content of its own. Git never compares a file marked assume-unchanged or
skip-worktree, so a copy that still has one is undecided and stays. The `CLAUDE.md` bridge the engine wrote (INV-113) is no work here while
it has the engine's bytes; at the end of a run it still counts as a change, which also keeps
a copy whose work is only in a stash. The scoped home goes with the tree unexamined, a vendor
session kept in it included. A copy that holds work, one Git cannot judge in either way,
one kept for inspection, and one whose run is live or named by a retained command or
thread stay. The receipt lists each release in `released_copies` and counts the others
past the window that nothing names in `kept_copies`, by reason; a copy with work may
wait for long, so these counts are informational, not holds. The release comes after the
runs are judged, so the run of a released copy follows the ordinary window from the next
pass on, and a preview names what the pass itself does. A stop ends the removal, and the
sweep of the next start finishes it. Once the kept tree is released, a later accepted
continuation starts from the project base. Command pruning also exempts retained holders
and successor commands while their predecessor record remains in the kept set,
preserving the continuation handle and its single-successor claim across retained-event
pruning. A run whose copy went by age alone is exempt for as long as its directory is
there: its `final/retained-envelope.json` stays and then names nothing. After a predecessor is pruned, its successor becomes eligible on a later pass.
The crash sweep never treats a kept envelope as an orphan (its auth is
stripped again, and a missing holder pointer is rebuilt from authoritative
custody); an envelope whose holder died mid-attempt with a changed tree or a
valid session capsule is kept with cause `host_restart`. Delegate belt children
start from the project base even if their predecessor holds a retained envelope;
they do not adopt or retain it. In-place runs and race/synthesis/review envelopes
keep their ordinary lifecycle.
While running it snapshots its live harness child process groups to
`daemon/pids.json` (checked every two seconds, written asynchronously and only
when the set of children changed; shutdown waits for that write before its final
synchronous snapshot); the NEXT startup reaps recorded orphans that survived a
crash (pid liveness + command-name recycling guard) and sweeps workspace
debris in Claudexor's own runtime namespaces. The reap is not a stop proof: it sends
SIGTERM to each recorded group, deletes the record, and only schedules SIGKILL
three seconds later without awaiting the group's exit, and a child spawned after
the last two-second snapshot is not recorded at all. A run the restart
terminalized as `interrupted` (`resumable.cause: host_restart`, with its
`workspace` root) therefore has unknown process custody; a caller that owns
that workspace keeps it and reconciles quiescence itself before refreshing it
or working there outside Claudexor, which looks again only before it starts
another agent there (below). An in-run cancel reaps its own process tree and
discloses any unconfirmed death as `termination_unconfirmed` on the harness's completion
event: `{survivors, unresolved}` (groups proven alive; `{pgid, reason}` it could
not read); a stopped preparation uses the same shape plus its own `reason`. That reap
(`process-tree.ts`) reads identities and `ps` synchronously. When those reads use up
its deadline, it lets Node poll for child exits before probing again. Starting at that
first probe it allows half a second by the clock for rechecks, at most ten, with no
new identity reads or signals. When it could capture no group at all, it waits for the root's group without
signalling it or looking the pid up again, and names it `group_not_captured` if it stays.
<a id="run-process-scope"></a>

Independently of that cancel ladder, every run owns a process SCOPE
(INV-144): `run()` mints a `CLAUDEXOR_RUN_SCOPE_<id>=1` marker and records it in
`daemon/run-scopes.json` before the first launch; every harness spec env of the
run carries it, as do its preparation Git children and every deterministic gate
the run launches — candidate
gates, its final verification and adoption (`gateSpecsFromContract` binds it;
nothing is ended per command); a `clean` env also forwards an enclosing host's
grammar-shaped markers; the same pids tick takes one asynchronous process-table snapshot and
records each live harness root's descendants (pid, group, birth) into the run's
entry, after the root's own group (pgid and the leader's measured identity)
was recorded synchronously the moment it was registered — its `lstart` birth
is added once a table read confirms the same leader before and after the
read, and the scope floor is `opened_at` until a birth is known. Every announced run holds its terminal event (the
deferred-terminal mechanism) until the whole-run barrier has ended the scope's
members by measured identity — environment-marker members (`ps -E` on macOS,
read only for processes no older than the scope after a cheap `pid,etime`
listing — elapsed time rather than a start timestamp, so both sides come from
the same clock at the same moment and zones or DST cannot hide a member; a
minute of slack absorbs small backward wall-clock steps, and a larger one
during the run can hide a marker-only member (recorded groups and captured
descendants do not use the filter); a failed listing falls back to the full
read, and `ps -p` exiting 1, here and in every read of one process, counts as
"every selected pid vanished" only with nothing on stderr —
`/proc/<pid>/environ` on Linux), members of recorded process groups under the
pgid-reuse rule, recorded descendants and the recorded leaders themselves, TERM then
a bounded KILL, each signal after a fresh birth read (a member is the same process by
its kernel birth even after it moved to another process group, and a Linux process has
ended once one read of its `/proc/<pid>/stat` shows a zombie with no other thread, since
state `Z` alone tells only of the main thread; signalling a whole group still requires its
recorded leader in that group) — and attempted to write `final/process_scope.yaml` (what was
ended, what survived, what was unreadable, which recorded groups were skipped
as reused (another birth at the group id proves the recorded group gone; any other
skip lists its possibly owned live members as unreadable, unsignalled, so the scope
stays unresolved), `completeness`, and `incomplete` when the single settlement
deadline expired first — one absolute budget that starts when the daemon's
custodian enters settlement for the run, also bounds the run's own pending
seed refinement and never waits for another run's seeds; scanning and
signalling stop at that moment — no read starts after it, never a late signal); only then is the terminal published — also on the path where a
delegated child drain failed (the record step is the barrier's `finally`) — so a
host that sees the terminal in the SQL command state or on the SSE stream already
finds the settlement done and, when the write succeeded, the record on disk. The
write is best-effort evidence, not a gate: a write failure, or an outcome that
fails its schema, is swallowed, the verdict is published unchanged, and that run
has no record. Recording is attempted once, without a second write or retry.
While the daemon that opened a FINISHED run's scope stays live, an `unresolved`
entry gets later attempts (`run-scope-late-settlement.ts`), one at a time, each a
fresh reap under the same identity, group and birth rules with its own absolute
budget, spaced by that budget times the attempt number, started from the pids tick
without delaying capture; their number is not capped. A later attempt never extends,
resumes or signals for the
expired terminal attempt and never touches an open run, another or an unreadable
owner's entry, or a host without a census; it retires the entry only when settled.
A daemon that could not measure its own identity (on a loaded Mac the helper can outlast
its budget) asks again at the next open or tick, and then owns the entries it opened
meanwhile, so they get their later attempts too; the file says so from its next write on.
Each attempt is recorded beside the unchanged terminal record as
`final/process_scope_later.yaml` (the latest attempt, JSON text) and projected as
`summary.processScopeLater`; a settled one returns a next message held only for that
unknown custody ([next messages](INTEGRATIONS.md#observing-and-directing-an-existing-run)).
A report whose record or return failed is owed: each later tick of the same daemon
repeats it to the listener that failed, before any new attempt. A settled report
retired its entry, so it is never reaped again; an unsettled one is replaced by a
newer attempt of its scope, so a failing listener never stops the reaping. The debt
is not durable, so after a restart that draft stays held. The daemon and the runtime
factory bind these reports in one place, `createSqlDaemonExecutors`: each store
generation's executors bind them and their close ends that before the store closes
or the daemon stops. While none is bound no attempt starts, so an entry is never
retired with nobody told; it stays `unresolved` for the next binding or start. A
reap already running when the last binding closes finishes and leaves its entry the
same way, and a binding is told before an entry is recorded.
`GET /v2/runs/:id` projects the record compactly as `summary.processScope`,
which an engine that has the field always sends: the compact object for a
terminal run whose record is readable and valid, otherwise an explicit `null`
that means unknown, never clean — the run is not terminal yet (even when the
artifact already exists), the record is absent (a run that predates it, or whose
write failed), or it is unreadable or invalid. The run list leaves it a constant
`null`; read the detail. Engines that predate the field omit the key, which is
equally unknown; the generated JSON Schema lists the property as optional (it
declares a default of `null`), although this engine always sends it. The reap
never changes the verdict.

Before admission the next daemon checks indexed scopes whose owner is no longer
provably live (`run-scope-start.ts`). One shared census and table snapshot serve the
initial check, with up to eight individual reads at once and no signals. Each
entry with a possible live member then gets its own settlement deadline,
one at a time. If the look fails or takes over 30 s without finding anyone, the entry
stays unresolved for the next folder check or restart.

Snapshots and individual reads share evidence (`process-scope-evidence.ts`). A new
leader withdraws the group from the index and its copy for the deadline warden.
The warden carries observations between passes. A known leader can exit and leave
its group. An unidentified leader leaves the group in doubt even after disappearing,
until a later match. A pid outside an empty group needs its own evidence.

The kernel birth recorded for a root or paired with a captured leader decides
even across clock shifts and same-second pid reuse. A matching pid and `lstart`
count for waiters pending comparison. Signalling on that record requires a kernel
match. An earlier individual's token or exit cannot disprove a separately recorded
generation. On Linux a rescan checks whether an ended pid still listed by `ps`
has a running process before signalling again.

If a later census misses a marker sighting, a targeted read checks that pid.
An unreadable answer leaves the entry unresolved. Membership needs confirmation
or independent evidence. Startup and folder checks save each newly proven pid
and birth, then verify identity before signalling. The process can then drop its
marker and leave its group. Its record survives a crash and covers only that process.
Losing the sole group proof before the first signal cancels delivery and queues
removal of the new record, even during a write. A crash before the correction
lands can leave the previous revision. Failed or late writes leave the process
unsignalled and unresolved. Retired entries take no new records. Recorded processes
need no write. Writing takes nothing from the grace before KILL.
Where `ps` is missing or tells no births, marker members can still be signalled by
kernel identity, but the table cannot establish settlement. If a process disappears
between discovery and its first signal, a bounded rescan looks for its children.
Losing another process at the last look leaves the entry unresolved.
The orphan fallback over `daemon/pids.json` (above) is a separate, earlier step of the same
start: it has by then sent SIGTERM to the recorded groups whose leader is still the recorded
process, and it puts nothing on these entries first.
The daemon's own runs are settled without this record, at their terminal and in later attempts:
what is found is signalled at once, also while the index cannot be written. A process that then
drops the marker and leaves the group is known to a later attempt only if the entry already had
it by pid and birth.
**Windows run Jobs.** In a Windows daemon scope `spawnRunOwned` uses the shipped
Windows x64 helper in `--run-job` mode, not a pseudoconsole. A separate helper per
launch pins the daemon by process handle before asking it for permission over fd 3.
It holds an anonymous, non-inheritable kill-on-close Job with neither breakaway flag.
The target is created suspended with the Job in `PROC_THREAD_ATTRIBUTE_JOB_LIST`
and only the three standard handles on the inheritance list. Once the child is
created (having inherited the requested working directory), the helper moves its
own working directory to System32 before reporting `started`. The helper can
then wait for descendants without keeping a temporary workspace or verification
tree open itself. If the move fails, the helper stops the suspended child through
the Job, observes termination and reports a supervision fault. The
async launch notification gives its actual PID before execution. The caller's
streams connect directly to the target. Failure to establish this boundary
refuses that launch; there is no uncontained fallback. A missing, invalid, or
unlaunchable helper raises a typed `WindowsJobHelperError` so callers such as
Git capability probing report a helper failure (`git_failed`) rather than a
missing target binary (`git_missing`). Setup, explicit shared launches and
embedders without the daemon's index are unchanged. The launch command includes
the helper and ticket paths, so the Windows command-line limit can be reached
earlier.

A target exit and pipe drain can finish one command while its descendants remain
in the run. Cancellation stops that launch's Job. At the run barrier the daemon
closes scope admission, requests termination of remaining Jobs and awaits their
zero active-process counts within the same settlement budget, keeping the scope's
active registration until settlement completes. The helper also terminates on
daemon loss or control disconnect. Losing the host above a surviving daemon is
not such a disconnect. A service that starts work outside this process lineage is
not covered. A zero count proves neither that the intended files were finished nor
that a capture made inside the run was quiescent. In particular a delayed second
write can be prevented, leaving only the first. The helper reports descendants
it stopped after root exit during a run or its successful thread preparation.
Pruning is confirmed only by that helper's own `empty` frame, even if another
Job in the scope loses supervision. After `empty`, the helper keeps its
control pipe open until the daemon closes it (bounded, with no live target),
so a racing Stop cannot discard the final proof.
`final/process_scope.yaml` records that work may be partial, alongside any
unconfirmed run Job in `completeness_reason`. Right before
deferred terminal commit the run emits one best-effort engine-owned
`harness.event` warning (`type: status`, `source: claudexor`,
`phase: process_scope.descendants_stopped`, with null `harnessId`/`attemptId`).
`claudexor inspect <id>` (text mode) reads `final/process_scope.yaml` directly
regardless of timeline length; `GET /v2/runs/:id` `timeline` (bounded to the
last 500 eligible rows, where end-of-run emission places the notice at the
tail), live SSE streams, `--json-stream`, CLI text runs, `follow` and compact
terminal summaries surface the event. `claudexor inspect --json`, CLI `--json`
terminal output, MCP (`claudexor_run_status`, `claudexor_run_result`,
`claudexor_inspect`) and ACP do not project this warning because the strict
`ControlProcessScope` wire schema stays unchanged and those surfaces do not
render `harness.event` status rows. Settlement does not
change the command verdict or make deferred messages eligible on Windows. A
command in the CLI stream can report `windows_job_pending` beside its actual exit:
that exit alone is not sufficient to release a Claude session writer, and pending
post-exit confirmations are retired on settlement or timeout so they never fire
after terminal commit. Supervision loss after launch is not a failed spawn or
evidence of direct exit. After the barrier, Git checks of an unfinished copy and
its disposal each use a fresh bounded Job scope (`withinTerminalJobs`) that
records its known folder placement before launch and retires on clean settlement.
Late callbacks inside a settled run scope are refused without falling back outside
Job protection. Windows waits for the index write covering each execution root
and copy before launching there, including concurrent starts and retries.
Direct admission probes get their own short scope. A thread's Git preflight,
checkout and final HEAD read share one scope even on a reused tree.
Failed checkout cleanup (turn, explicit release or purge retry) and startup
comparison of a crashed copy each get a short placed Job. Both comparison and
adoption of a legacy linked copy check and record its tree, project root and
common Git directory, read from its registration without invoking Git. Restoring
a retained or capsule-backed pointer needs no Git; Continue checks live tickets
before reuse, including tickets left since startup. If the repository or a settled
comparison cannot be established, the copy stays and its unrecovered holder
cannot Continue. Startup keeps legacy linked orphans for manual cleanup: `git
worktree remove` would delete the tree before the Job's end could be confirmed.
Verify the old processes have stopped before manual inspection or removal.
The cleanup marker invalidates the previous release basis before Git; clearing
a ticket cannot restore it. Completion-only release needs no Git.
Both isolated-thread auto-init (`beforeProjectMutation`, pre-binding 409
`workspace_still_in_use`) and fresh-envelope auto-init (`beforeAutoInit`,
post-binding `workspace_unavailable` forwarding typed `requiredActions`) recheck
uninitialized roots before `git init` (healthy Git repos and POSIX are unchanged).

Before permission to create the target the helper exclusively creates a unique
`daemon/windows-jobs/<marker>.<nonce>[.<boot>.<checksum>].pending`. The name
carries any boot evidence at creation, with no second write. The helper retires it only on
non-launch or after measuring zero; a pause or folder rename never clears a ticket.
Unknown termination leaves the scope incomplete; a lost helper can trigger kernel
cleanup without clearing the ticket. Both folder reuse and startup Continue
custody recovery share one folder-comparison rule: tickets outside live scopes are
checked against recorded folders using native realpath resolution, directory
device/inode identity and conservative Windows case/short-name handling. Startup
sweeps refresh the ticket snapshot after a failed comparison Job and otherwise
bound unplaced-ticket refreshes to once per snapshot. A newly pending ticket stops
orphan deletion even if removals were already queued. Live reuse refreshes on each
check. A provably different target, including a not-yet-created
isolated thread worktree (`ENOENT`) when the pending ticket's existing directory
is elsewhere or another project's copy, is allowed. A matching alias (symlink,
junction, case), dangling link, unresolved parent traversal, missing placement,
disappeared/renamed user folder (even one whose suffix mimics a runtime path
outside this daemon's canonical config directory) or unreadable comparison refuses
reuse (`workspace_still_in_use`) until cleanup; only absent engine-owned runtime
trees strictly under this daemon's resolved config directory can be distinguished
from another path. An unconfirmed Job holds preparation handoff and release. While
earlier tickets remain, global deletion protection stays on: startup workspace
sweep releases or deletes no orphans, skips read-only tmp-home deletion, and
thread purge defers even unrelated cleanup because not all envelopes or lanes
retain their scope marker. At such a startup, the sweep still recovers
continuation pointers for dead owners in folders provably disjoint from all
pending tickets. In such a folder an unconfirmed (possibly recycled) owner
PID protects the files but permits Continue if canonical retained custody
and its existing pointer agree. Confirmed live owners, pending preparation,
linked roots and uncertain locations still hold. Windows keeps unrecovered
holders in memory until a successful startup sweep, even after a ticket
disappears. An unreadable inventory or custody record holds all chains.

Adoption reads each predecessor pointer and its addressed custody strictly,
newest first. A missing or stale address permits looking further. An I/O or
parse failure refuses the start before binding. Projections remain best effort.
Settlement also reads custody strictly. If Git cannot compare an existing
tree with its base, the copy stays and Windows holds Continue until recovery
(`holdUnrecoveredRun`). A genuinely absent tree permits cleanup.

Under root authority, before purge replay and the sweep, the daemon measures
one Windows boot stamp for recovery and new launches. It archives a ticket in
`windows-jobs/previous-boot-*` only if its name and checksum validate, the
Windows and ticket directories have the same local volume and file identities
(as a combined digest), the kernel telemetry `BootId` advanced and the System
process creation time changed. The loader counts attempts; its counter alone
is not proof. Neither clock adjustments, elapsed time nor restarting this daemon
are release criteria. The native probe checks the process layout against its
own creation time. If Windows does not supply these observations, the daemon
logs the gap and can still use Jobs with unstamped tickets. Old, uncertain or
unmovable tickets remain barriers. Even a reboot may not suffice if the counter
was reused or the profile moved. Verify termination independently before manually
archiving a remaining ticket with the daemon stopped. Do not remove live tickets.
This assumes an intact private local directory, stable names and no cloned or
rolled-back running systems. Checksums detect damage, not hostile modification.
No deleted evidence, missing writes or processes predating this protocol are recovered.

Limits are disclosed, never failures: Windows has no environment census
(`tree_only`, entries without pending Jobs retire after disclosure); on macOS SIP
hides Apple platform-binary environments, so a system binary started in the
background by a shell that exited before any capture cannot be ruled out —
`completeness` is `not_provable` there even when settled, and `complete` only
on Linux when every census source succeeded and every same-uid process
environment was readable (another uid cannot inherit our environment through
ordinary spawn and is not counted; a setuid binary is a disclosed residual).
An unreadable environment with no evidence linking the process to this scope
limits completeness but does not prevent settlement. A host can release its copy
after all known members settle, disclosing `not_provable`. A failed or unsupported
census, surviving members and unknown receipts cannot establish release.
Later checks preserve the first `settled_at` as an upper birth bound for recorded
groups: if every live member was born after that settlement, the group is skipped
without signals. Its potentially owned members remain unproven, keeping the scope
unresolved under the same conservative rule as other unverified groups. An older
surviving member still admits its later children. Individual measured identities
and marker membership retain their authority. Repeated identical diagnostics stay
silent; changes, recovery and retirement are logged. Each later attempt still
publishes its counter, time and report under the mechanism above. A revision whose
serialized index equals the last successful publication needs no filesystem write.
A host cancel that arrives during the settlement barrier does not rewrite a
completed run as cancelled: the cancellation decision is frozen when the
strategy's terminal is held.

**Reusing a folder after a restart.** An entry the daemon start could not settle may still
have a live process in its run's folder, so Claudexor looks again before it gives that
folder to another agent (`reused-folder.ts`, `run-scope-recheck.ts`): the thread's own tree,
a caller-owned root, the live project of in-place and read-only work, or the kept envelope a
continuation adopts. A turn that needs its thread's tree gets the one its preparation
addresses: a writing turn of an isolated thread, and the turn that gives an in-place thread
a tree of its own because the project protects paths. A read-only turn gets the tree the
thread records. That can be another one, once the project's path leads to another folder,
and a tree can be ready before its thread records it, when a start was cut between the two.
So the preparation asks about its tree by the address it uses, before it releases, makes or
runs anything there. The project that an in-place thread leaves this way is looked through
when work starts in it again. For every other folder the runner asks, after its cheaper
refusals and before it prepares a workspace, adopts the envelope or launches anything.

Candidates are the entries no run of this daemon's life opened whose `folders` name that
folder. An entry names each folder as the disk does, or as its run was given it until the
disk has told. While no entry of an earlier life is on record, and for work that only gets
fresh copies or has no project, nothing is asked and nobody waits. With some on record,
those that name the folder by the start's own path are looked through at once. Meanwhile the
check asks the disk what this folder is really called, and then the folders of the entries
still unmatched. Each entry that turns out to be for this folder is looked through as well,
so a link on either side leads to it, and so does a second path of the same directory, as a
macOS firmlink gives it: one device with one inode number is one folder. A folder that no
longer exists goes by the real name of its parent. Only a `..` is never resolved that way:
where it leads is told by the link before it, and if that is gone, the name stays as it was
given. With no entry for this folder, no process is read. Whether an entry is for this
folder stays open while the disk does not tell where a name leads, or when two paths differ
and one of them has no inode number, is no directory, cannot be looked at or is gone: a
folder that is gone may have been moved to where the start is. Each start says so (below).
Two cases are told all the same. A start whose own folder is not made yet does not get one
that exists, and an engine copy that is gone was removed by the engine, so it counts as moved
only for a start in a folder that lies where such copies do.

At most two such questions, about names and about the files of runs (below), are open at a
time, for all starts together: each holds one of the few threads the daemon reads files
with. One that the disk does not answer keeps its place until it does, also after its start
has gone on. While only such questions are in the way, a check asks nothing and waits for
nothing, so a volume that is away holds up one start. The later ones say what they could not
find out. An entry that names the folder by the start's own path needs no answer.

An entry of an engine that recorded no folder is placed by the records of its own run,
whatever the start that checks it is about. The folder its request asked for is used at once,
with access the request left out taken for writing. The run's own files are read after that, off
the main thread and within the check's deadline (`copiesOfRun`): every copy the run holds, every
copy made for its task, whoever went on in it since, and the access the run got if its request
left that out, because work that only read by default was in the project itself. Live work is
placed in its own folder and in the copy its checks ran in. A continuation that took a copy over
and handed it on has neither, and is placed by the folder its session ran in. That counts only
if the custody record there shows a copy of the run's own project at its own address, in the
project's runtime or the one-shot one, and if the access the run got is on record.
The first check writes these folders on the entries, whichever folder it is for, before its
start goes on, because a start may give a thread another tree. While the files of a run
cannot be read, its entry keeps what the request told and says `copies_unread`: the next
check reads them again, also one of a later daemon life. Until then the entry is open too
for a start in a folder that lies where such copies do, or whose real name the disk does not
tell, and for one in the project itself if the request left its access out. Nothing is
guessed where the evidence is gone: the command of the run or its thread, the access its
request left out if it has no copy to show either, or, for a continuation that handed its
copy on, the session record. The daemon log says once how many entries no record can place.
An entry whose own daemon still runs is left to it, and one whose daemon cannot be read is
not reaped either; a daemon that ended and was never collected runs no more.

One settlement deadline covers records, names, owner reads, reaps and the writes of
newly discovered folders and processes. Stop or expiry ends new reads and signals.
Shutdown blocks new checks and waits for POSIX folder checks, later reaps, live
captures and queued index writes. After 15 seconds the daemon can force an exit.
Windows ticket and path reads can outlast shutdown. Only a clean stop arms the
two-second leaked-handle timer. A crash can leave the previous index on disk.

Concurrent starts share each entry's check. Once its owner is known dead, a peer's
list can supply matching individual births and contradict group ownership. At its own
deadline a waiter counts only proven, unaccounted-for members, including those without
a readable table birth. A start with time left can repeat a stopped check or one that
expired without finding anyone. Failed or incomplete checks retain proof minus confirmed
exits. Retired entries are skipped under every name. The next run records its given
folder before launch and adds the canonical name when available.

- Nobody is left: the entry is retired and the start goes on.
- A process proven to be the earlier run's could not be confirmed stopped: the start is
  refused before its run exists, with a retryable 409 `workspace_still_in_use` that names
  the first ten such processes with their runs, ahead of the folder, and counts the others.
  That is a process that outlived its signals, one that could not be signalled, one that could
  not be put on record first, and one whose exact marker, recorded pid and birth or recorded
  identity was just read while its present identity could not be measured. The last two are
  never signalled. A refused continuation holds no claim on its predecessor, and Turn Retry
  looks again. A start that is stopped during the check ends at once, with a 409 whose code is
  the Stop's reason (`user_cancelled` if it named none). A start that holds a deadline is never
  replayed, so a turn it refused, or that was stopped during the check, offers no Retry and can
  be sent again: a plan takes new answers.
- On macOS and Linux, if the check cannot confirm a leftover or determine who used the folder, the entry
  stays and the start proceeds. Before any executor starts, the engine warns observers
  of the new run (`workspace.previous_run_unconfirmed`). The warning is absent from the
  executor prompt. See [who receives it](INTEGRATIONS.md#refused-turns).

Reading and writing work can get different folders, and the access of a request that names
none goes by the project's trust when its run is announced. If that default changed between
read-only and writing since the check, the start is refused with a retryable 409
`access_default_changed` before the run is announced, a kept envelope is adopted or an
agent starts; the next start goes by the new default.

The check does not reach everything. Windows has no census; its separate Job ticket check is described above. Only the same folder counts, so work in a subfolder is not checked. An
entry is not found by another name of its folder while the disk does not tell what that is
called: the start goes on with the warning, and the daemon log names the folder. An entry
that still has a link as the given name follows it to where it leads now. An entry without
`folders` whose thread got another tree before any check placed it is not found either. An
entry whose marker the daemon itself inherited is never reaped and gives the warning.

<a id="run-scope-index"></a>

`daemon/run-scopes.json` is a stable contract a host may read directly when
the daemon is dead. It is written compactly (no indentation) and coalesced: changes
that arrive during a write share the next one, and each open, seed and settlement
still waits for a write that carries it. A failed write leaves the file as it was,
whoever waited for it still sees it fail, and the daemon log says so once and once
more when a write lands. The pids tick repeats the write with the current state and
repeats nothing else, no reap and no report. Until one lands the file lags the daemon,
and a restart before that reads the stale row and settles it again by identity, with no
later report. A row this engine cannot parse, including
one whose marker is not a run-scope marker or whose present `outcome` has no known
`census`, stays in `entries` verbatim and is never acted on, so its obligations
remain explicitly unknown beside the recognized rows; only an unusable file is
moved aside. An
`unresolved` entry's `outcome` carries `incomplete`, `completeness_reason` and
`duration_ms`, and later attempts add `late_attempts` and `last_attempt_at`.
On Windows an unconfirmed Job can leave an `unresolved` entry without an
`outcome` or `settled_at`. Its pending ticket, not the presence of a summary,
holds folder reuse.
Its compact schema, in the field names the daemon writes:
`{ "schema_version": 1, "entries": [ ... ] }`; per entry `run_id`
(`thread-preparation:<job id>` for a thread's worktree preparation), `marker`,
`state` (`open` | `unresolved`), optional `settled_at` (ISO time of the first
settlement, preserved on retries), `opened_at` (ISO time: the floor the daemon
uses while no `lstart` birth exists), `scope_start` (`lstart` text or null),
`root_groups[{pgid, leader_pid, leader_birth | null, leader_identity?}]`
(`leader_identity` records kernel birth, `leader_birth` the verified table reading),
`captured[{pid, pgid, birth}]` and optional `marker_pids` and `uncertain_leaders`
(lists of ids to recheck). A group proven empty at close or replaced leaves
`root_groups`. Its captures retain pid and birth with `pgid: -1`, as do processes
recorded individually during settlement. When two live checks of a pid disagree on
its kernel birth, its old capture no longer counts, even if `lstart` matches. A replaced
root loses its duplicate even if it changed groups. A measured root needs no extra
copy under a shifted clock. Rows without a group basis precede those with one so older
readers still find the latest group leader last. Only group ids above 1 count.
Optional `folders` lists absolute paths, canonical when resolved. Windows records execution
roots and fresh copies too. POSIX runs with only fresh copies and unplaced
older rows may omit the list. An empty list means a check found none.
An entry has `copies_unread` (`true`) while an older
engine's run has files that could not be read for the copies it worked in; every
birth is `ps -o lstart=` text under the C locale in local time
(`Mon Oct 12 14:08:47 2026`, 1 s resolution) and is only ever compared with
another `lstart` reading, never with the identity token. A host without the
identity helper skips a group whose live leader has no recorded `leader_birth`
or has a different one. The absence of a leader permits expansion only if no
earlier look left its identity uncertain, every member was born at or after the
floor and at least one by `settled_at` when recorded. Older readers can miss the
two optional lists. Removing a reused group from the rows protects those readers too.

**Run deadlines (run-deadline/1).** A run started with `deadline.at` extends the
INV-144 scope ownership past the daemon's life. Every job with a deadline, its own
or inherited (a Delegate parent's, or a predecessor's for a continuation or a next
message), has ONE durable record, `daemon/run-deadlines/<job>.json`, written by the
daemon alone (temporary file, fsync, rename, directory flush) under the job id the
commit will use, before the command exists; a change is confirmed only after its
write. Answers, receipts, lookups and the startup reconciliation are projections
of it. The daemon converts each instant once, at acceptance, to the host clock:
CLOCK_BOOTTIME read from `/proc/uptime` on Linux (it counts suspend, so a
suspended host finds the deadline reached when it wakes), `process.hrtime`
elsewhere; an inherited deadline is copied from the source record's host-clock
target, never converted again. Per job, transitions are linear: `armed`, then
`enforcing` (the deadline began its stop), then `expired`; or `closed` (a terminal
before the deadline). They run on one per-job chain in the daemon; the terminal
(told at the SQL commit itself — a run's terminal or a command update, such as a
Stop or the settlement of a job that never ran — before that mutation's observers,
post-commit callbacks and files) takes its facts at once — time, claim, a won
deadline, the governing deadline with its parent's cap — and they alone decide
`closed` or `expired` and the deadline it ended under; every reader of an ended
job (answers, a continuation's admission, its children's cap) sees that frozen
deadline at once, and an extension commits only once its ended Delegate
descendants' frozen deadlines are durable, so nothing later raises them. The enforcement claim
(`<job>.json.enforcing`, exclusive create) is the one durable fact that a deadline
won and names it: the warden makes it before its first stop, the daemon when it
decides the deadline won (and for a terminal at or after its deadline); it floors
the governing deadline. A change is a two-phase commit ordered by the shared host
clock, not a lock a SIGKILLed daemon would leave held: before the new revision can
be seen, the record in force is kept durable beside it (`<job>.json.prior`; while it
names an older revision it is the record in force for every reader, the warden
included, so a change that became visible without committing moves no deadline;
a refused change leaves it, the next durable write removes it); the rename comes
only before both the replaced and the requested deadline, with no terminal and
no claim; the change commits when the prior is removed, in the same
synchronous step as its last check (no terminal, no claim, the clock before the
replaced deadline plus the warden's one-second head start), and is confirmed once
that removal is durable (visible but not flushed: `503 run_deadline_outcome_unknown`,
read it again). Until the commit nothing — a publication outlasting its deadline,
a failed write, a daemon death — postpones the replaced deadline; a terminal
before the commit refuses the change. The warden reads its deadline before it reports
itself ready, then the clock before the files, and acts one second after the
deadline, so one acting on the prior claims it and the daemon stops the run
instead of confirming (a claim landing after that check stops it early, never
late); a record that stays unreadable for that second is enforced at the last
deadline read (early at most). The daemon re-reads the clock at least every second:
a won deadline aborts the job before any write is awaited, a queued job never
starts (one whose transition is pending keeps its place and its thread until it
settles, and counts in admission answers; its cancel is retried while it cannot be
written; a hold that ends offers the queue again), a preparing or running one is cancelled (`run_deadline_expired`), an
acceptance is judged again inside its SQL transaction after replay resolution, and
from the deadline on the run's scope launches nothing (`registerScopeFence`),
its own patch capture included. A replay of a run that held a deadline (Exact
Retry, decision rerun, thread turn retry — which looks its job up before any refusal
the turn recorded) is refused `409 run_deadline_replay_refused`, also when its record
is gone; receipts and lookups project the record read-only. The warden is a detached process (its own session, no
run marker, outside every run cgroup) started before the first process of the
run's scope — before the thread worktree preparation's first Git child (a job
with a deadline runs its whole preparation inside that scope), then given
the run's own marker — and confirmed through `<job>.json.ready` before anything
launches. The engine bundle starts the small `run-deadline-warden.cjs` beside it
(its own `--run-deadline-warden <record>` role when that file is missing); an
installed package starts its sibling entry. The warden alone acts while the
daemon is dead: it kills the run's cgroup (`cgroup.kill`, when the startup probe
proved a delegated cgroup v2 subtree: every launch carrying the run's marker
enters `claudexor-runs/<job>` before exec) and ends every process carrying the
run's markers plus the groups and descendants `daemon/run-scopes.json` recorded
for them. Every process a run starts launches through core's one run-owned launch
point (`spawnRunOwned`; `spawnProcess` and `runCaptureRaw` use it), and the
orchestrator runs the whole run inside `withinRunScope(marker)`: each launch
carries the run's marker whatever env its call site built; the single-flight
vendor probes several runs share (Claude auth status, model and `--help` probes,
the Cursor status cache, a program's `--version` probe, every keyed `SharedRead`
acquisition such as a Codex login read) launch as `sharedLaunch(name)` without one, and the
daemon starts every job outside any inherited scope. A source test refuses any
other direct `node:child_process` launch outside its explained exceptions (host
measurement, the daemon's warden and probe, operator commands, the dependency-free
publication scanner, which delivery hands the run-owned launcher). It leaves,
writing `<job>.json.outcome.json` (what `enforcement`
reports) and `.done`: on the cgroup boundary once `cgroup.events` reports the
cgroup unpopulated (nested subgroups included) and every marker reap settled; on
the marker boundary on Linux once a census is complete and settled, while an
unprovable census or a surviving member is retried with backoff and ends
`unresolved` only after two minutes of enforcement; where no census proves
emptiness (macOS, not declared) after three settled passes, `unresolved`; at once
when its record is removed. A Delegate child's warden reads its ancestors'
current records, so one parent write moves every dependent warden, and every
confirmed parent change is copied into its descendants' `inherited`; a terminal
fixes the deadline the run ended under (`frozen`), and a closed child's
survivors stay capped by its parent's current deadline. After the terminal the
warden leaves once a non-signalling pass confirms the boundary empty (on the
marker boundary on Linux, after a normal terminal, also once the recorded tree is
empty and no readable environment carries the marker, reported `unresolved` with
that residual; a settled `run-scopes.json` row the index retired is kept in the
record for this), otherwise it stays to that deadline. A record goes only when
nothing may act on it: its warden is done and no record naming it as Delegate
parent is held or has a warden that may act. Startup reconciles in two passes:
the terminal state of every earlier generation's retained record, then the
removal of what nothing needs. The sweep covers orphaned envelopes (with their
seeded-credential homes) in Claudexor's own runtime namespaces and stale
`claudexor-ro-*`/`claudexor-verify-*` tmp dirs. `WorkspaceManager.create()` records
the creator's pid and available `ps` start time in `owner.json`. The envelope id
and workspace mode there let Browser cleanup identify a dead in-place run's files
without treating the live project as an isolated worktree.

A live pid protects the envelope and its scoped home regardless of age. The
sweep reports whether the recorded and observed start times match. Missing or
different `ps` text cannot prove pid reuse across locales or time zones, and a
clock jump can age even the newest edit. A recycled pid can therefore delay
recovery and cleanup of a seeded-credential home until a startup finds it gone.

A second daemon refuses to start while a live daemon
holds the socket — checked BEFORE crash GC so a racing start can never reap
the live daemon's children. `claudexor daemon rotate-token` refuses live or
uncertain owners. The new token takes effect on the next start. A concurrent
start can read the old token before replacement. POSIX socket chmod 0600 is
best-effort. Windows pipes have no filesystem mode. All require the bearer.

#### Legacy PID-only writer records

A writer record with no `identity` cannot show which process wrote it. While its
pid is occupied or inaccessible, every start refuses with
`another claudexor daemon owns <path>`, and `<path>` names that exact generation.
Once the pid no longer exists, the next start proves the owner missing and moves
the generation to its tombstone, with nothing to do by hand. There is no recovery
command and no automatic release, because no safe signal distinguishes that writer
from whatever now holds its pid.

This section covers only untagged records without `identity`. An untagged record that carries one
and refuses is held, with no manual step: either its process is alive with that
birth, or the birth cannot be read (`identity_unavailable`). The next start
replaces it once that pid is free or its holder's different birth can be read.

Hold by default. Move a record aside only when all three of these hold:

1. `<path>` ends in `active.writer` and its parent directory holds
   `root-authority-v2.json`.
2. You have independent positive proof that the writer cannot resume: the pid now
   belongs to a process whose full command line and parent identify it as
   something other than a Claudexor daemon. A pid names one live process at a time,
   so that process being something else means the writer is gone. On Windows, read
   them with
   `Get-CimInstance Win32_Process -Filter "ProcessId=<pid>" | Format-List CommandLine,ParentProcessId`;
   a command line you cannot read proves nothing.
3. Every launcher that could start a daemon on this root is stopped: the app, a
   script, a scheduled task. For an externally owned root this decision and the
   rename belong to its lifecycle owner.

These are not that proof: a failing `claudexor daemon stop` or `status`, or an
unreachable socket (the lease is taken before the socket binds, so a starting
daemon shows the same); the image name (one Node cannot be told from another); the
age of the record, or a process start time later than it (clocks can move
backward).

With all three established, rename that one directory in place to a new name, and
keep it:

```powershell
Rename-Item -LiteralPath "<path>" -NewName "active.writer.operator-backup-<UTC time>"
```

The rename is reversible: while no daemon runs and `active.writer` is absent, rename
the backup back and the refusal returns. It keeps the complete owner bytes, and
leaves the root-authority marker, its floor, `engine.sqlite`, journals and run data
untouched. Then start the daemon and check `claudexor daemon status`. A new record
without `identity` means the birth read failed at acquisition, so these limits
still apply.

Three things are never part of this recovery:

- Deleting `owner.json` alone: the directory that remains refuses every start as
  `owner_missing`.
- Renaming, moving or deleting the parent `.writer` directory or
  `root-authority-v2.json`: that destroys the floor which keeps older runtimes off
  this root.
- Ending the recorded pid: it may be an unrelated program, and a record proves no
  authority to signal it.

### SQLite engine store

`packages/daemon/src/store/` is the single production persistence owner for each
daemon data root. `SqlDaemonStorage` opens it after transport proof and supplies
the complete SQL graph. Structural store ports expose domain methods, addressed
queries and global pruning; they do not select a storage mode. The existing
scheduler, runner, cancellation and setup lifecycle use those ports. Quota and
setup retain their established reducers over selected logical `EventLedger`
rows. The old writable journal graph is retired, with the historical decoder
kept only for cold import and an independent frozen copy kept for tests.

- One database `engine.sqlite` per daemon data root, opened through the
  `EngineStore` adapter: `node:sqlite` is imported lazily — on the request
  thread when a store opens and inside each worker when it starts — so the
  daemon package itself loads on a Node without that module, and the open
  proves the bundled SQLite is at least 3.51.3 (the WAL-reset corruption fix)
  or refuses typed (`engine_runtime_unsupported`) before store bytes are touched;
  the file's
  application id and schema version are checked before any write
  (`store_schema_unsupported`); the connection pragmas are applied and read
  back. The request thread is the single row writer: a mutation is a
  synchronous transaction (BEGIN IMMEDIATE … COMMIT, ROLLBACK in `finally`,
  asynchronous bodies refused) under WAL `synchronous=NORMAL`. Return/ACK means
  committed and durable across an engine process crash or kill, not power loss
  or kernel panic: recent commits can be lost until a completed flusher barrier.
  Provider generation and native account-reset I/O await `flushed()` before the
  external effect. A waiter in an idle slot can trigger an extra early barrier (below).
  Bodies up to 64 KiB live inline in the `blob` table; larger bodies are
  content-addressed files under the resource store, present in the same tick
  as the owning transaction. Where the bytes are known at an asynchronous
  boundary before that synchronous owner (an enqueued command, a returned run
  result and its updated event, a thread turn prompt, a deferred draft after its
  capture, and a promoted draft's successor command after validation), the file
  is first written off the request thread: the same `O_DSYNC` temp on the libuv
  pool, hard-linked into place only
  while absent, the file itself not registered. Staged writes create no
  directory; before the first one the store creates its body directory on the
  request thread and registers each new level with the flusher, as a
  synchronous owner would, so a fresh store or one whose bodies all stayed
  inline stages too. The owner's same-tick preparation then finds the file and
  only registers its directory under that commit's barrier; if the unowned file
  was garbage-collected meanwhile, or staging failed, the owner writes it as
  before. A body staged for a request that is then refused, replayed or held (a
  stale draft revision, a raced enqueue, a refused turn or promotion, a terminal
  whose sequence moved while it was staged) has no owner and is not collected
  until the orphan sweep of the next start reclaims it; this costs disk space
  only.
  An upload is a row until its transfer begins: the POST creates no file. The part is
  that same write-through file, created by the PUT's own open (the directory entry is
  registered before the commit that receipts the bytes) and written incrementally on the
  libuv pool under the process's pool write gate
  ([Main thread and disk waits](#main-thread-and-disk-waits)), which concurrent
  uploads share with the engine's other pool writes. The bytes of each network
  chunk of a PUT are copied, as they are accepted, into one 1 MiB block the
  transfer owns (a producer may reuse its buffer for the next chunk), and the
  block is written with the same flags when it fills and at the end, so a 3.8 MB
  body takes four pool writes and four request-thread callbacks instead of about
  sixty; each chunk is still checked against the declared size before it is
  accepted, and the sha256 covers every written byte. Each pool operation of a
  transfer (the open, every block write, the close) takes one slot and releases
  it when the operation returns, so a PUT waiting for its next bytes from the
  network, however long, holds no slot and cannot hold up other uploads.
  Cancellation wakes a transfer's wait for a slot, and the close still runs
  after a cancel. The request thread commits once
  when the PUT begins and once when the bytes are durable; it does not commit
  each chunk, and it calls no Node storage-sync primitive. `receivedBytes` is
  the finished total, so a status read during the PUT reports `uploading` and
  zero received bytes. This process keeps the sha256 of those bytes in memory
  for the following finalize and does not store it in `upload.finalize_sha`,
  which remains the publication's ownership reference. Finalize of a transfer
  this process just wrote uses that digest and does not read the part again.
  Finalize drops the in-memory copy as soon as its first commit records the
  publication; a rejected `expectedSha256` keeps it for the next attempt. Dedup,
  an unfinished publication's replay and its recovery still check the bytes: they are read
  on the pool and hashed on the request thread. A settled one answers its saved receipt. A restart drops the
  digest, so publication reads and hashes the part on the request thread as before, and an unfinished PUT reopens
  at byte zero.
  Finalize runs in two commits around its file work (for a fresh transfer, one hard
  link): the first commits the binding,
  the `publishing` resource and the pending obligation, the hard link then runs on the
  pool, and the second commits `ready` with the materialized obligation. The first commit
  owns the digest, so no collection can take the name while the link waits. The row is
  read again after the wait: a resource released meanwhile completes its custody without
  coming back, and its bytes are collected. A link that finds the name taken checks the
  bytes it would serve, unless it had just checked that very file. `deduplicated` is read
  before the first commit, so two equal bodies published at once can both answer false. A replay during the wait joins it (one flight per upload), so no
  caller is answered with a result that is only reserved. The daemon's own model result
  takes the same path, but its bytes are written before any row names them, and one
  commit then records the finished upload: a crash in between leaves a file for the
  orphan sweep and no row. None of these writes falls back to the request thread.
  Once the publication's barrier cleared its obligation, the part is removed on the pool
  too: an upload id is never used again. A content name can gain an owner at any moment,
  and that owner trusts the file it finds, so the blob collection keeps its owner check
  and its unlink in one synchronous section.
- Schema version 2 adds the INV-135 `account_last_service` table to the
  version-1 DDL in place; no other row changes. Opening the store applies it
  automatically, before startup advances the root-authority floor, and the
  adoption is one-way like the rest of this store's forward-fix migrations: no
  downgrade path is promised. An engine that serves only version 1 — including
  an older build of the same release version, which the semantic floor cannot
  tell apart — refuses the upgraded file with `store_schema_unsupported` before
  any write.
- Schema version 3 added two expression indexes over accepted command-summary
  `params.taskGroupId`, ordered for group pages and group/state pages with the
  live product, valid-JSON and guarded non-null group predicates; untagged rows,
  JSON null groups and non-JSON BLOB summaries stayed writable and occupied
  neither index. The atomic 2→3 step still builds them on the way to the current
  version, and version 6 replaces them with the membership column. Membership is
  committed in the original acceptance transaction, before ACK/dispatch; there is
  no group table or retention pin. Reopening the current version is write-free.
  An older reader refuses an upgraded file before writing. Downgrading an
  upgraded store requires restoring a compatible complete backup made with all
  writers stopped; swapping only the executable is insufficient. Source and
  isolated-fixture qualification do not migrate an installed store.
- Schema version 4 adds the command-adjacent `deferred_message` table and its
  active-slot, predecessor, successor and blob-reference indexes through an
  atomic 3→4 migration. Older readers refuse the upgraded file. A waiting or
  held draft reserves its canonical predecessor job's successor claim; accepted
  command parameters stay immutable. Draft mutations use the existing
  idempotency and event owners. `prepareAcceptance`/`acceptInTx` lets acceptance
  and a dispatched receipt commit together without nested transactions. Pending
  drafts retain predecessor evidence; command pruning removes cleared or
  dispatched receipts with their bindings. Restart holds waiting drafts;
  archive/quarantine holds prevent restoration from rearming them. Delegate
  child targets and belt callers are refused with `delegation_forbidden`.
  Canonical start preparation captures execution defaults once, including
  explicit versus Auto/unpinned routing intent; enabled accounts, trust,
  capabilities and quotas remain current admission gates. Mutation and runner
  settlement events evaluate the exact revision after active-slot release and
  process-custody proof, then publish only the committed ordinary successor to
  the existing queue. Late Stop/shutdown and generation/revision/reservation
  fences are rechecked inside promotion. Notification ambiguity recovers the
  same committed handle. There is no timer or retry scheduler. Failed or
  incompatible typed terminals hold; native `willRetry` progress stays waiting.
  HTTP/CLI/MCP controls and addressed projections are wired; public Stop holds
  a waiting draft whatever the predecessor's lifecycle (`POST /v2/runs/:id/control`), and
  bounded reads add `controls`, the captured values by origin with
  `capturedAt`.
- Schema version 5 adds only `turn_plan_answer`, keyed by thread id, guarded
  `answers_plan_run_id` JSON expression and ascending ordinal. Its minimal partial
  predicate is answer-present; `CASE WHEN json_valid(...)` guards both extraction
  and membership. Missing/null relations and non-JSON bodies remain writable and
  occupy no index entry. Bound, queued and refused relations all occupy it;
  acceptance is evaluated by the history query, so retry/bind changes retain the
  same turn identity. The atomic 4→5 migration builds the index without rewriting
  turn, prompt, event or other domain rows; it updates only schema metadata.
  Building it scans existing turns once, and subsequent turn writes maintain it.
  Version 4 and older readers refuse the upgraded file before writes.
  Earlier versions follow the existing migration map. This introduces no history
  table, header-body copy, backfill or stream. The complete-backup downgrade rule
  above still applies, including between experimental builds of one release.
- Schema version 6 moves task-group membership into the typed
  `command.task_group_id` column, which holds the lower-case group UUID, so a
  group reads the same whatever spelling its launches used. Accepted summaries
  keep the caller's spelling and receipts echo it. The atomic 5→6 step adds the
  column, backfills live tagged rows through the version-3 index and archived
  ones (restoring a generation makes them live again) by a guarded scan, drops
  both expression indexes and indexes the column for group and group/state
  pages. The command writer fills the column in the acceptance transaction;
  updates never change it. Fresh DDL and the migrated file have identical
  `sqlite_master`. Older readers refuse the upgraded file, and a cursor issued
  before the upgrade restarts with `stale_cursor`, because its view token used
  the case-sensitive domain.
- Schema version 7 adds `resource_use` (resource, owner kind `command`, `turn`
  or `deferred_message`, owner id, digest), the holders of managed ordinary
  resources; `turn.dispatched_at`, the instant a turn's first product command was
  accepted (written in that acceptance transaction and kept when command
  retention prunes the command: a later dispatch is a new reference); and two
  `deferred_message` columns: `held_revision`, the revision a hold was applied
  at, and `resumed`, the visible return from a process-custody hold. The atomic
  6→7 step only creates them; no existing row is rewritten, existing holds have
  no `held_revision` and therefore never return by themselves, existing turns
  have no dispatch fact (none of them names a managed resource), and existing
  resources have no managed lifetime. Fresh DDL and
  the migrated file run the same statements. Older readers refuse the upgraded
  file.
- Schema version 9 adds `start_claim`, the start claims of §7: one row per
  claim with its generation, operation, key and request digests, thread,
  state and times, unique per generation and key digest. The same row can
  bind a recorded turn's original job or its sealed admission; `observes_existing`
  distinguishes a previously accepted command from one governed by the claim. The atomic
  8→9 step creates the claim indexes and the partial index of nonterminal
  turn commands. Older readers refuse the upgraded file.
- The flusher worker owns the power-loss barrier. It schedules passes at 200 ms intervals. Each pass
  fsyncs directories registered since the preceding pass, reads `data_version`
  and — whenever anything was committed since
  its last proven barrier — issues one explicit fsync of the WAL file (an
  F_FULLFSYNC on macOS, also a device-wide barrier for `O_DSYNC` file data
  handed to the drive before it). The barrier is never derived from a
  checkpoint result, and a freshly started or restarted worker treats its
  first pass as dirty. Every connection that can checkpoint — the writer and
  the flusher; the serving maintenance connection is read-only and never
  checkpoints — sets `checkpoint_fullfsync`, so the checkpoint that completes a backfill
  syncs WAL → database → reuse in order and database pages become durable
  there, not through the WAL fsync;
  the flusher checkpoints once the log holds 4,000 frames (about 16 MiB), and
  the writer's `wal_autocheckpoint` of 16,000 pages (about 64 MiB) is the
  backstop for a late or dead flusher. Both are
  trigger thresholds, not physical bounds: under a pinned
  reader (a maintenance integrity check or export, a long statement) or a
  large transaction the WAL keeps growing and resets once the reader
  releases, after which `journal_size_limit` truncates the file; the backlog of a
  long pinned read is copied by whichever connection checkpoints first, and when that
  is the writer, in one longer stop on the request thread. Closing the store copies what
  the flusher left (up to its threshold in ordinary work) on that thread too, and deletes
  the log file, so every start grows it again. The writer's automatic checkpoint
  runs inside a COMMIT call once the WAL reaches the threshold, and a COMMIT
  that restarts the WAL syncs the new WAL header, so `synchronous=NORMAL`
  removes the per-commit WAL sync, not every native sync on the request thread.
  The request thread itself calls no
  Node storage-sync primitive: external files use `O_DSYNC` on POSIX and
  libuv's write-through open flag on Windows, where Node does not export the
  POSIX constant. The temp is renamed and its directory goes to the flusher via
  `registerExternal`. Registrations and `flushed()` waiters carry monotonic
  generations; a pass acknowledges every generation it received before it
  started, a dead worker rejects its earlier waiters typed
  (`store_flush_unavailable`, retryable) and is restarted with its
  unacknowledged registrations replayed. The first `flushed()` waiter in an idle slot may trigger
  one extra early pass. It covers the generations received before it starts and
  performs the WAL barrier when dirty. The periodic pass keeps its original
  deadline. If the early pass is still running then, the worker finishes it
  before serving followers. Periodic passes that serve waiters keep subsequent
  waiters on the timer. A periodic pass with no waiters permits another early
  pass in the following slot. Every periodic pass reads the log's length
  (`wal_checkpoint(NOOP)`) and, after it has answered its waiters (one that arrives
  during the copy waits for it), runs a PASSIVE
  checkpoint when the log reached the flusher's threshold: emptying a short log
  frees nothing and makes the writer's next COMMIT sync a new WAL header. A pass whose data version matches the last proven barrier skips the
  explicit WAL fsync.
  Pass cost, worker delays and pinned readers affect when space is reclaimed.
- Obligations (`effect_obligation`) are rows created in the same transaction
  as the decision whose file effects they protect (terminal files, blob
  publication, archive/purge/quarantine steps). The row stays `pending` until
  the owner has performed every effect and materializes it, recording the
  generation of the last registration in `materialized_g`; only a barrier
  covering that generation deletes it, one turn after that barrier's waiters
  resumed: a model request waiting to be sent never waits for row clearing or file
  collection. Startup replays every open row through
  an idempotent per-kind handler, so their count is unfinished work, never
  history.
- Blob files are collected through that same rule: only after the barrier of
  the latest transaction that changed a reference to the digest, by a
  single-flight per-digest handler that re-checks newer changes and every
  reverse index in one synchronous section before unlinking and deleting the
  file-mode `blob` row. The main writer connection configures a 64 MiB page
  cache ceiling (`cache_size = -65536`). The maintenance worker — its own
  read-only connection, never the flusher's thread — runs the integrity check
  after admission and on request, exports a consistent snapshot copy, serves
  thread-closure snapshots, bounded `retention_inventory_step` retention
  inventory slices, bounded `run_files_step` pages of kept runs' files and bounded
  `repeated_requests_step` pages of whole requests stored twice, and
  enumerates orphan candidates (blob files, temp files and upload parts older
  than the process start that no row in its snapshot owns); every removal is
  decided on the request thread by one rule: the main thread records the
  generation of every committed change to a file's owner rows, the unlink
  waits for the barrier covering the latest one and, in a single synchronous
  section, retries if the owner moved, keeps if an owner exists, else unlinks (an
  upload part, whose name nobody can take again, on the pool).
  `EngineStore` owns this generation map; blob helpers, obligation completion
  and maintenance share it automatically, including when constructed separately.
- Earlier engines and a legacy import wrote the whole request into the stream copy of
  its acceptance as well. After the integrity check and the orphan sweep of a start, the
  worker walks the events stored outside their row (`event_payload`) and proves, one page
  at a time, that such a copy repeats the request: the copy's own params, encoded again,
  have the digest the command holds, and the command's body reads back whole. The main
  thread then replaces the rows of a page in one write, same sequences and times, and the
  released files go by the rule above; two seconds of rest between pages leave that thread to
  its requests. A copy that is unreadable, differs, or has no command stays whole. A
  replaced copy leaves the walked index, so a walk that a stop interrupts resumes at the next
  start, and after a finished one a start reads only the events still stored outside their
  row; one log line states what was freed and kept. A recovery export that meets the walk can
  miss a body its snapshot still names and answers a retryable refusal, as it does beside a
  prune; the first walk of a large store takes hours, and an export may have to wait for its end.
- Retention applies the existing fold verdicts as SQL retire/slot/group/drop
  operations. Slot and group deletions name the partial indexes `event_slot`
  and `event_group`, so each is an addressed `(pid, key)` lookup whose cost
  depends on the rows it actually removes, not on the partition's other
  history, during appends and cold import; retention query-plan tests pin those
  plans. Thread/turn/session/checkpoint state is kept in tables and is never
  age-pruned; thread-entity snapshots consume sequence but are not event rows.
  Resolved interactions remain resolved across restart until command pruning.
  Account-reset stream copies have a 30-day lifetime independently of their
  retained command receipts, while model stream copies leave with their settled
  command receipts 24 hours after settlement. Command rows carry a `kind` set once at accept
  (`commandKind`) and a `live` flag for the served generations; the bounded
  prune uses one default global cap of 500 terminal product/delivery/maintenance
  commands and admits victims only after 30 days. Exempt and younger commands
  can keep the total above that cap. Each pass selects at most 100 oldest
  eligible victims through keyset pages over a partial
  index. On write, only commands that succeeded with blocked review or failed
  checks get the decision hold used by pruning and thread closure; prior review
  and checks on an unsuccessful run remain evidence. Continuation and retained
  envelope exemptions are checked once per candidate. Product completions
  run the prune immediately while model completions coalesce onto a 2-second /
  100-operation timer (`TerminalPruneCoalescer`, which suppresses all prunes in
  `recovery_only` while preserving synchronous shutdown flushes in `stopping`),
  `SqlCommandPruner` caps returned product candidate examination at 100 per call
  and advances `productCursor` across contiguous leading exempt prefixes
  (revisiting hourly), and settled model receipts and unreferenced model
  upload/resource rows are reclaimed in cooperative ~25 ms target slices
  (25-receipt / 50-upload sub-steps up to 100 receipts and 200 uploads per call)
  with per-cycle completion latches so completed phases do not restart before
  sibling cursors wrap. The same pruner and backlog timer walk start claims by
  `(updated_at, id)`, one page of at most 100 aged candidates per call. Indexed
  liveness checks keep a claim for nonterminal work or a runless turn whose
  first dispatch still needs its fence. A page with no eligible claim opens no
  write transaction; a full protected page still advances. Deletion checks the
  exact age and liveness again by id in the transaction. A completed sweep is
  revisited at the next age pass, no sooner than the hourly interval under the
  same policy and clock. A product command page
  is bounded on that index at both ends: below by its
  keyset position, above by the age cutoff on the creation time the index is
  ordered by. The engine stamps a finish after its creation, in one timestamp
  shape, so the bound removes no expired row; a row that breaks this waits until
  both times have aged. A page with nothing expired reads no command created
  after the cutoff. Remaining excess is
  handled on later passes; model and account-reset receipts are exempt. No
  separate 256 MiB prompt budget shortens this lifetime. Journal
  cursors keep their encoding and map onto the current partition generation;
  a stale epoch or an ahead sequence is refused with the same 409
  `journal_cursor_invalid` and `resnapshot` as today.
- Facts for the daemon status (measurements, never verdicts): `flush_lag_ms`,
  the last barrier time, `wal_bytes`, flusher state and counters,
  `busy_waits`, `commit`, `obligations_open`, the integrity verdict, and the
  importer's phase/current partition/partition and byte progress. CLI daemon
  status consumes that progress and the COMMIT summary; unavailable facts stay
  null and a pending integrity check is not reported as passed.
  `commit` covers the request thread's `transaction()` COMMIT calls since this
  store opened (a new store, including an in-process replacement, starts
  again): attempts, failures, and the last and longest duration on a monotonic
  clock at microsecond resolution. Only the native COMMIT call is timed, so a
  WAL header sync or checkpoint SQLite runs inside it is included, while BEGIN
  (timed separately as `store.begin_immediate` among the worst synchronous
  sections), the body, error mapping, ROLLBACK, open-time schema setup and the
  flusher's later barrier are not. It is one lifetime summary, not aligned with the
  event-loop window; a long COMMIT is evidence of where the request thread
  waited, not proof of a disk cause. Before any COMMIT the counts are 0 and
  the durations null; a store that is not open reports null, and older
  engines omit the field.

Typed refusals of the core: `engine_runtime_unsupported`,
`store_schema_unsupported`, `store_flush_unavailable`, `store_full` (ENOSPC
or SQLITE_FULL), `store_corrupt`, `store_busy` (the busy timeout is a fuse;
hitting it is the `busy_waits` fact). The store workers travel inside the
single-file daemon bundle, as the bulk worker and the Codex index worker do: the bundle is
their worker entry and the embedded worker modules self-start on `workerData`, while the daemon's direct-entry
check ignores worker threads.

#### Legacy import and recovery

The supported engine runtime is Node 24.15.0 or newer with bundled SQLite at
least 3.51.3. Unsupported SQLite/module availability is refused before opening
the data store. Protocol major remains 3; the application floor for engine 4.0
is application 4.0 because older finite-only decoders cannot read unlimited
capacity. The existing updater requests the app update and keeps the working
older engine until then.

On first startup without `engine.sqlite`, an existing `journal/` is imported by
the maintenance worker into `engine.sqlite.import` while transports serve
`recovery_only` with progress. That worker is the sole connection/writer of the
temporary database; progress crosses worker messages, not a second reader.
It uses the existing read-only frame/intent parser under `store/legacy-journal/`
and the domain row reducers, preserves ids, exact idempotency digests, original
epoch/sequence/time and disk chain state, and compares the imported retained
records/state before publication. A valid pending append contributes only the
validated prefix before its recorded intent; unexplained damage retains evidence and marks its logical
partition recovery-required. Unknown records remain explicit `unclassified`
evidence. Interrupted imports resume from verified partition receipts with source
fingerprints and integrity checks; source journals are never repaired in place.

Publication closes the sole writer, proves no import WAL remains, explicitly
syncs the database, advances the semantic floor, renames the database and
preserves `journal/` as `journal-legacy/` (a distinct archive name on collision),
then syncs the parent directory before service. An existing `engine.sqlite`
takes precedence over legacy import, including after a crash between these steps. A new
empty root creates a fresh SQL store through the same transport/admission owner.
The import can take minutes and materializes one legacy partition at a time;
steady startup still replays retained quota/setup events, not all command history.

Historical `resource-store/idempotency/<digest>.json` files remain authoritative
for unreplayed caller-supplied upload keys. SQL probes only the requested digest on an enabled
miss and adopts that binding in the same mutation; startup never scans this
large directory. A confirmed ENOENT or a valid known-expired historical binding
permits the request to proceed; an unreadable, malformed, or identity-mismatched addressed binding instead
refuses the request with `legacy_upload_binding_unavailable` (503). The refusal
mints no upload, part file or receipt and leaves the file untouched. Its problem
`context` names the operation, key digest, `read_failed`/`invalid` reason and
any errno code; the message repeats the digest and root-relative file for
clients that keep only the message. Neither carries the raw key, record bytes,
absolute path or native error text. `retryable: true` means only that the same
request and key may be resubmitted after the operator restores that file or its
read access; waiting does not heal it, and a client that cancels after a failure
(the CLI cancels its upload when finalize fails) does not resume. A
directory-level read failure refuses every caller-key SQL miss, including fresh keys; SQL
hits are unaffected. New daemon-produced model/image results mint their create
and finalize keys inside the resource owner, without historical replay lookup or
SQL idempotency bindings, while keeping SQL upload/resource receipts, byte
validation, publication obligations and cleanup. Caller keys stay strict even
with `purpose=model` or internal-looking names. The persisted presence flag
disables the fallback when absent.
Ordinary upload bindings expire 30 days after a resource's known release/expiry,
while model-purpose upload bindings and settled native model upload/resource rows
retire 24 hours after release/expiry once no command or resource holder
references them, never from a guessed file timestamp; for the pre-SQL migration
cohort, an unadopted descriptor-free `model` `create` receipt carries no
`resourceId` and is bounded in O(1) to 24 hours after SQL store creation
(`meta['created_at']`, only on matching request digests so a mismatched retry
cannot disturb a live ordinary attachment key), while `finalize` continues to
prove exact per-resource command custody and descriptor-free synthetic
`published` `model` rows (plus `v6.6.0`-adopted resource-backed synthetic rows)
retire once unreferenced and past 24 hours.
An expired lookup deletes that target's SQL bindings
before the historical read, so a damaged copy still refuses afterwards.
Retention reclaims the other expired bindings with a scan in key order. One
synchronous step either reads a window of rows (the row window of the other
filtered retention reads; a row past the lifetime adds two point reads) or
confirms, by the lookup's own test, and deletes in one transaction a batch of
at most 100 targets; the scan yields to admission
after every step, so it never holds the event loop longer than one step whatever
the store holds. A scan that reached the last key repeats at the hourly age
revisit; passes that follow sooner (the continuation of a truncated pass, a
manual `claudexor gc`) skip it. Its progress is in memory only, so a daemon that
never lives long enough to finish one scan never reclaims the bindings late in
key order. A binding created inside the lifetime (a historical receipt adopted
after its resource's release) waits for a later scan. Every lookup applies the
exact lifetime whatever the scan has reached. Repair
before expiry replays the receipt; after it, the key is admitted as a new upload
and an old finalize answers `upload_not_found`, not the expired receipt.
Manually removing the historical directory can turn a later replay into a
missing result or a new upload. Retiring serving code does
not delete legacy journals, account/credential stores or these key files.

Logical archive/quarantine changes status and generation visibility without
deleting the old rows. A global-generation replacement hides the old project
registry and its generations together; uploads keep their independent pid0
scope. Logical recovery exports a consistent SQL snapshot with its referenced
external bodies. Its manifest discloses excluded upload `.part` files, legacy
upload idempotency-key files not yet adopted into SQL, and per-run event logs,
run artifacts and setup operational artifacts; those remain at their existing
locations. Physical corruption instead uses the existing `engine-state`
recovery target: its raw database/WAL/SHM export is diagnostic evidence, not a
complete restorable backup. Explicit whole-store quarantine closes storage and
archives the database files with `resource-store/` (bodies, uploads and legacy
keys) under the same recovery artifact before creating a fresh store. The new
store's GC cannot delete archived bodies; its empty resource directory inherits
no old upload replay authority. Accounts, runs and `journal-legacy/` stay in
place. The same idempotent recovery operation resumes before ordinary startup
selection; it never reimports legacy state or replaces newer work automatically.
This migration is forward-fix only.

#### Upgrade backup and restore

Store migrations are one-way. There is no in-place downgrade, and selecting an
older runtime (an executable-pointer rollback) does not restore data: an older
engine can serve recovery only with `store_schema_unsupported` when startup
stopped after the migration but before the floor advanced. After the advance,
`root_authority_floor_regression` refuses startup before any transport binds. No built-in
command takes a complete backup; logical and diagnostic exports are not one.

A complete pre-upgrade backup is taken while the daemon and every other writer
are stopped, as an independent copy that preserves owners and modes and
contains no hard links. For the default layout it covers all of `~/.claudexor`
and `~/.cache/claudexor`. For an explicit `CLAUDEXOR_CONFIG_DIR` it covers the
complete config root, `~/.cache/claudexor`, every externally referenced
Claudexor-owned store and, for the desktop app, `~/.claudexor/runtime`.

To return to it, stop the daemon, move the newer state aside and keep it
untouched, restore the backup to its original absolute paths, and start a
matching pre-upgrade build compatible with the backup's recorded floor; starting
a newer build can simply migrate the restored data again. The root-authority marker
grants authority only as a regular, singly linked file owned by the running
user with private permissions. A copy restored at another path is not a
supported restore. Work created after the backup is not included, and restored
credentials may be stale and need sign-in again.

### Interactive runs (waiting_on_user)

Harnesses with the `interactive` capability (Claude Code's bidirectional
stream-json questions and Codex app-server's native action approvals) can raise
typed requests mid-run; the
orchestrator OFFERS the interaction channel only to routes whose manifest
declares `interactive`. The
engine emits `interaction.requested` (questions, options, nullable timeout deadline,
`delivery`), parks ONLY that attempt when the question is blocking, and the daemon commits the pending interaction and its
event in the run's global or `project:<id>` partition generation before exposing it via
`GET /v2/runs/:id` (`pendingInteractions`, `summary.waitingOnUser`). The request
registers its question with the answer surface first and waits for an answer only
after the `interaction.requested` line has landed with its durable copy; a refused
landing withdraws the question and fails the request. A failed
read of those rows is unknown, never an empty list: a live run's own detail
fails with the typed problem, a list row or child card degrades alone, and a
finished run reports none, having no live question left. Answers
arrive via `POST /v2/runs/:id/interactions/:id/answer`. The daemon commits the
resolution before handing the answer to the run. The run records
[ordinary replies](#questions-to-the-user) separately.
Before committing anything, the daemon checks the answers against the pending
question (one schema owner, `interactionAnswerSetViolation`): a row for a
question the interaction does not have, two rows for one question, or a row
with neither a non-blank selected label nor non-blank free text is `rejected`,
and the question stays pending and answerable. Answering only some of the
questions remains valid, and an empty answer set remains the caller's explicit
decline. The daemon commits the resolution. For a clarification the engine
closes the question with `interaction.withdrawn` and reason `declined`.
The harness gets no answer. Selected
labels are passed on as given, neither matched against the options nor counted;
the harness gives them meaning (the Codex relay approves only one exact approval
label and declines anything else, and Claude receives the labels joined as its
answer text), while `claudexor follow`, the macOS card and ACP offer only the
listed options and one of them for a single-choice question. `delivered` means
the resolution was committed and handed to the run's live interaction waiter; it
does not prove that the harness process read it. If that process closes at the
same moment, the stored resolution stays `answered` while nothing reaches the
CLI. A pending row that no live waiter in this daemon holds is released as
`interrupted` and answered `not_found`. The Claude adapter writes the native
answer only for a set with rows that passes the same check; any other set gets
the benign decline. `claudexor follow` and the macOS card take one line of text
per question and send it as typed when it is not blank; multi-line free text
needs the HTTP answer or `claudexor_answer_interaction`.
TTY delivery uses the same exact choice grammar as plan questions; it never
coerces a numeric prose prefix or multiple picks for a single-choice question.
After daemon restart an unresolved question becomes interrupted rather than
resurrecting a dead in-process continuation. `interaction_timeout_ms` is one
finite-or-disabled policy: absent uses the 15-minute default, a positive value
sets automatic expiry, and `null` disables automatic expiry. A real finite
expiry becomes a benign decline (`interaction.timeout`) so the model can
continue with stated assumptions. With expiry disabled, answer, Cancel/abort,
the run's outer deadline, terminal cleanup, daemon restart, or registry release
still ends the wait; those releases must not be relabeled as timeouts.
Adapters can also revoke one obsolete native request without cancelling the
run: a runtime-only per-request abort signal releases the durable interaction as
`interrupted`, clears the wait and never authorizes a late answer. The engine
announces that withdrawal once as `interaction.withdrawn` without a reason, so
`claudexor follow` and the macOS card close the obsolete prompt instead of
letting it block the next question; an answer accepted in the same tick is
disclosed as `interaction.answer_discarded` (`request_withdrawn`).
A question's `delivery` says how its asker waits: `blocking` (Claude questions,
Codex approvals, every historical row) holds the native tool call as above;
`async` (Codex `request_user_input_async`) holds nothing. An async question
neither suspends the inactivity watchdog nor refuses live messages, still counts
as `waitingOnUser` attention, and makes `asyncQuestionsOnly` true only while every
pending question is async, so a blocking one is never hidden. Codex raises one per
root native item; its text stays a visible message that answer assembly never takes
as answer material, even in a turn with no other text. If the asking turn is
still active, the adapter tries to send the answer to it (client message id
`interaction-answer:<id>`, one `interaction_answer_steer` receipt per send). That
turn's end withdraws it, a sub-agent's question is not answerable, and silence,
expiry and the run's end send nothing. When the answer surface itself fails, the
channel rejects with
`InteractionChannelError` (cause kept) instead of a decline: a question it never
registered is not announced, and the adapter records why it went unanswered.
Declined/timed-out interactive flow-control tools are benign timeline events,
never blocking tool errors. A Claude `AskUserQuestion` error result stays a
neutral record with its native detail and the session input Claudexor held when
it read the question, never the user's decline. When the adapter itself cannot
obtain or send an answer, an `interaction_answer_unavailable` status names why,
with the request and tool-use ids. Only the no-channel and failed-channel
denies tell the model so; after a closed process, a response the session's
`ChildStdin.send` reports unwritten (the child had exited, or the pipe refused
the write) or a request read after stdin closed, the model sees at most the
CLI's own error. If such a deny cannot be written either, a second status
follows for it.

Delegate children use this same interaction contract. A parent/list child
summary may carry `waitingOnUser:true`, but it does not own the question body;
the macOS client therefore performs a coalesced fresh child-detail read even
when that child had been hydrated earlier, renders the answer against the child
interaction's canonical `runId`, and exposes a truthful retry if the detail read
fails. Answer delivery remains the same commit-before-delivery child endpoint above; no
parent-side proxy or app-local interaction state is introduced.

`/v2/setup/jobs` (create / status / snapshot / events / cancel / reconcile / extend)
is the native-login setup surface for Codex, Claude, Cursor, Antigravity, and Grok Build.
The same effective setup-login projector feeds `/v2/harnesses`,
`/v2/agent-capabilities`, and create admission. Its current producers always
emit their own `setupLogin` property; omission remains a legacy-wire fact.
`in_app` maps to daemon transport, while `external_terminal` maps to the
existing `client_pty` attach path. The full CLI and packaged daemon bundle
share that exact attach owner: the latter reserves only `setup attach <jobId>`
as an alternate role, and malformed `setup` input exits with usage status 2
before daemon startup. Profile-required and platform-cardinality validation
runs before any terminal capability probe or durable mutation.
Readiness and
secret writes remain in their existing doctor/auth-readiness and secret services;
setup does not duplicate them as jobs. Jobs expose a required typed phase, coarse state (including
`timed_out` and `interrupted_unknown`), deadline, and typed terminal outcome.
`GET /v2/setup/jobs` accepts schema-validated `harness`, `action`, `active`, and
`limit` filters. Setup SSE carries complete authoritative job snapshots from the
global SQL event ledger. Each event has an opaque cursor plus the exact request-relative
`previousCursor`; global sequence gaps are valid, while a broken cursor chain,
duplicate/regressive frame, malformed payload, or EOF without terminal evidence
requires a resnapshot.
`POST /v2/setup/jobs/:id/reconcile` clears an unconfirmed replacement fence only
after the daemon proves the recorded process group empty. Unknown or nonempty
state remains a typed refusal and cannot be bypassed by creating another job.

Native login specs are a shared `{binary,args,displayCommand,loginMode}`
contract. The adapter manifest owns the only duplicate-prone input fact as
`managed_login.stdin = none | pipe | terminal`; command argv, flow, and vendor
window remain in the native-login registry. **Codex's primary flow is typed device-code over the official codex
app-server, with NO Terminal (D-17):** the sealed manifest carries
`loginMode: "device_code"` + `appServerFlow: "chatgptDeviceCode"` and the args
`codex -c cli_auth_credentials_store=file app-server --stdio` in its dedicated
`CODEX_HOME`. The runner hosts that app-server inside the SAME detached process
group the Terminal flow uses, drives `initialize → account/login/start
{chatgptDeviceCode}`, and surfaces `{userCode, verificationUrl}` on the JOB
SNAPSHOT via a read-time projection (see below), then waits for
`account/login/completed` before exit 0 → the unchanged native verification
runs. The request `loginFlow` selects the secondary app-server
`browser_callback` (`account/login/start {chatgptDeviceCode}` → `chatgpt`
authUrl) or the legacy Terminal `browser_redirect` (localhost callback). Claude
(`claude auth login`, the claude.ai subscription route with no version-varying
flag) and Cursor (`cursor-agent login`, or `agent login` through a verified
Cursor `agent`) use daemon-hosted URL disclosure; Claude
accepts its one-shot completion input over the transient sidecar, while Cursor
self-completes by vendor polling. Antigravity uses the same disclosure/input
shape but declares terminal stdin because the vendor rejects a plain pipe.

**Typed capability probe, no stdout regex:** JSON-RPC Method Not Found on a
required login RPC maps to `device_auth_unsupported`. Invalid Request is an
ambiguous sign-in failure with [inspection guidance](INTEGRATIONS.md#codex-app-server-compatibility),
not a capability miss. The daemon offers the legacy Terminal
`browser_redirect` handoff only on a confirmed Darwin engine. The handoff still
probes `codex login --help`, shows the URL/one-time code, and records a bounded
ANSI-stripped failure tail. The platform restriction is on the daemon opening
Terminal; direct CLI and `client_pty` logins remain governed by their own
platform/command support.

**Transient login disclosure (event-store authority, INV-146 engine credentials):** the one-time
`userCode` and every captured sign-in URL ride ONLY a transient
`runner-devicecode.json` sidecar the runner writes and a read-time overlay on
`ControlSetupJobSnapshot` / `ControlSetupJobEvent`; they are NEVER fields of
the durable `ControlSetupJob`, never logged, and never written to the durable
result receipt (the event ledger records only THAT something was disclosed, via the
`awaiting_user` transition). The sidecar is removed on terminalization so the
disclosure stops projecting. Snapshot/event schemas accept the overlay for any
active login job in `awaiting_user` — codex app-server flows carry a
`userCode`; the daemon-hosted `url_disclosure` (cursor) and
`url_disclosure_with_input` (claude, agy) modes carry the captured `oauth_url` /
`oauth_url_input` sign-in link with an empty code. For
`url_disclosure_with_input`, the user's pasted completion value arrives via
`POST /v2/setup/jobs/:id/input`, rides a one-shot transient
`runner-input.json` sidecar to the vendor CLI's stdin under the same
transient-only rule, and a second submission conflicts instead of replacing
the first. Stateful UI clients replace the overlay from each authoritative frame,
retain it only across a bounded same-job Extend/reconnect transition, and clear
it on Cancel, detach, terminal/non-awaiting state, final stream loss, or poll
failure. Every point response and SSE event must identify the setup job named
by its request; cursor and sequence then fence ordering within that job.
Every machine fallback and UI continuation takes its credential `profileId`
from the server-owned setup job, never from the sheet or caller that happens to
be observing it.
CLI login follows the declared disclosure flow for each accepted daemon job.
URL-only flows wait without requesting a code; URL-plus-input sends the pasted
value to that exact job. Before each atomic URL replacement the worker checks
the exact bytes it last published. A missing or changed file stops corrections.
On `EPERM`, `EACCES` or `EBUSY` during this check or rename, it removes the
private copy before waiting to retry (75 ms total per login). Failed cleanup
stops further copies. A refused rename preserves the old link.
A read ending partway through a recognized terminal CSI sequence leaves the
link open for the rest of the URL in the next read.
`--json` returns one disclosure or terminal object: a disclosed active login is
not a completed login. Repeating the same login command while its target remains
active reuses that job; after termination it starts a new login, so machine
observers poll the returned job ID instead. The remote Mac view observes that
same exact-job lifecycle through its selected GatewayClient, preserving its
connection/action lease and keeping Close distinct from Cancel.

The daemon writes a private runner manifest; the device-code runner is launched
DETACHED (no Terminal, not macOS-gated), the Terminal fallback via
`open -a Terminal`. In both the runner executes the absolute vendor binary,
scrubs provider credentials, and atomically records
PID/kernel-start/process-group and result sidecars. A vendor that reads its
pasted code only from a terminal (agy) is the one exception to a bare exec: the
runner interposes the system terminal helper it probes for (`expect`, else
util-linux `script`) on POSIX, or the adjacent probed ConPTY helper on Windows.
The exact resolver requires a regular helper plus a bounded protocol probe,
derives argv from the sealed words, and preserves the vendor exit status. An
absent/unsupported helper refuses with typed 409 and names the external-terminal
route; a failed helper probe is a retryable typed 503. The runner resolves the
same backend again immediately before spawn, so a post-admission change becomes
a durable typed transport failure rather than a false vendor exit. The vendor's OWN window, when shorter than the engine's, becomes
the job deadline and cannot be extended — delivering the pasted code raises a
bounded exchange floor so the clock cannot cancel a sign-in that succeeded. It never receives or
persists a vendor token or credential file. Apart from the bounded, ANSI-stripped, secret-redacted diagnostic tail a
FAILED codex login persists, vendor output is not copied into durable logs, and the Terminal fallback stays open on the result until the
operator presses Return. The daemon fsyncs an immutable executable/argv
authorization and one-use permit before the detached runner may spawn. The
runner's hash-bound result is committed as a setup event before verification. For a
DEFAULT-store login, exit zero enters a fresh, source-targeted native probe
followed by an isolated same-harness capability smoke over the normal adapter
stream; only the exact `vendor_native` / `native_session` route may pass.
One silent effort-omission status may precede `started` for the smoke's explicit
null effort preference. It remains preparation evidence in the stream digest;
the native `started` event alone supplies credential route/source proof. Repeated
pre-start preparation, other pre-start activity, and events after completion still fail.
Another provider, an API key, tool use, external context, or workspace mutation
invalidates the receipt. No plan-tier, entitlement, quota, or zero-cost
inference is part of this proof. A PROFILE-targeted login (INV-135:
`profileId` on the create request; the sealed manifest carries the profile's
canonical scoped config dir, and the runner exports it as
`CLAUDE_CONFIG_DIR`/`CODEX_HOME`) verifies against the PROFILE's own doctor
probe instead — the same truth `claudexor profiles login` uses — and honestly
skips the capability smoke, which attests only the default route; the job
schema's success invariant is scoped accordingly.

Login launch has a 10-second watchdog and a 15-minute deadline where the
ENGINE owns the window; a vendor that caps its own sign-in (Antigravity's
sixty-second paste window) has that shorter deadline published as fixed, and
Extend refuses it with a typed 409 until a delivered code replaces it with the
bounded exchange grace. For engine-owned deadlines Extend adds 15 minutes
without a cumulative limit. For a deferred `client_pty` attach, the
persisted job deadline remains the mutable authority across extensions; the
immutable manifest instead seals a 10-second permit window measured from the
actual runner start, and the daemon refuses to issue that permit after the
persisted deadline. Duplicate create for the SAME target store
(default, or one profile) returns the same active action instead of launching
a second Terminal; a create naming a DIFFERENT target while a login is active
refuses with a typed 409, and a conflicting active mutating
action is refused. Cancel is asynchronous. Cancel/timeout sends TERM and, after
five seconds, KILL only when PID + kernel-start identity still matches; an
unproven identity is never signalled or called cancelled.

On **win32** the same contract holds through platform-shaped mechanisms.
Kernel-start comes from the process creation time (`GetProcessTimes`, read
through the absolute System32 PowerShell), so a recycled PID compares DIFFERENT
exactly as it does on POSIX. This lane, the daemon writer lease and,
asynchronously, `gc release-preparation` for a held PID-only writer (there a birth
only refuses or drops that PID as a basis) enable that reader.
With a recorded daemon birth,
`claudexor daemon stop` and an admitted runtime-replacement `claudexord --stop`
may, after the grace window, force-terminate that one daemon process (not its
tree) while its birth still matches; a birth that cannot be read withholds the
signal. Every other consumer keeps the fail-closed default, where a win32
identity stays unprovable and no signal is sent. For this lane, Windows has no
process group and no cooperative TERM, so both escalation steps are one
`taskkill /PID <leader> /T /F` of the recorded leader's tree, issued only while
that identity still owns the PID, and emptiness is the LEADER's identity being
gone afterwards — a leader-death proof, weaker than the POSIX group-ESRCH proof
and recorded as such. Native executables and standard npm Node entrypoints use one launch
description; Node entrypoints preserve the vendor script and its interpreter
arguments instead of passing prompt text through a command shell. An unknown
custom batch file is not silently reinterpreted as a standard npm launcher.
Terminal-stdin setup wraps that resolved invocation with the adjacent ConPTY helper
only after its real `--probe` succeeds; doctor/quota print probes instead use
a detached, console-free runner with piped stdin closed immediately. A null
device is insufficient because the vendor treats character devices as interactive
input. Their bounded reaper
and passive registry retain normal cancellation and unconfirmed-child custody.
An ordinary daemon
stop/restart no longer terminates an awaiting-user login runner (that regression
killed the operator's own pending login in the 2026-07-21 incident); explicit
`setup cancel` and the login deadline's timeout escalation are the only signalling
paths. Group probes keep polling within the existing grace through transient
uncertainty (including macOS exit-time permission errors); only proven emptiness
closes the credential-mutation window. Persistent uncertainty stays unconfirmed.
Restart consumes an existing
terminal result first, then adopts a live runner only on positive evidence — a
matching durable handle, the same leader identity, and a nonempty process
group; a proven-dead group with no receipt is the unrecoverable
`cancelled_on_restart`, and identity uncertainty stays fail-closed as
`termination_unconfirmed`. A capability smoke with no durable completed receipt
becomes `interrupted_unknown` and is never auto-replayed. Terminal outcomes distinguish
`completed`, `not_supported`, `launch_failed`, `command_failed`,
`auth_not_ready`, `capability_verification_failed`,
`credential_route_mismatch`, `timed_out`, `cancelled_by_user`,
`cancelled_on_restart`, `interrupted`, `interrupted_unknown`, and
`termination_unconfirmed`. `interrupted` records a live monitor proving the
recorded group empty without a result; `cancelled_on_restart` describes that
evidence during restart reconciliation.

The global SQL event ledger is the only setup lifecycle and event authority;
the existing setup reducer and lifecycle binding consume that generation. Per-job `0700` directories under the daemon data root contain
only runner manifest/state/result/permit/launcher artifacts. There is no
per-job `job.json`, `events.jsonl`, metadata snapshot, or imported v1 registry.
Unreadable setup state fails closed; operational artifacts cannot reconstruct or
override lifecycle truth.

Every endpoint is loopback + bearer-token guarded. Apply endpoints deliver a
Git run's object result (`meta.git_result`) whether or not `final/patch.diff`
was rendered, the exact patch behind `final/patch.diff` for a run recorded
without one, or the digest-bound manifest for copied-file work; read-only modes
without an applicable result return a real error instead of local fake apply
state.

`POST /v2/runs/:id/control` is capability-based. The implemented verb is `cancel`:
daemon abort closes the active harness stream and the process helper sends a
cooperative interrupt with hard-kill fallback. (The former `interrupt` control
kind was deleted as a fake knob — it mapped to the same daemon cancel.)
On seeing a finished parent, even mid-cascade, the route calls
`deferredMessageStop` before waiting for children. For live runs the daemon
does the same immediately after signalling the run. Both hold a waiting
draft or take over a hold for unknown process custody. The daemon fences
the draft in memory before saving the hold synchronously. Promotion rechecks
the fence inside its acceptance transaction. Each Stop retries an unsaved
hold. Child polling and the wait for observed publishers (including immediate
repair) share ten seconds from request handling. At expiry Stop starts no more
polls and reports unconfirmed work. Reads in progress and publication can
finish later. Shutdown fences first, aborts and drains
runners even if its holds fail, and reports an unconfirmed drain in that case. See
[Stop responses and draft recovery](INTEGRATIONS.md#observing-and-directing-an-existing-run).
Live
input into a running attempt is its own typed surface,
`POST /v2/runs/:id/messages`, described under "Live messages into a running run"
below; the former `/runs/:id/input` endpoint and `RunInput` DTO stay deleted (a
stub that always answered `unsupported` was dead code, not a channel).

A run blocked by the winning candidate's `NEEDS_HUMAN` findings (reviewer
escalation, protected-path change, critical-risk diff) retains lifecycle
`succeeded` with review-blocked outcome facts, projected as `run.blocked`.
Its findings surface inline on the blocking turn and in the
run-filtered workspace's Outcome facts (there is no separate Review Queue
screen). The gate is winner-only and fail-closed: losing candidates' findings
are disclosed run evidence that never blocks the selected deliverable, while a
winner missing its review evidence record blocks exactly like an escalated
one. The human decision is a typed server action:
`POST /v2/runs/:id/decision` records `accept_risk` / `override_needs_human` as an
auditable, result-digest-bound record in the owning partition generation. The single-owner
Control API apply gate reads that authority; the mirrored
`arbitration/operator_decision.yaml` remains a compatibility projection for
artifact readers. `accept_clean_patch` delivers through `verifyAndDeliver` and
`rerun_with_feedback` enqueues a follow-up run. A mutated result invalidates the
override. UI must not fake local accept/unblock state.

The CLI resolves a run for `inspect` from any cwd: the project store, the user Ask
and one-shot stores, then the run registry of an already-running daemon. Read-only
lookups (`inspect` and the MCP status, inspect and result tools) never auto-start a daemon,
so a typo'd id cannot launch one; `apply` is server-owned delivery and starts it
like the acting paths (`agent`/`best-of`/`create`, `decision`). A local hit never
consults the daemon. Its artifacts can describe the deciding try but not the
original route request or whether the run is still live. A nonlocal hit uses
the route receipt, if valid, from the same run detail that located the artifacts.
Only the run registry's own 404 (the run-detail route's `http_404` problem) from a
running daemon reports `no such run` (`run_not_found`), naming
the store that answered when it has an identity ([engine store identity](#engine-store-identity)).
Other recognized outcomes keep typed codes: `invalid_argument` for a malformed id;
`daemon_unavailable` when no daemon is reachable (runs from other projects were not
checked) or the connection drops before the whole answer arrives; the daemon's own
problem code for any other error answer, including another 404;
`invalid_service_response` for an invalid success body or a recorded run directory
that is not an absolute `runs/<id>` path of a run store; `run_not_materialized` with
the state for a known run without a run directory; and `run_artifacts_unavailable`
with the state and recorded path when that directory is missing or unreadable. An
error answer that is not a control problem (for example a non-daemon 404 page) has
no `code` and names only its HTTP status. The lookup validates only the detail
fields it uses (`summary.state`, `summary.runDir`), so additive same-major fields
elsewhere do not fail it, and a known problem keeps its recovery fields when it
carries extra ones; a run state this CLI does not know is still
`invalid_service_response`. The CLI reads exactly the recorded directory, so a job
id the daemon knows resolves to its run.

A successful run can be applied when its requested review passed or its frozen
`review_requested` is explicitly false and its review result is `not_run`.
Historical absence preserves the review requirement. Independent failed checks,
policy findings and unfinished work still block; the existing patch-bound risk
override remains separate. A clean cross-family verified review is sufficient
verification even without a deterministic test gate.
`DecisionRecord.verification_basis` (`none | deterministic_checks | cross_family_review | both`)
records actual evidence, so permitted unreviewed work never claims approval and
a no-test reviewed run never claims tests passed. Immediately before any envelope patch
mutation, the delivery-owned `verifyAndDeliver` service runs the FINAL
VERIFIER: the patch is applied onto a
FRESH worktree at its own base sha and the deterministic gates re-run there,
recorded as `DecisionRecord.final_verify`
(attempted/applied_cleanly/gates_passed/reason). In-place turns are exempt
(their diff was produced against the LIVE tree; a bare snapshot worktree has
no gitignored deps and would false-block green work), and the re-run is only
meaningful for gates that are HERMETIC to the checkout — a gate that depends
on non-committed state (e.g. an installed `node_modules`) will fail on the
verify tree and block the run until made hermetic or overridden.
A failure BLOCKS the run with a typed `verification` failure; the apply gate
refuses a patch that failed to apply on the verify tree outright (no override
can make an unappliable patch deliverable), while failed verify GATES can be
overridden through the same accept_risk path as any blocked run. The verifier
FAILS CLOSED on its own infrastructure errors (`applied_cleanly: null` after
an attempt — worktree add failure, git timeout, unwritable tmp): the run
blocks exactly like a proven failure, and because it is an infra failure
rather than a proven conflict, accept_risk on the blocked run may override
it. Risk overrides are honored ONLY on blocked runs, everywhere.
Deterministic-first: the verifier spends no model tokens. Cross-family verification requires each
reviewer family's route proof to be OBSERVED, not an argv echo: claude reports
its model in the stream, and codex (whose `--json` stream omits the model)
recovers the model it actually ran from its own session rollout transcript
(`observed_model_source: "transcript"`), taken only from the `turn_context` of
the turn the app-server stream started (`native_turn_id`), so on a resumed
session an earlier turn's model never stands in and a later goal turn's record
does not displace it. An unobserved reviewer stays
`accepted_model_arg` and does not satisfy the cross-family gate. For `ungated` /
`review_not_run` outcomes without a recorded opt-out, the apply gate states the real path forward (add a gate
or obtain a verified review) — the risk override applies only to `blocked` runs.
The derived `ApplyEligibility` verdict is delivery-state aware: it consults the
effective `RunApplyState` BEFORE the pre-delivery gate, so a change already in
the live tree answers a terminal `already_applied` (and a deliberately reverted
one `reverted`) with no `requiredAction` — never "run a fresh final check" for
finished work. A failed run's unapplied patch reports the failure even if an
earlier candidate had blocked review or failed checks. Apply points to diagnostics
and any retained output; see [unverifiable costs](INTEGRATIONS.md#account-credit-consent).
Because a review-`blocked` run skips the FinalVerifier by
construction (`final_verify: null`), a hash-bound `accept_risk` /
`override_needs_human` decision does NOT dead-end that verdict: the read-only
projection reports `verify_pending` and stays eligible, and the fresh final
check runs just-in-time on the apply path (the same gate, now handed the fresh
verifier result) — a mechanical conflict there still fails closed.
The versioned project config owns restriction-only approval globs under
`constraints.protected_paths` (empty by default). The schema accepts only
canonical repo-relative forward-slash globs, rejecting absolute paths, dot
segments, traversal, and backslashes. The orchestrator freezes the parsed list
into `TaskContract.constraints.protected_paths`; any matching create, modify,
delete, or either side of a rename escalates the completed run to a human
decision before apply. Per-run approvals never narrow this list.

Before a mutating turn starts, the daemon promotes an `in_place` project thread
with configured project protected paths one-way into the existing persistent
isolated-thread workspace. The promotion, worktree path/base, and invalidation
of native sessions from the former live cwd are one engine-store mutation;
the next lane receives the bounded continuation packet. The run can finish and
produce a patch without changing the project tree, while the existing typed
thread Apply decision remains the only delivery authority. A direct agent
embedder that requests `inPlace` against the live project root fails before
adapter spawn and must provide a distinct isolated execution root.

`TaskContract.constraints.auto_protected_paths` is instead derived from configured
deterministic gates. Existing auto-protected gate/test path edits block unless
the run carries a typed `protected_path_approvals` entry for the matching glob
(CLI: `--allow-protected-path`). Those approvals are scoped only to
`auto_protected_paths`; they do not suppress config-owned protected paths or
built-in critical/security path gates such as `.github/workflows`. They are
accepted only from the run request surface — plans and repo config never carry
approvals.

### Questions to the user

A clarification belongs to the conversation (INV-137). The adapter marks
Claude's `AskUserQuestion` and Codex's `request_user_input_async` with
`clarification`, identifying the process and native call. Permission requests,
command and file approvals, MCP approvals and elicitations, and offers to retry
stay local to the action. Only their answer counts enter interaction events.

The daemon can return `delivered` before the run writes its journal. The run
records the user's exact choices and text in `interaction.answered` in
`events.jsonl` before passing them to the adapter. The SQL event copy keeps
only the count of answers. The CLI and Mac history show that Claudexor
accepted the answer. Native receipt is a separate fact.

A failed write or durable copy withholds the reply. A best-effort
`interaction.answer_discarded` carries the reply and the reason
(`journal_failed`, `run_cancelled`, `request_withdrawn` or `timed_out`).
It appears as a warning and leaves later questions open. A handover combines
both lines into one exchange. An explicit empty answer set or Stop while the
question is open records `interaction.withdrawn` with reason `declined` or
`run_cancelled` respectively. A reply racing Stop can still have a discard
record. If the log ends at the question, for example after a crash, the
reply remains unknown.

`run-exchanges.ts` reads this log for thread packets, evidence indexes, native
resumes and later attempts. Each list names the attempt and keeps the question,
header, ordered options and reply with their original whitespace. Replies follow
journal order and grant no permission.
A resumed session skips replies proven by the asking call's successful
result or a delivered or echoed Codex steer. A question from another
attempt can appear in both the replacement's prompt and its next resume
because the prompt supplies no native receipt for that question. When the user gave
both labels and free text, the native reply carried only the text, so the
handover keeps both. Claude keys replies by question text. Identical questions
share one field with a line per reply, labeled by ID and header. The handover
keeps them because a receipt for that field cannot confirm each reply.
A refused send or Stop is identified. A reply after
expiry or withdrawal is marked late and settles nothing.

Retries and pre-work account changes keep the exchanges in the prompt.
A fallback, repair, checkpoint continuation, synthesis, Council merge or
Deep Scan reducer gets the exchanges of the attempts it follows. Parallel
candidates, drafters and scouts receive no answers from one another.
Reviewers receive no clarification history. Questions do not change progress,
account selection or permission decisions.

One run's list has 2 KiB plus notices. Cuts shorten questions before answers
and name the log. An empty `context/user-questions` file signals a question.
A complete terminal read records `asked_user` and `unaccepted_move`. Missing
flags (an older version, a crash or an incomplete read) leave the facts unknown.
Older logs have only answer counts; the two exact tool names identify these
questions. The first resume after an upgrade may repeat one such question
because the earlier log did not identify the asking process.

### Live messages into a running run

`POST /v2/runs/:id/messages` places a message into a run's ACTIVE agent
attempt while it runs (the nanny's correction that used to wait for the
terminal or cost a cancel+restart). The body is `{text, expectedAttemptId?}`
(1..65,536 UTF-16 code units, delivered exactly like every prompt
ingress), the `Idempotency-Key` is REQUIRED and IS the message id, and the
route is served through the durable delivery ledger (`run.message`): a replay
under the same key returns the recorded receipt, a different body under the
same key is `409 idempotency_conflict`, and a command left non-terminal by a
daemon restart answers `409 delivery_interrupted`. HTTP carries only transport
facts (404 unknown run, 501 no service, 400 malformed/too-long/missing key,
409 idempotency, 500 receipt-save failure); EVERY typed outcome is HTTP
200 — deliberately unlike the answer and control routes — so a client reads
`outcome`, never the status code. The protocol major stays 3; clients discover
the route by its row in `GET /v2/operations`.

Three boundaries are reported separately and never conflated:

- **Daemon admission** — the run's `events.jsonl` gets a `message.accepted`
  row, and the route awaits its landing, durable copy included, BEFORE any
  native dispatch. When that landing fails, nothing is sent and the receipt is
  `rejected` with reason `admission_persist_failed` (a new key is needed to try
  again).
- **Native acceptance** — outcome `accepted`: the harness's documented
  acceptance boundary was observed (Codex: `turn/steer` returned `{turnId}`,
  carried as `nativeTurnId`; Claude Code: the `command_lifecycle queued`
  frame for the message's uuid); consumption is unproved. No second row is
  written: the receipt is the answer and replays under the same key.
- **Native consumption** — outcome `delivered`: a correlated native
  consumption event was observed (Codex: the `userMessage` echo whose
  `clientId` equals the message id; Claude Code: the `--replay-user-messages`
  echo `{type:"user", isReplay:true, uuid}` or the `command_lifecycle started`
  frame for that uuid) and a `message.delivered` row closes the
  message. Obedience is still unproved — the model may ignore the text. The
  receipt reads `delivered` only when the echo reaches the adapter before it
  answers; for Codex `turn/steer` replies first (the echo followed 2.9 s
  later in the 0.156.1 recording), so the usual receipt is `accepted` and the
  echo then surfaces as the adapter's status event with code live_input_delivered — a
  `harness.event` timeline row carrying `message_id` and `native_turn_id` —
  which a client reconciles against its message id. No `message.delivered`
  row is written retroactively for an already-answered receipt.

Every non-delivery closes with a `message.refused` row carrying `outcome` and
`reason`: `rejected` (an explicit refusal of THIS submission: a vendor RPC
refusal on a still-active turn `rpc_refused`, a caller error `multi_attempt`,
or `admission_persist_failed`), `not_active` (no eligible target before
dispatch: `run_terminal`, `no_live_session`, `attempt_mismatch`,
`no_active_turn`, `interaction_pending`), `unsupported` (no live-input channel
for this harness/transport/run scope: `no_live_session` for an adapter that
declares `none` or lacks `message`, `thread_bound` for a thread turn), and
`delivery_unknown` (the message MAY have landed: `transport_lost`,
`response_timeout`; a receipt-save failure is the ledger's 500).
`accepted:false` on `delivery_unknown` never means "safe to resend under a new
key" — reuse the key to read the recorded verdict. A receipt with a closing row
(`message.delivered` or `message.refused`) is returned only after that row has
landed; one that cannot land answers 500 `message_receipt_unavailable`. Reasons come from adapter
and registry state only, never from vendor prose (INV-049). The payload of
every `message.*` row is `{message_id, attempt_id?, harness_id?, outcome?,
reason?, live_input?, native_turn_id?, text_sha256, text_bytes, text, title}`;
the retained SQL event copy in the owning partition drops `text` (like the
`run.created` prompt digest), the per-run `events.jsonl` keeps it, and the
timeline shows it as the row detail.

The daemon's in-process `LiveInputRegistry` (`packages/daemon/src/live-input.ts`)
is the one live-handle owner, fed by the orchestrator at the agent attempt
scope through `RunInput.onLiveAttempt` (a LIVE session-id getter, because a
native transient retry mints a new session id per try) and released in that
attempt's `finally`; `dropForRun` runs beside the interaction registry's on run
terminal. Its decision order: an unknown-and-terminal run → `not_active`
(`run_terminal`); a thread turn → `unsupported` (`thread_bound`: the
continuity packet would lose the message, INV-137); no live attempt →
`not_active` (`no_live_session`); several live attempts (race `n>1`) without
`expectedAttemptId` → `rejected` (`multi_attempt`); a mismatching
`expectedAttemptId` → `not_active` (`attempt_mismatch`); a pending interaction
→ `not_active` (`interaction_pending`) with NO vendor write, since a steer
beside an open `AskUserQuestion` would neither answer it nor be a work tool
(INV-048); an adapter without `message` or a profile of `none` →
`unsupported`; no native session yet → `not_active`; otherwise the adapter's
verdict passes through 1:1. Candidate attempts (including the synthesis
attempt) and the read-only ask/plan/report attempts register; reviewer lanes do
not and therefore answer `not_active`.

Steering lifetime is attempt-local: a native transient retry keeps the
registration (the getter follows the new session), while a convergence
attempt, an Exact Retry or a `rerun_with_feedback` run is a new attempt that
never re-injects earlier messages — the message was addressed to a session,
not to the task. Three disclosed residuals: a receipt that lands after the run's
terminal commit (the adapter answered late) is file-tail-stamped into
`events.jsonl` (`message.*` rows are in the post-terminal audit allowlist next
to `control.*`, so terminal-authority validation accepts them) — durable and
visible on the next timeline read, but the live SSE push for that row is
missed. A closing row waits for publication. A failure to record it answers
`500 message_receipt_unavailable` even if the message landed. A consumed steer is not inactivity-watchdog progress until the
model's next output, so a message into a stalled session does not prevent its
timeout.

The channel is a per-adapter declaration, not a doctor probe:
`HarnessCapabilityProfile.live_input` (`mid_turn` | `next_tool_boundary` |
`none`, default `none`) is projected as `liveInput` on the `CatalogHarness` row
of `GET /v2/agent-capabilities`, and an adapter that declares a channel implements
`message(sessionId, {messageId, text})` beside `cancel`. Codex declares
`mid_turn` (app-server `turn/steer` against the snapshotted active turn; a
turn gap answers `not_active`/`no_active_turn`, an app-server without
`turn/steer` answers `rejected`/`rpc_refused`). Claude Code declares
`next_tool_boundary`. The adapter writes a user frame with the message id as
`uuid`. A `command_lifecycle queued` frame means accepted (about 10 ms in the
2.1.283 recording). A replay echo, a started or completed lifecycle frame, or
a result naming the id in `user_message_uuids` confirms delivery once through
`live_input_delivered` with `message_id`. The managed 2.1.281 pin carries the
same frames and flag. The two recordings under
`packages/harness-claude/fixtures/stream-json/recorded-live-*` cover pickup
after a tool batch and a message sent during final text that runs as the
next native turn. Its `system/init` emits `native_turn_started`. Each result
reports the increment in cumulative `total_cost_usd`. The last accepted
result supplies the primary answer.

The adapter holds stdin open for a written message awaiting a receipt, a
queued or started command, or a run-owned background task between
`system/task_started` (`is_backgrounded: true`) and `system/task_notification`.
Once command identity is known from a lifecycle frame naming the prompt or a
result naming only foreign commands, an earlier session result contributes
usage and a `foreign_result` status even after stdin closes. The adapter waits for the prompt's own
result or terminal lifecycle. An unnamed error ends an open prompt. On CLIs
that supply no command identities, the first result ends it.

One quota case closes stdin even with pending work. The native turn's latest
`rate_limit_event` must be `rejected` or `blocked`, followed by the session's
own command result with `is_error: true` and `api_error_status: 429`. A
warning, stale limit or foreign result neither closes stdin nor authorizes an
automatic continuation. EOF stops new
input. The adapter still drains output and collects late receipts until the
stream ends. Already-written commands can still run. EOF alone establishes
neither process exit nor completion of a background task.

If no queued frame arrives within two seconds, the write has unknown delivery
(`delivery_unknown` / `response_timeout`). An unreceipted write at session
close yields `delivery_unknown` / `transport_lost`. A later `queued` frame for that write
adds one `live_input_accepted` status to the timeline; only `live_input_delivered`
confirms consumption. Neither receipt sends the message again. A cancelled, discarded or
refused lifecycle before consumption emits `live_input_refused` and leaves
the run active. A one-shot argv run (no interaction channel; never
the daemon's shape) has no live session and answers `not_active`/`no_live_session`. Cursor declares `none` (no
persistent live-input channel: its prompt is piped once, then EOF); agy,
grok, opencode, copilot and raw-api declare `none`. MCP exposes the existing channel
through `claudexor_run_message` (see [MCP controls](INTEGRATIONS.md#observing-and-directing-an-existing-run)).
There is no CLI message verb yet (`claudexor follow` is the later surface), and the
ACP server's `session/prompt` on an active session is refused rather than
bridged into a steer.

### Live-tree mutation paths

Every path that can mutate the live project tree is enumerated here with its
fence (Bible INV-113); an unlisted mutation path is a release blocker:

1. **Envelope delivery/apply** — `POST /v2/runs/:id/apply` and CLI
   `claudexor apply` both go through the delivery-owned `verifyAndDeliver`:
   the shared apply gate authorizes the run, a fresh verifier checks the
   result, and an unchanged target preimage is required before mutation.
   A Git result (base tree B, candidate tree C) has one delivery owner at
   every size and runs no Git merge machinery. It first imports what the
   user's repository lacks from the project object store
   (`cat-file --batch-check` for the start objects, then
   `rev-list --objects --missing=print` round by round); objects travel by
   hard link on one filesystem, otherwise as one pack staged inside the
   destination's object directory (a `tmp_*` entry Git's own prune reclaims
   after a crash) and published there by rename, so the store and the
   user's repository may sit on different volumes. It then composes B..C
   onto the current target T (a snapshot of the worktree, untracked files
   included) in a temporary index with `read-tree -m -i --aggressive B T C`.
   Only when the two `--no-renames` path lists share a path, or the read
   leaves one unmerged, does the full `git diff --raw` record listing run
   (under the repository's own rename/copy settings): the unmerged paths,
   plus rename and copy endpoints the target changed, get their exact
   records, regenerated per pairing component and set-checked
   (`delivery_pairing_mismatch` otherwise), and applied once with
   `git apply --cached` onto T's entries. Everything either side changed below
   such a path travels with it (a directory that became a file takes the
   deletions under it; revert composes the other way, so a file that became a
   directory is revertable by the same rule), except what both sides changed
   alike. Those plain records come from two trees holding exactly their paths,
   each record once; a pairing component too long for one command line is
   limited the same way, since splitting it would change its pairs. Per path
   this keeps `git apply` rules (overlap refuses as `delivery_conflict`) with
   one deliberate difference: an identical outcome on both sides is accepted,
   except on rename and copy endpoints the target changed. A name the result
   changes, or the closure takes in, that is not valid UTF-8 (each name's own
   bytes decoded strictly, so a name that really holds U+FFFD is valid) refuses
   typed (`result_path_encoding`) before anything, a revert's too: Git's output
   is read as UTF-8 and a pathspec is written as UTF-8, so such a name cannot be
   addressed. A name only the target changed is never addressed and stays
   byte-opaque, moved by Git's own tree reads. Then what Git does not track
   is checked with one lstat per added path and new parent, because a snapshot leaves
   ignored files out of T and a checkout overwrites them where no revert could
   bring them back: a file or symlink at a path M adds, one standing where M
   needs a directory, or a directory a file would replace that holds anything
   the same write does not remove refuses `delivery_path_occupied`, naming it,
   with nothing written, and `apply/check` answers the same; a path the check
   cannot look at (a directory it cannot search) refuses too. So does a path the
   write changes outside the sparse-checkout patterns, cone or non-cone
   (`delivery_outside_sparse_checkout`, from one `git sparse-checkout
   check-rules` over those paths): a snapshot's `add -A` skips such a path, a
   tracked one keeping HEAD's blob whether its file is absent, as a sparse
   checkout usually leaves it, or present, so neither a take-back nor a revert
   could tell what it holds. `check-rules` needs Git 2.41: in a sparse checkout whose Git lacks it,
   every delivery, `apply/check` and revert refuses `git_failed` before writing,
   naming the Git version it needs; a checkout that is not sparse never asks.
   A name is no such
   occupant only where it reaches a path the same write removes through the
   filesystem's case folding: spellings that differ only by case, one inode, and
   not both spelled exactly as entries on disk, so a hard link (an entry of its
   own) is never taken for a case-only rename. Adding into a
   directory that exists loses nothing and delivers. The composed tree M is
   verified in a fresh private clone at T with the configured gates
   (INV-115), T is rechecked (`delivery_target_changed`), and M is written
   with `read-tree -m -u T M` once its blob sizes show it fits (each path
   counted by what it grows, with the capture's 64 MiB margin;
   `space_insufficient` with nothing written otherwise, and a filesystem that
   cannot report free space refuses nothing): `apply` through a temporary index that leaves
   the user's index untouched (its scratch is removed last; one that cannot be removed
   stays in the temp directory and never replaces the write's result or refusal), `branch`, `commit` and `pr` through the real
   index after the clean-tree admission. The checkout runs with the sparse-checkout
   patterns off (`--no-sparse-checkout`, and `core.sparseCheckout=false` for a new
   branch's `checkout -b` and the checkout back): with them on, Git reapplies them
   to every entry and deletes a clean file outside them that holds no
   skip-worktree mark (a conflict resolved there), a path the write never
   addressed; off, only the paths T and M differ in move, and every other entry
   keeps its file, and its mark unless Git itself clears it (in a sparse checkout
   Git clears the skip-worktree mark of a file that is present when it reads the
   index, which sticks once the real index is written). `branch`, `commit` and `pr` compose onto HEAD's
   tree, which they commit onto: after a clean `git status`, a snapshot that
   still differs from HEAD holds only what the user's assume-unchanged or
   skip-worktree marks hide (a local edit, a file deleted under the mark), which
   stays on disk and out of the commit, as `apply --index` left it, and so does
   its mark (but for the sparse-checkout case above); a result that changes such
   a path refuses `delivery_conflict`, naming it,
   and HEAD's tree is rechecked before the write (`delivery_target_changed`). No private operation trusts a stat
   shortcut of the user's configuration or index: `core.ignoreStat` (which marks
   every entry Git adds assume-valid) and the filesystem monitor are off, an
   index copied from the user's keeps neither its monitor state nor its
   untracked cache, and a re-added entry carries none of the user's
   assume-unchanged or skip-worktree marks. The temporary index compares every
   path it replaces by content, and `apply` reads the result's paths by content
   in the snapshot T it composes onto too, so a file that kept its size and times
   is neither "already applied" nor composed as unchanged (see the snapshot's
   clean check under [Design constraints](#design-constraints)); the real index keeps the user's stat cache and
   marks, its refresh comparing a marked entry whose stat moved by content (Git
   drops the assume-unchanged mark of a file whose content changed there; the
   mark is put back), so an edit that keeps a file's size and times is
   overwritten, the same racy-clean limit as `git checkout`. An entry the write
   replaces keeps a skip-worktree mark but no assume-unchanged one (Git's merge
   carries over only the former). Every written path is then
   proven by content (`delivery_content_mismatch`), the way `git status`
   compares it: a private copy of the index the checkout moved, the written
   paths re-added without stat data, `update-index --refresh`, `diff-files`.
   Git's clean conversion therefore sees the indexed blob, so a committed CRLF
   blob keeps its CR under `text=auto` or `core.autocrlf`; a filter that does
   not round-trip still reads as different. With `core.symlinks=false` a link
   is proven as the plain file holding its target that Git writes (a name Git
   would read as quoted on stdin is quoted the way Git unquotes it). Hashing
   prints nothing and moves no disk blocks, so the refresh and the checkout get
   a stall bound scaled from the bytes they must read (ten minutes plus about
   1 MiB/s) instead of a flat one that would refuse a large enough result. A
   store or Git fault on the way to the write (the import, the snapshot, the
   composition) refuses typed with nothing written. The delivery pair (T, M)
   enters the project object store under the delivery's owner before
   anything is written, so a store fault there (no space, a stalled or killed Git,
   a prune that does not finish) does the same; the
   receipt carries that pair, which a run delivery anchors for revert
   (item 6). A write that then fails (a path fails its proof, the checkout
   stops partway) is taken back on that pair by item 6's composition, so
   `not_applied` stays true: a later user edit outside the delivery is kept,
   one overlapping it stops the restore and nothing is overwritten. After a
   `branch`, `commit` or `pr` write that was taken back, or that could not be,
   the real index it moved returns to HEAD's tree (only the entries the write
   changed, so every other entry keeps its stat data and its mark, but for the
   sparse-checkout case above) unless it holds something
   else (then the receipt says why, beside any reason the take-back failed), and
   a branch the delivery created is deleted. A path that failed
   its proof enters that composition as written only when its bytes are
   exactly what checkout renders for M and its mode is the one M records (a
   filter that does not round-trip), so a later edit or chmod of it is never
   taken for the delivery's write. Whether a failed checkout wrote anything is
   measured on the paths it would write (type, mode, size, inode and times),
   never read from Git's message, and a measurement that cannot run counts as
   written. Only a write that cannot be taken back stays: the receipt says
   `treeMutated:true` and carries the pair, and the run records
   `applied_review_blocked` with a revert anchor, never `not_applied`. A write
   taken back with HEAD stranded on the delivery's branch is recorded
   `applied_review_blocked` too, without an anchor: no revert returns HEAD, so
   the receipt names the way back, and that explicit absence in
   `delivery_state.yaml` also clears any anchor an earlier delivery of the run
   or its work product named. When HEAD did return and only the
   delivery's new branch could not be deleted, HEAD, tree and index are as
   before: the delivery is refused `not_applied` (`treeMutated:false`, no
   anchor) and the receipt names that branch and `git branch -D` to remove it.
   A `pr`
   whose push fails, on the Git-result and the legacy patch path alike, keeps
   the commit on its local branch and checks out where HEAD was; when that
   checkout fails, HEAD stays on the branch, the receipt names it and the way
   back, and the run records `applied_review_blocked` with no revert anchor
   for this write, since none returns branch state (the same explicit absence).
   Limits, each leaning
   toward reporting a change: a restored path holds T as Git holds it (the
   restore is a Git checkout of T), so its bytes are what the user had only
   when its own filters round-trip (with `core.autocrlf=true` an LF file comes
   back CRLF, and after an `apply`, whose write never touched the user's index,
   `git status` then lists that file although `git diff` shows no change; a
   commit-class take-back refreshes the index it returned, so its status stays
   clean); the receipt says so beside "unchanged as Git holds it", and no
   byte-exact rollback is made; and a restore proves its paths as a write does, so it can
   report as staying a path whose T blob does not round-trip under that
   path's filter. Apply/check composes the same way in a scratch object directory,
   which also receives a dirty target's snapshot, under the store's pending
   lease (Git writes no object it finds in a mounted store, so a prune must not
   delete one meanwhile), and writes nothing into the
   user's repository. A result recorded without
   an object result keeps the legacy patch path: the fresh verifier applies
   its exact patch to a clean base, and delivery applies that patch.
   Copied directory results use the same delivery owner and target lease with
   complete manifest-bound content, reproduction on the retained selected baseline,
   and per-file preimage checks. Partial delivery retains the remaining paths;
   direct effects and discard do not enter this apply path.
   Replaying apply on an already-delivered run (a fresh invocation with a new
   idempotency key) is a typed idempotent no-op: when the composition leaves T
   unchanged (for a legacy patch: when the forward patch no longer applies but
   the reverse check proves the tree is already its exact postimage), delivery
   returns `applied` with no mutation instead of a conflict, and `branch`,
   `commit` and `pr` refuse it; a target that diverged so the result no
   longer applies still refuses as a conflict, never a false success. An
   `apply` replay also returns the pair an earlier delivery by the same owner
   kept for exactly the current tree, so a delivery whose caller died before
   recording it still gets its revert anchor.
2. **In-place turns (thread turns and thread-less one-shot runs)** — a write
   turn executes directly in the thread's execution tree, and the thread-less
   one-shot surface (`POST /v2/runs` with `execution.isolation: "live"`,
   agent-mode only; `execution.delegated` external-orchestrator runs ride this
   same shape) executes directly in the live project tree. A delegated run
   that records `execution.workspaceRoot` (every delegated thread turn, and
   every new mutating one-shot) executes in that caller-owned tree and never
   mutates the project tree. Fences (the same
   machinery for Git-backed turns): a pre-turn snapshot is taken at turn/run start and a
   post-turn snapshot at turn end (the per-turn diff base, so prior dirty state
   is never attributed to the turn; a turn whose complete final capture found no
   change has no revert target and takes none), both kept in the project object
   store for as long as the run is, not in the user's repository
   ([Design constraints](#design-constraints) name the exceptions), and the server-owned `revert_run` decision
   uses an external content-addressed pre/post anchor (overlapping later user
   edits are refused, below). Explicit directory execution records its selected
   footprint and observed effects instead; it does not promise a whole-tree
   baseline or full rollback.
3. **Best-of winner adoption** — a best-of-N thread race runs candidates in
   isolated envelopes and applies the winner's result to the execution tree only
   on a fully verified `success`; `ungated`, `review_not_run`, blocked,
   and failed results remain inspectable artifacts and never auto-adopt. Adoption
   runs the PROTECTED apply path, item 1's delivery in `apply` mode: a Git
   result is composed onto the current tree, verified fresh and written with
   `read-tree -m -u`; a result without one keeps the legacy `git apply --check`
   first, then a plain all-or-nothing apply. A stale or concurrent target is
   refused and no destructive rollback is attempted; `adopted:false` means the
   target is unchanged as Git holds it (INV-114; item 1 names what a restored
   file's bytes can be), because a write that fails after reaching it
   is taken back as in item 1, and one that cannot be is recorded
   `adopted:true`, `applied_review_blocked`, with its revert anchor. The adopted
   delivery pair, or the legacy exact patch, is the run's revert anchor
   (item 6).
4. **Thread apply** — `POST /v2/threads/:id/apply` delivers an isolated thread's
   accumulated worktree diff. Fences: one per-thread mutation queue refuses
   apply as `thread_busy` while a mutating turn is queued/running; every run
   after the durable delivered-prefix watermark must be applyable (a later
   success cannot launder an earlier blocked contribution). This preflight
   defers only a missing per-run final verifier, because turns may already be
   adopted into the isolated thread workspace. Review intent, independent
   checks, work completion, result digests and original-root binding still
   gate every contribution. Secret-like content is not a refusal: the thread
   delivers its live worktree capture, so `apply`, `branch` and `commit` carry
   the exact bytes the agent wrote; only `pr` can refuse, through the
   publication gate inside `verifyAndDeliver` before any branch, ref or push:
   the pinned Betterleaks scan of the outgoing commits (merges and messages
   included), branch name and PR title and body (`publication_scan_findings`,
   `publication_scan_unavailable`, `publication_scan_failed`; INV-146), or,
   for a Git result without a rendered patch view, `pr_unrendered_result`
   before any scan. See [Publication scanner](#publication-scanner). Delivery
   captures that worktree as a Git result and reuses item 1's
   `verifyAndDeliver` with a fresh
   verifier and exact target preimage. Success advances the persistent thread
   branch and watermark with committed thread state.
5. **Automatic git init** — a NON-GIT project folder is initialized before a
   Git-backed mutating run shape crosses its boundary (`git init`, deterministic
   baseline commit). This includes the first mutating isolated-thread turn and
   Git-backed Agent write-envelope paths; explicit directory, read-only and
   supported non-Git in-place shapes do
   not initialize.
   Fence: the mutation is announced via a typed `project.git.initialized` run
   event — never silent. A partial non-transactional failure (a Stop, or Git's
   60 s bound with the step's end unproven) emits the same event with its failed
   stage and proven progress before terminalizing; a thread turn's refusal keeps
   both the progress and any unproven termination in its bounded `enqueue_error`
   (nested groups: `[bounded]`; full in the record and `gc preparations`).
   Second fence: a user-home, filesystem-root, or unclassifiable root is
   refused with the typed `git_boundary_root_refused` error before any
   mutation (INV-075 exception); a healthy home repository is untouched.
6. **`revert_run`** — the server-owned revert of a live-tree change reads the
   immutable external anchor its run recorded (`revert_anchor_id`; object and
   patch anchors share one id space under `<project runtime>/anchors/objects`).
   An object anchor (`<hex>.pair`: the pre tree T and post tree M of an
   in-place turn's snapshots, or of a delivery or adoption) is reverted on that
   pair by item 1's composition with roles (base
   M, target the current tree S, candidate T) and the same materialization, so
   later changes outside the delivery survive. Git reads and writes objects in
   the project object store meanwhile, the repository's own being its alternate:
   an in-place turn's T and M are only there, and S, untracked files included,
   and the composition go there unowned, for the next prune, so the restored
   files are all that a revert writes on the user's side (in a partial clone also
   what its HEAD lacks, fetched as its own Git would). A store that cannot be
   opened leaves the revert to the repository, T and M imported first. S reads
   the pair's paths by content, never from the index's stat cache: a delivered
   file whose old mtime
   came back is still reverted, a later edit of that shape is an overlap the
   revert refuses, and only a file that truly holds T is an already-reverted
   no-op. A snapshot leaves ignored files
   and nested repositories out, so S also takes in, as they are on disk, exactly
   the paths the pair adds that S lacks (a name in the target's
   `.git/info/exclude`, a rule written after the apply, an ignored empty
   directory a delivered file replaced, a file inside a nested Git repository):
   unchanged, such a path is removed; changed, it is an overlap the revert
   refuses; every other ignored file stays out of reach. `add -f` skips a path
   inside a nested repository and still succeeds, so what the written tree
   lacks is staged by `update-index --add` (which reads a symlink as a link);
   one that still cannot be taken in refuses `revert_conflict`, naming it, and
   one whose presence cannot be told (only ENOENT and ENOTDIR are absence)
   refuses `git_failed`, both with nothing written. A pair path outside the
   sparse-checkout patterns refuses `delivery_outside_sparse_checkout` first,
   since S cannot see what such a path holds. A name the revert must address that is
   not valid UTF-8 refuses `result_path_encoding`, as in delivery. Only a later
   edit of a path the pair changed (an overlap, or an edit under the checkout)
   answers the 409 with reason `postimage_diverged` ("no longer available");
   every other refusal stays available once its cause is gone and answers
   `reverse_apply_failed`, its typed code as `refusalCode` and, where a fixed
   remedy exists (the sparse patterns, a full disk, missing objects), that
   remedy in the message. A legacy patch anchor
   (`<hex>.patch`) keeps the reverse apply of its exact patch, which reverses
   only bytes still equal to the recorded Claudexor postimage. Either way a
   conflicting user edit is refused and left untouched, and an anchor that is
   missing or unreadable is the typed 409 `revert_refused` (reason
   `reverse_apply_failed`, the detail naming the anchor), with nothing changed.
7. **Envelope-local `CLAUDE.md` compatibility bridge** — under its own write-envelope preparation rule
   (INV-113), a disposable Git envelope that contains `AGENTS.md` may get a
   thin `CLAUDE.md` whose body is the official Anthropic import form
   (`@AGENTS.md`) plus a Claudexor ownership marker. Run preparation never
   writes this bridge into the durable project root, and file creation is not
   proof that a model read the instructions.
   An envelope-only bridge emits no run event because the envelope is disposable
   and Claudexor-owned. Capture excludes it by exact path only when both the
   created-this-run fact and byte equality with the bytes its recorded writer
   generation emitted hold (A-3);
   a candidate-authored or candidate-edited `CLAUDE.md` is captured as real work.
   Codex additionally gets `CLAUDE.md` as a project-doc fallback via config, and
   a CLAUDE.md-only project needs no write at all.
   The envelope create is EXCLUSIVE (`O_CREAT|O_EXCL`) and NO-FOLLOW, so a
   hand-written `CLAUDE.md`, a symlink (even dangling), or a directory at that
   path is never overwritten or written through; it is idempotent. A pre-existing
   project-root `CLAUDE.md` is user-owned and is never removed or rewritten. Git
   admission is determined independently by the semantic run-shape predicate
   above. A bridge failure never fails the run (it is a convenience, not a
   precondition).
8. **No secret-diff rollback** — there is no secret-like check, so the engine
   performs no mutation for one. The reverse apply that used to remove an in-place
   candidate's bytes (and ran without the repository mutation lease) is gone:
   secret-like output is kept and saved exactly (see
   [Exact working content](#exact-working-content)).
9. **In-place browser artifact cleanup** — when Browser is effective, workspace
   prep lazily creates one unique `.claudexor-artifacts/<envelope-id>` child and
   persists an envelope-id-bound ownership marker outside the live tree. Only
   that child is passed as Browser output, excluded from Git/non-Git capture and
   from the snapshot a Revert of the turn compares, copied into the run's
   artifacts, and removed at dispose. When the Git capture was refused or a file in
   it could not be copied, it stays, and its marker tells crash recovery so.
   A pre-existing shared root is validated as a real directory and preserved;
   sibling/user files are never excluded or deleted. A symlink or non-directory
   root refuses before Browser starts, and cleanup never widens beyond the
   marker-bound child. The shared root is removed only when this run created it
   and it is still empty, and a directory result does not report such a root as a
   change. Normal dispose and crash/startup recovery remove the same marker-bound
   child; malformed recovery identity preserves both the marker and envelope base
   for manual recovery.

Review intent is resolved by `resolveRunReviewRequested` at command acceptance,
before global reviewer defaults are merged, and persisted in accepted params
without changing the original idempotency digest. New TaskContracts and outcome
facts carry `review_requested`; the field remains optional without a parse-time
default so historical hashes and review-required semantics remain intact. Exact
Retry, Run Again and feedback reruns preserve the source intent.
Review-off runs skip reviewer resolution, its preflight, evidence preparation,
sessions and budget leases. They retain deterministic policy findings and report
`review: not_run`, never `approved`. `reviewAllowsApply` is the shared predicate
used by arbitration, delivery, RunFacts validation and in-place projection;
the latter reports `applied` with a not-reviewed label instead of a false block.

Reviewer selection is Agent-only and schema-owned. Ask and Plan reject reviewer
panels, review switches and protected-path approvals; Council is Plan's critique path.
When requested, the automatic Agent selector uses provider-family
diversity plus optional per-family `reviewerModels` / `reviewerEfforts` hints.
For release and dogfood gates, the `reviewerPanel` field on
`ControlRunStartRequest` carries an
ordered list of explicit `{ harness, model?, effort?, credentialProfileId? }`
entries. An omitted profile uses the canonical model-first account pool. An
explicit `credentialProfileId` is strict: an unknown, disabled, mismatched,
unready, or quota-blocked row fails the explicit panel and never falls back to
another identity. Automatic panels disclose and skip a family whose pool is
unavailable. The CLI spells an unpinned panel as `--reviewer-panel` with
comma-separated `harness=model:effort` entries
(model and effort optional), e.g.
`--reviewer-panel "claude=claude-opus-4-8:max,cursor=gemini-3.1-pro"`. That panel is
used verbatim: repeated harness ids are allowed for multi-model Cursor passes,
no provider-family dedupe is applied, and unknown/unavailable/disabled/fake-only
or review-incompatible harnesses fail the run before review starts. If an
adapter can enumerate models, an explicit reviewer model must be present in that
inventory, and an empty/unavailable inventory is treated as unverifiable for
that explicit model. If an adapter cannot enumerate models, the explicit model
must match the harness manifest's known-good list; otherwise
the run fails loudly with a `claudexor models --harness` hint instead of letting
the native CLI fail later as unparseable review output.
Same-family panels are allowed for diagnostics and repeated-model comparison,
but they do not make a clean verified review gate by themselves: the gate still
requires at least two distinct observed provider families. UI clients may
send the same DTO but must not invent reviewer readiness outside doctor/status
and declared intent. The round-trippable CLI spelling for pinned entries is
`--reviewer-panel-json '<array>'`; MCP, ACP, and the macOS client carry the same
`credentialProfileId` field. Every reviewer slot receives a disposable generic
scratch/state HOME, while the adapter-owned profile credential store remains the
identity authority. Route proof, findings, and reviewer telemetry record the
requested/effective profile plus any profile id emitted by the harness, so a
requested pin cannot be mistaken for observed identity.

Reviewer prompts review the selected candidate through its patch or complete
file-manifest contract. The
retired standalone Plan-review subject has no runtime or surface representation.

Paid budgets use an explicit tagged contract: `{kind: unlimited}` or
`{kind: finite, maxUsd >= 0}`. CLI `--max-usd N` is syntax sugar for the finite
form, including `--max-usd 0`; zero and null never mean unlimited. The default
comes from `budget.paid_budget_per_run`. A single root ledger grants leases to
planner, candidates, synthesis, and review, and settles
observed spend even when work errors. Every route carries cost knowledge
(`exact | estimated | unknown`), billing knowledge, source, and provenance.
Ordinary included-subscription token valuation (estimated or exact, for
candidates and each reviewer route) is telemetry, not a cash debit. It is
projected BESIDE cash on `ControlBudgetSnapshot` (`valuationUsd` +
`valuationKnowledge`, also on the MCP read result), so proven included ordinary
work reads as exact `$0` cash with a non-null valuation; an unknown valuation
stays null, never a fabricated `$0`. A Processing cost basis carrying
`debit: "unobserved"` on an ordinary included Codex route is the exception:
the route reports no actual cash or credit debit, so its reported cash stays
unknown (`spendUsd` null) while `controllableSpendUsd` and `remainingUsd` keep
the exact part the finite cap governs. The terminal decision record applies the
same split: `budget_summary.spend_usd`/`cash_usd` are null when the ledger's
reported cash is unknown, `controllable_cash_usd` carries the cap-governed part
(null when that is unknown too), and `claudexor inspect` prints
`budget: spend=unknown controllable=<usd>` instead of the known subtotal. Codex's token-only usage stays unpriced
unless explicit `CLAUDEXOR_CODEX_PRICE_INPUT`, `_OUTPUT` and `_CACHED` rates cover
every used token category; model names never imply a fallback tariff, and
included ordinary subscription cash is never priced from that optional
valuation. Premium native processing is separately qualified before ranking and
reservation; verified login alone cannot prove inclusion. Observed amount basis is
independent: vendor list prices are valuation, while unknown cash or credit
consumption stays unknown. Current native transports expose no authoritative
paid-credit debit amount, and the engine never invents one from token prices or a
session-level Fast setting.
See [native credit admission](#native-credit-admission) for the separate paid
path after included quota.
A usage event's reported amount is evidence apart from its size. A reported
`cost_usd` of 0 keeps its cash, valuation or unknown meaning and its exact or
estimated status through the spend row, settlement, ledger and settled budget
projection, in every lane and review panel. An event with no amount reports
nothing, and known controllable cash or a stated cost knowledge is not a receipt:
included work without an amount settles as usage missing, and a zero receipt
leaves an unpriced try of the same attempt, earlier or later, unknown. Each
lane's `budget.observation` spend row reports one usage amount and names its
meaning in `amount_kind`; a review panel writes one aggregate row after its
settlement, with separate cash, valuation and unknown totals and no
`amount_kind`. Before the first settlement the budget projection counts each amount
once, from its row or, if it has none, its harness event, by stated origin:
`amount_kind`, `usage.cost_basis`, or the route its try declared (an API key's is
cash, a `vendor_native` one `unknown`). All-cash amounts, zeros included, make an
`estimated` total; any other leaves cash `unknown` and `spendUsd` null. If none
has an origin, the old estimate stays, without `cashKnowledge`. After a settlement
the latest cumulative `budget.cash` is read; an attempt cut before its own
settlement never shows. An authoritative decision comes before all of these: one
with an amount, or with a null total beside a present `controllable_cash_usd`
(itself null or not), which is `unknown`. An older null total without that key
falls back to the settlement. Without an authoritative decision or a settlement, a
truncated history tail reads `unknown` and `incomplete`.
Persisted routing cost averages carry a cost-evidence generation in the existing
metrics file. Older unclassified costs are read as unknown while duration,
sample counts and auth routing survive. A new explicitly unpriced attempt
clears the cost average; auth-only updates preserve compatible observations.
The only zero sample is a reported cash receipt whose total is known, exact or
estimated: a zero valuation, included work without a receipt and an attempt with
an earlier unpriced interval clear the average as unpriced. The average is per
harness, not per model, and a receipt covers only the charge it reports: a free
model's zero lowers the figure for that harness's paid models, and an upstream
bill outside the receipt is not counted.
Mixed review panels classify
each observed amount separately from its prospective billing basis;
their aggregate is never blindly charged as cash. Panel admission keeps
declared Processing costs and already-observed slot costs;
an unvisited ordinary slot without a receipt does not invent an unknown-cost
hold. Later included slots cannot erase an observed paid or unknown hold. Candidate and reviewer
retries classify EACH usage event by that event/current typed credential
route and Processing evidence; a native→API-key retry cannot hide later metered spend under the first
native route, and an undisclosed route remains cost-unverifiable. A typed auth
fallback disclosed before the vendor process starts selects the carried route
but does not create a billable interval; only a real `started` interval can end
without a receipt and make cash cost permanently unknown. Candidate and reviewer
streams feed the existing lease hold with cash and unknown amounts on potentially
paid routes. A reviewer cap stops the panel while retaining partial usage;
unknown ordinary-included amounts do not become paid holds. `finite(0)` admits
only proven-zero or subscription-entitlement work; a positive finite cap permits
at most one unknown-cost paid unit in flight. A later exact charge above the cap
is retained and ends `budget_overshoot`; permanently unknown controllable cost
ends `cost_unverifiable` rather than fabricating `$0`. The cap governs only
controllable cash and never promises a provider-credit limit: an unobserved
included debit is settled as reported-unknown cash (`budget.cash` carries
`cash_knowledge` beside `controllable_cash_knowledge`) and is neither unknown-paid
debt nor a cost-unverifiable terminal, while an earlier paid interval without a
receipt keeps the family unverifiable. The Delegate belt commits a child's
`controllableSpendUsd` against its draw when the child's total spend is unknown. Later parallel race
candidates, Council members, and deep-scan scouts reserve an estimate floor
(`budget.estimate_usd_floor`, default $0.05). The Deep Scan synthesis reducer
and the one-shot enveloped candidate continuation reserve it too because each
is another unknown-cost paid unit. A real Delegate child uses that same floor
for its first and subsequent paid attempts because it overlaps the still-running
parent. The first ordinary top-level attempt remains unreserved. Estimated work
therefore counts against shared headroom before usage streams, while final
settlement remains authoritative.

The run's typed outcome reason reports a budget terminal such as
`budget_exhausted`, `budget_overshoot` or `cost_unverifiable`. Where the run
projects a budget failure through `classifyBudgetFailure`, `RunFailure` uses
`phase: budget`, `category: budget` and a detailed `code`. A captured lease
denial names its cause (`finite_zero`, `hard_cap`, `estimate_headroom`,
`unknown_paid_in_flight`) and the refused route or attempt when known. After
output is produced, the failure can keep the execution or arbitration phase
with `code: null`, as in Ask and Agent on `cost_unverifiable`. Read the outcome
and any failure details separately, without parsing message text. Check retained
output and provider usage for an unverifiable cost; a cap denial points to the
budget control (`--max-usd` or composer Budget) or a proven-zero route. Exact
Retry keeps the cap.

Quota is typed, vendor-owned, never inferred from prose. Exact `applies_to_models`
and producer-declared `applies_to_model_prefixes` scope models. Without either,
model scope is vendor-wide. Independent `applies_to_request_kinds` defaults to text and image.
Codex maps codex/default to text, image_gen to image; full reads and rollout
`token_count.rate_limits` omit unrecognised buckets rather than invent applicability.
Notifications retain unknown buckets as diagnostic payloads, not constraints.
An image 429 reset supplies image-scoped `codex_image_response` for that credential
generation until its reset or a newer matching full window. Image admission uses
image scope; Agent/text admission, run pressure and Accounts summaries stay text,
while raw image windows remain visible and labelled. AGY declares Gemini and
Claude/GPT prefixes once: new family IDs inherit limits, unknown families no group.
An unrecognized AGY group's windows are not constraints: the probe's redacted
diagnostic receipt records their id, group, usage and reset, and a reading with
only such groups is a typed `refresh_failed` absence, never an empty fresh
snapshot that would read as available. Claude families (`claudeQuotaFamilyScope`, schema-owned)
scope the OAuth `weekly_scoped` limits, native `seven_day_<family>` windows and
typed family rejections (whose `rate_limit.applies_to_model_prefixes` reaches
the reactive cooldown and budget observations) as `[family]` plus the
`claude-<family>-` prefix, so a new full id of a known family binds while another
family, `best` or a bare default run does not. An unnamed or multi-word OAuth
scope is diagnostic, reported with its id, usage and reset in the redacted
refresh receipt even when no known window made a snapshot, never account-wide.
Records written by older engines are restored in this representation at replay
(`withCurrentQuotaScopes`): a Claude alias list ending in `best` becomes the
family scope with its usage, reset and cooldown intact, and an unscoped AGY group
or unnamed OAuth scope is dropped. A full OAuth/AGY reading left with no window
keeps its identity, so it still supersedes older readings of its source, but is
restored with `freshness: unknown`: it neither reads as a fresh observation nor
satisfies refresh demand, and its `available` availability only means no known
window blocks. Journal bytes and every other source, window,
route, subject and request kind are unchanged, and a newer observation of the
same window replaces the restored one.
Display, budget, routing, pacing and profile headroom share applicability; a spent
Fable window cannot cool Opus. Each recognised Codex window retains usage, duration,
reset, provenance and freshness. The global event ledger is authority. Elapsed
reset marks stale and requests refresh, never zeroes usage; unknown stays `null`.
The exhaustive schema trait registry classifies sources on five independent axes:
vendor-authenticated credential evidence, primary harness whose absence demands
refresh, top-level refresher production, full-inventory versus incremental
replacement, and exact native-model scope (`cursor_rate_limit`; other sources keep alias matching). Refresh demand is per enabled credential subject. Display/routing use
current-time freshness: without an earlier reset, fresh through exactly five minutes,
stale only afterwards. Display ages the whole snapshot at its first reset; run
admission, model-operation selection and `next_up` apply the same rule per
window at the decision (see #457 above).
Passive consumers can request `GET /v2/quota` with `view=constraint_freshness`
directly; discovering the GET quota operation's `view` enum in `/v2/operations`
is optional and must not block a passive read. The 3.24 engine
ignores the selector and returns its legacy shape; 3.25.0 and 3.25.1 reject it
with HTTP 400 (`view must be resources`). The strict
`ControlQuotaFreshnessResponse` adds required `constraints[].freshness` (`fresh`,
`stale` or `unknown`) from the raw snapshot's freshness and observation time, the
same five-minute TTL (stale only after 300000ms) and only that constraint's reset
(stale at or after reset). Raw stale/unknown stay so, null resets add no expiry,
null usage stays null, and evidence observed before an account reset cutoff is
stale for every window, as for the aggregate. An expired 5h window therefore does
not stale a still-fresh weekly sibling in this display projection. The historical
Codex `reset_credits` label is not a quota window: it carries the freshness of the
resets facet its count was read from, or `unknown` under an unknown snapshot.
Snapshot freshness stays the conservative aggregate; no usage, reset, observation
time or availability is rewritten, and elapsed resets never imply refill. The
read uses existing pruning rules without refresh or event writes. The legacy GET,
POST refresh (whose `view` stays `resources` only), Accounts responses, raw
schemas, routing and refresh demand keep their contract. Supporting engines reject
empty, unknown and repeated `view`; the catalog's `ControlQuotaQueryResponse` is a
union of four strict whole-response shapes (legacy, `resources`,
`constraint_freshness`, `resources_freshness`). A caller accepts only valid explicit or
legacy response; missing nested freshness in valid legacy data keeps conservative
snapshot freshness and never implies independent freshness or refill. Malformed or
partial explicit metadata, including mixed explicit/legacy constraints or
snapshots, is rejected without stripping metadata or silently downgrading. Only an
engine's explicit HTTP 400 for the selector permits one plain-GET fallback with a
strict legacy response check; transport failures, HTTP 500/other statuses and
malformed successful payloads do not. Neither the direct read nor that fallback
triggers provider refresh.
Background demand also looks through the next 60-second poll tick, so a matching
primary snapshot whose TTL or reset boundary is due by then (including equality)
no longer satisfies demand. Typed absence is a successful, displayable
observation that keeps soft demand under exponential pacing; reactive
rollout/retry and status-line evidence stays available to display and routing
without triggering or satisfying primary demand. The poll lifecycle is a
single-flight sweep paced PER VENDOR LANE: each vendor with a registered refresher
owns an independent completion-anchored exponential RETRY backoff (15-minute
ceiling) that advances after partial/absence outcomes and resets when credential
or routability state changes, so one vendor's unsatisfiable subject never pins a
sibling vendor's cadence. The ladder paces subjects that produced no evidence and
never postpones RENEWAL: a lane whose satisfied primary evidence (from its own
cycle, an explicit foreground refresh or an ingested harness event) is due by the
next tick runs even mid-ladder, so a revoked, never-logged-in or failing sibling
cannot hold its vendor's healthy subjects past their five-minute freshness; they
renew on the last tick before expiry like a lane with no absent subject, and a
vendor window reset within the next tick of the observing cycle is picked up on
that tick. A subject's poll rate-limit floor is never bypassed. An absence-only
lane keeps the pure ladder, and a lane whose last satisfied subject disappears
continues at its earned rung. Every refresher learns whether the cycle is an
explicit foreground refresh or a paced background poll, so a source may
re-present on request a credential it otherwise leaves alone. Account-polling
sources, agy included, also apply the cycle's exact target, due-subject
selection and subject floors before spawning a vendor read. Agy has no typed
rate-limit outcome yet (#240): its non-auth poll failures stay `refresh_failed`
and arm no floor. A typed
`rate_limited` poll absence arms a subject-and-route floor in the same
pacer/store. A bare 429 has unknown vendor bucket scope: policy holds the
observed subject and known token-identical aliases while unrelated accounts
continue serially at their normal cadence; token hashes are transient alias
evidence, never persisted. Missing Retry-After uses the subject's exponential
ladder. Foreground refresh respects these floors, and `refresh_skipped.subject`
names individual omissions. Old vendor-wide persisted floors stay in force until
their recorded deadlines. A credential change clears soft demand backoff, not a
rate-limit floor. Poll pacing is not inference quota and is never stored as an
exhausted window. Failed or suppressed refreshes stay explained beside stale data: refresh-gap
absences (`refresh_failed`, `rate_limited`, `probe_skipped_rate_limited`,
`poll_paced`) are silenced only by a FRESH full-source snapshot under the
coverage rule, so a new incremental window cannot hide a failed full refresh. A
paused subject lacking fresh cover and a stored absence is stated as a derived
`poll_paced` row (a live projection, never a stored event), so an exhaustion
reader that skips stale snapshots stays fail-open instead of promoting a stale
spent window into "window exhausted". A registry-owned credential generation
fences a provider cycle after validation and before its first event, memory,
absence, marker, response or cursor write. A foreground caller from a newer
generation waits for obsolete work to retire, then such callers coalesce into one
current-generation cycle; an obsolete poll cannot restore removed evidence or
satisfy a post-login refresh. Within one cycle the selected refreshers run
concurrently, validate every fulfilled snapshot and absence before the first
write, then fold in declaration order so first-claim and marker semantics stay
deterministic; each refresher's per-account vendor calls stay serial. `/v2/quota` and the atomic Accounts response decorate snapshots with the
same server-owned model-aware availability projection; stored event records and
projection signatures stay undecorated, and clients never promote a model-scoped
exhausted window into an account-wide percentage or block. A refresh persists a
subject's snapshot only when its evidence changed (all but `observed_at`; a
freshness flip counts): an unchanged re-observation keeps the
fresh observation time in memory, and the projection marker still publishes it.
On replay, a recent `quota.policy.poll.usage_at` keeps the reading available to
the [weekly reserve](#rules-for-single-accounts) even past the 24-hour cutoff.
The public snapshot keeps the last persisted change time until the next successful
poll, so it can appear stale or drop out of the projection. The daemon checks
for poll demand on arm and every 60 s thereafter. The marker's
`projection_signature` is the sha256 digest of the projection (snapshots plus
absences), compared only for equality. A later recognized
primary observation reconciles old reactive constraints at the registry write owner;
its witness and changed reactive snapshots commit in one SQL event transaction, even
for timestamp-only re-observation. Reversed arrival uses the same witness, so a
delayed old refusal cannot revive a retired block, and request-start timestamps
keep an older in-flight poll from erasing a newer refusal. A generic unclassified block
can yield to a successful response without measured windows (usage stays unknown),
while independently identified or model-scoped windows need matching measured
replacement; a Codex refusal's text scope limits what it blocks, not which read
retires it. The read permits the next attempt without promising the provider accepts it:
a vendor that refuses again records the refusal again.
This permits purchased or vendor-granted early resets without waiting for an obsolete
timer. A usage refusal with no reopening time (`cooldown:reopening_unknown`) yields to
no read, so a refill is admitted only at its own recheck. Malformed Codex responses
never become successful empty observations.

Native Claude `rate_limit_event` measurements and Codex's execution app-server
`account/rateLimits/updated` notifications use incremental sources
`claude_rate_limit_event` and `codex_app_server_event`: ordinary singleton-window
snapshots with independent observation time and freshness. For these sources
`quotaSnapshotIdentity` adds the stable vendor window identity, duration and
applicability, including normalized model-prefix sets, to subject, route and
source; empty prefix sets keep existing identities, and percent, reset instant
and observation time never change identity. Registry, budget cache and event
retention/replay share that key; control projections derive `snapshot_id` for
Swift so the UI does not duplicate source policy. Full-reader sources still
replace their complete inventory. Incremental observations neither refresh
siblings nor satisfy full-inventory demand; fresh applicable values keep the
ranking/headroom meaning, and missing windows stay unknown.

Incremental snapshots use `quota.window.observed` in the global event ledger,
with window slots grouped by subject for removal and retention. Historical records
keep their typed shape; the importer fabricates no primary/cooldown snapshot for
them.

A newer authenticated full read can supersede an older incremental observation
of the same measured window, duration, applicability, account and route: the
registry writes its full witness and `quota.window.superseded` in one SQL event
transaction, then removes that exact effective window. Its cutoff survives later
full-inventory replacement, display aging and event retention, so an old delayed
event cannot resurrect a cleared limit. A window recorded before request-kind
scope applies to both kinds; a measured replacement declaring a kind retires it
only with the same id, model scope and identical duration (unknown matches only
unknown), including the rollout `primary` → `codex:primary` mapping, and
explicit text and image scopes never retire each other.
Newer partial evidence is admitted again; equal timestamps stay conservative.
Missing or unmeasured windows never supersede known limits, and subject removal
clears observations and cutoffs together.
Unknown native applicability stays numerical diagnostic evidence, never an
account-wide restriction, and an overage name identifies no additional model
family. Each adapter translates numeric units: Claude stream utilization is a
ratio, Codex `usedPercent` a percentage.

Historical quota payloads remain readable: a scoped snapshot, or one whose
source postdates v3.2.0's strict enum (`cursor_rate_limit`, `grok_rate_limit`,
`agy_rate_limit`), is first prepared
under a typed record an older engine ignores, then committed by the established
upsert with an explicit v3.2.0 field allowlist and the nearest v3.2.0 source label
in the base, which omits image-only windows rather than widening them to text.
On rollback to an earlier engine that does not recognize `agy_rate_limit`,
replay ignores the prepared record and loads the v3.2.0-compatible
`claude_api_retry` base (which omits model scope), so an active third-party AGY
cooldown temporarily applies account-wide (including Gemini) until it expires or
replays on a current runtime. At the HTTP control boundary, `agy_rate_limit`
snapshots are returned under `agy_rate_limit` only when the client opts in via
`x-claudexor-quota-sources: 1` (`Vary`); clients that omit it receive
`claude_api_retry` with subject, constraints, model scope and availability
preserved.
Imported journal pairs keep their adjacency and new pairs commit in one SQL event
transaction; current reducers apply the exact scope and true source only when the
matching base follows. This encoding does not let an older engine open a migrated
SQL root; the semantic floor and forward-fix rule still apply.
A background cycle uses the same vendor refresher sweep; explicit foreground
refresh runs all eligible subjects. Paused subjects return last-known data with
`refresh_skipped` subject identity and deadline; only a legacy broad floor skips
the whole vendor lane. Join semantics are asymmetric: a
poll joining an in-flight foreground FULL cycle keeps that cycle's result (a
superset of what it wanted), while a foreground caller that joined a
lane-scoped poll cycle re-runs a bounded full cycle once the scoped one
completes — an explicit refresh never silently returns with sibling vendors
unre-fetched and no disclosure. Every served response remains the complete
projection.
`auto` ranks by the binding `min(elapsed_fraction - used_ratio)` pacing slack,
`quality` uses only exact user-declared `{harness,model,effort}` tiers, and
`economy` minimizes known incremental cash spend with quality tiers only as a
tie-breaker. Credential transport alone never proves a route free. Typed rate
limits that reject or block a run create cooldowns. A Claude rejection whose
typed `rateLimitType` proves an Opus or Sonnet family carries that same model
scope into both the live projection and persistent event ledger; generic or unknown
rejections remain account-wide. Advisory Claude `allowed_warning` heartbeats do
not create cooldowns. Unknown quota remains eligible and is never rendered as
full headroom.

Quality routing needs at least one comparable user-declared tier for the run's
intent, or the ranker refuses at preflight (`RoutingPreflightError`). This is a
CONFIGURATION error, not a harness-availability one, and is enforced on BOTH
sides (D-9/#22): the daemon `POST /v2/settings` write validates the MERGED
EFFECTIVE routing and returns a typed 4xx `config_error` when the write would leave
`goal: quality` with zero configured tiers (whether the patch flips the goal or
clears the tiers), so an unroutable goal is never persisted; and at run time the
strategies (ask / agent / plan / deep-scan / council) classify a
`RoutingPreflightError` as a `config_error` failure — with configuration
remediation, never a re-auth/harness-wait prompt — rather than
`harness_unavailable`.

Routing rationale: pool ordering records a typed `RouteRankingRationale` ONCE as
run evidence (`RunTelemetry.routing_rationale`), not an event: the ordered pool,
the ids dropped by `paid_fallback`/cooldown, the decisive `reason`
(`subscription_entitlement_first` / `lowest_incremental_cash` / `quality_tier` /
`expiring_quota_slack` / `all_incremental_cash_unknown` / `declared_order`), and a
per-candidate `{billing_knowledge, incremental_cost_usd, eligible}` tuple. It is
axis-aligned with the ranker, so it can never disagree with the order taken.
Mode-qualified billing evidence outranks ordinary auth-route evidence: verified
included ordinary service proves `subscription_entitlement`, so that route
survives `paid_fallback: never` and ranks with a real economy tuple instead of
reading as unknown/paid. Surfaces project the rationale verbatim (run detail) and
never reconstruct the order from prose. A named account's ordinary billing
evidence needs vendor-backed verification: an authenticated adapter response, or
the exact-profile full-reader vendor observation over a passing local probe.
Numeric quota expiry does not erase the fact or time of that contact; a newer
applicable refusal still overrides it. Local store presence, stale local
readiness and passive window notifications alone do not prove subscription
entitlement, and default-store doctor evidence applies only to a profile-less
route. A profile-less `auto` lane admitted on the API key is paid work at the
reservation and at every dispatch, whatever route the harness last used. The
admission probe is reused for ranking and the initial reservation.
Each physical dispatch rereads its actual account's current verification, even
for an unchanged account ID, and re-admits it against the budget lease and
paid-fallback policy, including inline continuity summaries, rotation and runs
without Processing controls. A valid positive reservation estimate stays independent
of billing verification. A Plan refused before any physical send releases its lease
and keeps the typed policy cause; started work without cost evidence stays
unknown. A policy refusal is a configuration failure, separate from a
monetary-cap or provider failure. The ranking rationale stays the original
selection evidence; the execution receipt names the account that ran.
A deep-scan swarm reserves n>1 subscription
scouts under a finite cap against the per-run estimate floor (mirroring the
candidate loop), so later scouts are not refused for lacking a per-attempt cash
quote; a scout the gate still refuses before spawn is recorded as a failed attempt
with a budget-denied marker so the denominator stays honest (1/2, not 1/1),
omissions and telemetry disclose it, and an all-denied scan still terminalizes
through the shared budget classifier (never harness_error).

Transient-failure taxonomy (adapter→orchestrator boundary): every
adapter/stream failure is classified into a typed `HarnessFailureCategory`
(`timeout` / `rate_limited` / `auth_failed` / `capability_refused` /
`process_crash` / `config_error` / `unknown_harness_error`) beside the
fine-grained `kind`, keeping the safe provider metadata (retry delay,
vendor HTTP/adapter code, kill signal). The classifier reads only typed event
fields — an adapter-declared `transient`/`rate_limit` signal, the vendor's typed
`status.error_category`, and the run loop's typed exit disclosure (signal /
spawn-failure / exit code / `harness_reported_error`) — never prose. The
centralized retry policy gates on each observation's `retryable` verdict. The
per-category table is the default for signals an adapter disclosed mid-stream:
transients and rate limits ask for a retry with backoff (rate limits also feed
profile rotation), deterministic refusals (auth/capability/config) do not.
Give-ups — terminal exit evidence, an adapter throw, an inactivity-watchdog
abort — always carry an explicit `retryable: false` whatever their category: they
neither ask for a retry nor cancel one. The vendor's final refusal of the login
itself (`isFinalAccessRefusal`, one rule for Agent, Ask and reviewers) voids every
retry signal of its native try: an overload and then a final HTTP 401 end as
`auth_failed` with no replay on that account. `fallback_model` and the next repair
round then resend the task only to another account or harness, and only if the
refused attempt left no evidence of work (an accepted answer, agent progress, a
file change or a new tree). If the capture cannot establish whether the tree changed,
repair rounds also stop. An empty legacy text patch counts as the unchanged base
only for the contents compared. The attempt's Ask chain, repair rounds or race
candidate never uses that login again, whatever `CredentialUnusableLedger` holds; a
race's synthesis or a new run goes by that ledger. Later events settle a try's login
refusals for retry, record and ledger alike (`settleLoginRefusals`). The account's
own spent window retires all. An answer (a final message or agent progress, never a
tool result or the CLI's interim text) retires those only a retry notice named and,
in a later native turn, final ones. Another typed final failure (the turn cap and a
full context too, never a 403 with no exact cause) retires only a notice's 401.
The typed category rides `route.transient.detected`/`exhausted`, is persisted on
the attempt telemetry's `transient_failures`, and drives required-actions —
authentication guidance appears ONLY on a classified `auth_failed`. `exhausted`
and the actions read the attempt's last native try; an account it rotated away
from keeps its own `poolAttempts` row. `retries` counts the same-profile retries
that actually ran, beside the configured ceiling `max_retries`.

A harness that voiced its own error and then exited non-zero did not crash. The
shared CLI run loop marks the terminal `completed` payload
`harness_reported_error: true` only when an `error` event was translated from the
harness's own stdout frames (the adapter's parse or its session handler), never
for a spawn failure, an unconfirmed termination, a stderr-only failure or the
loop's own "exited with code N". Such a non-zero exit is an `unknown_harness_error`
(neutral next actions), or `rate_limited` when the same try observed a quota refusal
naming a reset or none and its completion carries that try's own vendor failure; a
signal kill, whatever preceded it, and a silent non-zero exit stay `process_crash`.
The label decides nothing: retry, account rotation, cooldown and credential verdicts
read the same inputs as for a crash.

Vendor failure evidence: where a vendor keeps its own machine-readable failure
record, the adapter reads it and attaches it to that same `completed` payload as
`vendor_failure`. Claude reads its stdout API-error result (`claude_stdout`) and
AGY its terminal non-`SUCCESS` `result` (the result's own `status` as the code,
its error words, `agy_result`). Codex reads its
session rollout's last `task_complete.error` (`codex_error_info` + message), read
fail-soft from the run's own `CODEX_HOME` and bound to the turn this process ran
(the last completion must match the last started turn when markers are present
and not predate the spawn second). On the app-server it must also name the
failed root turn identified by the stream. Without a matching record, the
wire's own `codexErrorInfo` and words (`codex_app_server`) stand. Typed evidence
outranks words alone. If the two typed accounts disagree on quota, keep the
non-quota diagnostic and give neither authority to establish a limit. For legacy
`exec` without a turn ID, a same-second rollout can refer to the prior turn;
retain it as a diagnostic only, not proof of quota or rejected carried state.
The orchestrator
reads it from any completion the harness voiced its error on, with OS exit
evidence or none (a Codex app-server turn ends with neither an exit code nor a
signal); a signal kill and a cancelled completion carry none. It belongs to
that try: the try's `poolAttempts` row carries it, and the terminal failure
record carries `vendorFailure: { code, message, source }` of the LAST try of
the attempt it speaks for (candidate lane: the sole candidate or an errored
winner's arbitration record; read-only and plan lanes: the last attempt; a lone
deep-scan scout speaks for itself; several failed candidates or scouts and
budget terminals carry `null`), so a later try that
ended without evidence, crashed or was cancelled never speaks with an earlier
try's cause. The forwarded code is opaque evidence: no consumer branches on its
value, and it never decides retry, rotation, cooldown, credential verdicts or the
record's `category`/`code`. An attempt's cause line in a failure message (and every
text repeating it) quotes its last try's evidence after the error as
`(vendor <source>: <code>, "<words>")`: words masked, cut to 240 characters and
omitted when the error already carries them; per-try rows keep it as fields. An
untyped `harness_error` record leads its next actions with one step to read it;
a typed refusal keeps its own remedy. The one translation is the adapter's own,
from the native record it read. Codex's typed usage refusal
(`usage_limit_exceeded` in the rollout, `usageLimitExceeded` on the app-server
wire) yields one typed `rate_limit` with `reopening: unknown` and no reset
after comparing the failed turn's evidence at completion. Another turn's
refusal or a contradictory typed record cannot justify a paid retry. A printed Codex error,
including a 429 message, is not a quota signal. AGY's inference-quota
refusals (`Individual quota reached`, account-wide; `Third-party quota reached`,
third-party model group) are reconciled once per try across `result.error`,
non-tool error steps, and the terminal stderr error record (`AGY_ERROR` or a
plain error/fatal stderr line, never stale warnings). An explicit non-quota
`result.error` is preserved verbatim over any older stderr quota line; stderr
only explains an undecisive generic `result` or fills a missing reset on a
matching refusal. Non-tool non-quota error steps are retained as provisional
evidence so a later error step supersedes an earlier quota step on exit without
`result`, while a subsequent `SUCCESS` clears both. An interrupted provisional
step (`aborted` / `exit_signal` / stream end without `completed`) preserves its
diagnostic without emitting an actionable `rate_limit`. An empty `SUCCESS`
yields to a classified quota record, and nothing follows `completed`. A
deciding stderr record carries its live observation instant on both derived
`resets_at` and event `ts` (including generic-result replacement) so registry
ordering compares real observation times against `/quota`. Durationless
refusals keep `reopening: unknown` under scope-qualified cooldown identities so
account-wide and third-party refusals coexist independently; their
`availability.resets_at` (and `model_scoped_exhaustions[].resets_at`) stay
`null` while the engine's bounded recheck remains on `cooldown_until`. Dated
AGY `Individual` cooldowns hold until reset or a newer authoritative `/quota`
read measuring every AGY model group; unspecified-model runs inherit the
profile's selected group from existing `/model`-scoped `agy_command_usage`
snapshots. A stderr quota line is the try's cause only while no later
non-quota step or terminal error followed it in observed time; cancelled,
killed or zero-exit tries without a reliable result never read a past line as
quota, and a genuine later 429 keeps its stated term. Replacing an AGY binding (`!keepsBinding`)
durably retires affected `agy_rate_limit` cooldowns via `quota.window.superseded`.
Because AGY CLI/quota probes expose no account identity, a started and verified
managed AGY login confirms only completed sign-in — never an account change —
so it preserves `agy_rate_limit` refusals and triggers a fresh `/quota` read
(`agy_command_usage`) for that scope (dated `Individual` holds retire if
all AGY groups measure healthy; `Third-party` and `reopening: unknown` holds
keep their stated term). Permit issuance and failed, cancelled or not-started
logins keep refusals without refreshing. An ordinary empty `/quota` read is a
measurement, not a replacement: a late independent third-party refusal of an
unconfirmed window survives it in either delivery order, and only events observed before the cutoff are excluded.
Metadata-only edits and unrelated logins preserve cooldowns; credential-binding
epochs stay scoped to logins that can mutate that profile's store.
Claude's failed stdout result with the exact `oauth_not_allowed_for_organization`
or `verification_required` code adds the typed account denial (`status`
`error_category` `oauth_org_not_allowed` / `verification_required`,
`entitlement_denied`) beside its unchanged record. Its HTTP 401 with no more exact
cause types its own `error` event `authentication_failed`; no other HTTP status
names a category, and a retry frame naming a code proves nothing.
The Codex code covers a spent plan window and a workspace out of credits alike;
durationless AGY refusals likewise do not imply a timed reopening. The app-server
run loop keeps that Codex code, and the turn's own record, on arrival for the
root turn they belong to, from a non-retrying `error` frame or a
failed turn. A new root turn clears both. An authorized retry retires the
previous turn's evidence at the next admitted `turn/start` write: its reply
must name a new turn. The adapter buffers early events for that identity,
keeps a delayed start from wiping its answer, and never attributes an earlier
completion to it. Before confirmation it declines new approval requests on
the retry; it can still match a buffered action to a later request once the
turn is proven. The first turn on a fresh thread retains its own approval path.
A queued active status is not a subsequent `systemError`. The error belongs
to the turn at arrival, even if the adapter has to wait for its start reply.
A lifecycle read can confirm failure only for a proven turn that stays current
through that read; a typed refusal still needs its own matching evidence.
Ordinary runs keep the thread diagnostic separate from the vendor cause.
After a complete drain, an ordinary non-credit attempt can report a transient
transport failure of the same settled turn. A companion frame without a code
or a confirming thread status does not erase the diagnosis. Uncoded network
errors and connection or stream failures without an HTTP reply qualify;
HTTP denials, typed usage refusals and conflicting codes do not. The
transport observation is independent of the displayed diagnostic. Reconcile
the terminal signal with a same-turn rollout before forwarding: a conflicting
typed quota refusal permits neither signal. A signal is not a retry authorization.
On a handback an earlier completion can prompt another status check, never
supply its result. Before an exact turn is confirmed, guardian review notices
and their call details remain in the turn's existing arrival buffer. Binding
records them only in the owned turn that was active when each arrived; it
neither offers access early nor changes which actions can be authorized.
If a lifecycle poll is the only fatal status and no separate vendor detail
was recorded for an ordinary run, keep the failed completion's diagnostic
after owned background work ends. That text alone cannot establish a turn ID
or authorize a retry.
An answerless completion can identify its turn without proving a native
failure (`native_failure_unproven`); it cannot trigger a rollout-based retry.
The terminal reads
the evidence once the process has stopped, so `systemError` loses it neither when the
frame came first nor when the stopped process wrote it last, and nothing waits
for a frame that may never come. A sub-agent thread's frames never limit or
speak for the root. Codex's carried-state rejection reads a record's code, never
its source; the wire's camelCase codes match none of its tokens. Every other
harness, and any missing or unreadable record, yields `null`.

On every terminal path (zero exit, nonzero exit, abort), the shared CLI run
loop attaches a bounded, adapter-redacted `stderr_tail` to the terminal
`completed` payload — raw diagnostics on the attempts channel (events.jsonl /
SSE / `--json-stream`), never a verdict axis. Persistence into attempt events
is guaranteed for consumers that drain the stream to completion; an
orchestrator-side abort that stops consuming before the terminal event does
not persist it (bounded residue). AGY observes redacted stderr lines before tail
eviction, retains only confirmed native denial and projects it as typed run evidence
(a turn ended on a native denial is never a success; see In-run continuation below).

Structured output: routes whose manifest declares `json_schema_output`
receive `HarnessRunSpec.output_schema` — a CALLER-supplied per-run schema the
run's final answer must conform to (agent race / ask answers), normalized and
strictified
for vendor strict modes (every object: `required` = all keys,
`additionalProperties: false`; inline root — both live-verified: codex
app-server `turn/start.outputSchema`, claude
`--json-schema <inline JSON>`). The conformance validator selects draft-07
(the compatibility default when `$schema` is omitted) or draft 2020-12 from
the caller declaration; the metadata declaration is removed only from the
vendor-strict transport copy. The two CLIs SATISFY the schema differently
(live-observed): codex constrains its FINAL MESSAGE to bare JSON
(structured-first parse path); claude materializes the schema as a
StructuredOutput TOOL — the constrained JSON rides the tool call while the
final message stays markdown, so the fenced-JSON path carries claude (and
every non-capable route). Structured output is also gated OFF when the spec
will ride the interactive stream-json transport — that vendor combination
is unverified; fenced parsing carries interactive runs.

Strict transport optionality is adapter-owned for the production review
contract. A caller schema keeps its original optional property semantics as the
conformance authority; for inline object properties and nested array `items`,
when the strict vendor form emits `null` for a property that was optional and
non-nullable in that original schema, the engine restores omission before
validation. Required or caller-nullable `null` values retain their original
semantics. Branch-dependent applicators, maps and conditional schemas remain a
typed conformance failure rather than being guessed. The receipt records the
number of restored adapter-created nulls as `normalized_optional_nulls`, while
the raw answer and invalid diagnostic stay unchanged.

Retained output is separate from completion authority. Sanitized assistant events
reach the per-run `events.jsonl` before live-preview suppression; candidate log
writes are not optional observer callbacks. Cursor buffered snapshots are tagged
as evidence and do not enter accepted-answer or retry predicates. The event-log
package projects this ordered stream into `final/retained-output.md`, separating
attempts and physical `session_id` values while retaining explicit delta bytes.
It excludes reasoning, tool output and status prose. Text carrying an
adapter-issued `speech` key is one block per key: its fragments extend the block
until the harness's complete text replaces them, and another key is another
block even for equal words. A frame whose adapter names the keyed run it joins
(Claude's `text_runs_joined` frame, `payload.joined_speech_keys`) makes those
blocks one block only when they are the try's last blocks in that order, none
complete or final, and the frame's text is exactly theirs joined; otherwise
every block stays as recorded. Other unkeyed text collapses only exact
repetitions. An exact adjacent delta/flush/final repetition of the try's last
text block is that block's final form (so Claude's unkeyed `result` is the final
form of the block it repeats). By the rule the reviewer parser input shares
(`StreamEcho`), an adjacent unkeyed complete message (after a fragment or a
buffered snapshot, or itself buffered or a typed final) byte-identical to the
unkeyed fragments since the previous complete message, from the start of one
run of fragments across tool calls and other events, adds no block: its text
stays in the streamed blocks as recorded (an Antigravity result repeating its
whole turn, an ACP final the text after its last tool). A suffix that begins
inside one uninterrupted run is not a repetition, and keyed text resets the
rule, so it is never joined to unkeyed words. A block holding a typed final is
closed, so the next native turn's text stays its own block. A whitespace-only
block (a fragment between tool calls) stays exact inside a section that has
visible text; whitespace alone is no retained output.
When the run FAILED, the announced file
is then named by the failure record the terminal wrote (`final/failure.yaml`):
in its existing `logRefs` (run-relative, beside `runDir`), the record's address
for it, and in a notice that it is retained text, not an accepted final answer,
inserted right after the `safeMessage`'s first line and before the rest of the
original message (such as its account attempts). The cause keeps that first
line, so route health still groups failures by it, and a reader that bounds the
message meets the complete notice only if the cause line and notice together
fit its bound. The record is replaced atomically (a temporary file and a rename): if that fails,
the announced output stands, the original record stays whole and the run log
gets its own status. A
terminal-facts failure record written after the publication names the
announced file the same way, after its own cause. Only the failure record
carries the notice: the `run.failed` error and both summaries keep their text,
and the native cause keeps its own fields (pool attempts, vendor failure). A
cancellation keeps its own message. A missing WorkReport still means an
unverified work state (a contract failure on the native channels, a disclosed
`unverified` on the instructed fence); no additional generation is performed to
repair the format.
A final-only successful answer without captured files needs no duplicate retained
document. Captured file references are added from the existing attempt capture, using distinct
attempt-scoped handles; the original text remains intact. The full retained
Markdown fetch is exact like other text, but is not restricted by the log
preview fetch ceiling. Inline/native rendering keeps its own preview limits.

The direct observer delta cap does not truncate public event replay, whose
existing backpressure and client display bounds remain in force.

Cursor #756 preserves earlier speech alongside a successful Ask/Agent's
selected text answer. The recorded handoff refined by the matched completion
anchors the start; speech from that winning physical session stays ordered
through intervening tools and notices, excluding the final and its linked echoes.
Narration only before that handoff is not selected.
On `GET /v2/runs/:id`, set the query parameter `includeEarlierAssistantOutput`
to `true` to opt in. The `primaryOutput` object can then contain
`earlierAssistantOutput` with the bounded `text` preview (16 KiB), its
`truncated` flag, and the full artifact's `path` and `bytes`. The authenticated
artifact at `final/earlier-assistant-output.md` serves exact bytes even above
the ordinary preview ceiling. Omission or `false` keeps the legacy shape.
On positive evidence, `primaryOutput` can instead contain
`earlierAssistantOutputUnavailable`: `source_gap` or `publication_failed` (earlier
text could not be determined; neither asserts that it existed), or
`artifact_unavailable` (publication observed but the artifact no longer reads).
Earlier text is evidence, not a second accepted answer or WorkReport. MCP,
text inspect, addressed macOS details and ACP turns and replay present it
before the accepted answer, or a one-line note for a recorded reason; history,
lists, the chat bubble and strict finals stay unchanged. The projector uses
one settled event read to publish, and the existing event fold to read status.

Retained output is also a source of the in-run EVIDENCE INDEX: when an
attempt continues on a fresh session (`packet` carrier), the successor's
prompt carries the retained assistant output beside the original work order,
the admitted steering messages, the [questions to the user](#questions-to-the-user)
with the answers, the tool-call index and the diff stat. In-run,
that output is this projection over the current attempt's own events, read when
the packet rung is reached (malformed records disclosed): every physical
session exact, identity-rejected sessions left out, earlier good tries kept,
and a constrained final's machine-readable envelope added when its display copy
does not show it. The section stays bounded; the complete text is kept beside
the index (`continuation/retained-output-tryN.md`, later attempts' `try0`) and
named in the references that survive truncation. A `continueFrom` packet names
the predecessor's own `final/retained-output.md`. A native carrier (same or
moved session) gets no such file: it relies on the vendor's own history, whose
retention of interrupted text is unverified.

The announced-run guard materializes and announces retained output before the
existing terminal preparation fence, including deferred terminals. RunFacts
selects its report primary for diagnostic presentation; normal accepted output
remains primary on success. The retained filename never participates in accepted
plan/deliverable discovery. If storage fails, the original terminal cause stays
in force and a best-effort status names the preservation failure. Control detail
can reconstruct only the addressed interrupted run lacking a committed terminal
from surviving events, without changing its lifecycle, command record or RunFacts. Lists
and startup do not scan old logs; intentional retention remains authoritative.

Cancelled Git candidates retain their patch and actual execution-tree effects
through WorkProduct. Direct effects record the current pre/post snapshots and
existing revert anchor when available; isolated drafts are not adopted. A
convergence attempt captures its postimage before an early cancellation exit,
so it cannot advertise the previous attempt's anchor. Revert uses the recorded
execution root rather than a thread's later location or the stable project root.
Multiple unselected candidates retain separate patch links, without a winner.
Non-success Git evidence cannot be applied and follows ordinary age/reference
retention rather than an unfinishable pending-apply hold. A live run's Revert remains
available while that evidence is retained; a non-purged thread reference preserves it.

WorkReport envelope (D-16): on a `work_report_transport: constrained` route the
engine COMPILES a transport ENVELOPE `{ work_report, output }` that wraps any
caller `output_schema` and rides `HarnessRunSpec.output_schema`; the caller's
original schema stays the conformance authority for `output` after unwrap (the
contract keeps both). With no caller schema a `final_message` route (codex)
wraps the markdown deliverable as `output: string`; a `side_tool` route
(claude's `--json-schema` materializes a StructuredOutput tool) arms a
`{work_report}`-ONLY schema so the prose final stays the deliverable and the
report rides the tool payload (the adapter surfaces it on the final message's
`work_report_side_tool` payload); a `validated` route (cursor, agy, acp — no
native schema) ASKS the model to write its complete markdown answer normally and
end with a fenced `{work_report}` metadata block that the finalizer validates
off the last fenced block. Historical fence-only `{work_report, output}` replies
remain readable through a compatibility fallback; a nonempty markdown prefix
is always canonical, and legacy `output` is consulted only when that prefix is
empty. The three tiers
are one resolver (`resolveWorkReportEnvelope`) and one unwrap
(`unwrapWorkReportEnvelope`, keyed on the envelope `channel`;
`workReportEnvelope.ts`). The unified
attempt finalizer (`attemptFinalize.ts`) removes the transport beside
`finalizeStructuredOutput` — `answer.md` persists the deliverable, never a
valid envelope/footer — and validates the model-authored
`WorkReport { state, required_inputs }`. On the two NATIVE channels
(`constrained_json`, `side_tool`) a missing/malformed report is a typed
`work_report_contract` failure (never a prose success): there the envelope is
the only witness that the final is the model's own. On the INSTRUCTED fence
(owner decision 2026-10-05, partially revising the 2026-10-04 strict reading)
nothing enforces the footer, so any footer problem — no fence, a last fence that
is not JSON or not an object, an object without `work_report`, a malformed or
contradictory report (completed with `required_inputs`, needs_input without
any), a historical fence-only envelope with a non-string `output` — is a CLEAN
outcome: the lifecycle succeeds, `work_state` is
`{state: unverified, source: validated, unverified_reason}` (the typed reason
rides attempt telemetry and the run's outcome facts, and the shared outcome
banner renders `work state unverified: <reason>`), and the deliverable is
the COMPLETE answer text with nothing cut: a trailing fence that is the
consumer's own JSON or code stays, and so does a broken footer attempt, so a
malformed `needs_input` claim cannot veto but remains readable in the answer.
Only a VALID report is metadata and leaves the deliverable. The contradiction
claim is also retained as evidence (`reportProblem`) and a Council draft with it
is an ordinary accepted draft. A valid `needs_input`/`incomplete` report still
becomes a `work_state` veto on every channel; on the instructed fence it also
outranks an unusable historical `output` slot. The canary
`[INV-116:work-report-contract]` pins the native-channel failure.
An attempt that errored without ever accepting a typed final has no report to
validate on any channel: one owner (`unwrapAttemptAnswer`, shared by Agent, Ask,
Plan and the deep-scan reducer) gives it `{state: unverified, source: <the
route's>}` with no reason — never `footer_missing` or a `work_report_contract`
verdict derived from text that never became an answer — and the finalizer
reports `absent` only for a route that carries no transport.

Claude API-error results retain the originating attempt's vendor message and
nullable machine code as opaque failure evidence. A native stdout error result
carrying `api_error_code: claude_code_version_too_old` additionally produces the
`vendor_cli_too_old` request refusal: it names the selected entrypoint and observed
CLI version when known, recommends updating that installation and stops account
rotation. A generic HTTP 400 or a model answer quoting the error cannot produce
that refusal. Older CLI streams can omit the machine code; their original message
survives, while ordinary structural account failover remains available. No model
minimum-version table or prose classifier substitutes for missing evidence.

Context signals (D-16c) are a sibling of the transient-retry taxonomy and NEVER
enter the retry loop. The claude adapter maps FIXTURE-PROVEN 2.1.165 frames onto
the typed `context` field of `HarnessEvent`: result `terminal_reason` (`prompt_too_long` and
the rapid-refill breaker `rapid_refill_breaker` → `capacity_exhausted` with a
typed cause), the `compact_boundary` system frame → a compaction event, and the
top-level typed `rate_limit_event` → the existing `rate_limit` signal (a routine
`allowed` or `allowed_warning` heartbeat may carry independent measured quota
windows but never arms rotation). The codex app-server's root-thread v2
`item/completed` `contextCompaction` is only observed: a `status` event with a
`compaction_completed` `context` and no token counts, so it never counts as
agent progress. Only the turn that `turn/start` confirmed and the root turns
starting after it are this run's; a resumed thread's earlier or unseen turn is
not. A compaction still queued when the run ends is reported before the
terminal. Codex exec's
recorded oversized-input refusal remains separate: the app-server preserves
RPC data and emits `request_refusal`, which reaches final failure as
`input_too_large` with Unicode-scalar measurements and no quota reset. It stops
account rotation, same-harness fallback-model and convergence retries; ordinary
failover remains unchanged. Grok's proven [OS argument overflow](../packages/harness-grok/README.md#models-effort-and-protocol)
uses the same request-refusal channel, but `process_argument_too_large` is an
adapter preflight, not native error evidence or a model input limit: it is stored
as `validation` with the measured flag and bounds. No task process starts and
the engine does not retry the same harness or rotate accounts. Grok's startup frame reporting an `apiKeySource`
other than `oauth` (session login) is the `credential_source_unconfirmed`
request refusal with the reported value and stops the same paths, also when
that frame contradicts the scoped tool policy: each further launch could send
a paid request before its own startup frame is read. A tool-policy
contradiction alone stays an ordinary pre-progress failure, and an absent
field is disclosed as unknown; neither is a refusal. Antigravity's own stderr
machine record of a failed headless turn (`AGY_ERROR: {json}`, printed before
it exits 3) whose last line in a try that voiced its failure says exactly
`retryable: false` is the `vendor_not_retryable` request refusal with the
record's `error_id`, except when the try's reconciled terminal failure is a
classified inference-quota limit (`Third-party quota reached` or `Individual
quota reached`), which takes precedence so rotation and cooldown still apply; an
earlier quota step superseded by an independent non-quota terminal failure
retains `vendor_not_retryable`. When emitted, `vendor_not_retryable` fails the
run as `harness_error` and stops the same
paths and the in-run continuation, after progress too. Any other value, a
missing field, an unreadable record, the same words in model output, or a
warning a session continued past is no refusal; the vendor's failure words stay
opaque evidence and the record does not establish the failure's cause. A raw API
POST carrying native media that got no usable answer is the `delivery_unknown`
request refusal (`source: raw_api_post`, `reason` `timeout`, `aborted`,
`network`, `unreadable_response`, `http_status` or `provider_error`): the
provider may have billed it, so it stops the same paths. An Antigravity try
whose model may have opened an offered copy and gave no usable answer is the
same refusal (`source: agy_print`), with the vendor's own `vendor_not_retryable`
beside it in `vendor_refusal`. A Codex audio turn (`source: codex_app_server`)
and a Claude Code turn with an inline PDF (`source: claude_stream_json`) that may
have reached the model without a usable answer are the same refusal, so the PDF
does not go to another Claude account. A Claude HTTP 4xx answer other than 408
and 421 is an ordinary failure when the CLI's whole output was read and shows no
model work (output, thinking, a tool call, a compaction it began or input counted in
`usage`, cache writes of either lifetime included):
account rotation and the quota reset time still apply. An earlier turn's result in
a resumed session is no such sign, nor are the session totals in `modelUsage`, which
still count that turn. An image alone has no such
refusal and is retried together with the text. `delivery_unknown` also stops the
solo Plan fallback to the next harness; `vendor_not_retryable` alone does not.
A Stop or run deadline
retains its cancellation reason and the media warning when dispatch was attempted,
also when it lands after that result was recorded. A raw API answer that is the
provider's explicit refusal of a patch request is the `provider_refused` request
refusal (`source: raw_api_answer`, `cause` `explicit_refusal` or
`content_filter`): it fails as `harness_error`, stops the same paths (including
solo Plan fallback), and keeps
its words in `final/retained-output.md` and its usage; an Ask keeps the refusal
as its answer. A delegated Claude Code run that terminates on `stop_reason: "refusal"`
emits `provider_refused` with `source: claude_stdout` and `cause: content_filter`
(projected to clients negotiating `X-Claudexor-Failure-Codes: 4`), demotes refusal
prose to a status event rather than author output, keeps usage, and sets
`CLAUDE_CODE_NO_MODEL_FALLBACK=1` so the CLI does not silently substitute another model.
See [native attachment behavior](INTEGRATIONS.md#document-ingress-and-resource-references).
`capability_profile.input_limits` declares the
verified native turn-text bound only on the observed CLI version. The catalog's
`inputLimits` entry's `askPromptBudget` subtracts shared thread-pointer framing for ordinary
ASK initial attempts (`prompt-framing.ts`), including thread turns. Other shapes
remain unbudgeted; no predictive native refusal or guessed model window is added.
The native input cap excludes separate instructions and is not token capacity. A terminal `capacity_exhausted` with no completed
WorkReport maps to `interrupted / context_capacity_exhausted`.

The max-turns cap (#299) is a sibling typed stop: the cap ends the run and the
caller chooses what happens next. Claude Code reports a capped turn as an
`error_max_turns` result (`is_error`) and then exits 1 (read from the 2.1.316
binary); the Grok parser maps a result of the same shape the same way, which is
tested on synthetic frames only (no capped Grok run has been recorded). The
adapter emits one `error` event carrying the typed `turn_limit` field
(`turnLimitError` in core), whatever the exit code, so the run loop records a
following non-zero exit as the harness's own report rather than a crash, and a
consumer that only reads errors (the thread summary pass, the auth capability
smoke, the reviewer engine) never takes the partial narration for an answer.
With no completed WorkReport the finalizer maps it to `interrupted /
turn_limit_reached` (label "Turn limit reached", ACP stop `max_turn_requests`)
in every lane: Agent candidates are never reviewed or adopted, an Ask chain and
an all-capped deep scan end interrupted, and the Plan pipeline's failure
terminal names the same reason. Nothing re-runs the work implicitly: the
attempt is never resumed, rotated or replayed under the same cap, the Ask
`fallback_model` replay and the solo Plan fallback to the next harness are
skipped, and an Ask chain never falls through to its next harness after it.
The partial stays in `final/retained-output.md` and the attempt's evidence, an
unfinished Agent tree stays under custody where the run keeps stopped work, and
Agent and Ask terminals carry `resumable.cause: turn_limit` for an explicit
`continueFrom`; Plan has no in-run continuation facts, and its next step is a
later thread turn. The D-16d one-shot continuation stays context-only.

One-shot continuation (D-16d): when an eligible terminal `capacity_exhausted`
(cause `repeated_refill` only — `prompt_too_long` may be an irreducible packet)
leaves no completed WorkReport, `continuation_count == 0`, and the run is
read-only or enveloped (in-place excluded), the engine launches ONE fresh native
session (`nativeResumeAvailable: false`) re-grounded by a mechanical-first
checkpoint packet synthesized via the continuity module (sibling of
`resolveContinuity`), followed by what the exhausted attempt asked the user (in Ask, every
attempt so far). The continuation is disclosed as a typed `run.continuation`
event with the count; on completion it supersedes the exhausted attempt as the
run winner. Context exhaustion keeps this thread-packet path; the in-run
continuation ladder below handles account and transport stops and discloses
its terminal through the same `resumable` block (cause `context_exhausted`).

In-run continuation (Agent and Ask only; the ladder inside one attempt): the
candidate loop and the Ask read-only chain hand every settled try to ONE
per-attempt planner
(`packages/orchestrator/src/inrun-continuity.ts`, pure decision in
`carrier-planner.ts`). The planner observes the stream — the native session id
on `started` becomes the attempt's durable SESSION CAPSULE
(`attempts/<attemptId>/session-capsule.json`: harness, session id, holder
profile, the located history file and its sidecars, cwd, requested model;
re-located through the adapter after the try settles), the typed limit that
ended the try, this try's attested model, the identity of a resumed session
(compared on `started` for adapters with the `continuity` capability, whose
resume keeps the id; codex compares the `thread/resume` reply before
`turn/start`; on other harnesses a new id after a resume is recorded as the
session) and the adapter's typed rejection of carried state. An adapter whose
CLI keeps running a resumed session's commands in the folder that created it
declares `resumeKeepsCreationCwd` (Antigravity). That folder's real path, read
before the creating launch and carried unchanged through later resumes, is kept in
the thread session row and beside the capsule (`session-origin.json`, matched by
harness and session id), whose own shape older engines parse. Continue and thread turns resume
such a session natively only when their own folder has that real path. Otherwise a
new session starts from the recorded work, and a status event carries the code
`native_session_root_changed` or `native_session_root_unknown`; on Continue,
`run.continuity` repeats the reason as text (`move_note`). Tries of one attempt
share a folder, so none is refused. An adapter whose CLI answers a missing
session with an empty one under the requested id declares `resumeStore` (Cursor):
there a matching id says nothing about the history. Before Continue, an in-run
continuation or a thread turn resumes such a session, the adapter names the
history file that launch would read, by path and times only; an empty file counts
as missing. The engine resumes only from the real file recorded when the session's
last try settled, neither created after that record nor older than it
(`native-session-store.ts`). A thread reads the record in the run its lane
checkpoint names (the last turn's run where there is none), wherever that run was
recorded, from the session that carried the run's work. The receipt then says memory
`unknown`, since a path and times do not
identify a conversation: a file replaced with its times kept (or with later ones, on
a file system without creation times), or lost between this check and the launch,
goes unnoticed. Otherwise a new session starts from the recorded
work (a packet is `partial` memory), and the run discloses
`native_session_store_changed` or, without a usable record,
`native_session_store_unknown`. The same capability names what an ordinary Agent
turn on an account needs from its lane (`laneEnv`) to keep its session where the
thread's other turns look; launch, lookup and an in-run account hop all use that
answer. "Acted" is a
sticky fact of the attempt (an accepted answer, agent progress, a file change
or a diff in any try). An attempt that did not act keeps the rotation and
transient rules above, except typed context exhaustion, the max-turns cap and
native permission refusal end the attempt rather than replaying the same limitation. AGY recognizes a cut by `denied_actions` without
subsequent progress or by the native stderr diagnostic. In run and review it can
continue the same conversation twice without upgrading access or repeating a
refused action. An unresolved cut emits `permission_denial` (`capability_refused`).
A read cut after requests for parts with none seen stops immediately.
`agy_own_input_unread` rejects answers missing a requested part, any part after a
file refusal, or all parts after a failed directory read. It stops retries,
Ask's `fallback_model` and further Agent rounds on any harness, since commands
may already have run. Solo Plan can try the next planner. A permission denial
alone still allows configured fallback or repair.

<a id="claude-moved-session-custody"></a>
After progress: a typed vendor limit on an
unpinned `rotate` route hops to the next eligible account and the next try
carries the work — `native_moved` when the adapter's `continuity` located the
session and moved it into the target store (claude: `<sid>.jsonl` + `<sid>/`
sidecars; codex: every rollout part, copied without following a link). Claude
stages verified bytes, sets aside the source, then installs the destination
exclusively. Profiles in the same physical store change only the holder. The
source remains the capsule's holder until a matching init followed by positive
progress (or a successful clean result) and exact staged-prefix growth. Later
errors or stops do not undo verified progress. Reversal keeps A's independent
backup through B's cleanup and gates each transcript discard on A's restored
bytes. An interruption can leave a private restoration file without a recorded
identity. Recovery preserves it and stages a new copy from the verified backup
under a fresh name. Unaccepted moves keep A's quota evidence and unique B bytes.
Only a
definite target HTTP 429 before work can hop again: the before/after writable
trees must match, and the restored transcript is rechecked after account
readiness reads when acquiring the next move.
An unaccepted move vetoes further dispatch on context exhaustion as well.
Before a Claude transfer, the engine checks recorded launches of the SID on
its holder in the addressed run, prior thread turns and Continue chain,
including retained links after command cleanup. Before spawn and outside the
inactivity window, each managed native resume waits for the local journal
appends queued through its opening entry and for the file to close. A write
failure covered by that barrier or a close error reports
`claude_native_resume_journal_unavailable` and keeps the prior holder without
dispatch or failover. Stop prevents spawn and keeps the holder; a hung journal
can still delay settlement. The record covers a process crash, without fsync.
Legacy native receipts and old Plan native-resume notices can identify a possible
writer without init. A launch needs its own recorded exit or reap, or complete
settlement of its terminal run scope. Unreadable predecessors block transfers
of inherited history; a recorded fresh origin can separate an unrelated gap
from the new SID without skipping any readable writer evidence.
An accepted handover proves only its named launch. A later transfer verifies
the accepted transcript prefix and rechecks the measured file at acquisition;
later appends can carry forward. If proof is missing or the history has changed,
Agent and Ask stop the in-run transfer with the holder preserved. A separate
Continue on another eligible profile checks again and, if verification still
fails, uses a fresh session and an evidence packet. If the
in-run transfer stopped on writer proof before moving any files, the holder's
saved native session and limit remain available for Continue on that account.
Eligible same-account retries still reopen the same SID. Local resume can choose the
newest regular file in its owned store; a move still requires a unique source.
A packet Continue, or a fresh Continue with a move outcome, stays partial on later native tries.
A completed
target turn with unsettled custody keeps its result and runs the policy and
review gates, but no further repair launches. Uncertain steering from an
unaccepted try travels as a reference for reconciliation, never as a resent
live command. Claude never moves into a disposable envelope's store.
Stop or restart never removes a copy while a writer may remain. The
per-session record lets the original thread publish an accepted transfer again
before selecting its next carrier. Recovery checks the destination profile's
login directory or setup token's thread store against the recorded destination.
If the profile no longer owns that store, publication stays pending and the
source backup remains intact, even if the thread already lists the session on
that profile. Recovery cannot distinguish a profile recreated between turns
with the same ID and store. It also cannot establish which model answered.
The lane keeps its own observation only for the same native session;
otherwise the model is unknown. Unresolved custody uses a packet: on macOS
and Windows an empty process census after an interrupted launch cannot settle
the move, so native recovery can remain unavailable indefinitely. Named private
backups, restorations, stages and quarantine files can contain full conversations
and sidecars. An interruption before journaling file identity can leave private
`.claudexor-moved-` files not listed in any recovery note. Do not infer cleanup
from a terminal result or remove files on a name match alone.
The strict receipt is unchanged: `move_outcome`, recovery notes and
`account_switch_consent` live on the surrounding `run.continuity` payload.
Codex keeps eager source retirement after capsule write.
Claude can resume within an API-key thread lane using its own scoped store.
It does not transfer transcripts across profiles on a known API-key route,
including an explicit key selection without a registry row. The default login
cannot stand in for a holder whose recorded transcript is outside its store.
For an unnamed Claude holder, Continue compares the accepted start's credential
source at the selected attempt, session and profile with the new admission.
Key and setup-token attempts can share a retained envelope, so a matching path
alone cannot authorize a resume between them. A legacy paid route identifies a
key; a legacy login needs a recorded path verified in the login store. Missing
or inconsistent evidence takes the packet. If a native Continue stops before
its own start, follow its recorded run and attempt back to the accepted start
only while the harness, session, holder and file all match. An inherited key
holder still reports that it cannot move across accounts.
When the hop is allowed but the native carrier is unavailable, the carrier is
`packet` (a fresh session whose
prompt is the original prompt, in a thread with all its earlier turns as described
below, plus the bounded evidence index; owner answer
1B) — never a fresh replay; an untyped error (`transport`: errored, not
aborted, not a typed refusal, not context exhaustion — no proof that a process
died or the network failed) resumes the same session on the same
account (`native`), or `packet` once a typed fact (locate miss, identity
mismatch, adapter rejection, no session ever reported) proved the native
carrier unusable, bounded by
`transient_retry.max_retries` per account; hops are bounded by the profiles
already tried. Claude's failed terminal CLI diagnostic naming a missing session
also rejects the native carrier; generic execution errors and model prose do
not. A transcript outside its holder's store stays there: a locate miss takes
the packet.
A bare backoff frame (`retry_delay_ms`, no reset, no
constraint) is transport when a session exists to resume. A typed usage
refusal with no reopening time (`rate_limit.reopening: unknown`) is never a
same-account retry: after progress it is a typed limit (a pin ends with the
no-timer record described under the quota admission rules; otherwise the
resolved `limit_action` hops or stops), and before progress it ends the attempt
whenever rotation does not move it, instead of replaying the work order on the
same account. Strict pins hitting a rotation-eligible typed limit before
progress resolve through the same non-rotating terminal (`pinned_limit` with
scope and reset) rather than `pool_exhausted`. For AGY alone, a dated refusal
(`resets_at`) is treated alike: under `limit_action: fail` / `ask` it ends with
a typed terminal carrying the vendor's reset across Agent, Ask (including
single-native-try admission after readiness timeout, preserving the one-dispatch
limit), and unpinned solo Plan (preserving planner dispatch and fallback policy),
before and after progress; other harnesses keep their prior dated-limit rules.
A later typed non-quota failure of the same try (a final login refusal or an
`api_error_status` other than 429) retires that try's quota signal before rotation
or retry is decided. On a native carrier
the user prompt includes a standard notice ("the previous process stopped …
continue from where it stopped … a cut-off tool call may or may not have taken
effect … finish with a self-contained final message").
`instructions` are untouched (Claude resends its recorded
system prompt on resume). Native and packet continuations pin an initially
unspecified model to its attested id only when the route lists that id; observed
display labels are never sent as model ids. An input whose delivery is uncertain (a try that died
before its first `started`, a steering message admitted but not echoed) rides the notice
as a reference to reconcile, never a blind replay. A typed provider refusal on
a pin or with `fail` / `ask` still ends the try. A spent pool with no eligible
successor ends typed. A typed request refusal ends the
attempt with no retry, continuation or rotation, after its try settles like any
other: its progress still counts as acted work and its cause is `other`. Any
other typed refusal after progress also ends it (`other`), except one: when this
attempt's own hop carried the work (outside a pending reversible Claude move)
to an account whose try ends in the
adapter-proven account-wide denial (`entitlement_denied`: Claude's
`verification_required` or the organization's exact refusal) before any work of
that try (no agent progress, file change or accepted answer, which alone decide
under read-only access, Ask's or an Agent's; a writable lane also needs the same
Git-result digest as before, and its incomplete, directory and legacy preview
captures never qualify), the same work hops on (receipt cause `other`,
rotation `structural_pre_progress_failure`) with no same-account retry; a refusal
beside it of another class (a retired login refusal is none), a same-account resume
and a successor's first try keep the stop. A spent pool then ends
`credential_pool_exhausted`; the held account adds no reset to it. Thread
session publication
follows an accepted handshake; mismatched sessions and sessions whose recorded
history is not full (packet-born, a successor's partial or unknown one, or one that
started without the thread's record) never replace the lane binding.
A packet continuation updates the thread disclosure to `packet`,
including a preceding lane switch: a try's own, else the one the record in its prompt
names. A resent prompt that lacks any of the thread's earlier turns (the session left behind
held them, or their record failed) gets the whole thread as a packet of its own (a summary
only if one is saved, the workspace as the attempt's start read it) in place of what it
said of them. The disclosure counts the turns in the prompt. When that packet fails too, the
prompt stands and the disclosure is `degraded`; its event keeps the reason. The next turn
hydrates that lane through the
existing thread packet. Retained assistant evidence spans every try of the
attempt, exact per physical session (see Retained output); identity-mismatched
tries contribute no assistant output, and their stream stops at the mismatch.
The evidence index pairs tool results by try and tool-use id within each
attempt. An edit is completed by its tool result or by a typed
`completed` frame (the tool reference's `phase`: Codex items per path, AGY
steps keyed by their recorded step index); completion is not success, so a non-ok outcome is
shown beside it. A result that names its tool but no earlier call (OpenCode's
completed-only frames) is its own completed row with its target and outcome;
an ambiguous, repeated or nameless result adds nothing. A closing result whose
`command_outcome` reports no observed exit (#450: timed out, backgrounded or
unknown) is listed as unconfirmed with that state, never as completed, whether
it closed a call or stands as its own row. A later `command_outcome_refined`
status replaces the command facts of the one call its result closed as a
background handoff in the same try, once, so the packet names a reported
completion (still unconfirmed: no exit code) rather than the stale handoff; it
closes nothing itself. Edits are identified
by their complete recorded path (`payload.path`), never the 500-character
display target. A typed start never closes anything, repeats add no row, a
null target never closes a named start, the companion `file_change` of a call
its result already closed adds nothing, and any other untyped edit frame
(Claude's edit call, older Codex logs) reads "completion not confirmed" until
a result closes it. The index shows each message once, marks delivery by
a carried attempt, keeps the newest runs' questions and counts older runs
omitted. In the index and native resumes, compare message admission with
the first record of each reply within a run. Later receipts preserve this order.
Missing numbers leave it unknown. Replies grant no permission.
A truncated work order names its size and `context/work-order.md` when present.
A route without file access (`git_patch_envelope`) gets the full text inline.
Evidence paths and tool counts survive prose truncation.
Begun continued tries, launched Claude resumes that pass
account-switch consent, and preparatory Claude moves stopped before launch receive a
`run.continuity` receipt (try index, carrier, cause, from/to profiles, memory
full/partial/unknown from the session's recorded origin rather than the carrier
word, so a packet-born session stays partial on later native resumes, moves and
successors, instructions as_sent/vendor_snapshot, re-ingested
tokens, this try's observed model and mismatch, identity check, input
delivery) beside the existing `route.profile.rotated` evidence. Every terminal
whose work is unfinished — non-success lifecycles and succeeded runs whose
work state is `needs_input`/`incomplete` — carries `resumable` on its
terminal event and in `final/resumable.yaml` (cause, `resetsAt`, window and
evidence, the carriers still usable, the native session and the workspace),
decided by the work outcome, never by the lifecycle word. A known Claude API-key
holder does not offer `native_moved`, and a `resumeStore` session without a recorded
file is named but offers no `native`. Where there is no profile row, the actual
credential route on the session's start event supplies that fact. Completed harness tries
also retain continuation facts when gates, review or arbitration leave acted work
unfinished (`cause: other`). Cancellation includes these facts for Ask as well as
Agent. An in-place or read-only execution root is `workspace: in_place`; an
isolated envelope is `none` in this release. Ordinary pool exhaustion uses the
pool's earliest typed reset. A reversed Claude move keeps the restored holder's
own dated limit, even when the next carrier is a packet. Claude records reversal
intent before any restore. The next thread turn or Continue carries corrections
left outside the restored history. A mid-stream hard budget cap prepares no further try.
The separate Plan pipeline keeps today's behavior: it does not use this
controller and does not emit these in-run `resumable` facts. Live plan checklists
ride typed
`HarnessEvent.plan_progress` (codex `todo_list` items; claude
TaskCreate/TaskUpdate accumulation — TodoWrite kept for older CLIs), forwarded
as last-wins `plan.progress` run events and projected on the run detail as
`planProgress`; per-candidate evidence cards are projected on the run
detail as `candidates` from attempt/review/decision artifacts.

Repository release review is independent of the product's internal review
engine. Current publication accepts a reference to the complete independent
report and dispositions plus the responsible maintainer's confirmation, and
binds the release to its exact successful CI candidate. The protocol is defined
in [CHECKLISTS](CHECKLISTS.md#release-review-protocol-inv-125inv-139); no local
per-commit hook, named model pair, timing overlap or signed review envelope is
required. Historical signature contracts remain readable through the archived
review verification helpers. Product reviewer selection, cross-family gates,
arbitration and delivery rules above remain unchanged.

Runtime resilience is typed. Adapters translate native transient failures
(network lookup failures, stream disconnects, retryable HTTP statuses, timeouts)
into typed `transient` `HarnessEvent`s; the orchestrator may retry only within the bounded
global `runtime.transient_retry` policy and only when the failed attempt produced
no deliverable. Reviewer panels use `runtime.reviewer_timeout_ms` (default 10
minutes). A timed-out reviewer still records any observed model/route proof that
streamed before timeout. Candidate/planner/read-only harness streams carry an
INACTIVITY watchdog (`runtime.harness_inactivity_timeout_ms`, default 60
minutes; env `CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS`): no useful agent
progress for the window means the vendor CLI is wedged — the stream is aborted
(process-group kill) and the attempt fails with a typed message instead of
parking the run in `running` forever. One closed typed policy resets the window
for non-empty thinking/message deltas, tool calls/results, file or patch
changes, plan progress, and a completed compaction as a typed `context` event
(`compaction_completed`; its start does not count). A typed `native_wait` (a
Codex root `sleep` item, 1 ms to 12 h, that only an exact `reasoningMode` run
reports; an ordinary run reports none) is not progress either: it delays only
the current window by the proven pause, from its start until its completion or
declared expiry, whichever comes first; repeats, foreign or unmatched waits
change nothing. Such a sleep counts only for the run's own root turn running
where it arrived (never before that turn's start, nor for an earlier, completed
or superseded turn; a turn starts once). Completion of the item or turn, a
newer own turn, root `systemError` or process drain closes it with the length
its start declared. Starts, status/retry/
reconnect/keepalive chatter, usage-only updates, transient errors, terminal
frames, and unknown future event kinds stay observable but do not extend the
lease. Waiting on a typed user interaction suspends the watchdog under the
separate finite-or-disabled interaction policy, and so does the lane's own wait for a
full journal (flow control under [Main thread and disk waits](#main-thread-and-disk-waits)).
A tool call that streams nothing for the whole window is indistinguishable from
a hang and is killed. An explicit
Stop reuses the timeout's bounded drain: from the attempt's next read after
Stop, Ask, Agent and Plan read what the cancelled stream still reports and then
close the source, both within one cleanup deadline, not one each. What they read
then stays as evidence, including `attempts[].native_context_window`; it is not
published to live observers, even when their callback pressed Stop. Directory
attempts still collect the typed file paths those late events name, so files
written before Stop remain in the captured result; a Git attempt needs no such
list, because its capture reads the whole tree into the usual object result
(capture contract under [Design constraints](#design-constraints)). A late raw
`patch_produced` envelope is not accepted or materialized and its bytes are not
retained (nothing of it enters the project object store), while one accepted
before Stop is still consumed after the stream and captured like any change.
A model route or
Codex preamble stopped before its native process starts does not start it. A
read already pending when Stop arrives is not woken by Stop itself; it ends when
the source answers or the inactivity timer fires.

Set `runtime.harness_inactivity_timeout_ms: null` in the config to disable
only inactivity timing; ordinary cancellation, stream cleanup, resource limits
and explicit run deadlines remain in effect. The numeric environment override
still takes precedence over this setting. A numeric window longer than Node's
single-timer limit (about 24.8 days) is waited in chunks rather than shortened;
`withInactivityWatchdog` is the one owner of that conversion. No existing persisted value is
rewritten, and omission retains the 60-minute default. Whole-run limits are
independent: optional soft/hard deadlines can be changed on the live run through
the [integration controls](INTEGRATIONS.md#embedder-run-controls-v21).

Run detail includes terminal state and output-ready state. `summary.state` is the
daemon terminal/lifecycle state. `summary.outputReadyState` is
`pending | finalizing | ready | diagnostic`. New terminal runs consume the
optional `presentation` member of `RunFacts`, written from the last validated
`output.ready` state and the terminal-selected primary artifact; `primaryOutput` consumes the
same receipt. Retention truth wins that projection: `tombstone.yaml` yields a
diagnostic primary output, and a declared primary file that is missing or blank
yields an explicit diagnostic at the declared path rather than a false empty
success. Only legacy runs whose RunFacts predates `presentation` fall back
to artifact/failure inference. Terminal run detail also carries `runFacts`, read
from the validated `final/run_facts.yaml`. It is null before publication or
when the receipt is absent. Terminal CLI JSON and JSON-stream output project
the same value. Offline `inspect --json` reads the receipt directly, even
before publication. None of these surfaces reconstructs shared terminal facts.
The CLI checks HTTP 200 against `ControlRunDetail`. Invalid detail after
acceptance gives a typed failure with `retryable: false`. Retry the read
with `claudexor follow`. Never resubmit the run. MCP/ACP retain the handle
and report a redacted detail problem. `summary.webEvidence` and
tool-error rollups are projections of the engine-owned
`final/telemetry.yaml` (the orchestrator is the single evidence owner); runs
that predate that artifact report `available: false` instead of recomputed
guesses. Timeline projections include tool name, target/domain/path, error
summary, severity, harness, attempt, and raw event reference, and are capped
with an explicit truncation marker. With `includeTimelineFacts=true` on
`GET /v2/runs/:id`, a harness row also carries the event type, tool status and
exit code, and `context` kind its journal entry reports; other readers keep the
earlier row shape. A tool row whose `command_outcome` does not
report an observed exit is a warning, decided by that typed fact; so is the
`command_outcome_refined` row that later names the same command. Such a row's
facts carry no exit code, and a command's `ok` appears there only with an exit
code, an `exited` outcome or `command_exit_observed` (Claude's Bash or PowerShell
ended in the foreground: its task completed, or its synchronous result came).

## 8. Artifact Layout

Canonical project output lives under
`~/.claudexor/v3/projects/<project-sha256>/runs/<run_id>/`; no-project Ask uses
`~/.claudexor/v3/runs/<run_id>/`, and a one-shot run of an explicitly ephemeral root uses
`~/.claudexor/v3/one-shot/runs/<run_id>/` (saved patches in `one-shot/patches/`;
its Git objects and revert anchors stay root-keyed in that root's project
namespace). A thread created on such a root leaves it unregistered and keeps its
commands in the global partition, but its turns are not one-shot runs: a thread's
lanes, worktrees and purge are per root, so they share that root's unregistered
project namespace as thread-owned state: retention keeps it while the thread
references it. After the purge, runs retire, an envelope stays until its own
owner ends it, and empty containers go. Two limits remain: a retired run's tombstone
stays, and with it the namespace directory, and crash GC keeps an orphaned in-place
envelope while its recorded root is missing. A run's
recorded `runDir` is the address every reader uses:

```text
events.jsonl
context/task.yaml
context/context_pack.yaml?
context/processing_intent.yaml?   (routed lanes' frozen speed intent; Codex applies it, §7)
context/agy-input-<sha256>/*.txt? (AGY input too large for its stdin, exact parts)
context/agy-attachments-<sha256>/*? (exact attachment copies offered to AGY)
attempts/aNN/attempt.yaml       (Agent candidate evidence)
attempts/aNN/answer.md?         (selected answer, even if capture failed)
attempts/aNN/produced/<path>?   (Browser files and a Git workspace's images)
attempts/<envelope-attempt>/retained-envelope.json? (inspection-source address)
attempts/pNN/council-input.yaml? (Council planner input evidence)
council/draft-<harness>.md?
council/membership.yaml?
attempts/aNN/patch.diff
final/files/manifest.json?    (directory WorkProduct)
final/files/content/<digest>?
reviews/*.yaml
reviews/*-reviewers/reviewer-progress.jsonl
reviews/*-reviewers/evidence/DIFF.patch
reviews/*-reviewers/evidence/DIFF_SUMMARY.md
reviews/*-reviewers/evidence/metadata.json
reviews/*-reviewers/<reviewer>/metadata.json
reviews/*-reviewers/<reviewer>/raw-normalized-stream.jsonl
reviews/*-reviewers/<reviewer>/transcript.md
reviews/*-reviewers/<reviewer>/parsed-json-blocks.json
reviews/*-reviewers/<reviewer>/parse-error.json?
arbitration/decision.yaml
arbitration/pairwise.yaml
arbitration/synthesis.yaml
final/run_facts.yaml
final/telemetry.yaml
final/patch.diff?
final/work_product.yaml?
final/summary.md
final/failure.yaml?
final/answer.md?
final/final-messages.jsonl?
final/retained-output.md?          # received text and captured-file handles, not acceptance
final/retained-changes.md?         # separate unselected candidate patches
final/explore.md?            (legacy deep-scan output; current runs write final/report.md)
final/explore-findings.yaml?
final/omissions.md?
final/report.md?
final/plan.md?
plans/<harness>.md?           (plan mode)
attempts/aNN/events.jsonl?    (read-only modes)
<path>?                       (the delivered attempt's produced files, by the same path)
```

Patch writers publish identical bytes through a per-project content-addressed
`patches/<sha256>.patch` cache. Attempt/final `patch.diff` paths and private
`anchors/objects/<sha256>.patch` paths are ordinary hard links to those bytes;
replacing a saved patch publishes a new inode atomically. Ordinary saved copies
retain the existing non-flushing artifact-write contract; an anchor flushes the
shared inode before publishing its durable authoritative link. The cache path is
advisory. A mismatching cache object is atomically replaced with fresh supplied bytes before linking a new publication; existing links to the old inode are never rewritten. Filesystems that cannot link receive independent byte-identical copies. Masked display copies
and their different exact bytes remain separate objects. Existing plain-file
run trees and anchors stay readable without migration. Retention removes cache
entries only after their last run/anchor link is gone, and never one whose
publication is in flight in the daemon; anchors follow the
run-owned [retention contract](#7-control-api).

`final/telemetry.yaml` (`RunTelemetry` in the schema) is the single engine-owned
record of per-attempt web evidence (requested/effective mode, attempted,
satisfied, status), unrecovered tool errors, non-blocking tool-warning counts,
attempt outcome dimensions, statusless results, adapter-declared transient
failures, and dropped native events. The attempt outcome also carries the D-16
`work_state` axis (the model-attested WorkReport outcome — completed /
needs_input / incomplete / unverified — orthogonal to the process status per
INV-116); the control plane folds the winning attempt's `work_state` into the
run's `outcomeFacts`, so a needs_input/incomplete run is non-applyable and the
outcome-aware CLI exit projection returns non-zero even on a succeeded
lifecycle.
Surfaces project it; they never recompute evidence from raw events or model prose.

Attempt `processing`, `processing_cost_basis` and `usage_cost` preserve service
intent/submission/observation, prospective billing, and observed cash/valuation/
unknown amounts with independent knowledge. The optional
`attemptExecution` array on `ControlRunDetail`, also projected by MCP run reads,
contains `attemptId`, `harnessId`, and optional `processing`,
`processingCostBasis` and `usageCost` from those records. A terminal run with no
settlement, decision amount or telemetry file, even an unreadable or refused one,
lists its started attempts from events once any amount states its meaning: never
`exact`, with no `usageCost` if none was reported and without a review panel's
cash. There, cash beside a nonzero `unknownUsd` keeps `cashKnowledge: estimated`,
and `cashUsd` is only the known part; a settled record says `unknown` for the same
mix unless the unknown amount is proven included.
`usageCost` carries `cashUsd`, `valuationUsd`, `unknownUsd`, `cashKnowledge`
and `valuationKnowledge`. `unknownUsd` is a reported amount whose meaning is
unknown, not an estimate of unobserved spending; zeros with unknown knowledge
do not prove zero cost.

Attempt `usage` and run `usage_totals` optionally include `input_token_usage`:
complete input `total_tokens`, `cache_read_tokens`, and `cache_write_tokens`, each
explicitly nullable. Codex reports inclusive input directly; Claude and Cursor
report fresh input separately from cache reads and writes, so all three components
must be measured to derive their total. Legacy token fields retain their original
harness-specific meanings. The attempt telemetry owner folds the new fields
strictly across token contributions and attempts: any unknown contribution keeps
that field unknown, while an unknown write does not hide known total/read counts.
`ControlRunSummary` projects this stored aggregate verbatim as `inputTokenUsage`.

`final/run_facts.yaml` (`RunFacts` in the schema) is the canonical immutable
terminal-fact receipt. It binds the terminal outcome, canonical deliverable,
immutable presentation state and primary artifact, role-labelled participant
roster and planner count, configured-gate execution, review blocker ids, apply
eligibility and operator-decision presence, and the typed required actions. A
successful `final/summary.md` receipt may prove presentation is ready, but the
summary is never selected as the model's primary answer; a no-change success is
therefore `ready` with a null presentation primary. The schema-owned invariant validator rejects
cross-axis contradictions before persistence: examples include a succeeded
plan without a deliverable, merge/reviewer roles inflating the planner count,
configured tests presented as both `not_configured` and passed, or required
actions that disagree with the terminal outcome. The orchestrator sanitizes
and validates this object once. The terminal event carries that exact value;
the terminal-files owner materializes it into the standalone receipt through
its obligation between the two SQL commits. `RunTelemetry.run_facts` remains
a nullable legacy-compatible field: the orchestrator may read existing
telemetry with that mirror nulled for the terminal contract, but terminal-files
neither projects `RunFacts` into it nor rewrites `telemetry.yaml`.
`GET /v2/runs/:id` (`runFacts`),
terminal CLI JSON/JSON-stream output, artifact-only `inspect --json`, MCP
structured results, and ACP `_meta.claudexor` expose the same parsed object
without any redaction or independent projection. A missing receipt retains legacy-run compatibility; a receipt that
is present but fails parsing or invariant validation is a typed
`run_facts_invalid` server error and never falls back to legacy outcome or apply
authority. Readers also bind the receipt's run/task identity (and terminal
lifecycle where available) to the requested daemon record; copying a valid
receipt from another run cannot make it authoritative.

Convergence can also finish as `stuck_no_progress`: the same accepted candidate
result was produced repeatedly while a required deterministic gate still failed
(a refused raw patch is no result, see [Git execution](#git-execution)). That state
is terminal, non-applyable, and diagnostic; it tells the operator to inspect the
stable result and gate output rather than burning more identical repair attempts.

Review prompts are file-backed: the full candidate patch (for a result without
a rendered patch view, a bounded notice; below) is written to the
candidate evidence packet as `DIFF.patch` with `DIFF_SUMMARY.md` and digest
sidecars. The process prompt is concise and points the reviewer to those files;
it must not embed large full diffs in argv. Per-reviewer telemetry records
requested model/effort, observed model/source, route proof, timing, raw
normalized stream or transcript, parsed JSON blocks, and parse errors. In
`transcript.md` stream fragments join exactly and every complete message
(whole, buffered or the typed final) has its own line. The findings parser reads
that text without an exact repetition, by the retained-output rule
(`StreamEcho`, unkeyed text only; text a speech key identifies is parsed as
captured, except that the fragments of a speech the harness states abandoned,
such as Claude's text before an API retry, leave the parser input and stay in
`transcript.md`): such a complete message is parsed once, its streamed copy starting
its own line where its run began, while a final that differs from its draft is
parsed as well. Every complete fence is read; when none holds a review
payload, one structural pass over every line-start `[` and `{` first finds the
top-level spans (a value and the values glued after it with only spaces or tabs
between; one that never closes runs to the end), so a line start inside a span,
of either bracket, is never a payload of its own, and no candidate bound drops
that structure. The newest parseable top-level span (arrays before objects) is
read with its glued payloads (a `[]` draft glued to its answer), else a complete
one-line payload; one glued payload that is incomplete, unparseable or past 64
counts as a malformed item, as does a one-line payload inside a span the reader
could not read, so that reviewer is not healthy. The reading is malformed too
when, after the first payload read (a closed fence or value before it is an
example or a draft and is not counted), the text holds another value that opens like
JSON (`[{`, `[[`, `["`, `[]`, `{"`, `{}`) and is not an exact copy of one read:
another answer, JSON of the wrong schema, an object or an empty answer beside
findings, a fence that does not parse, a value that closes on the wrong bracket,
a value that never closes after opening like JSON or a line, or more such values
than the bound examines. Findings read
are kept beside that verdict. Bracketed prose (`[x]`, `[1]`, `[see …]`) passes,
and exact copies of the answer pass; words cannot tell an example in trailing
prose from a late answer, so a JSON-looking example also leaves the reviewer
unhealthy, never clean. These artifacts are local run evidence (reviewer text
exact, diagnostics masked), not public documentation.

The engine computes reviewer candidate membership once before panel fan-out.
For a Git-backed source it is the union of tracked files, untracked files not
excluded by Git, and exact paths named by the reviewed diff; only the ancestor
directories needed to reach those files are traversed. This retains a tracked
file that later became ignored and an ignored generated file explicitly present
in the diff, while excluding unrelated ignored local notes and their siblings.
Symlink containment remains a final exclusion over that inventory; a file's
name or content never is (INV-146). A file that cannot be read is never
silently dropped: it is not copied, its path and error code are named in the
reviewer prompt (a claim that depends on it is INSUFFICIENT_EVIDENCE), and it
is recorded as `uninspectable_files` in the reviewer metadata and in
`reviews/<attempt>.yaml`. Membership follows host path semantics: a literal backslash in
a POSIX file name is never normalized into a directory separator. Without a Git
inventory the legacy candidate plane is limited to diff-touched postimages.
Directory results instead supply the complete selected postimage manifest,
including unchanged selected inputs needed to review the result, through
`candidatePaths`. A Git result without a rendered patch view (#535) supplies
its exact changed paths the same way, with a bounded notice as its
`DIFF.patch`, so its reviewers read the changed files themselves. In such an
explicit-manifest review a file a reviewer could not inspect also adds an
INSUFFICIENT_EVIDENCE finding for that reviewer, so the review cannot pass
clean. A text diff may be empty. The evidence
directory never inherits either rule: it is copied through its own explicit
evidence or sealed-packet boundary. Each reviewer artifact records which
inventory mode was used.
Reviewer scratch may initialize its own disposable Git metadata for native
read-only tooling; this never initializes the source directory or changes its
execution geometry.

The control API derives `primaryOutput`, `timeline` and `budget` from the
files and events. Missing spend or quota stays unknown.

### Final messages

The first schema-valid terminal records the outcome for the preceding journal
prefix. A published `final/final-messages.jsonl` uses UTF-8 and ends every
line with LF. Its header gives `schemaVersion: 1`, `runId`, `state`, `count`
and `throughEventSeq` (highest readable sequence examined). Each later line is
one complete `RunEvent` for a harness message typed `final: true`, including
its recorded attempt, session and native identifiers. Journal order, repeated
messages and empty finals survive. Deltas and buffered snapshots are excluded.
`complete` describes the collection of records explicitly typed `final: true`; it
does not promote unmarked assistant text. When `final/retained-output.md` is
published, read that report to recover other recorded assistant text.

When requested, `finalMessages` gives the document's `path`, `state`, `count`,
`bytes`, `sha256` (`sha256:<hex>`) and `throughEventSeq`. The digest covers
the whole file in both states. A `complete` document with count zero confirms an empty
collection. A malformed record or known loss in the run's own journal makes it `partial`.

An explicit read returns `null` for unknown coverage. An `unavailable`
outcome carries `source_unreadable` for no readable event, `publication_failed`
for a failed save, or `artifact_unavailable` for a lost or changed document.
The artifact GET checks size and digest before sending bytes. It returns HTTP
409 for an unavailable or mismatched document. A legacy terminal without a
declaration retains ordinary capped file access.

The selected run output supplies the primary answer. A final event marked
`after_stop: true` records a message drained during Stop. It stays in the
collection as evidence and is not delivered as the cancelled attempt's answer.
Machine consumers read `final/output.json` and WorkReport from their respective
envelopes. Completion of a background action requires its own evidence.

## 9. macOS App

The UI behavioral and visual contract — the one-screen chat shell, the
composer, the thread workspace (`Changes | Artifacts | Evidence`, plus a
remote-only `Terminal` on remote threads), Settings, and
every interaction rule — lives in [`DESIGN_SYSTEM.md`](DESIGN_SYSTEM.md), the
macOS UI/UX SSOT. This section keeps only the engine-facing facts.

- The app is a thin native control surface over the control API (§7). It
  consumes: threads and turns (`/v2/threads`, `/v2/threads/:id`, `/v2/threads/:id/turns`,
  `/v2/threads/:id/apply`), runs and events (`/v2/runs`, `/v2/runs/:id`,
  `/v2/runs/:id/events`, `/v2/global/events`), run-internal artifacts (`/v2/runs/:id/artifacts`)
  and produced project outputs (`/v2/runs/:id/produced` — the workspace Artifacts source),
  delivery, decisions, and control (`/v2/runs/:id/apply/check`, `/v2/runs/:id/apply`,
  `/v2/runs/:id/decision`, `/v2/runs/:id/control`,
  `/v2/runs/:id/interactions/:id/answer`), harness status (`/v2/harnesses`,
  `/v2/harnesses/:id/models`), root-scoped Git applicability
  (`/v2/run-applicability`), Accounts/quota (`/v2/credential-profiles`,
  `/v2/quota`), setup jobs (`/v2/setup/jobs`), settings and secrets
  (`/v2/settings`, `/v2/secrets`), and partition/engine-state recovery
  (`/v2/recovery/partitions/:id` and validate/export/quarantine actions). The
  plan lifecycle rides the normal thread/turn endpoints — a `plan` run surfaces
  typed open questions, and an Implement turn carries `planRunId`; there is no
  separate spec surface or `ModeKind`.
- The app must not invent server state: delivery, decisions, review verdicts,
  routing readiness, setup progress, and budget truth are projections of
  control-api DTOs and run artifacts, never app-local logic. Read-only modes
  expose no patch/apply controls.
- Every app action that can start a turn first freezes one immutable
  `TurnStartTarget`: execution location, project root, existing-thread versus
  draft-create identity, and workspace mode; the effective turn options are
  captured alongside it before the first await. Mouse Send, keyboard Send,
  Implement/Implement anyway, and Plan-answer submission share one admission
  boundary. The attempt then leases one exact
  `GatewayClient` through applicability, thread creation, attachment upload, and
  turn POST; a selection change during an await cannot redirect any later step.
  Remote disconnect/reconnect advances the location generation and atomically
  retires the old client, control forward, streams, and daemon-authored
  projections. Within that turn-start path, each post-await result is accepted
  only for that client/generation, while the explicitly offline thread-summary
  cache remains a separate lifetime.
- Each `GatewayClient` (local or remote) holds its long-lived SSE (run events,
  the global journal including the Accounts quota observer, setup jobs) in a
  connection pool of its own, created from the request session's configuration
  and released with the client; ordinary requests (history, runs, controls)
  never queue behind open streams. The platform's per-host limit (6 observed
  for loopback HTTP/1.1 on macOS 26.4) still applies among streams: a stream
  beyond it waits for another stream to end, and the request timeout and the
  stream's reconnect policy still apply to that wait. Opening or switching a
  thread reads its history at once; the global run-list reconciliation for the
  previous selection runs beside that read. When a bounded local or remote
  `/v2/runs` page answers, it keeps the off-page family of the thread selected
  at that location then, and the run its open detail shows.
- Delegate readiness comes from each harness row's engine-owned `delegation`
  projection. Run summaries carry the requested/effective/used/reason/remediation outcome
  and the narrow `delegatedFromRunId` child link. The exact composer and run-row
  presentation is defined in [`DESIGN_SYSTEM.md`](DESIGN_SYSTEM.md).
- Attachments use a daemon-owned resource pipeline. `/v2/uploads` streams bytes
  to an external write-through temporary file; finalize binds the request,
  hashes and publishes immutable digest-bound bytes through the engine store's
  publication obligation, and returns the resource ID. `/v2/runs` and
  thread turns accept only resource IDs. Each adapter declares exact MIME classes,
  finite byte/count limits and its transport in
  `capability_profile.attachment_inputs`; every explicitly selected lane must
  support every mandatory attachment. The shared resolver counts all matching
  files per class and checks any aggregate bound on the class or the whole turn.
  HTTP readers opt into those bounds with `X-Claudexor-Attachment-Input-Limits: 1`.
  A file offered for a tool to read has separate read observations. The attachment-aware
  history reader folds the largest missing-output count from one Antigravity status
  into the turn, so event replay never doubles a warning. The daemon revalidates finalized bytes at
  enqueue and adapters recheck the digest immediately before vendor serialization.
  The macOS staging owner applies that same pool admission to file metadata
  before allocation. One nonblocking descriptor owns the regular-file check,
  size admission, bounded read, and before/after identity plus timestamp
  fingerprint; the current path must still name that descriptor's file before
  publication. This rejects same-size replacement and torn in-place mutation,
  while reading no more than the admitted size plus one byte. The live attachment
  set is rechecked separately at publication.
  Picker/capture staging is an explicit in-flight composer owner: Send remains
  blocked with visible progress until every operation settles, and Cancel
  retires the whole generation so a late read can never enter the next turn.
  A selection-generation lease prevents late picker/capture completion, including
  A→B→A, from publishing private file context into another conversation.
- The agent-driven browser is an engine capability the app merely arms. The
  composer sends user-selected access and web policy unchanged: Browser never
  widens either axis. `browser: true` plus selected `off` stays `web: off` on the
  wire and reaches the engine's existing typed preflight refusal; disarming
  Browser leaves the selections untouched. Only selected values may persist as
  sticky thread preferences. The
  adapter injects the exact lockfile-pinned Microsoft Playwright MCP (codex via stateless
  `-c mcp_servers.browser.*` overrides, claude via `--mcp-config` inline JSON —
  the agent gets the Playwright navigate / screenshot / snapshot browser
  tools) only when the run opted in, the harness declares
  `browser_tool`, web policy is not `off`, and the adapter's existing native MCP
  policy admits the selected access. Claude admits Browser at native
  `workspace_write`; Codex requires explicit trusted `full` and returns a typed
  pre-spawn remediation for Browser at `workspace_write`.
  `RequestRequirementsResolver` records `{eligible, requested, effective,
  reason, evidenceRefs}` for every selected lane. A mixed pool keeps an
  incapable lane participating without Browser (`effective=false`); zero
  effective Browser lanes produce a typed preflight refusal before a harness
  starts. The same receipts project through telemetry, Control API, CLI, and
  the macOS thread workspace, so a missing Browser is never a silent null.
  The runtime is deployed inside the DMG/ZIP and its offline entrypoint is
  build-smoked; no `npx`, runtime package download, or provider credential is
  available to the browser child. The injection is disclosed, the browser runs
  HEADED, and what it was asked to save is kept with the run (§4). Claudexor
  passes no Playwright bind option, so the browser is not registered for other
  local Playwright clients such as the Playwright dashboard unless the browser
  child's environment explicitly enables sharing (`PLAYWRIGHT_MCP_BIND`, or the
  browser bind setting in a `PLAYWRIGHT_MCP_CONFIG` file). Cursor/OpenCode/raw-api report
  `browser_tool: false` (honest — no injector wired).
  Browser RUNTIME evidence (QA-040): adapters normalize browser calls as
  `kind:"mcp"` (there is no `browser` ToolKind), so the attempt-telemetry web
  fold recognizes a browser tool call as trusted live-web activity by matching
  the ENGINE-INJECTED `browser` server namespace only (a user MCP server cannot
  spoof it). A successful browser navigation or snapshot whose own reply shows a
  loaded http(s) page records `web.verification: verified` with
  `web.verified_content: page`; one that read no web page (closing, clicking,
  tabs, `about:blank`) is satisfied activity with no retrieval strength (#118).
  The attempt also carries a typed
  `browser: {attempted, satisfied, failed, unused, startup}` receipt, where
  `startup` is the selected Browser's startup as the adapter reported it (#215);
  a failed browser call remains attributable warning evidence. Claude and Codex keep the
  browser's returned text (page URL, title, snapshot) with its line breaks as
  the result's bounded, unmasked `content_summary`, so the journal shows which
  page was read. The
  separate explicit Browser capability preflight is unchanged and still refuses
  a pool with no effective Browser lane before a harness starts.
  An armed-but-unused browser (generic `web_search` satisfied instead) is
  disclosed as an unused-browser flag on that receipt — disclosure only, never a
  run failure.

### Remote SSH execution

Releases `3.8.0`, `3.9.0`, and `3.9.7` are owner-authorized publication
exceptions: their
GitHub Releases omit `runtime-manifest.json` and
`remote-runtime-manifest.json` rather than shipping unsigned substitutes.
Consequently, an existing app cannot update its engine in place to those
versions, and the app cannot perform a first-time remote bootstrap from them.
Fresh signed/notarized app installs, npm packages, and reviewed exact-pin
embedders remain usable; the normal signed-manifest design below stays
fail-closed for non-exempt releases.

The macOS app can bind a thread to a remote execution location. A location is
either `local` or a stable app-owned connection UUID backed by one concrete
alias from `~/.ssh/config`; a materialized thread is permanently identified in
the UI by `(locationId, threadId)` and keeps the project root chosen when it was
created. Choosing another host or folder starts a new draft—it never migrates a
thread or worktree between daemons.

The app delegates transport and authentication to `/usr/bin/ssh`. It parses
concrete `Host` entries (following `Include`), asks `ssh -G` for the effective
configuration, and creates an app-owned ControlMaster per connected host.
Settings can also create a host: the app appends a plain `Host` block (alias,
`HostName`, optional `User`, `Port`, `IdentityFile` path) to `~/.ssh/config` —
append-only after a timestamped backup, refusing duplicate or pattern aliases
and any multi-line value, creating the file `0600` (and `~/.ssh` `0700`) only
when absent and never re-moding an existing one. The block is exactly what the
user would type by hand; keys, passwords and tokens still never pass through
Claudexor. Batch-mode connection is attempted first. Host-key confirmation,
passwords and MFA run only in an ephemeral SwiftTerm PTY backed by the same
system SSH binary. Terminal output, SSH input, bearer tokens and vendor
credentials are never persisted.

Each host runs the complete Claudexor engine next to its repository and harness
CLIs. A signed `remote-runtime-manifest.json` binds the version, build SHA,
protocol major, minimum app version and SHA-256 for four archives:
`linux-x64`, `linux-arm64`, `darwin-x64`, and `darwin-arm64`. Each archive
contains the release-built CLI/daemon/setup/browser closure and the exact Node
version pinned by `.node-version`; official Node archive digests are pinned in
`scripts/remote-node-sha256.json`. The JS and Swift verifiers reject unknown
manifest or asset fields before signature verification, so an unsigned extension
cannot ride beside the explicit cross-language signing projection. The app verifies Ed25519 and archive SHA-256,
uploads through SSH, probes a staging directory, and atomically switches
`~/.claudexor/remote/current`, retaining `last-known-good` for rollback. No
remote installation uses `sudo`. The install and rollback scripts have one
source, `packages/cli/src/remote-host-scripts.ts`; the app's
`RemoteRuntimeScripts.swift` is generated from it (`pnpm fixtures:swift:check`).
A newer compatible runtime is never
downgraded; an incompatible older runtime is updated before use. One opaque
activation lease is claimed before the install actor's first SSH suspension and
owns the candidate through the tunneled daemon handshake. Commit and rollback
accept only that exact lease; another install cannot replace it, and a rollback
failure remains visible instead of being swallowed. If the mutating SSH response
is lost, the exact candidate/previous payload remains `uncertain`: recovery must
observe the candidate and roll it back, prove and restart the previous closure,
or stay visibly blocked. An unreadable pointer is never collapsed into a proven
absent pointer. Both forward activation and rollback call the serving closure's
internal runtime-replacement stop before changing `current`: a late run or setup
admission returns a typed retryable refusal and leaves the working pointer
untouched. The stop request binds the freshly observed version/build SHA and
writer-lease owner in the same synchronous turn as admission fencing; a stale
handshake, missing lease, boot-window lease without a socket, or legacy
unbound receipt can prove only passive exit and never grants kill authority.
Every reconnect then binds one exact chain before publication: the
current-pointer probe, bootstrap closure, bootstrap-disclosed engine, tunneled
Control handshake, and final current-pointer probe must agree on the runtime
identity. Activation commit additionally rechecks the lease-owned pointer target.
Once that exact commit succeeds, a later final-probe mismatch is treated as a
newer external pointer transition and fails the reconnect without rolling it
back through the settled lease.

Other clients reach a first install through two machine commands over the
system `ssh` (OpenSSH 8.5 or newer) in batch mode. The destination is parsed
before any call: a `Host` alias or host name, `user@host`, or
`ssh://[user@]host[:port]`, IPv6 bare or bracketed in the URI (a zone such as
`%eth0` only bare: a URI may decode `%`); users and names use letters, digits,
`.`, `_` and `-`, and another login form, such as a domain account, belongs in
`User` of the person's trusted `Host` alias. Every call checks the host key against
known-hosts files only (no KnownHostsCommand, DNS, first-seen key or loopback
exemption), adds nothing to them, and neither reuses nor leaves a master
connection; the user's alias, port, user, jump host and keys apply.
`claudexor remote preflight <ssh-destination> --json` only reads: the login's
user, uid, home and hostname, the server's SSH host keys as `SHA256:`
fingerprints, the target, and one state — `empty` (offering the signed runtime
of the CLI's own version, with a `digest` over destination, login, host keys and
release), `installed` (a runtime of this remote protocol) or `blocked` with a
typed reason, such as `runtime_incompatible`, `host_key_unavailable` (no host
key readable in `/etc/ssh`), `release_unavailable` (no whole manifest arrived)
or `release_unverified` (a received one failed its checks). An installed
runtime is identified, never run: only its immutable `versions/` directory's
bounded regular `runtime.json` and `.archive-sha256` marker are read. A read
that completed is kept whatever its bytes hold and must agree with the
directory name, else `runtime_unrecognized`, which also holds when the other
file could not be read: a contradiction read whole outweighs a missing fact.
Only a failed read with no such contradiction leaves state `blocked` with
`runtime_unreadable`, never a mismatch (`remote_unreadable` is the error for a
check answer that could not be read whole). So `installed` says what the runtime
declares, not that it works; connecting is the separate `remote bootstrap`. An
installed, unknown or locked runtime is never changed.
`claudexor remote install <ssh-destination> --digest <sha256> --json` pins every
later call to the host keys it reads (a private known-hosts file under a fixed
alias), reads again over that pin and refuses `preflight_changed` unless the
host is still empty with that digest (a retryable `release_unavailable` when
only the manifest could not be read); a server that cannot prove those keys is
`host_identity_unconfirmed` before anything is written. It then makes one
writing step. That step's shell proves the confirmed hostname, platform, uid,
user and home (otherwise `preflight_changed`, nothing read or written), then
runs the shared transaction its command carries; the step's whole stdin is the
signed archive, which the transaction writes into this install's own
token-named file. Directory and pointer
`versions/<version>-<sha256>-<token>` carry the same token, so another client's
upload, lock or runtime is never read, removed or claimed. The transaction
prints a receipt after activation or a refusal for this pointer before it.
Exit 0 with `"outcome": "installed"` is success. A failure carries
`context.activated: false` only where that is proven: before the writing step
(a local temporary file that could not be made keeps its system code and call,
without its path), on its recipient refusal, or on the transaction's own refusal line
(`install_in_progress` only when the lock it could not take is there,
`preflight_changed`, or `install_failed`, which includes a lock it could not
create: exit 73 with the system's reason in `stderr`).
`context.activated: true` comes with `install_failed` (an activated file read
whole declares another identity, even if the other could not be read; they are
left in place) or with `install_outcome_unknown` when only the final read-only
check is open. Every
other outcome, a broken stream or a receipt cut mid-line included, is
`install_outcome_unknown` without that field, and a client reads a missing,
unparseable or field-less answer the same way: never as not applied. Its
context holds the confirmed `server` and the expected `runtime`; a later
preflight proves the install only when it shows exactly that server and state
`installed` with exactly that runtime, pointer included: only such a read of
this install's own pointer and its files settles the unknown outcome, and the
write is never repeated. A confirmed read that
already showed this pointer completes the check even if the operation is then
cancelled. Nothing starts a daemon or login, no answer carries a bearer and
nothing is retried. On an ordinary end (success, refusal, a stream that ended
early, a broken output stream, HUP, INT or TERM) the transaction removes this
install's archive and releases only its own lock, and the CLI removes its local
copy and pin file. SIGKILL, power loss or a removal the filesystem refuses can
leave the archive or the lock; Claudexor never removes a lock. A lock left
behind makes a preflight show `install_in_progress`, and the server's owner
removes that empty directory by hand only after checking that no install still
runs as that user. A token-named archive left in `incoming/` without a lock is
no other install's input and by itself shows neither a running install nor an
activation: only this install's pointer and files settle that. `ssh` runs from the
caller's PATH through core's capture, stopped as a process group. Upgrades
remain the app's. `pnpm release:workflow:check` requires the publication-gating
Linux SSH job to run this first install on the promoted assets it downloaded,
after building the CLI; that job, not the local check, exercises it on an empty
container. After a publication the Release checklist has the publisher run
`smoke-remote-install-ssh.sh --published`: this checkout's built CLI against
the published, pinned-key release of its version in a disposable Linux CI
container. An already published release can be checked that way separately
before the next one; it is not a standing CI job.

### Vendor program maintenance

The program declaration lives beside each local adapter and names its
launchers and folders, install/update/exact-version commands,
installation inputs, one HTTPS newest-version source and pick rule, version
scheme, optional release-notes address and observed child-updater controls.
`cli/src/harness-programs.ts` derives the inventory from the adapter registry.
Claude, Codex, Cursor, Antigravity, Copilot, OpenCode and Grok share this contract;
missing commands become unavailable actions with a sentence on the inventory row.

`core/src/selected-program.ts` selects the entry that would run, its real path,
its own bounded `--version` answer under the update controls its ordinary
children carry, and explicit-override provenance. Runs,
doctor, inventory and program-derived probes use this owner. It resolves at
call time, including declared vendor folders, so a newly installed copy is found
without restarting the daemon. The harness PATH searches the engine-managed
folders and `~/.local/bin` first, then the folders each adapter declares, in
adapter-id order, then npm, Bun and system folders, and the inherited PATH
last. Copilot declares the MSI folder
`{localAppData}/GitHubCopilotCLI` on Windows; selection starts no registry process.
Overrides remain exact; on Windows the override's name also matches in another
capitalization when the exact name is absent. Arbitrary wrappers and
programs outside conventional folders receive their own declared update verb.
Cursor prefers `cursor-agent` over `agent`, which Grok also uses. On Windows,
standard npm launchers may still resolve an existing user's native or Node
entrypoint; the logical vendor entry remains the identity, with its interpreter
and arguments carried to execution. Custom batch files are not npm launchers.
A program may declare one script as its `packageLauncher`, which the resolver
decodes from the declaration and never runs. Cursor declares
`%LOCALAPPDATA%\cursor-agent\cursor-agent.cmd`. That script, like its
PowerShell partner, would first promote staged builds; the resolver instead
picks the build in `versions` with the newest date in its name, as the script
does, and starts that build's `node.exe` with `index.js` and the values the
script sets. A build's own `cursor-agent.cmd` or `index.js` selects that build.
The entry is the selection's identity, so runs, probes and inventory reach the
same interpreter. Staged and previous folders are not builds, nor is a plain
file with a dated name. A linked or unreadable dated entry is never started but
keeps its place in the date order, so when it is newest the root script's
selection is refused, as with a newest build that lacks its entry or a
launchable interpreter; an older build is never chosen in its place. A tie at the newest date is refused with both
explicit choices. The resolver reads the declarations once per resolution;
where no program declares a package launcher, no candidate gets an extra file
check. `{localAppData}` reads `LOCALAPPDATA` under any capitalization, as
Windows does.

`claudexor harness install <id> --yes --json` installs a missing program at the
current version of its supported line. `harness update <id> --yes --json` usually
runs the selected program's updater, or installs when missing. OpenCode on
POSIX uses its pinned 1.x installer for eligible native selections and managed
npm conversions, as described under `nativeInstall` below. Without `--json`, text output
lists the commands, vendor lines and limitations, then the problem or outcome.
`--vendor-version <exact>` uses
only an adapter-declared exact-version command. `harness inspect --latest --json`
reads published versions on demand. A failed newest read does not block Update.
Package-manager copies can answer with advice instead of
changing anything; that vendor sentence is the result. The engine never chooses
brew, winget or apt to update a copy whose own verb only advises. Copilot
declares winget as its Windows installer. Windows decides whether external
installer commands, including app execution aliases, can launch; an actual
command-not-found launch reports that the command is unavailable. The shared
availability predicate refuses pinned product npm overrides before downloading
or invoking the installer. Repeating Install on a healthy program is a no-op.

The CLI discloses commands and asks for confirmation unless `--yes` supplies
explicit authorization. It asks on stdout, or on stderr when stdout leads
elsewhere, and refuses where neither is a terminal. Script installers are
downloaded completely, hashed and executed from a temporary file by their
declared interpreter. A CLI dry-run prepares that disclosure without the install
lease or mutation; it can probe the selected version and fetch the script. An
installer that changes more than the program declares that as `installerEffects`,
which `--yes` does not cover: the question shows them, or
`--accept-installer-effects` stands beside `--yes`. Otherwise the operation ends
`installer_effects_not_accepted`, with the effects and both commands, before any
recovery, cleanup, download or start. Maintenance uses the real installation
HOME and the clean runtime environment, preserving declared installation inputs
such as CODEX_HOME and XDG roots. Codex also keeps `NPM_CONFIG_PREFIX`: its
own updater can invoke `npm install -g`, which could otherwise write to a
different prefix. This passes through the host setting (case-insensitive on
Windows, exact spelling on POSIX); it neither infers a prefix from a launcher
nor changes program selection. On Windows the vendor command's own PATH, after
its declared values, starts with SystemRoot's System32, Windows, Wbem and Windows
PowerShell folders; the inherited entries follow in order, without duplicates of
those. A bare utility that a vendor script names, such as `tar` in Codex's
installer, then resolves to the system copy rather than an earlier Git Bash or
MSYS one (#680). Selection, version probes and runs keep the inherited order; a
receipt command lists only declared env values. A credential-profile HOME never
chooses the installation. Successful execution re-resolves the entry and
requires its own version answer. A missing answer gets one immediate second read before a
verification decision, including the initial selection, conversion, cleanup and
exact-version checks. Ordinary profile cleanup runs only after the result answers;
its acknowledgment includes that observation. Interrupted-hide recovery still runs
when the program does not answer; the selection is read again before the vendor
command only when a recovery started to change something.
One limitation records how each read without an answer ended (a timeout, exit
code, signal or error code, never the program's output); the inventory's Install
reason says the same of its own read. The final observation after all mutations
determines verification; no vendor command is repeated and the version recheck
adds no sleep; it can take its own ten-second limit.
A zero child exit alone proves no runnable installation. A dry-run Install of an
existing program requires the same version answer as a real Install.

`harness-maintenance-service.ts` uses existing command admission, queue,
idempotency, cancellation and retention. A repeated key/body rejoins the same
operation; another body conflicts, and one operation per harness may be active.
A request cannot say that anyone was shown an installer's declared effects, so
inventory offers no such Install or Update and a new request for one is refused
before it is queued, both with the effects and the commands that accept them. Work
runs in a custodied CLI child with `--yes` alone, so an order that an earlier
engine queued starts no such installer. Before each mutation the durable command
acknowledges requester, prepared command and before-evidence. The cross-process
install lease serializes mutations; a SQLite write lock protects lease ownership
and dead-owner reclamation from concurrent claimants. Active runs are counted at
start as a fact, never an update gate. Before/after path and version, actual
commands, script URL/size/hash, bounded redacted vendor lines, exit, effects and
termination remain in the receipt even after cancellation. Outcomes distinguish
changed, unchanged, an unselected copy changed, and unknown; none implies rollback.
A version answer that only goes missing is unknown rather than changed. So is a
first one at an unchanged path, since the same program may simply answer again,
unless a package's build folder is new or, for any other program, the operation
succeeded. Neither alone makes `mutation` applied: after a failure or
cancellation it stays unknown. An operation that ran nothing has `mutation: none`.

A product-made npm copy is converted during Update only when its package's bin
entry proves the launcher's relation inside the product prefix. The operation
runs the vendor installer, resolves with old launchers masked and requires a
replacement that answers `--version` and is not known to be older than either
observation of the npm copy (before the installer and before hide). An adapter
with a declared major requires that line, including before an exact-version
command; OpenCode 2.x cannot replace its product-made 1.x copy. A plain vendor
command that leaves another major selected ends `program_unsupported_major`,
naming the observed version; its actual change is recorded and kept, never rolled
back. An unorderable version is acceptable only when no declared major excludes it. The installer's status and lines remain in the receipt;
a nonzero exit can complete conversion with a limitation when the resulting
program passes the same proof; otherwise that exit stays the problem and the
conversion's own code and message become a limitation, unless a Windows hide
refusal outlasted its retry window (below). A vendor that already removed npm
completes conversion when ordinary and masked resolution agree.
An exact-version conversion verifies its second command before retirement too.
An older-copy refusal names the path and version found first, the selected
version, the possibility that it shadows the installer's copy, and that
conversion removed nothing. A failed engine verification's messages describe
conversion, never what the vendor installer did. Only Claude, Codex, Copilot and OpenCode declare old product npm
packages; a person's Grok npm copy is not eligible for conversion. Folder
containment or stale sibling metadata never authorizes removal of a hand-placed
wrapper or symlink. Retirement hides the package at the fixed sibling
`<package>.claudexor-converted`. On every platform a hide counts only when the
conversion's own forward rename made it: a sibling already holding the package
while the original path is absent ends `conversion_source_changed`, neither
restored nor pruned. After pruning, an occupied or unreadable old path keeps its
launchers. A final selection that differs from the verified replacement is
reported as that change, not a conversion, and the retired copy is not restored.
Only a Windows forward rename that fails with `EPERM`, `EACCES`, or `EBUSY` may
be retried; other platforms try once under the same source and final-selection
checks. New attempts can start for up to fifteen seconds after the first
refusal reaches the conversion code, with pauses and fresh filesystem checks of
the same package, launchers and replacement entry. The package directory,
manifest bytes and proven bin identities must still match the original proof
before hide, on each retry and at the hidden path before pruning. The deadline
is checked after each pause, after revalidating the source, and just before
rename. It does not cap wake-up latency or a filesystem call already in progress.
No vendor command or version probe runs in the retry loop. If refusals exhaust the window,
nothing is retired and the failed move is the problem: its code is the first
error's, and its message starts with that move and the first error. The
receipt's `exitCode`, installer exit and `windowsRenameRefusal` context are
described [with the maintenance receipt](INTEGRATIONS.md#embedded-engine-runtime).
The rest of the message reads only the final observation. Only if
it shows the npm copy observed just before the move, at the same path and real
path and with the same version answer, is that copy called still selected, with
the same Update, or the same exact version, asked again when nothing uses it and
`retry_update` required. A missing selection, another path or real path, an
unread real path, no answer or another version is stated as found, with no
required action. The engine never repeats the Update itself. A recovery of an
interrupted conversion refused this way adds that guidance as a limitation only
when the operation has no problem and the same final proof holds. A later path or
non-retryable error is reported as such, without these fields. The receipt
records the qualifying first error's code, the number of actual forward rename
calls and elapsed time, even if conversion succeeds.
If a failed commit check cannot restore it, the failure names the restore error
and the hidden sibling instead of claiming the old copy is back. Each commit
refusal names what it compared: the previous and current package/launcher
relation with the ordinary selection it was read from, the expected and observed
path/real path/version, or a launcher's differing stat fields.
The next available maintenance action restores a leftover and applies the same
version, major, ordering and declared target-path checks before retiring it.
If the selected program blocks Update, an explicit CLI Install can still run recovery.
A linked HOME is accepted when the real package parent stays inside the real product prefix.
Observed collisions or changes leave those paths in place with a limitation;
recovery has no journal or background timer.

A platform may name the one file its `install` script writes (`nativeInstall`)
when the vendor's own updater can fetch another line. That script then serves
Install, Update and an exact version, passing the version to the same script in
one step, in three cases: nothing is selected, an eligible product npm copy is
selected, or the selection's real path is that file, compared through the real
path of its folder so that a linked HOME or an alias matches. A maintenance
operation shares its availability decision with execution (including dry-run)
until a new selection is read. Install refuses to overwrite a link, folder or
unselectable file. Before conversion, an existing target must be the program
found with the npm launchers masked and answer on the declared line. Inventory
probes it asynchronously; maintenance uses the version recheck above. For a
missing target, the same resolver checks the PATH entries ahead of the target
without running version probes there. Conversion refuses if another program
would win that search after npm retirement. A pinned npm copy gets neither
of these checks. The final conversion check still requires the target at any
requested exact version.

The selected target gets only an exact version if it is on another line or
does not answer `--version`. A selection of another major elsewhere gets no
plain Update; a repeat Install on another major ends `program_unsupported_major`.
A real path matching the declared `displaced` pattern gets no Update or exact
version: the vendor updater would write the target and leave this copy selected.
Every other selection keeps the vendor commands. Only the installer child puts
the target's folder first. If the target is missing and another launcher is
present, a temporary link to the system `false` shadows just that name before
the remaining PATH entries. Every directory stays available for other tools.
Fresh Install with no competing launcher needs no link. A standalone install
or update that leaves the wrong file or exact version selected ends
`program_verification_failed`; so does a plain Update that installs a known
older version over the selected target. The receipt keeps the observed change.

An installer beside a `packageLauncher` (Cursor on Windows) serves a missing
program, or a launcher without any build, and what that launcher starts, even
when that does not answer `--version`. An override, another selected copy and
builds the resolver refuses get neither Install nor Update, with the path and the
reason. Afterwards the launcher's own choice must be selected, and the build the
script names, or else the selected one, must be one the resolver can start, in a
folder new by device and inode, even when a later build stays selected. The
script can end without an error code after a failed download, or when an agent
still runs from the copy an earlier reinstall moved aside. A miss ends
`program_verification_failed`, as does a plain Update below its previous version.
To end Cursor's own switch of `agent` to Grok, the script may start that launcher,
which can promote a staged build; the engine's version checks never do. Accepted
effects reach past the selection, so a verified run's `mutation` is `applied`.

The inventory exposes action command previews, newest observation time/failure,
selected identity, last operation and optional release notes. The engine's
adapter-declared scheme answers `updateAvailable` as yes, no or cannot_tell.
An installed version ahead of the published pointer is not an available update;
same-day unequal Cursor hashes cannot be ordered. Hosts never compare strings.
Program-derived model lists carry `sourceProgram: {path, version}` from the same
observation. The engine remembers each entry's last self-reported version by
path, real path and stat identity. Passive account/status/catalog reads inspect
that identity without spawning a version process; a first or changed identity
asks once, concurrent askers share it, and inventory/fresh reads ask again.
A failed ask never erases an earlier answer for the same file identity. An
unanswered ask is remembered too: consumers may reuse observations under the
same identity and the same answer, including no answer. Maintenance invalidates
that memory; a fresh read or startup publication can replace it.
Claude, Codex and Copilot report a version at startup (`vendor_stream`). Cursor,
Antigravity, Grok and OpenCode do not; their native runs use `remembered` evidence
when available, or ask once for an unknown entry (`version_probe`). No answer is
labelled `unknown`. Reusing memory or receiving a startup frame adds no version
process. A replacement behind an unchanged wrapper is detected when an
inventory read, fresh read or native startup frame obtains a different version;
passive polls and continued missing answers do not reveal the replacement. There is no version TTL; stale in-flight answers
cannot overwrite newer observations. Fixture version constants stamp recorded evidence
only. Native attempt records retain each invoked path/version, using the vendor
startup frame where available, and exhausted credential pools retain the last
bounded, redacted vendor error sentence alongside each try's original refusal.

Version questions carry each program's adapter-declared update controls: the
declared arguments come before `--version` and the declared values override the
caller's environment. Cursor declares `--disable-auto-update`, which also leads its
run, model-list, status and smoke children; Copilot declares `--no-auto-update`,
which its ACP runs pass after `--acp --stdio`. Antigravity and Grok declare
environment values that their profile environments also carry; Grok headless runs
additionally pass an undeclared `--no-auto-update`, which version questions do
not. Claude, Codex and OpenCode declare none. Cursor `login` and explicit install,
update and exact-version commands receive no controls. Copilot documents that its
switch also keeps a newer cached version from running instead of the installed
one; otherwise the answer is whatever the selected entry, wrapper or launcher
reports in that mode. A refused switch yields the vendor error or no version
answer, and nothing falls back to an invocation without the switch.
Explicit Cursor maintenance enumerates registered profile homes
and reversibly hides each `.local/share/cursor-agent` copy in the fixed sibling
`.cursor-agent.claudexor-hidden`. The selected program is asked for its version
through the resolver while the copy is hidden. An answering independent program
authorizes retirement of that tree and its proven launcher links; otherwise the
copy is restored and reported in use. Redirected, replaced or directly selected
paths are preserved. The next explicit maintenance resolves a leftover hidden
copy by the same observation before invoking the updater. The final selected
program must still answer after cleanup. There is no journal or startup sweeper.
There is no update timer, automatic failure/update/retry chain,
model-to-version table or interpretation of a required version from vendor prose.

Vendor installers own their storage and prune their versions according to vendor
rules. Claudexor keeps no vendor version store and promises no offline rollback.
The principal default paths are below; declared environment inputs can move them,
and explicit overrides/PATH may select a different copy.

| Program | POSIX launcher / vendor storage | Windows launcher / vendor storage |
| --- | --- | --- |
| Claude | `~/.local/bin/claude`; `~/.local/share/claude/versions` | `%USERPROFILE%\.local\bin\claude.exe`; `%USERPROFILE%\.local\share\claude` |
| Codex | `~/.local/bin/codex`; `$CODEX_HOME/packages/standalone` (default `~/.codex`) | `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`; vendor side-by-side releases |
| Cursor | `~/.local/bin/cursor-agent` (also `~/.cursor/bin`); `~/.local/share/cursor-agent` | `%LOCALAPPDATA%\cursor-agent`; builds in its `versions` folder, started directly |
| Antigravity | `~/.local/bin/agy` | `%LOCALAPPDATA%\agy\bin` |
| Copilot | `~/.local/bin/copilot` | `%LOCALAPPDATA%\GitHubCopilotCLI\copilot.exe` for the MSI, declared for runs, probes and inventory; WinGet may also provide links |
| OpenCode | `~/.opencode/bin/opencode`, the pinned 1.x installer's file (also `~/.local/bin`) | Unattended installation unsupported (#668) |
| Grok | `~/.local/bin/grok` (also `~/.grok/bin`) | `%USERPROFILE%\.local\bin` / `%USERPROFILE%\.grok\bin` |

OpenCode stays on its 1.x line; its second line is outside this adapter (#668).
`https://opencode.ai/install`, which 1.x's own `upgrade` also fetches for a
program under `.opencode/bin` or `.local/bin`, now serves 2.x. On macOS and
Linux OpenCode therefore names `~/.opencode/bin/opencode` as its installer's
file and runs the vendor's 1.x installer pinned to one commit, with
`--no-modify-path`; its `displaced` pattern covers other `.opencode/bin` and
`.local/bin` copies, and package-manager 1.x copies keep `opencode upgrade`.
The six Windows installation routes are Claude, Codex, Cursor,
Antigravity, Copilot and Grok. Their version proof does not establish login,
model execution or app-server compatibility. Vendor pruning or OS file locks
can affect running programs; Claudexor records the vendor's result rather than
blocking maintenance on the run count. Copilot Update can be refused by GitHub's
unauthenticated rate limit; that vendor sentence is the result.

For a connected SSH host, the macOS install menu reads that host's inventory.
Its confirmation dialog shows the prepared commands, script evidence and
installation HOME. The app resolves `current` to an immutable runtime directory
and uses that same closure for preview and confirmation. Current installation
remains vendor-current at execution; scripts may change after preview, and the
terminal's final receipt records the bytes actually run. Exact targets use
`--vendor-version`. The app refreshes Harness Doctor after success.

A `.exe`/`.com` the resolver would start (a PATH candidate, a standard launcher's
declared native target, or a Node interpreter) must have the PE minimum shape: `MZ`,
then `PE\0\0` at the header's offset, read through the descriptor that supplied
the identity facts. A readable file without it, such as the npm placeholder left
when the package's postinstall did not run or a zero-filled download, is never
started. A skipped candidate or launcher target is named and a later healthy
candidate is used; a broken `node.exe` is passed over for a later healthy
interpreter without a diagnostic and is named only when none remains. When nothing
is selected, spawning the bare name would let libuv search again, the cwd first and
then PATH. The launch is refused before any process starts when the resolver proved
the install broken, so that search cannot start a file nobody selected (an image in
the cwd or under a relative PATH entry), or when the search would reach a proven
non-image. The refusal carries the spawn error the OS reports for that file
(`EFTYPE`) and its message leads with the file and the verdict. Claude doctor,
discovery, the broken-install advisory and bounded auth-status detail name the
unlaunchable file; Codex appends that detail to its missing-CLI summary. Windows
PATH is read as libuv reads it: normalization preserves quoted entries containing
`;`, an unclosed quote consumes the remaining PATH, a child env without PATH
searches the daemon's own PATH, and an empty PATH searches no directory. On every platform, relative PATH
entries resolve at the daemon's cwd, for a run and for the probes that vouch for its
binary alike, and the run is given the selected file's absolute path; an explicitly
relative override resolves from the child's cwd. The shape is not loader validity:
an image for another architecture or with damaged headers still reaches the OS, an
unreadable file or failed read is not proof. An incomplete header during an in-place
update can be refused for that inspection; the next resolution rechecks it.
POSIX executability rules are unchanged. The required cross-platform proof
`scripts/vendor-program-smoke.mjs` installs, reads back, repeats Install as a
no-op, invokes each updater, and converts previous releases made by real npm
for the four declared product packages. On macOS and Linux each OpenCode
installation, conversion and Update must run one command, the pinned 1.x
installer with its recorded SHA-256, and leave no `opencode2` launcher; the
Update route installs exact 1.19.5 at `~/.opencode/bin/opencode`, then requires
a newer 1.x there, and conversion must leave a 1.x there selected. Each installed route prepares a native
run without login and checks that it selects the receipt's file. A failed Update
is reported as a vendor refusal only while the program still answers and the
same command also fails directly under the runner environment. A direct success
or launch error fails the route. Every route is attempted before the proof fails. Windows
phases share the actual ephemeral runner profile because winget/MSI ignore a
fictitious LOCALAPPDATA; POSIX uses disposable homes. Last, on a GitHub-hosted
Windows runner, Cursor's installation, launch and updates each have a route over
one private LOCALAPPDATA ([checks](DEVELOPMENT.md#development-commands)). Native
Windows login and Agent execution are separate acceptance claims.

Outside required CI, `.github/workflows/copilot-cached-version-proof.yml` runs
`scripts/copilot-cached-version-proof.mjs` on Linux, macOS and Windows runners
when dispatched or pushed to a `qa/copilot-cached-version/` branch. It installs an
older Copilot with npm where earlier engines did and lets a newer release's own
first launch fill the shared package cache. Unswitched, the installed copy must
answer the newer release; with `--no-auto-update`, its own. The cache answer
passes when the same switched sync re-read, the async reader and `harness inspect`
report the installed version and native run selection chooses that copy. The cold
start is judged separately: the engine's first switched question, which extracts
the installed package, must answer the installed version within the existing
limit; it counts only when a direct look just before it finds the package's
extraction marker absent. The run passes only when both pass. Failed seeding,
another selected program or a change to the installed loader or binary
leaves both not run; a contrast the runner cannot establish, including a
direct ask stopped by the same limit, leaves only the cache
answer not run. The workflow artifact keeps the full output of the npm commands,
the seed, the direct asks, the engine's sync questions, the CLI process and any
process census; the async reader and the program inside `harness inspect` are
kept as their answers.

`claudexor remote bootstrap --json` starts or discovers the remote daemon and
returns its loopback endpoint. The daemon remains bound to `127.0.0.1`; the app
opens a local SSH forward and keeps the bearer token only in the in-memory
`GatewayClient` for that location. Every thread/run/settings/setup request and
both global/run SSE streams use that owning client. The unified sidebar stores
only location-tagged thread summaries with a last-sync timestamp under
`~/Library/Application Support/Claudexor/` (directory mode `0700`; metadata
files mode `0600`); transcripts and artifacts are fetched after reconnect.
Only the app entry (`ClaudexorApp`) composes this storage and the app's other
saved state, through `AppPersistence`: the Kit stores under Application
Support, resolved again for every load and save; the standard user defaults for
appearance, the current project and its recents; unresolved account-reset
requests; the `CLAUDEXOR_DEBUG_APPEARANCE` and `CLAUDEXOR_PROJECT_ROOT` launch
fallbacks; and the `~/.ssh/config` scan. Launch restore assigns through the
same writers, so it saves the restored appearance, project and recents again,
and an applied launch fallback becomes the saved value. Any other `AppModel`,
including every test model, starts empty and keeps all of this in memory.

Remote project browsing uses the home-contained directory endpoint, which
lists only visible (non-hidden) directories and refuses to descend into dot
trees — file names and hidden names are never disclosed, and every refusal
(absent, outside home, not a directory, hidden) is one constant typed answer
so the endpoint is not an existence oracle for the names it hides. Remote
image links use the registered-project-scoped, size-capped file endpoint (a
delegated run's image names that run, and is read from its recorded
caller-owned workspace under the same project id, above):
content type is identified by magic bytes, never by file name — a
non-matching file is refused before its content is read, while a matching
file's remaining bytes are served verbatim (the sniff authenticates the
header, not the whole container). Both endpoints are wired only into the
remote runtime — a local daemon never serves them.
Shells, daemon-log tails and `client_pty` setup attachment use the system SSH
PTY; Codex device login stays a typed setup-job UI. Preview creates a
short-lived forward from an ephemeral local port to the requested remote
loopback port and closes it with the preview. On app termination all
ControlMasters and forwards close, while the remote daemon and durable jobs
continue.

### Engine runtime updater (M7, D22/D23)

The mechanism below is the normal release contract. The version-specific
`3.8.0`, `3.9.0`, and `3.9.7` exceptions documented above deliberately have no signed
manifest assets, so clients refuse rather than weaken this verifier.

The app updates its **engine runtime closure** in place without a new DMG. The
update unit is a `claudexor-runtime-<version>.tar.gz` containing the engine-owned
resources: the bundled daemon, the setup-login runner, the Browser MCP
deployment, the native process-identity helper, the pinned darwin-arm64 and
darwin-x64 publication scanners (see [Publication scanner](#publication-scanner)),
and the reviewed operator CLI used by embedding hosts. App-owned Node, UI, and icons stay outside the
closure, so a Node bump ships a new signed DMG.
Each release also publishes a **signed** `runtime-manifest.json`. The independent
`scripts/build-engine-resources.sh` stage bundles the engine; on Darwin, it signs
native helpers before both the app and `scripts/build-runtime-closure.mjs` consume
that same tree. Linux stages omit Darwin helpers and cannot produce the universal
update closure. The app does not re-sign those helpers; CI compares every engine
entry after app signing/notarization. The closure builder materializes
internal package links into regular files/directories, rejects links escaping
their closure entry, special files, and `.node` addons, and suppresses macOS
AppleDouble sidecars. The shipped file bytes therefore come from the exact app
resources the release gates smoke-tested while the archive itself needs no
POSIX symlink semantics.
`release/runtime-min-app-version.json` is the tracked `minAppVersion` floor
(validated `<=` the release version by `scripts/verify-version-parity.mjs`), the
app-vs-engine skew guard. The application must decode the engine's wire values;
apps before 6.2.0 cannot read a reviewer panel that names `ultrafast`. An older app
reports `appUpdateRequired` and keeps its current working engine until the
application is updated. The SSH runtime manifest uses the release version as
its application floor. This floor does not establish compatibility for embedding hosts.

**Host-owned embedding.** A non-app host reuses this SAME release archive; the
existing signed manifest remains its upstream publication authority. There is
no embed-only payload, manifest, updater authority, or runtime npm install. The
portable archive root is fixed:
`claudexord.bundle.cjs`, `claudexor.bundle.cjs`,
`setup-login-runner.cjs`, `run-deadline-warden.cjs`, `browser-mcp-runtime/`, and
`native/claudexor-process-identity` plus
`native/claudexor-conpty-helper.exe` and the darwin-arm64 and darwin-x64
publication scanners under `native/betterleaks/`. It deliberately contains no
Node runtime. A host on another platform has no bundled scanner for `pr`: it
sets `CLAUDEXOR_BETTERLEAKS_PATH` to the pinned build or provisions it under
its config root, otherwise `pr` refuses `publication_scan_unavailable`.
A host owns the install directory, config root, process, rollback, and exact
reviewed pin. Its Node runtime is the exact version proven by that pin's
closure smoke; vendor maintenance requires no adjacent npm. The root package's
supported runtime floor is Node 24.15.0, and the store checks bundled SQLite
3.51.3 or newer before opening data. A supported version declaration alone is
not proof of a release-built closure; embedders retain exact-toolchain smoke evidence. The pin also
carries protocol major 3, separate daemon and CLI entrypoints, expected archive
size, and the accepted `{version,buildSha,sha256}`. The signed
`runtime-manifest.json` is the
upstream publication authority used to form that pin. A host MAY verify it
directly against the runtime-update authority, or a review-bound consumer may
ship only the exact URL/build SHA/SHA-256/size pin and verify the downloaded
archive against it; it need not add a second Ed25519 verification path. Neither
mode reinterprets the app-only `minAppVersion` as a host compatibility promise
or follows `latest` without review.

The lifecycle handshake is intentionally tiny. Before activation, run
`node claudexord.bundle.cjs --probe` and require the single JSON line's exact
`version` and 40-character `buildSha` to match the publication identity in the
manifest or its derived host pin. Current probes additionally advertise the
additive `roles:["setup_attach"]` marker; its absence remains readable as an
older closure without packaged external-terminal recovery, while unknown roles
are ignored. The additive `launch:{nodeArgs,basis:{memoryBytes,source}}` gives
the engine-selected Node heap flag: half of the container memory limit when one
is below physical memory (an unlimited Linux cgroup reports `UINT64_MAX` and does
not count), otherwise half of physical memory, capped at 16384 MiB and never below
the plain Node process default. `source` is `cgroup` or `physical`. Run probes with
plain `node <entry> --probe`; put the returned `nodeArgs` before the entry on
daemon launch. An explicit `--max-old-space-size` in the child
`NODE_OPTIONS` wins: add no flag. The CLI applies this rule without changing
`NODE_OPTIONS`, re-executing the daemon, or affecting harness child heaps.
The macOS app launcher runs the same probe before each daemon start and
passes `nodeArgs` the same way (all-or-nothing on the exact flag form).
Before replacing a live closure, run the SERVING closure as
`node claudexord.bundle.cjs --stop <observed-version> <observed-buildSha>` and
require its typed stopped receipt; busy or unknown refuses the swap. The daemon
start, handshake, and stop subprocess MUST receive the same
`CLAUDEXOR_CONFIG_DIR` and, when set, `CLAUDEXOR_DAEMON_SOCK`; otherwise a stop
can truthfully report `alreadyStopped` for the wrong root while the embedded
daemon remains live. The Darwin process-identity helper remains a regular inert
extra off Darwin: `ProcessIdentityService` executes it only on Darwin. The
link-free archive removes a POSIX-symlink requirement, but Windows support is
claimed only after the consumer's native extract/exact-Node `--probe`/isolated
handshake/graceful-`--stop` smoke. Setup/login and harness capabilities retain
their separately documented platform gates. An embedder needing isolation from
the operator's global daemon uses its own `CLAUDEXOR_CONFIG_DIR` rather than
replacing another owner's process.

**Signed-manifest authority (D-2).** The manifest is signed by a DEDICATED
offline Ed25519 runtime-update key, separate from historical review keys and
pinned in `release/runtime-update-authority.json`. There is ONE canonical
manifest contract — the release-tooling mirror
`scripts/lib/runtime-manifest-contract.mjs` and the in-package TS contract
`@claudexor/util` (`runtime-manifest.ts`) emit byte-identical canonical signed
bytes (bound by a parity test), and the Swift updater
(`ClaudexorKit/RuntimeUpdate.swift`) verifies the same bytes with CryptoKit,
locked by cross-language fixtures (`Fixtures/runtime-update/`, TS signs → Swift
verifies). The signed bytes cover `{schemaVersion, version, sha256,
minAppVersion, archiveName AND archiveUrl (both bound to version), buildSha,
notes, keyId, algorithm}` — the URL binding (D-2) means the installer refuses to
download unless the release asset URL it resolves EQUALS the signed `archiveUrl`,
so a tampered release listing cannot redirect the download even though the
sha256 would still be checked. Anti-replay is the signed `version` plus the
installer's strict monotonic check (never install a version ≤ current or
last-known-good). Both the
Swift updater AND `claudexor release check` verify FAIL-CLOSED: an unsigned,
unknown-key, tampered, or version-regressed manifest is refused, never surfaced
as an available update. Exact-artifact promotion (A-5): the candidate release
workflow builds the closure + an UNSIGNED manifest and uploads them as an
immutable run artifact; the owner signs the manifest OFFLINE against that exact
digest (`scripts/sign-runtime-manifest.mjs`, external 0600 key, refuses unstamped
fields and refuses unsigned extension fields in every verifier); every offline signing ceremony opens its key with no-follow semantics
and requires a same-user regular file with exact mode 0600 before reading bytes.
The publish workflow takes the candidate `run id` + the signed manifest
as inputs, `download-artifact`s the candidate run's EXACT closure bytes (never a
publish rebuild), verifies their build provenance, and `scripts/verify-signed-
runtime-manifest.mjs` refuses to ship unless the signature verifies against the
pinned key, its `sha256` byte-matches the promoted tarball, and its non-secret
fields equal the candidate's unsigned manifest — so the shipped closure is
byte-for-byte the reviewed one. A wrong or expired (14-day retention)
`candidate_run_id` fails the download. `scripts/release-workflow-check.mjs`
enforces this wiring. Runtime-update signing remains separate from the archived
review-signature authority; archived review signatures cannot authorize current
publication. The same A-5 boundary covers the release application:
publish verifies and promotes the candidate DMG, ZIP, and SBOM byte-for-byte;
only the signed runtime manifests and final checksum set are
created by the publish run.

**Install flow.** One click (bottom-left chip → Install) runs
`RuntimeInstallCoordinator` (`apps/macos/ClaudexorApp`): verify monotonic →
download the closure from the release CDN asset URL → sha256-verify against the
signed manifest → FULL unpack to `versions/<version>/` → re-verify → strip
`com.apple.quarantine` (after hash verification) → probe-start the unpacked
daemon with the app-bundled Node via `claudexord --probe` (prints
`{version,buildSha}` and exits without binding a socket or opening the store) →
require that exact pair to equal the signed manifest → claim the shared app
lifecycle lease described under Layout below before the first async install
step → advisory idle probe (cheap early deferral) → read the exact serving
identity and require the signed version to be strictly newer than it under the
same monotonic rule (a cached offer can predate another app copy's replacement,
so a newer engine or another build of the same version is refused before any
stop) → daemon-atomic
runtime-replacement admission (`claudexord --stop`: synchronously prove no
queued/running run, active setup job, or unreconciled setup termination and fence
every ingress; busy/unknown
refuses without stopping; the request names the freshly observed serving
version/build SHA and writer-lease owner) → identity-proven termination
confirmation with no-successor proof (never a raw kill) → ATOMIC `current.json`
swap (write a temp file + a single rename, inside a `flock` over the whole
check-then-swap critical section) → relaunch → handshake-verify the new engine's
exact identity against the signed manifest and its normal product admission →
rollback to `last-known-good.json` when the relaunched engine has another
identity or never answers, while that reader remains compatible with the
retained state, accepting recovery only when its exact identity returns with
normal admission. Every startup answers `recovery_only` before admission opens,
so the bounded poll waits through it. If the exact new engine answered in
recovery mode and normal readiness was not confirmed by the deadline, it is not
rolled back, even if it stopped answering: it may already hold state the previous
reader cannot open. It stays selected with the historical recovery observation
and unconfirmed readiness reported. A previous engine answering only in recovery
mode after a rollback is a failed recovery, not a rollback. Handshake `ok` remains the
connectivity/protocol verdict: the app still waits in Connecting against a
recovery-only engine, and identity-bound stop and reconciliation still name it.
After a feature writes
new terminal facts or publishes the SQL store an older reader cannot understand,
recovery retains that state and uses a compatible newer runtime. A last-known-good
pointer cannot bypass the data root's semantic floor, as described in the daemon
lifecycle section.
Rollback authority comes from the same launcher selection: current.json's exact
`{version,engineSha}` for an installed closure or the app-signed bundled script's
stamped probe. If that authority is unavailable, installation refuses before it
stops the daemon. The bundled runtime
stays the final fallback (the launcher already falls back on an invalid/absent
pointer). The daemon-lifecycle side effects are behind a `RuntimeDaemonControl`
port so the whole sequence, including rollback, is exercised offline against a
locally-served fixture closure.

**Native addons & entitlements.** The bundled Node ships
`NodeRuntime.entitlements` with `com.apple.security.cs.disable-library-validation`
and `allow-unsigned-executable-memory` (V8 JIT, mirroring Apple's notarized
Node). That means a `.node` C++ addon dlopen'd into the bundled Node would load
even though the runtime-update closure is not part of the app's code signature —
so the integrity of any closure-carried native code would rest ENTIRELY on the
signed-manifest sha256. As defense-in-depth the closure is kept pure JS + the
standalone process-identity helper (a SEPARATE spawned executable, not a dlopen
target — quarantine-stripped after verification, so library validation never
gates it), and `build-runtime-closure.mjs` FAILS if any `.node` file appears in
the closure.

- **Layout.** Runtimes live under `~/.claudexor/runtime/versions/<version>/`
  (directly under `~/.claudexor/`, NOT under `v3/`); the active one is named by
  `runtime/current.json` (version + path + sha256 + engineSha), and
  `runtime/last-known-good.json` is the rollback target. `DaemonLauncher`
  resolves the daemon script through `current.json` ONLY when it passes the
  QA-073 containment guard (`RuntimeInstaller`'s `containedDaemonScript`): the
  pointer path must be exactly `versions/<version>`, resolve with no `..` and no
  symlink escape out of `versions/`, and name a REGULAR file — otherwise it
  falls back to the bundled `Contents/Resources` path. A contained pointer wins
  only when its semantic version is strictly newer than the app bundle; an
  equal-version pointer also falls back so a newly installed DMG cannot retain
  different bytes under the same version. On connection, the app side-effect-
  free probes the selected script and compares its exact `{version, buildSha}`
  with the live handshake before hydrating daemon state. Exact version and SHA
  are coherent regardless of entry path. Automatic replacement requires a
  strictly newer stable x.y.z target; a newer serving version or unorderable
  versions keep the compatible daemon. Equal-version alternate builds require
  the one-shot Settings action described in DESIGN_SYSTEM. The action binds both
  displayed identities and expires if either changes; ordinary Reconnect and
  passive polls never request that switch. Replacement still requires the daemon
  to atomically prove idle and fence admission; busy or unknown activity keeps
  the compatible daemon alive and visibly defers reconciliation. A successful
  replacement retires the old client and re-reads
  discovery before hydrating. Before the stop, the reconciler `--probe`s the
  saved copies that may still hold the serving build exactly: the contained
  `versions/<version>` closure first, then the app-bundled script. A copy counts
  only when its probe, under the app's current Node and with a nominal
  20-second stage timeout, names that exact build; otherwise no saved copy could
  be verified. If the selected
  runtime then does not come up (its launch files are missing or no exact
  handshake arrives within the boot window), a verified copy starts only when
  nothing can run beside it. The launcher only schedules a spawn, behind its
  heap probe, so each launch here carries a lifecycle permit that expires with
  its poll and no queued spawn can run later. The target is stopped by exact
  identity, which proves absence or the live owner's exit and refuses a live or
  unknown writer-lease owner. That stop also passes before a booting child has
  taken the lease, so the child this app launched must have exited too. The
  restarted copy counts only with the previous exact identity and normal
  admission. From the first stop, a failed replacement's stage timeouts add up
  to about 245 seconds (30 to stop, 90 to boot, 30 to stop the target, 5 for its
  child to exit, 90 for the copy to answer), after saved-copy probes with a
  nominal budget of 40 seconds (20 for each copy); the app keeps its existing
  connection state until the result arrives. These are budgets, not physical
  bounds. At its timeout a stop or probe
  child only receives SIGTERM and is then waited for, along with anything still
  holding its output; a handshake in flight keeps its own request timeout; and a
  spawn is an OS call made under the lifecycle lock, which reading the launch
  handle waits for. Such a child or call holds the transaction, and its lease,
  for as long as it lasts. This
  return writes no pointer and lasts until that engine exits, when the launcher
  starts its own selection again. Until then passive polls never stop a
  compatible engine for that target, including after a first stop that could
  not be confirmed. A reopened app reconciles afresh: a newer selected version
  is replaced again once work is idle, while a build of the same version stays
  until the explicit same-version switch, which also retries it in place. A
  handshake proves the restarted daemon, not its helpers: the Browser MCP,
  delegation belt, CLI entry, process-identity helper and publication scanner
  resolve from that script's location, under the app's current Node, when used,
  so the app reports a restart, never a restore. A different identity answering
  the start, or the exact target answering only in recovery mode, is never
  rolled back. If an engine this app started and saw answering stops answering
  before any connection adopts it, the loop's start was already spent, so that
  is reported as a lifecycle failure too. Without a verified saved copy, with
  launch files missing, when an engine may still be running, when the saved
  copy does not answer, or when such a started engine is lost, the app goes
  Offline with that reason and an explicit Retry instead of reusing an
  ambiguous process or starting an engine by itself. Retry is the Reconnect
  connection, which may start the launcher's selection once. When remote
  connections or cached remote threads keep the thread screen, the sidebar
  shows the complete reason and the same Retry. A saved copy that answers only
  in recovery mode (an older engine may not open data a newer one already
  migrated; see [Upgrade backup and restore](#upgrade-backup-and-restore))
  keeps the socket and writer lease, which the exact stop refuses and which
  Reconnect or a reopen cannot take back. After about one pause Offline, the app
  shows Connecting with that reason and the operator stop for its own root:
  `CLAUDEXOR_CONFIG_DIR='<root>' CLAUDEXOR_DAEMON_SOCK=''
  '<app>/Contents/Resources/node' '<app>/Contents/Resources/claudexor.bundle.cjs'
  daemon stop`, with the root the app's discovery reads and the CLI it ships
  (`claudexor` on `PATH` when the bundle has neither). The socket is explicit
  too: the app's own `CLAUDEXOR_DAEMON_SOCK` when it has one, otherwise empty,
  which the engine reads as that root's default socket, as did the engine the
  app launched, so a Terminal's own override cannot send the stop elsewhere.
  Operator shutdown is not gated by recovery admission and
  deletes no stored data. Once that engine is gone the app is Offline with
  Retry; the app itself never stops an engine it cannot identify as idle. That
  notice is this session's memory: a reopened app shows plain Connecting, and
  the same command still applies. An installed selection's probe must also equal the pointer's
  exact `{version,engineSha}` authority; the signed bundled selection uses its
  stamped probe as authority. The three-second identity poll retries deferred
  work when the daemon becomes idle. Reconciliation and in-app installation
  claim the same exact lifecycle lease before target observation. Its nonblocking
  descriptor lock lives in the canonical discovery directory, independent of app
  or socket spelling, and serializes participating app copies across the full
  stop/start/proof transaction. On first launch the app creates a missing private
  service directory before scheduling daemon startup. An existing owned canonical
  directory is validated by uid, POSIX canonical path and pathname/descriptor inode identity, then
  repaired to private permissions through that descriptor, matching engine
  admission. Directory and lock opens do not follow leaf links; the app does not
  acquire the engine's writer slot. Admission separates contention from refusal.
  A lease held in this or another participating app, or one completed in this
  app after the caller's observation, is contention. Contention is no new
  observation: a passive poll keeps the notice and Settings offer published for
  the same serving identity, and an explicit Switch Engine Build checks and
  changes nothing, offers the same exact pair again with the reason and keeps
  polling its connection without reconnecting or retrying. Outage recovery keeps
  its start allowance and installation reports another lifecycle action. A
  completion in another app is invisible to that process-local check, so outage
  recovery re-reads discovery and handshakes once while it holds the lease,
  before it consumes the allowance; an engine that answers is adopted by the
  next ordinary probe instead of being started again. An unusable service
  directory or lock file
  (a link, foreign owner, non-private or multiply linked lock, or any other open
  or lock error) is a refusal naming that path, never another owner.
  Reconciliation keeps the compatible engine and shows the refusal as its notice;
  outage recovery stays Offline with that notice, reported again by each later
  outage, and re-checks after its ordinary pause without consuming the start;
  installation fails before any download or stop. The sidebar update chip shows
  the notice above any update offer or install outcome, and the Connecting and
  Offline placeholder shows it when the sidebar is not shown. The offer and
  notice belong to the connection that observed them: a lost handshake retires
  both, and a recovery-only answer retires the offer and its guidance. Superseded
  switch progress is retired without clearing a later notice or the terminal
  failure carried into reconnect. Discovery and serving
  identity are re-read under
  that lease, with another identity check before stop. Outage recovery shares
  the lease through handshake readiness or the bounded boot window. A queued
  outage launch must present its exact lease and unexpired deadline at the actual
  spawn boundary, under the owner lock. A retired connection's loop releases its
  lease when it next checks the generation, after its current pause or probe;
  that exact release invalidates a launch that has not spawned yet. Exact release
  explicitly unlocks
  before closing so inherited descriptor references cannot prolong that lease.
  Exact token and connection-generation guards prevent stale completion from
  clearing a successor's ownership or publishing its predecessor's identity.
  The app lock never replaces engine root/writer authority or the installer's
  pointer lock; older apps and external clients still rely on those engine
  controls. Node is ALWAYS the
  app-bundled binary; because the
  whole closure unpacks together, the Browser MCP resolves adjacent to the
  daemon inside the same version dir.
- **Check flow** (foreground / bottom-left chip / Check for Updates — no timer):
  GET the latest release manifest (`api.github.com`, ETag-cached) → verify the
  signature fail-closed → compare `version` to the running engine and gate on
  `minAppVersion` → surface "Update available → vX.Y.Z" with an Install action.
  The last install attempt's historical outcome stays visible above any later
  Install and "View release" offer, and a local engine notice sits above both,
  never instead of them; only an active install replaces it. A selected engine,
  including one observed
  only in recovery mode, retires its offer; a recovery-only install clears the
  stale serving identity so a re-check uses the selected runtime pointer until
  normal connection adopts an identity. A refused install whose offer is no longer
  newer than the observed serving version recomputes the cached decision against
  that version and clears its ETag, so a subsequent 304 cannot rearm the stale
  offer. That observation does not report an installation. There is no background
  update timer.
- **Build-sha stamping (QA-002).** `build-engine-resources.sh` stamps `CLAUDEXOR_BUILD_SHA`
  into the esbuild daemon and CLI bundles via `--define`, and
  `build-runtime-closure.mjs` embeds the SAME sha in the manifest and refuses to
  ship either unstamped bundle, so
  the daemon handshake discloses a real `engine.sha` in packaged builds (bundled
  and downloaded closures are stamped identically) instead of "unknown".
- **Engine side.** `claudexor release check` handshakes the running daemon for
  its authoritative engine version and compares THAT to the manifest (no daemon
  reachable → the engine is reported unknown and the CLI package version is
  compared honestly, never relabelled as the running engine). The check never
  starts a daemon. Its guidance is accurate to what ships: the macOS app offers
  an engine update flow, and npm users update the CLI with `npm install -g
  claudexor@latest`. `claudexor release stats` is the owner-facing install
  counter (D23) — GitHub asset download counts + the npm downloads API, zero
  infra, no telemetry, no ping. Both hit the network only when invoked.

## 10. Change Rules

- Change data shapes in `packages/schema` first, regenerate JSON Schema, then
  update consumers.
- Change routing/orchestration in `packages/orchestrator` or `packages/core`.
- Change adapter parsing in `packages/harness-*`.
- Change delivery in `packages/delivery`.
- Change macOS UI only after the control DTO/API shape exists.
- Keep `README.md`, `CLAUDEXOR_BIBLE.md`, this file, `docs/INTEGRATIONS.md`, and
  app docs aligned when behavior changes.
- Keep contributor process in `docs/DEVELOPMENT.md` and `docs/CHECKLISTS.md`,
  not in runtime architecture sections.

## Design constraints

Deliberate engine-level boundaries. Each is a designed limit (not a defect):
code touching one of these areas must honor it or change it explicitly here.

- The delegation belt (`agent --delegate`) has NO apply/decision/thread/settings
  tool: the parent integrates sub-run results in its own workspace, so a
  delegated sub-run adds no new live-tree mutation path. Sub-runs are isolated
  envelopes (forced no-thread), depth is capped at 1, and all family reservations
  and settlements cross one daemon-owned parent budget authority. Child detail
  exposes only the child's spend; the parent detail exposes the aggregate.
- Planning rides the normal thread/turn path (the spec-interview state machine
  and its in-process grounding runs were retired in v3): a `plan` run surfaces
  typed open questions, answer turns refine it on the same persisted lane, and
  Implement freezes it as a content-hashed brief. There is no separate spec
  surface, spec-session store, or grounding-run job class.
- `--json` mode guarantees exactly one JSON object on stdout; interactive TTY
  question prompts (follow/agent Q&A) remain human-text affordances by design.
  Canonical run paths normalize argument/usage validation, pre-daemon bootstrap
  (e.g. `EPERM` on `fchmod`), typed preflight/daemon problems, transport errors,
  and unexpected exceptions through the ONE top-level projector
  (`packages/cli/src/cli-error.ts`) into
  `{ok:false, exitCode, code?, message, retryable?, fieldErrors?,
  requiredActions?, details?, context?}` (with a legacy `error` alias of
  `message`), generated from the SAME typed problem as the human stderr line.
  Some subcommands and pre/post-run paths retain purpose-built one-object
  schemas; their exact bounded residue is tracked as D-7 in `docs/BACKLOG.md`.
  A projector-owned run-scoped failure
  (inspect/apply/decision, or a run verb after admission) may add a
  per-command identifying field such as `runId` alongside those canonical
  fields; after a bound launch receipt has returned, a machine-mode run verb
  also keeps that receipt's `jobId` and `storeId` (or task-group pair) if a later
  detail read fails. An error while awaiting admission is outside this case. The projector-owned fields always win
  over a same-named extra, so the failure shape cannot be forged. Redaction runs BEFORE the bounded-context
  truncation, so a secret token straddling the truncation boundary is masked on
  the full string and can never leak as a surviving head fragment. A central category → exit-code table owns the codes: usage /
  validation = 2, operational failure = 1. Typed domain codes and structured
  field errors survive projection (never a serialized Zod object inside
  `message`, never a secret echoed back, never empty stdout under `--json`);
  a typed `ControlProblem` from the daemon is preserved intact, with any
  localized git/tool stderr demoted to a bounded `context` evidence field. The
  separate run success envelope keeps `runId`, `runDir` and `status`. It adds
  `outcomeFacts` when available for that status and `streamIncomplete: true`
  on stream loss or damage. For binary output, `project outputs <id> <path> --json`
  returns one object with base64 bytes inside
  `{ok:true, path, encoding:"base64", byteLength, content}`. `claudexor <cmd> --help` resolves
  the command first and prints that command's scoped usage (a typo'd verb with
  `--help` is a usage error, exit 2), never the global help at exit 0.
- `--json-stream` is the separate NDJSON machine surface on canonical run
  verbs: an early `run.started` frame (runId/runDir/jobId), one JSON line per
  run event (internally the shared follow pipeline in json mode), and the same
  terminal object `--json` prints as the LAST line. It never changes the
  `--json` exactly-one-object contract, and the retired `run` verb stays
  retired.
- A finished CLI command exits when its event loop is empty, on every platform:
  `exitAfterOutputFlush` (`packages/cli/src/cli-io.ts`) waits for stdout and
  stderr to drain, then only sets `process.exitCode`. A forced `process.exit()`
  can wait forever for a V8 background compile (nodejs/node#64274). Only if
  something keeps the loop alive for another second does an unref'd timer
  fall back to that forced exit. The stdout and stderr error listeners are
  attached only at this final flush: from then on a closed reader preserves the
  command's code, and any other write error turns success into exit 1. A write
  that fails earlier, while the command is running, stays an uncaught error.
- Vendor-owned quota snapshots and typed rejecting rate-limit cooldowns persist
  in the global SQL event ledger through `QuotaRegistry`; routing reads that
  cross-run authority rather than rediscovering pressure independently in each
  run. Codex uses its app-server. Claude subscription windows arrive from the
  `oauth/usage` endpoint as the PRIMARY source (since 2.1): the daemon's
  refresher reads each logged-in config dir's OAuth token transiently, retaining
  only the expiry timestamp and refresh-token presence beside the one-request
  access token (never the refresh token itself) —
  every claude `config_dir_login` row (subject = its profile id), plus the
  legacy default native dir (subject null) only while that store is
  UNMIGRATED. A refreshable token that is expired or within Claude Code's
  five-minute refresh window first wakes the vendor's documented, prompt-free
  `mcp serve` lifecycle in the exact profile environment. No MCP frame or model
  prompt is sent; Claude Code owns its refresh lock, token rotation, and store
  write while Claudexor observes expiry metadata only, then re-reads the access
  token for the bounded usage request. A still-valid token remains a fallback
  when the proactive wake fails; an expired token yields a typed
  `refresh_failed` absence. A refreshable token with unknown expiry is still
  probed, but a 401/403 cannot prove revocation and yields the same
  `refresh_failed` absence. Only a token proven fresh at rejection remains typed
  `auth_revoked`; a token without refresh capability retains that conservative
  real-response verdict. A proven rejection is remembered per presented token
  (its hash, in process memory — never persisted or logged): background cycles
  re-state the same typed absence without re-presenting that token — the
  vendor answers repeated 401s with a one-hour 429 that would black out every
  healthy sibling of the lane — until the token bytes change (any re-login), a
  daemon-side credential change clears the memory, an explicit foreground
  refresh re-asks, or six hours elapse — after which the memory re-verifies
  one remembered token per cycle, never all at once. Other endpoint failures yield NO
  snapshot and no auth verdict. The user-scoped status-line payload
  (installed explicitly by the Claude host-plugin lifecycle) remains a
  SECONDARY source for the legacy null subject only; its collector stores only
  allowlisted windows in the external v3 root and composes/restores any
  existing display command. Per-run budget observations remain run evidence,
  not quota authority.
- Each `[time] quota.observation {json}` line in the main log records the source,
  profile, operation id, time, cause and known currentness. Oversized receipts
  keep the operation id, stage and outcome. `omittedTextBytes` counts UTF-8
  text bytes dropped after redaction. Claude reports physical HTTP attempts
  separately from skipped tokens. Codex reports native RPCs. Their HTTP request
  count is unknown.
  An Agy `poll` records one account's quota read (`/quota` and `/model`) or its
  skip reason. Started and terminal receipts share an id and each skip has its
  own. Native refresh reports the observed binary, expiry and child outcome.
  The writer of the credential and any historical loss can remain unknown.
  Polling and Retry-After use the existing foreground and background rules.
- The `verify` intent is reserved: the shipped FinalVerifier is
  deterministic-only (fresh-tree apply + gates, no model), so no engine path
  requests verify-intent routing; the value stays for a future model-backed
  verifier.
- The staged-field gate is a token-level reference check, not data-flow
  analysis: any identifier occurrence in non-schema TS — including an
  adapter's own capability declaration — counts as a consumer.
- Arbitration's acceptance-coverage axis is inert: acceptance criteria were a
  spec-only producer (retired with the spec machinery), so every candidate now
  reports `acceptanceTotal: 0`. Convergence is driven by deterministic gates and
  cross-family review, not per-criterion acceptance evidence.
- Run-artifact writes are non-atomic by design: the engine is the single
  writer of a run directory; external writers into the external runtime
  namespace are unsupported.
- The plan lifecycle parses the planner's instructed `## Open Questions` block
  by delimiters (never as governance), bounded to that block: once it contains
  any recognized `[single]`/`[multi]`/`[text]` bullet the block is STRUCTURED,
  so only tagged bullets (and a terminal `(none)`) are questions and the first
  nonconforming top-level bullet ends the set (QA-016 — an adapter that appends
  ordinary todo bullets after the tagged block, such as Cursor's empty-`planUri`
  recovery, can no longer fabricate owner questions). A wholly-untagged block
  keeps the tolerant legacy degradation to free-text/single-choice questions;
  output with no parseable block is an `unverified` readiness. No shape fails
  the plan run.
- Startup crash GC finds orphaned envelopes in Claudexor's own runtime namespaces
  (`projects/*/workspaces` and the one-shot store), also where the command history
  no longer names the project or never did (an in-process run). Admission waits for
  its verdicts, so it does not visit the projects a command history remembers and searches
  them for no refs: an attempt uses a private clone, which leaves no branch in the
  user's repository. An envelope is disposed
  against the execution root its owner record names; for an in-place run that
  includes the run's own marked artifact folder there. It is kept and disclosed when
  the record names no root (an engine older than 5.1.0, or a crash before the record
  was written), or when that root is not there and the envelope is neither a private
  clone, a directory copy nor a one-shot run's; its custody is repaired either way.
  Also kept until a later start: one whose custody record or session capsule cannot be
  read, and an interrupted run's tree that Git cannot compare, for example while the
  project's disk is away. An envelope whose custody record names another place is kept
  too: its paths are absolute, so in a store that was moved or copied they lead to where
  it came from, and nothing there is read as this tree's or repaired. Such an envelope
  is neither repaired nor removed by any later start. None stops the sweep of the
  others. Admission waits for these verdicts, for the custody repairs and for what an
  orphan left in the project (an in-place run's marked artifact folder; on POSIX,
  a legacy linked worktree and its branch, removed with the whole envelope; see the
  [Windows exception](#run-process-scope)). For other orphans admission does not wait
  for deletion of their own files.
  Those, its scoped home among them, are deleted after normal admission, one envelope at
  a time: nothing adopts an envelope without retained custody. The verdict is durable
  first, by renaming the envelope's `owner.json` to `released.json`, which the deletion
  removes last. So what a stop or a crash leaves of a deletion is finished by the next
  start, also when the project is gone by then, and is never taken for an interrupted
  run whose edits deleted files. Deletion rechecks the mark and skips a base with a
  new owner record, leaving it for the ordinary verdict. `create` claims the attempt
  directory by exclusive `mkdir`, so the same ids are available again only once the
  base is gone, even if the mark has just been removed. A stop ends a deletion before
  its next entry.
  For a caller-owned `execution.workspaceRoot` of a delegated command it disposes only
  Claudexor's envelope scratch; it never deletes the caller's tree or its Git refs. The sweep
  follows no link below the config root, which may itself be a link: like the
  lane, worktree and retention owners, it discloses and keeps a namespace or its
  `workspaces`, an envelope of a thread worktree reached through one, the one-shot
  store or a task or attempt entry that is a link, before anything reads, recovers
  or disposes through it, because that link may reach another store. Moving this
  tree means moving the whole root with `CLAUDEXOR_CONFIG_DIR`.
- Web use is optional under `auto`, `cached`, and `live`; no
  did-this-task-NEED-web resolver or mandatory evidence gate is inferred from
  those policies. `off` remains the only strict external-context policy.
- Read-only flows never materialize a Git boundary, capture a patch, or emit a
  patch WorkProduct. An isolated thread reuses its worktree only after a mutating
  turn has already materialized it; otherwise it reads the stable project.
  Git-backed write envelopes initialize per INV-075. Explicit directory Agent
  execution uses the [directory contract](#directory-execution); the legacy live
  Agent convergence path keeps its non-Git copied baseline.
  A root equal to the user home directory or a filesystem root — or one that
  cannot be classified — is refused with the typed `git_boundary_root_refused`
  error before any mutation instead of being initialized (INV-075 exception);
  ordinary non-git roots keep the announced auto-init only for Git-backed shapes.
  If the capture cannot observe a legacy in-place patch run's changes (no copied
  baseline, a failed `diff`), Claudexor records a capture refusal: a sanitized
  `manual_cleanup` receipt in phase `workspace`, with nothing rolled back; it
  never substitutes an empty diff and asks reviewers to trust the live tree.
  Buffered `runCaptureRaw` reads share a combined stdout/stderr buffer policy of
  256 MiB (not an RSS bound); patch and pack bytes on the object path stream
  through files instead and are never held as one string. Binary content is
  never inspected or withheld: local apply, branch and commit deliver its exact
  bytes, and `pr` relies on the publication scanner, which skips some binary
  content by design.
  Overflow,
  spawn/I/O or scratch-cleanup failure becomes typed workspace evidence,
  including budget/stream, primary cause, cleanup and any available
  incomplete-drain facts. Thread apply refuses an incomplete capture with 409
  and these facts in problem `context.captureFailure`; its delivery journal
  replays that context. Completed answers are saved per attempt and observed
  spend survives both post-try and final-only refusal. The failed post-try
  capture is reused; a new native try resets it.
  Since #535 the canonical result of every Git capture is Git objects, never a
  patch string. The candidate tree is written through a scratch index into a
  private scratch object directory (the user's object database is a read-only
  alternate, and the project object store is one only while the capture holds
  a pending lease, because Git writes no object it finds there); everything it
  needs beyond its
  boundary (its base commit, or a Claudexor dirty snapshot's parent) enters the
  project object store `<runtime>/git-store`, a private bare repository that is
  never an alternate of the user's repository; `<runtime>` is the project's also
  when the run executes elsewhere (a delegated workspace, an isolated thread's
  worktree: Git runs there, the objects and pair anchors stay with the project,
  where delivery and retention look for them, and so do the envelope's scoped
  directories, whose `owner.json` names the execution root; a one-shot run's
  envelopes on an explicitly ephemeral root live in the one-shot namespace, and legacy ones under
  an execution root's namespace are still swept there). One project therefore
  keeps one Git object format: a
  capture, envelope, check or delivery whose repository uses the other one
  (sha1 or sha256) is refused, typed and naming both formats, before anything
  is written or the store is mounted (`capture_failed` at capture and envelope
  creation, `result_objects_missing` at check and delivery), and a store is
  never created in another format than the project repository's. The store is
  verified against the store
  alone, and is recorded under an owner (the run directory, a thread directory,
  an envelope or a revert anchor) whose existence keeps it live; a run that
  retention retired keeps only `tombstone.yaml` and no longer holds its
  objects. Identity is the typed
  digest v1 (sha256 of {schema `git_objects/v1`, object_format, base_tree_oid,
  candidate_tree_oid}); Apply, decisions and gates bind it as described under
  [Exact working content](#exact-working-content).
  Capture runs no rename detection. The patch is a VIEW: rendered once when
  an estimate computed from its blob sizes fits the 256 MiB view limit and the
  render itself stays within that buffer,
  otherwise absent with a typed `patch_view`
  ({available:false, reason, limitBytes, estimatedBytes}) and a bounded
  `change_inventory`. Its `reason` is `exceeds_view_limit`, or `render_failed`
  when the render fails for another cause (its timeout, a Git failure, a binary
  stub): the objects are already kept, so a failed render costs only the view,
  and `estimatedBytes` stays the estimate. That estimate is computed before rendering (about
  1 KiB plus 1.25 times the old and new blob sizes per changed path, and 1 KiB
  alone for a mode-only change); when the render itself overflows, the recorded
  `estimatedBytes` is the limit plus one byte, the least the view can be. So a
  result whose changed files are very large gets no view even for a small edit:
  one changed line in a 110 MiB file estimates about 275 MiB, and a pure rename
  of a very large file is estimated as a delete plus an add (capture runs no
  rename detection), so it gets no view either. This is a
  disclosed limitation: such a result stays exact, verifiable, deliverable and
  revertable, and `pr` refuses it typed (`pr_unrendered_result`) before any
  scan; scanning such a result for `pr` is a follow-up. There is never an empty or descriptor `patch.diff`: the
  artifact route answers 413 `patch_view_unavailable` (a result record it
  cannot read for any cause but absence is an error, never a 404, which clients
  show as no changes), review and synthesis get
  an explicit bounded notice and read the changed files themselves, from a copy
  of the saved candidate tree and never from the workspace (reviewers, see
  [Exact working content](#exact-working-content); synthesis, see
  [Routing](#4-routing)), path policy reads the
  full no-renames path list, and the canonical deliverable is the work product.
  A free-space preflight runs before capture writes anything (where the
  filesystem cannot report free space it refuses nothing, and a write that
  then runs out of space is the same typed refusal). Every Git child of a
  capture runs with no wall clock, only a stall bound (no output on either
  stream, buffered or not, and no disk progress for ten minutes), as composition
  and checkout do. The `add` that re-hashes the tracked files from a scratch
  index gets ten minutes plus about one second per MiB of the base tree's blobs
  (read from object headers, no content), since a blob the repository already
  holds is re-hashed without output or a new object. Excepted are these,
  which keep the plain helper's 60-second timeout: the nested-repository
  listing, the patch-view render, the inventory pass, and the dirty snapshot's
  `status`, `rev-parse --show-toplevel`, `--git-path index`, `HEAD` and
  `HEAD^{tree}`, the `update-index` that clears marks in its private index
  copy, `read-tree`, `write-tree` and `commit-tree` (its `ls-files -v` has the
  plain stall bound, its `add` the scaled one, like the capture's). The dirty
  snapshot's clean check is a `status` that trusts no stat shortcut of the
  user's configuration (`core.ignoreStat`, a filesystem monitor, the untracked
  cache), and runs on a private copy of the user's index with the user's
  assume-unchanged and skip-worktree marks cleared, so it answers what the
  snapshot's `add -A` records. The one exception is an absent file the
  sparse-checkout patterns leave out (one `check-rules` over the absent marked
  files): a sparse checkout leaves it absent on purpose, and `add -A` skips it
  too. A new file outside the patterns, which `add -A` refuses, is taken first by
  literal path (`add --sparse`) from its current bytes, staged or not, after the
  omitted `.gitignore` files are marked skip-worktree in that scratch index so
  Git reads their rules as it does in the user's checkout; additions staged in
  the user's own index are read from it, read-only, relative to the capture
  base and taken even when a working ignore rule now matches them (staged is
  Git's fact, not an ignored untracked file), while an ignored file the user
  never staged stays out; the candidate capture
  does the same, and a checkout that is not sparse, or a Git without
  `check-rules`, keeps Git's own refusal. A marked file
  that is gone otherwise (its parent become a file included) is a deletion, so a
  clean worktree's snapshot and a dirty one's agree; a Git without `check-rules`
  makes that snapshot read every file instead. Like the user's own `status`, that
  check trusts the index's stat cache for every other file: an edit that keeps a
  file's size and times (with `core.checkStat=minimal` and
  `core.trustctime=false`, a restored mtime is enough) reads as unchanged. So
  the paths an operation decides on are read by content: `apply` and its check
  the paths the result changes, a revert and a take-back the paths of their
  delivery pair. Those entries are re-added to the private copy without stat
  data (an out-of-pattern absence above still excepted), so the check hashes
  exactly those files, not the whole tree a dirty snapshot's `add -A` re-reads.
  The copy keeps the user's index time, so an entry Git would compare as racily
  clean is still compared. `branch`, `commit` and `pr` keep the stat cache for
  the paths they write through the real index (the limit `git checkout` has). A modified file outside the
  patterns is still skipped by `add -A`, so a snapshot and an in-place turn's
  capture miss that edit, as before. Such a timeout fails that capture or snapshot,
  except that the render's only leaves its view out (`render_failed`) and the
  inventory pass only leaves its inventory out. Claudexor's own isolated clones (an
  envelope, a delivery's fresh verify) read the source repository's object directory
  as their first alternate. `git clone --shared` writes it only when Git clones the
  path locally; a shallow source Git silently clones through its transport instead,
  so Claudexor writes that alternate itself, and a dirty snapshot or a composed tree
  that only a shallow target holds still checks out in the verify clone. A shallow
  source Git copies locally (a linked worktree of a shallow repository) brings its
  refs but not its shallow boundary, so the clone also gets the source's own
  `shallow` file, located by `git rev-parse --git-path shallow`; history reads there
  stop at that boundary instead of failing on parents the clone does not hold. These
  clones list the store as a second alternate, and a dirty isolated base is in the
  store before the clone, so it resolves whatever the user prunes. Git writes no
  object it finds in an alternate, so a commit made in such a clone can name a file
  that the store holds for something else: another run that made or saw it, or a
  revert's reading of the tree, which nothing owns. The clone's own result is
  complete, but that commit loses the file if the store lets it go (that run is
  retired, the revert's hour is over) while the clone lives (#910). A clone whose
  checkout leaves files absent because none of its object directories holds their
  content is refused, never used: an envelope before its run, a verify before any
  write. Git's transport copy of a shallow source must read everything HEAD, the
  branches and the tags reach down to the boundary, and fails on what a partial clone
  never fetched. A failed clone of a shallow source therefore keeps Git's full report
  first and, when a `rev-list --missing=print` walk that fetches nothing finds such
  content, adds it (the base commit's files, else a count) as an observation that does
  not prove the cause: the same clone can fail first on an occupied or unwritable
  destination. Any other clone failure keeps Git's report alone.
  Delivery, adoption and revert of these results, with their typed refusals,
  are described under [Live-tree mutation paths](#live-tree-mutation-paths)
  (items 1, 3 and 6). Retention prunes the store by reachability
  from live root records (a dry run counts the runs it would retire as dead
  too), yields to a live import (pending records against a prune lock), gives
  the event loop a turn every 2,048 loose objects it walks, and
  never prunes objects younger than one hour. Past that hour it also removes a pack
  that an interrupted Git was still streaming a big file into
  (`objects/pack/tmp_*`), and a pack goes with all that Git put beside it (a fetched
  one's `.promisor` and `.rev`). An object Git misses may live only in the user's
  repository. Prune checks gaps against loose names and paired pack indexes.
  Git ignores either file alone. It can list a tree without reading it, so one
  `diff-tree --stdin` checks each tree's direct children against the walk.
  A missed local object or read error defers deletion, and the receipt lists it
  as an error: a damaged object defers every later pass too. A bad index header,
  size or checksum fails the pass before the sweep.
  A root record appears whole by one
  rename, so a crash or a full disk cannot leave one torn; a record that is whole
  and unreadable still refuses pruning, and an owner whose presence cannot be
  told (only ENOENT and ENOTDIR say it is gone) keeps its objects. A control
  directory (root or pending records) that cannot be searched is never read as
  empty: the prune and a replay's look for its kept pair fail loudly instead. Whatever mounts the store
  (a capture, `apply/check` and a copy of saved files as an alternate; a snapshot, a
  revert anchor and a revert as Git's object directory) holds a pending record while
  it does. A record its holder cannot remove when done (a directory that refuses the
  unlink) is not released: it stays and only delays pruning, while the holder's
  answer and the rest of its cleanup stand. A pending record names its
  process by PID and kernel birth and stays live while that process runs,
  however long the import takes; a dead or reused-PID owner's record is
  reclaimed after the hour (where no birth can be read, a record its running
  import renews lives an hour past its last renewal). The prune lock appears
  with its owner in one rename; a stale one is moved aside and checked before
  removal, and a pruner that no longer holds the lock deletes nothing more.
  What still fails (no space, a stalled or signalled Git, a read error, a
  missing object) is a capture refusal. A terminal that a capture refusal
  leads ends `failed` with reason `capture_refused` ("Failed (changes
  not captured)"), never `workspace_unavailable`, in race and convergence
  alike; one orchestrator owner maps that outcome. Its receipt (the attempt's
  `capture_refusal.detail`, the failure `safeMessage` that the CLI prints as
  `failure message:` and the macOS app shows, the live record's
  `recovery_detail`) names the cause, then the typed failure's own redacted,
  bounded diagnostic on one line (`Detail: …`), what was not recorded (the
  exact result, a revert point for live effects, apply eligibility, and the
  configured checks and requested review, which did not run) and what is kept
  (the final answer, run-produced media, the live changes or the retained
  isolated source). Its
  next actions inspect and decide; none advises retrying the run, because
  capture runs after the work. A refusal is packaging, not an execution error:
  in-run continuity decides `resumable` from the work alone, so completed work
  whose only defect is the capture carries no block, while a harness error, a
  cancellation or an unfinished `work_state` still does. An eligible isolated
  singleton still keeps its source in continuation custody, which run detail
  projects as continuable from that retained envelope. The executor's answer
  remains the diagnostic primary output (`final/retained-output.md`). Produced
  files are still copied into `attempts/<id>/produced/`, and in-place disposal
  keeps the run-owned artifact directory, so a file beyond those copy bounds is
  not deleted. When the capture had already written its candidate
  tree, a separate bounded pass over that tree (`git diff --raw` plus blob
  sizes, each under the same buffer budget, never the refused patch bytes, run
  before the scratch is removed) records an `inventory` on `captureFailure`: an
  explicitly non-exact (`exact: false`) list of up to 20 largest changed files
  with change kind and size, shown by `inspect` and the run summary. It is never
  a patch and is never applied, reviewed or reverted; when its own pass fails
  there is no inventory and the refusal is unchanged.
  Isolated sources survive disposal and startup sweeping in existing durable
  envelope custody, with auth stripped. Eligible daemon singletons retain their
  continuation pointer; other sources have distinct
  `attempts/<envelope-attempt>/retained-envelope.json` addresses and are for manual
  inspection, not automatic continuation or already-applied live results.
  File GC and command pruning keep these addresses, like the continuation
  pointer, until explicit discard. The crash sweep logs such a source as kept
  for inspection, and a discard that releases only inspection sources says so
  without promising a continuation. Only these destructive owners read strictly:
  an absent or stale address and released custody read as nothing held, while
  an unreadable or invalid pointer or custody record (not only an unreadable
  attempts directory) keeps its run and is reported (GC `errors[]`, daemon log);
  explicit discard reports that failure and releases nothing, never only the
  readable sources. Projections keep tolerating the same addresses.
  Capture receipts/actions name the execution root, also after the own remedy
  of a budget terminal, a leading Delegate failure (its record carries the typed
  capture facts as well) or a convergence cancellation; such terminals keep
  their cause and publish no exact patch (live effects keep their capture-refused
  record, in race cancellation too, so the public result never reads as
  `not_applied` while the tree already changed). A race cancellation writes no
  failure record: an isolated source it leaves in retained custody is named by
  attempt evidence and its attempt's `harness.completed` error. A budget terminal the ledger
  settled on the same attempt (stream hard cap, exact overshoot, unverifiable
  cash) outranks that attempt's capture failure in race and convergence: the
  shared classifier names the budget cause and remedy first and the capture
  facts and inspection actions follow. A live race capture failure shares the
  isolated lane's no-working-candidate terminal, so a recorded budget denial or
  a unanimous typed refusal leads there too, as in convergence. A cancellation
  that wins late (during a
  Delegate parent's child drain, or a drain that fails after it) re-labels a
  prepared failure record that carries capture facts as the cancellation's own
  (category `cancelled`, its summary, no typed code) instead of removing it, so
  those facts and the inspection/manual-cleanup actions stay on the public
  failure surface; a record without capture facts is removed as before. A child
  drain that fails without a cancellation leads with its own typed failure and
  keeps such a record's capture facts, with its actions as follow-ups. An
  inspection-only source's root is in
  attempt evidence (`capture_refusal.sourceRoot`); its measured size is only in
  that envelope's `continuation-custody.json`, not the singleton
  `retainedEnvelope` UI.
  Durability requires this custody schema: an older engine can reject the new
  inspection field and reclaim its source on downgrade. Capture results do not
  promise preservation across that rollback; export kept work before it.
  Non-Git text is projected to 200,000 characters while draining, with binary
  inspection beyond that preview. A clipped preview carries explicit incomplete
  capture and cannot enter exact apply/revert/digest/synthesis; the live source
  remains available. Complete small previews retain their existing behavior.
  Explicit directory file-manifest capture is separate; its typed refusal carries
  the capture cause and any available partial-payload cleanup diagnostic.
  Capture and review scratch removal awaits each child operation before returning
  or failing, so a failed recursive removal cannot keep deleting into a later capture.
  No truncated exact Git patch is delivered. Cursor NDJSON frames remain uncapped.
- A snapshot of a dirty tree that no ref of the user names is kept in the project
  object store, never in the user's repository, where nothing would remove it: a
  live turn's state before and after it, and the dirty base of an envelope, in
  place or isolated, untracked files included. Git runs in the user's worktree
  with the store as its object directory and the repository's own database as a
  read-only alternate; never the other way round, because Git writes no object it
  finds in an alternate, and the repository would then depend on the store. What
  the snapshot needs beyond its parent commit is completed in the store (an object
  only the repository held is hard-linked where the filesystem can) and verified
  there, so the user's own `git gc` takes nothing from a run. What the HEAD of a
  partial clone still lacks is fetched into the repository, as its own Git would,
  while whether a repository holds an object is never asked of its remote (Git
  2.45 or newer); and Git's automatic maintenance, which ends such a fetch and
  drops what no ref reaches, is switched off for every Git that writes into the
  store. No hook of the user runs for a private index, there or in a capture: one
  that keeps every index as a ref would leave the user a ref to an object only the
  store or a scratch directory holds. The project's filters run as ever. A clean tree
  is its HEAD and opens no store.
  The run directory owns the run's snapshots: it exists before the first, and they
  are read after the envelope is gone. An envelope owns its base as well, since a
  continuation can carry it past its run. An untracked file that does not change
  is therefore stored once for all the runs that saw it, and goes with the last of
  them by the ordinary run retention. A run that starts during a prune waits for
  it, as every import does.
  Where a snapshot goes is decided once, when the store is opened for it. A store
  can be impossible to open: an unusable one, a prune that does not end, another
  volume without room for the whole dirty state, whatever of it the store holds
  already. A live turn then leaves its snapshot in the user's repository as a
  dangling commit and goes on; if it changed something, it still needs the store for
  its capture, whose refusal names the cause. An isolated run ends there with nothing
  written, for its clone needs the store. Once the store is open, a step that fails
  (Git's time limit, a filter, a file that cannot be read) fails the snapshot: the
  tree is never read a second time into the repository, where the whole state would
  stay after all, and where what the user changed meanwhile would become part of the
  turn. What reads a snapshot looks in both places, so the ids that older runs
  recorded there stay readable. Four things of a run are still written into the user's repository, and
  nothing removes them but the user's own Git: the base and the watermarks of a
  thread's worktree (the thread's branch names the newest); what a delivery reads and
  imports (apply, adoption, a thread's apply: the result with its base, and the state
  of a dirty target); the trees of an accepted raw patch, whether or not its result is
  adopted; and a live turn's snapshots when the store could not be opened.
- Isolated-thread worktrees are pinned by persistent `claudexor/thread-*`
  branches. The stored SHA is a checked cache; successful apply advances the
  branch, and explicit trash/restore/purge owns its retention lifecycle.
- Explicit reviewer panels accept only proven routes: an unprofiled/default
  entry requires doctor-OK readiness, while a profiled entry requires its exact
  profile probe even when aggregate/default doctor is unavailable. Reviewer
  verdicts ride proven routes, unlike candidates where explicit selection admits
  degraded. Both panels admit only a harness that declares `read_files`, whatever
  it declares about `review`, before any model check: review reads the
  candidate evidence files (INV-042). So a raw-API route is never a reviewer,
  profiled or not. Every shipped entry point gets its reviewers from these
  panels. Reviewers an embedder injects (`OrchestratorDeps.reviewers`) or passes
  to `reviewCandidate` skip panel selection (readiness, accounts, models) but not
  this test: one that does not declare `read_files`, or whose discovery fails,
  refuses the whole list before anything runs, as a `review_preflight` failure on
  a run. The test reads a declaration; it does not prove a native harness opened a
  file.
- A credential profile cannot bootstrap a raw-API instance whose own key is
  absent: raw-API discovery is key-gated (an instance without its configured
  key is not a route, so no manifest exists for the profile probe to
  override). CLI harnesses (agy/claude/codex/cursor/grok/opencode) discover
  credential-neutrally, so their profile probes CAN admit a route past a
  logged-out default store; for raw-API, set the instance key (env or its
  managed slot) and use the profile for per-run key selection within the
  instance fence.
- Structured-output runs (`--output-schema`) route through a non-interactive
  lane (DT2.1-16): the daemon always arms an interaction channel, and the
  interactive-capable claude lane's `--json-schema` × stream-json combination
  is not live-verified — the refusal message names that reality instead of
  silently dropping the schema.
- Profile rotation never crosses credential kinds: a subscription→API-key
  swap mid-attempt would silently change the payment model, and the attempt's
  first-wins auth-route receipt would misvalue metered usage as subscription
  entitlement against a finite cash cap. `nextEligibleProfile` skips
  cross-kind candidates; rotate between accounts of the SAME transport only.
- For Claude Code, Cursor, Grok Build and AGY, `claudexor profiles login
  <harness> <id>` runs the vendor's interactive login in the operator's
  terminal through the daemon's `client_pty` setup job and `setup attach`.
  The CLI reads the registered binding, creates its job and uses the sealed
  manifest, one-use attachment and built runner. The vendor handles sign-in
  under the profile's platform policy. The setup client neither reads nor
  copies credentials.
  Non-Codex `profiles login --json` refuses before preparing or starting a
  login. Codex uses the same durable device-code job as its default login
  (D-17). GUI and non-interactive login use the existing setup API.
- The setup event ledger owns the credential-mutation window from durable permit
  through terminal verification. A hash-bound runner result or a positively
  empty recorded process group establishes the command's end. Fresh profile
  verification runs while the window remains open; terminalization closes it.
  The existing monitor also settles a proven-empty group with no receipt as
  interrupted, after checking once more for a result published during that
  proof. A missing sidecar never releases a permitted job. An unattached
  reservation without permission remains replaceable. A bound pre-command
  failure is a launch failure; actual unknown termination retains custody.
  Physical executable bytes are checked before permission; an already
  permitted vendor's self-update does not invalidate its original sealed
  command and recorded process identity.
- Opening and closing each invalidate the process-wide caches, ledger marks
  and credential generations plus that harness's auth readiness. While its
  window is open, the Cursor status coordinator and Claude LKG neither reuse
  nor retain observations; fresh probes still answer and may admit work.
  Refusal marks and subscription-row unusable callbacks are generation-bound.
  The aggregate doctor/status projections are invalidated at the transitions;
  they can show an intermediate observation until close. Model-operation substitution callbacks and default/API-key unusable callbacks
  also use the dispatch-bound managed generation. Descendants outliving a valid runner
  receipt remain outside the command-completion proof. An unreadable bound
  setup store reads open; restart alone proves no closure. The hold is per harness,
  not a blanket admission ban. A genuinely unconfirmed group still needs the
  existing proof-based reconciliation.
- The CLI requests cancellation on Ctrl-C, SIGHUP and SIGTERM during an
  attached profile login. A lost attachment without a runner receipt also
  requests cancellation. If delivery fails, the CLI reports it and the daemon
  retains custody. An already-attached or fenced job names its id and the
  full CLI's `setup cancel <jobId>` and
  `setup reconcile <jobId>` commands, which call the existing API. Cancellation
  is asynchronous and reconcile requires positive termination evidence; these
  commands do not claim that request acceptance means a finished login.
  The packaged daemon's alternate `setup attach` role stays attach-only.
  A hard-killed client cannot cancel; a live vendor retains its job until its
  own result, explicit cancellation or the existing deadline. A permitted
  historical unconfirmed row without provable group evidence remains a
  disclosed recovery limitation. The interactive CLI exits zero only for a
  succeeded verified job, or 130 after its handled interruption.
