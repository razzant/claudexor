# Claudexor Bible

This file is the constitution of Claudexor: the numbered, individually
verifiable invariants the product is built against. It is public product and
engineering doctrine, not private operator notes. If implementation, docs, UI,
or review feedback conflicts with an invariant, resolve the conflict
explicitly — fix the code, or change the invariant through the constitutional
process below. Never paper over the conflict.

## How this document works

- Every invariant has a stable id (`INV-NNN`). Ids are never renumbered and
  never reused: a retired invariant keeps its id with a `RETIRED` marker and a
  pointer to what superseded it. External references (tests, gates, reviews,
  commit messages) rely on this stability.
- Each invariant carries a `verify:` hint — the test, gate, artifact, or
  review question that proves it holds. An invariant nobody can check is a
  wish, not an invariant.
- Changing this file is constitutional: the commit message MUST carry a
  `CONCEPT-CHANGE(INV-NNN[, INV-MMM…])` marker naming every invariant added,
  edited, or retired, and the marker is added only when the operator explicitly
  approved that change (CI enforces the marker; `scripts/concept-gate.mjs`).
- Change is not deletion. Wording may be clarified, but if removing the new
  wording leaves the original principle unrecognizable, that is a deletion in
  disguise — forbidden without an explicit operator-approved retirement. An
  invariant whose content moves elsewhere keeps its id as an absorbed pointer.
- Canary golden stories (`packages/canary`) pin a growing subset of these
  invariants as executable user stories tagged `[INV-NNN:…]`. When a canary
  fails, the product regressed: fix the product, never the story, unless the
  operator approved a `CONCEPT-CHANGE` for that invariant.
- Some invariants below encode locked operator decisions; their `verify:` notes
  name the enforcement. They are constitution first, implementation second —
  code converges to them, never the reverse.
- Documentation is a hierarchy with one home per fact: this Bible
  (constitution — wins conflicts, or is amended via `CONCEPT-CHANGE`) →
  `docs/WHITEPAPER.md` (concept + rationale; zero operational claims) →
  `docs/ARCHITECTURE.md` (map of what is implemented now) →
  `docs/DESIGN_SYSTEM.md` (macOS UI contract) → `docs/CHECKLISTS.md`
  (process gates; the sole home of the release protocol) →
  `docs/DEVELOPMENT.md` (contributor commands; links instead of restating) →
  `docs/INTEGRATIONS.md` (external surfaces) → `docs/FEATURES.md`
  (non-solid ledger) → `docs/BACKLOG.md` (deferred with operator decision) →
  `docs/AGENT_ONBOARDING.md` (agent orientation). A fact lives in exactly ONE
  of these; every other mention is a link. Mantras worth repeating live only
  here. Two prose docs describing the same behavior differently is a
  release-blocking docs bug, not a style issue.

## 0. Zen

Orientation for every contributor and reviewer. The numbered invariants are
the enforceable law; this list is the spirit they serve. When a proposed
change pulls against one of these lines, stop and find the governing
invariant or operator decision before proceeding.

1. Simple beats complex; compact beats exhaustive. (INV-120)
2. Explicit beats implicit; self-explanatory beats clever.
3. Honest states: no silent fallback; unknown ≠ zero; absence ≠ empty; every
   async surface can show loading, loaded, empty, and failed.
   (INV-044, INV-093, INV-116)
4. One owner per fact; derived, not hand-maintained. (INV-122, INV-138)
5. Meta over patch when the class is proven (≥2 surfaces, or a broken
   SSOT/security boundary); otherwise the minimal local fix. Both directions
   are violations. (INV-121)
6. A positive promise exists only with an executable check or an explicit
   FEATURES row. (INV-022, INV-131)
7. Reviewers find defects; they do not author concept. (INV-139)
8. Routing is not strategy: who executes vs how many participate. (INV-140)
9. Product copy is English-only; user, model, and vendor content is never
   rewritten. (INV-141)
10. CLI-first; every other surface is a thin, honest view. (INV-001, INV-002)

## 1. Claudexor Is CLI-First

- **INV-001** Claudexor is a local-first control plane over external AI
  coding harnesses. The engine is the source of truth: `packages/schema`,
  CLI, daemon, control API, orchestrator, run artifacts, and project/user
  config. verify: docs/ARCHITECTURE.md package map matches the tree;
  review question on any new surface.
- **INV-002** macOS, MCP, ACP, host plugins, and future surfaces are thin
  views/controllers over the engine. They must not create app-only business
  logic, fake delivery state, or private run semantics. verify: review
  question "does this surface invent state the server does not own?";
  grep for engine imports in surface packages.
- **INV-003** Claudexor is a coding harness control plane, not a digital
  entity: it has no personality, memory identity, or autonomous runtime
  doctrine of its own. It is developed BY external agents, and its immune
  system (gates, canaries, reviews) is designed to constrain those external
  agents' sessions, not a self. verify: review question on any
  agency-flavored feature proposal.
  A raw model operation is a separate engine capability, not another agent or
  conversation mode: its caller owns the system prompt, history and tools.

## 2. Harnesses Are Not Roles

- **INV-010** Codex, Claude Code, Cursor, OpenCode, Antigravity CLI, raw APIs,
  and future adapters are harnesses. Roles are intents (`explain`, `plan`, `spec`,
  `implement`, `create_from_scratch`, `repair`, `review`, `verify`,
  `synthesize`, `audit` — the canonical `Intent` enum in
  `packages/schema`). No harness is privileged and no semantic role is
  hardcoded to a harness id. verify: grep for harness-id conditionals in
  orchestration logic; review question.
- **INV-011** A harness can play an intent only when discovery + doctor +
  capability gating say it can. Manifest auth fields describe source
  availability only — readiness comes from doctor status, enabled intents,
  and smoke/conformance checks. verify: gateway gating tests; doctor-vs-
  routing review question.
- **INV-012** Missing, unauthenticated, degraded, or intent-incompatible
  harnesses are visible with reasons but never silently selectable; explicit
  selection of an unavailable harness fails loudly. verify: orchestrator
  routing tests; canary `[INV-012:explicit-unavailable-refused]`.
- **INV-013** Adapters are translational and orchestration is centralized:
  `harness-*` packages only translate native CLI/API streams into typed
  events and I/O. They never orchestrate, select winners, manage budgets,
  or decide review policy — those live in the engine/orchestrator. verify:
  review question; grep for orchestration/review imports in `harness-*`
  packages.
- **INV-140** Routing and strategy are orthogonal axes and never share a
  control: routing picks WHO executes a unit of work (harness + credential
  profile + model — manually or policy/quota-driven); strategy picks HOW MANY
  units run and how their results combine (single, best-of, council,
  deep-scan, delegation). No control that selects an account may narrow the
  harness pool; no strategy knob may pin an account. verify: composer and
  accounts UI review; schema separation of routing vs strategy fields.
- **INV-014** A model operation performs at most one provider generation,
  with one exception: for the explicitly enabled Claude Code source the bound
  is one inference launch of the user's unmodified CLI. Only that CLI may
  make additional requests inside the launch to retry, continue an interrupted
  reply or correct structured output. Report the usage, responses and retries
  it discloses; unreported attempts stay unknown. This source is off by default.
  Adapters may prepare managed authorization and discover the exact account's
  model catalog beforehand, but never retry generation, switch the model,
  compact the conversation or execute the caller's tools. The Claude Code
  launch disables native tools, compaction and model fallback. Withhold a
  compacted reply and disclose any observed model change. The command store,
  idempotency, cancellation and shutdown own its lifecycle; no second scheduler
  or attempt journal is introduced. The dispatch record is committed and flushed
  (`flushed()`) before an inference POST or CLI launch; a failed barrier leaves
  `not_started` with a typed problem and sends nothing. Status and result reads
  recover that same operation. Unknown dispatch never means unsent or free.
  Native continuation is retained exactly and bound to its actual account and
  model. Context metadata comes from that route, not CLI compaction policy;
  absent limits and costs remain unknown. verify: model-operations,
  model-routes, harness-codex model/responses and harness-claude model tests.

## 3. Schema Is The Contract

- **INV-020** Data shapes live in `packages/schema`. Change schemas first,
  regenerate JSON Schema, then update TypeScript, Swift, docs, tests, and
  surfaces. Contracts are not forked in UI code, CLI parsing, adapter
  output, or docs. verify: schema:gen diff gate; docs-truth; review.
- **INV-021** Unknown modes, unknown portfolios, invalid access profiles,
  malformed artifacts, stale reviews, and unavailable harnesses fail loudly
  at every wire boundary. verify: canary `[INV-032:modes-canonical]` and
  `[INV-021:fail-loud-flags]`; control-api DTO tests.
- **INV-022** A schema field ships only WITH a real producer AND a real
  consumer in the same change (staged-field rule); otherwise it is deleted —
  never left as a dead or fake knob. Comments are not consumers. verify:
  `pnpm staged:check` (v2) in CI; knip.
- **INV-023** Config knobs, UI toggles, and DTO fields that do nothing are
  bugs of the same class as staged fields: a control the user can set must
  change behavior or not exist. verify: audit sweeps; review question
  "what behavior does this knob change, and where is its consumer?".

## 4. Modes Are Canonical And Breaking

- **INV-030** The canonical modes are exactly `ask`, `plan`, `agent` — three
  conversation intents. There is NO `orchestrate` mode: it was deleted once its
  delegation replacement landed (`agent --delegate`, D32) and the retired verb
  hard-errors naming the replacement. Delegation is a STRATEGY FLAG (see
  INV-031), not a mode: `--delegate` injects a scoped Claudexor MCP belt (the
  generalized `HarnessRunSpec.extra_mcp_servers` seam, adapter-translated) into
  the harness sandbox so the harness spawns bounded, isolated sub-runs
  (ask/plan/run/best-of + status/result — NO apply/decision/thread/settings);
  server-side policy at the tool boundary caps nesting depth at 1, sub-run count
  per parent (default 8), and one live daemon-owned paid-budget authority shared
  by the parent and every child. The flag grants permission; the parent may finish without creating
  a child. Only adapters declaring `capability_profile.mcp_injection` (claude,
  codex, cursor) can host the belt, and the engine projects belt readiness instead of a
  surface guessing it. A known failure BEFORE injection may continue as an
  ordinary Agent run only with durable requested/effective/used/reason/remediation
  facts and a visible warning. Once the belt descriptor was injected, an
  explicit startup failure is terminal on adapters with a startup receipt
  (claude, codex); cursor hosting is pre-spawn config injection with NO
  startup receipt yet — a pre-spawn injection failure refuses typed, while
  the live E2E and a mapped vendor startup-status surface are its recorded
  acceptance conditions in `docs/FEATURES.md`. An unrecovered non-ok result from an
  exact injected belt operation is also terminal for the Agent outcome: this is
  the required-capability exception to INV-043. An envelope deliverable stays
  available only as diagnostic evidence and cannot succeed or be auto-adopted.
  If an explicitly in-place lane already wrote the live tree, the failed turn
  instead records those unavoidable bytes as `adopted:true` plus
  `applied_review_blocked`, emits the WorkProduct event before the terminal, and
  preserves a revert anchor; it never misreports the tree as untouched.
  Secret-like output takes no exception here: the live bytes stay where the
  harness wrote them, and the WorkProduct, its exact result (with its patch
  view when one renders) and its revert anchor are recorded as for any other
  turn (INV-146). The capture inspects no
  content: the `pr` publication boundary scans the outgoing commits themselves
  (INV-146). A capture that could not
  observe the live changes at all remains a sanitized `adopted:true`/
  `applied_review_blocked` receipt with no patch and no anchor; nothing is
  rolled back and it never claims false revertability. A later
  success recovers only the same invocation: tool + kind
  + target must match, and matching non-null tool-use ids are additionally
  required when both sides carry them; the tuple remains the compatibility key
  when either id is absent. The Delegate receipt remains `used:true` because it
  records the path, not its success. Neither failure may silently degrade or be
  counted as a native vendor subagent.
  Every child is bound to the original normalized user-project root rather than
  the parent's execution envelope; raw tool arguments cannot redirect it.
  Claudexor children carry server-owned Delegate lineage; model prose never
  establishes provenance. verify: `ModeKind` in schema; docs-truth mode-id
  check; delegation capability/outcome/lineage + failed-start tests; canary
  `[INV-030:orchestrate-retired]`.
- **INV-031** Engine strategies are FLAGS on a mode, never modes of their
  own: best-of-N (`--n`), capped repair (`--attempts`), repair-to-clean
  (`--until-clean`), research sweep (`ask --deep-scan`), create-from-scratch
  (`agent --create`), delegation belt (`agent --delegate`), council planning
  (`plan --council`, with `--n` of at least two, bounded by the operator-configured Council capacity, legal only under council). verify: CLI
  help + docs-truth flag check.
- **INV-032** Old mode ids are not compatibility aliases; they hard-error at
  every wire boundary unless explicitly reintroduced in schema and docs.
  verify: canary `[INV-032:modes-canonical]`; CLI mode validation tests.
- **INV-033** `Agent` is the default composer/`claudexor agent` route on a
  project thread — in Agent the harness itself decides whether to answer or
  edit the tree (Codex/Cursor/Claude Code semantics); a no-project thread
  falls back to read-only `Ask`. The retired verb spellings (`run`, `race`,
  `audit`, `map`, `explore`) hard-error with the new spelling (`agent`,
  `best-of`, `ask --deep-scan`) — no compatibility aliases, same doctrine as
  retired mode ids.
  verify: orchestrator default-mode tests; UI intent menu review; canary
  `[INV-033:verbs-renamed]`.
- **INV-034** A thread is the Claudexor-owned conversation (runs are its
  turns); the vendor CLI session is a re-hostable cache that later turns
  resume natively. Read-only thread turns (ask/plan), and every in-place turn
  of a delegated thread, keep DURABLE per-lane native sessions — a lane is a
  (thread, harness, profile) triple with a persistent scoped home under the
  project runtime namespace — and never dispose them with the run; the next
  turn of the same lane resumes that session, and only thread purge,
  credential-profile deletion, or orphan retention removes a lane home. Thread,
  turn, and session mutations commit to the engine store before ACK and survive
  an engine process crash or kill. Power loss or a kernel panic may discard
  commits after the last completed flusher barrier (INV-143). Create and Exact Retry
  bind `Idempotency-Key` to the
  original request and never duplicate a turn. An already accepted command
  remains the replay authority after later turns; a historical runless turn
  with no accepted command is never admitted after it stops being the thread
  tail. Exact Retry is a fresh linked command with fresh preflight; Run Again is an editable draft with explicit
  differences. verify: SQL thread restart and idempotency tests; run retry
  and draft tests; session-resume orchestrator tests; delegated lane-home tests
  (`packages/orchestrator/src/delegatedHome.test.ts`).
- **INV-035** A v2 project has a stable daemon-owned id bound to one canonical
  local root. The v2 registry starts empty, never imports v1 state implicitly,
  and registration is request-idempotent; relink moves the same project id
  instead of creating a second authority. Registered project commands, threads,
  turns, and sessions live in that stable id's partition generation (`pid`) in
  the shared engine store. State, idempotency and cursors are generation-scoped;
  archive and quarantine retire generations without deleting their rows.
  No-project state remains global; physical database corruption requires
  whole-store recovery. Every public CLI mode and REPL turn enters
  through the managed daemon; daemon startup failure never creates a second
  in-process run/thread authority. verify: SQL project restart, partition
  routing/idempotency/recovery isolation, relink tests, `/v2/projects` API tests,
  and canary `[INV-035:cli-all-modes-daemon-owned]`.

## 5. Evidence Beats Summaries

- **INV-040** Every hard claim needs evidence: a file, diff, command, log
  line, event, doctor report, run artifact, or source reference. Model
  prose is context, not proof. verify: review protocol; reviewer evidence
  preflight in reviewEngine.
- **INV-041** Git diffs come from git in the isolated worktree or live in-place
  target, never from model edit narration. Directory work products record observed
  file bytes in a digest-bound manifest; a text diff is only a preview. Copied
  file results retain the selected baseline and complete output bytes for exact
  delivery, while direct effects disclose any unknown preimages. Captured results must round-trip:
  the work product of a Git capture is its base and candidate trees as Git
  objects, which must reproduce the candidate exactly on the base it was
  captured against; a patch is only a view of that pair, rendered only when an
  estimate computed from its blob sizes and the render itself both fit 256 MiB,
  must `git apply` cleanly to that base, and is otherwise a typed absence,
  never an empty patch
  (no silent corruption — CRLF, quoted paths, binary — between capture and
  delivery); saved copies are that exact view (INV-146), and only historical
  runs kept a masked display copy beside a private exact object. verify: workspace diff
  tests incl. the CRLF and binary round-trip cases (byte-faithful raw
  capture; `git diff --binary`).
- **INV-042** Reviews are trusted only when reviewer output is parseable,
  route proof is observed (stream- or transcript-observed model, never an
  argv echo), reviewer telemetry is persisted, and the reviewer read the
  candidate evidence files rather than a giant prompt-only diff. A reviewer
  workspace is an explicit candidate projection, never a recursive copy of
  the live checkout: Git-visible files plus exact diff-touched paths (for a Git
  result with no rendered patch, only its exact changed paths), subject to
  root and symlink containment, are the candidate plane; the sealed evidence
  packet (exact bytes, INV-146) is a separate explicit plane. Gitignored
  local state that is absent from the diff never crosses the reviewer boundary.
  For an explicit directory result, the complete selected file manifest supplies
  the candidate inventory instead of Git membership. Retained unchanged inputs
  and observed output bytes remain available, with baseline/output evidence in
  the explicit packet and the same containment boundary. A selected file
  is not excluded merely because its directory name usually denotes generated
  output; unselected source siblings are never implicitly copied.
  verify: reviewEngine route-proof,
  candidate-inventory, and ignored-sibling tests; per-reviewer artifact
  checklist.
- **INV-043** Tool success is evidence, not prose. `tool_result.is_error ===
  true` is a hard warning that blocks a green verified claim unless later
  verified recovery exists, but it does not by itself discard a produced
  deliverable. Recovery must be attributable to the failed operation, not
  merely a later call of the same-named tool — the engine keys recovery by
  tool + kind + target and, when both records carry one, matching tool-use id;
  the tuple remains the compatibility fallback for legacy adapter evidence.
  verify: attemptTelemetry recovery-keying tests.
- **INV-044** The engine separates terminal state from tool hygiene: a
  completed answer/report/patch may succeed with warnings. Optional web that
  is unused, denied, unavailable, or errors remains evidence/warning telemetry
  and never decides terminal success; terminal harness errors, failed
  apply/verify steps, explicitly persisted required-web contracts, and required
  gates still block. verify: outcome-dimension telemetry tests.
- **INV-045** Web answers are web-backed only when `WebSearch`/`WebFetch` or
  equivalent evidence was observed; a memory answer after a failed web tool
  is partial/unverified. verify: web-evidence telemetry tests.
- **INV-046** Transient infrastructure failures are typed adapter evidence,
  never guessed from model prose. The orchestrator may spend a bounded retry
  budget only for typed transient failures with no produced deliverable: a
  RETRY replays the original prompt on a fresh session, so it is admitted
  only before any work. In Agent and Ask, after progress (an accepted answer,
  agent activity, a file change or a diff in ANY try of the attempt) the attempt
  never replays — it CONTINUES the same work through a disclosed carrier (the
  native session on the same or the next account, or a fresh session
  re-grounded by the evidence index), bounded per account by the same retry
  budget and across accounts by the pool; the terminal of unfinished work
  carries its continuation facts (`resumable`). The separate Plan pipeline
  keeps today's behavior and does not yet emit these in-run continuation facts.
  verify: transient-retry
  orchestrator tests;
  `packages/orchestrator/src/inrun-continuity.integration.test.ts`.
- **INV-047** A repeated identical diff against a still-failing required
  gate is reported honestly as `stuck_no_progress`, never success. Only
  accepted results count toward that repetition: a round whose patch was
  refused with a typed model-correctable code applied nothing, so it neither
  repeats nor resets the accepted results' history, and its own failure is
  that refusal. The next ordinary revise round may correct it within the run's
  existing limits; no retry allowance is added. A state-integrity refusal
  (isolation, evidence, digest, base) still ends convergence. verify:
  until-clean stuck test; the INV-047 cases in
  `packages/cli/src/raw-api-rounds.integration.test.ts`.
- **INV-048** Interactive FLOW-CONTROL tools are not work tools: a declined
  or timed-out `AskUserQuestion`/`ExitPlanMode` is a benign timeline event,
  never a blocking tool error; an ANSWERED interaction flows through the
  typed interaction contract. Real work-tool errors remain visible warning
  evidence. verify: claude interactive tests; interaction-timeout tests.
- **INV-049** No regex governance: risk, permissions, web-required
  detection, tool success, winners, and tests-passed are determined by typed
  contracts, settings, events, gates, or reviewer evidence — never ad hoc
  string matching over model text. verify: review question + grep on
  governance paths.
- **INV-050** Protected gate/test paths are contract evidence: when a
  deterministic gate is configured, edits to the protected test/gate surface
  produce deterministic policy findings before any model can claim the run
  is clean. Explicit test-authoring work can approve the relevant protected
  globs through a typed run field (`--allow-protected-path`), which narrows
  only the gate/test-path policy and never bypasses built-in
  critical/security human gates. Path parsing for these gates must handle
  every path git can emit (quoted, non-ASCII) — the shared quote-aware
  diff parser is the one owner for a rendered patch; an unrendered result
  takes paths from NUL-delimited `diff-tree --raw -z` records. verify: policy
  tests; core diff parser
  tests.
- **INV-051** Run artifacts live in two honest planes that are never
  conflated: the run tree under the external per-project runtime namespace
  (`~/.claudexor/v3/projects/<project-sha256>/runs/<id>/`; a one-shot run of an
  explicitly ephemeral root lives in the one-shot namespace
  `~/.claudexor/v3/one-shot/runs/<id>/`, CONCEPT-CHANGE(INV-051), #503) is Claudexor's
  internal orchestration evidence, while the project's produced outputs (the
  repo `artifacts/` dir served via `/runs/:id/produced`) are user
  deliverables. Surfaces label which plane they show. verify: control-api
  produced/artifacts endpoint tests; thread-workspace Artifacts review.

## 6. Engine Credentials Stay Private, Work Stays Exact

- **INV-060** Native harness auth is ready only after the exact source-targeted
  doctor probe and, for setup success, an isolated same-harness capability smoke
  over the normal adapter stream. Process exit, another provider, an API key,
  tools, external context, or workspace mutation cannot satisfy the proof. The
  receipt proves credential transport, not plan tier, entitlement, quota, or
  zero cost. verify: auth-capability verifier; setup restart/route/challenge
  tests; doctor route checks.
- **INV-061** Explicit `subscription` never falls back to an API key. `auto`
  is subscription-first for Codex, Claude, and Cursor: the enabled account
  rows' native sessions (the INV-135 pool) are preferred, and a paid route is
  eligible only under the typed paid-fallback policy. A registered pool that
  is exhausted (or wholly disabled) is NOT a silent paid-fallback trigger:
  absent the explicitly authorized native-credit admission in INV-135, the
  run terminalizes typed (`credential_pool_exhausted` + earliest known reset).
  The paid API-key route serves it only under the EXPLICIT `api_key`
  preference, taken explicitly and disclosed, never silently under `auto` (the same
  principle as the kind-aware `limit_action: auto`, which resolves a metered
  subject to `fail`: `auto` never silently spends money).
  Native credits use the same sign-in and model; they do not authorize an API
  key or change the rules for one. Record this admission separately from the
  credential route and any observed debit.
  Requested/effective credential route and
  source plus the selection reason are preserved as evidence. Codex subscription
  auth uses a Claudexor-owned `CODEX_HOME` with file-only credential storage,
  never the operator's ordinary `~/.codex` or OS Keychain. Native/subscription is
  also the PRESENTED default on every surface: onboarding, the Harness Doctor,
  the composer's route disclosure, routing defaults, and docs lead with and prefer
  the native route, and API keys appear as an explicitly-labeled fallback — never
  the default path a user lands on (most users authenticate by subscription, not
  by key). This surface ordering does not fork routing: the typed paid-fallback
  under `auto` above stays the single routing rule, so a native-unavailable `auto`
  run may still use a verified API route. verify: adapter auth
  isolation tests; setup capability receipts; routing paid-fallback tests;
  onboarding native-first + composer route-disclosure review question.
  Raw model calls and Agent runs use the same managed profile. The official
  CLI owns authorization refresh and persistence; the model adapter reads only
  current transient access material from that profile. No ambient host login,
  copied auth store or independent refresh mechanism is introduced. Model
  account Auto keeps a suitable preferred profile then uses the existing pool;
  pin never rotates or falls back to an API credential.
- **INV-062** RETIRED (superseded by INV-146, owner decision 29 Oct 2026, issue
  #555). It hard-blocked secret-like text at every ingress, masked it in task
  contracts, events, summaries, thread history, saved patches, reviewer packets
  and served artifacts, and withheld matching media. That blocked and corrupted
  ordinary work on authentication code and test fixtures while protecting no
  credential the engine owns. Historical runs written under it keep their
  masked copies and private exact patch objects; they are read, never restored.
  verify: retired; see INV-146.
- **INV-146** Authorized working content is exact. Prompts, instructions,
  output schemas, test and gate commands, live and deferred messages,
  interaction questions and answers, attachments, project files, context,
  answers, events, thread history, task contracts, command journal records,
  patches, reviewer evidence and served artifacts carry the bytes the user and
  the harness produced. No surface refuses, masks, omits or withholds them for
  looking like a credential, by content pattern or by file name. Review reads
  the same exact result that apply consumes: its rendered patch view, or the
  exact changed files of a result with no rendered patch view (a file it cannot
  read is named, and the review cannot pass clean); there is no second masked copy.
  For a Git-object result, both views come from its saved objects alone: no
  configured filter driver runs, so a Git LFS pointer or an encrypted blob is
  reviewed as stored, which shows nothing of the content it stands for.
  Tool results keep unmasked summaries of a tool's output within each
  adapter's existing bound and whitespace normalization; answers, patches and
  artifact bytes stay byte-exact.
  Claudexor never places engine-owned credentials (daemon tokens, provider
  keys, OAuth stores, account homes) into working content: they stay in their
  physical stores (INV-060, INV-061, INV-063), outside every authorized root,
  behind real authentication, explicit grants, read-only/trust policy, root
  and symlink containment and digest integrity. A harness process can read the
  credential the engine hands it, and whatever the harness prints is ordinary
  output, kept exactly in local records as in the vendor's own transcript; the
  ACP adapter removes the managed token it injected, by value. Masking never
  replaces the only copy of working content (model-authored or user-provided
  material: answers, a failed completion's partial output, tool-call targets
  and tool output, required inputs, disclosed gate argv) in an answer, event or
  record. Engine and vendor diagnostics (errors, stderr tails, probe and
  vendor-failure text, native warnings, retry notices) are not working content
  and may be retained only in masked form.
  Reading an
  arbitrary host path for import remains guarded by its path classes, and
  review risk may still rise for credential-named paths; neither refuses
  project material. Model-purpose request/response resources (INV-064) still
  cannot be used as ordinary Agent attachments; engine OAuth and control
  credentials are never injected into them, and the journal retains only
  compact identities, digests, state, usage and cost evidence, never the
  conversation. The one content boundary is publication: before the first
  external send, `pr` delivery scans what would leave the machine (every
  commit a push URL lacks, what each merge itself changed, their messages, the
  branch name and the PR title and body) with the pinned Betterleaks scanner
  and refuses typed on a finding (`publication_scan_findings`), an unavailable
  scanner (`publication_scan_unavailable`) or a failed scan
  (`publication_scan_failed`); the scanner skips some binary, archive and
  lockfile content, so a clean scan is not proof of absence. A Git result's
  `pr` passes the same scan on the commit of the tree it delivers; `pr` of a
  result with no rendered patch view is refused typed (`pr_unrendered_result`)
  before any scan, and scanning such a result for `pr` is a follow-up. Local
  apply, branch and commit stay available. Apply binds a Git result to its
  digest v1: its trees are read from the target repository or the private
  project object store; trees missing from both refuse apply and revert typed
  (`result_objects_missing`), and another store fault refuses with its own
  typed code: `space_insufficient` for a full disk, `git_stalled` for a Git
  child stopped after making no progress, `git_signal` for one a signal
  terminated, and `git_failed` for any other. A capture that cannot observe or keep the
  changes is the only capture-time refusal, under its own name
  (`capture_refused`). A run the old
  rule saved with `persisted_patch: redacted` still binds apply to its exact
  patch object or refuses typed (`patch_exact_bytes_unavailable`). verify:
  canary `[INV-146:exact-working-content]`; ingress, contract and thread
  tests; `packages/orchestrator/src/secretDiff.test.ts`;
  `packages/orchestrator/src/runSupport.test.ts`; reviewer-workspace and
  evidence tests; the delivery `pr` publication-scanner tests
  (`packages/delivery/src/publication-scan.test.ts`) and the Git-result `pr`
  and `pr_unrendered_result` tests (`packages/delivery/src/object-delivery.test.ts`);
  `packages/control-api/src/run-delivery-refusal-code.test.ts`;
  `packages/orchestrator/src/unrendered-result.integration.test.ts`;
  `packages/orchestrator/src/capture-overflow.test.ts`; the Control API
  historical exact-object Apply and `patch_exact_bytes_unavailable` tests.
- **INV-063** Scoped harness homes/config dirs stay outside every mutation
  worktree, in the external engine runtime namespace (the project's, or the
  one-shot namespace of a one-shot run on an explicitly ephemeral root,
  CONCEPT-CHANGE(INV-063)), so `git add -A`
  can never capture auth files, plugin downloads, sqlite logs, or transcripts
  into a patch. verify: workspace env tests; T3 audit sweep.
- **INV-064** User attachments (images, files) are persisted only in a
  daemon-owned store outside any worktree; source paths/base64 are never runtime
  authority. Upload streams to a write-through temporary file. Finalize commits
  its pending binding (digest, key, request digest and result) before consuming
  that file, publishes digest-bound immutable bytes by hard link, and removes
  the part only after the flusher confirms publication. Run/turn requests accept
  only the returned resource IDs. Finalized bytes reach every lane exactly; a
  file's name or content is never a reason to refuse it (INV-146), while
  digest and size integrity still are. verify: resource-store and control-api
  upload tests.
  CONCEPT-CHANGE(INV-064), #249: a NEW ordinary keyed import may opt in to a
  managed lifetime. Its caller may then release the ID: every new reference (a
  run, continuation, Exact Retry, thread turn or Turn Retry, or next message;
  only an accepted turn's own first dispatch inherits its hold) is refused typed
  (`resource_released`) inside the transaction that would accept it, while the
  commands, turns and next messages accepted before keep exactly those bytes
  until their existing owners retire them, and other resources sharing the
  digest keep theirs. Default and legacy resources keep indefinite reuse. No TTL
  or age rule applies. Rationale: a host that knows all of its consumers are
  finished had no way to let accepted work end the bytes' life. verify:
  `packages/daemon/src/store/managed-resource-lifetime.test.ts`.
  Model resources use the same upload/blob owner with atomic, replayable
  finalization. Request bytes are released when the operation terminates;
  response bytes after explicit digest-bound acknowledgement, or 30 days from
  readiness if unacknowledged. Existing maintenance reclaims crash residue;
  the caller retains conversation history.
  CONCEPT-CHANGE(INV-064), #637: once a model operation is terminal and its
  response custody and both resources have settled (acknowledged, expired, or
  absent — never while `ready`, which keeps its 30-day pickup window), its
  compact command receipt, command idempotency binding, stream event copies,
  and settled model-purpose upload, resource, and upload-idempotency rows
  retire 24 hours after the later of termination and acknowledgement/expiry;
  until then a same-key create cannot turn into another generation. Internal
  daemon-produced model result uploads bind no caller idempotency rows, and
  ordinary attachments and account resets keep their existing rules. A missing
  receipt proves neither non-dispatch nor cost. Rationale: retaining 30 days of
  settled model-call transport exhaust grew SQLite tables without bound under
  high-frequency host loops, while callers acknowledge custody within a live
  exchange and unacknowledged ready results still hold 30 days. verify:
  `packages/daemon/src/model-operations.test.ts`,
  `packages/daemon/src/store/model-receipt-retention.test.ts`,
  `packages/daemon/src/store/upload-binding-retention.test.ts`.
- **INV-065** Every selected lane must declare finite MIME, byte/count and
  transport support for every mandatory attachment. Mixed pools fail before
  enqueue when any selected lane cannot receive the same bytes; adapters verify
  the finalized digest before the vendor payload. verify: attachment routing,
  adapter payload and digest-mismatch tests.
- **INV-066** The agent-driven browser is a second live-egress channel and
  is treated like one: it is injected only when the run opted in, the
  harness declares `browser_tool`, web policy is not `off`, and the access
  profile allows it. Preflight records requested/effective truth per selected
  lane: incapable mixed-pool lanes still run with `effective: false` and a typed
  reason, while a pool with no effective browser lane is refused before any
  harness starts. The injection is disclosed, and navigation evidence
  lands in the run artifact tree. The Browser MCP is an exact lockfile-pinned
  local runtime, ships with the app, never downloads through `npx`, and runs
  without provider credentials. Harnesses without a wired injector honestly
  declare `browser_tool: false`. verify: browser-gate adapter tests; packaged
  offline help smoke; mixed/zero-capable preflight tests; adapter manifest review.

- **INV-067** Credential transports are ENV-PORTABLE or honestly refused:
  every claimed auth route must actually authenticate in the exact scoped
  environment (cwd + env, including a scoped/throwaway HOME) its run will
  spawn with — host-environment readiness never stands in for it. Credential
  transport, identity scope, relocation, profile cardinality, and cleanup are
  effective host-platform facts, not properties inferred from a profile HOME.
  Where a
  vendor's primary credential store is outside a generic scoped HOME, the
  adapter may expose only a declared MINIMAL vendor-specific bridge (Claude
  on macOS: a disposable Claude-only child HOME whose sole host bridge is
  `Library/Keychains`; a Claudexor-owned `CLAUDE_CONFIG_DIR` selects the exact
  default or profile-specific Keychain item). Ordinary `~/.claude` is never
  read, written, or used for Claudexor native setup/runs. Other harnesses never
  receive that bridge, and all writable vendor state stays scoped. Codex remains portable through
  its file-only `CODEX_HOME` seed. Cursor accounts are portable through the
  vendor's own FILE credential store inside each row's Claudexor-owned HOME;
  the host OS-Keychain login is retired as a transport (INV-135) — it is
  never probed, bridged, or claimed as a route. Antigravity profile HOME is a
  relocatable credential store only where the vendor actually stores the
  credential there. On Darwin, Claudexor may create the empty profile-local
  `Library/Keychains/login.keychain-db` container before agy starts. The
  vendor writes and reads its own fixed item, the host Keychain is never
  bridged. An unsafe profile path refuses the child before SecurityAgent; an
  operational setup miss leaves the vendor's file fallback available. The
  empty DB is bootstrapped under a neutral filename before adoption as
  `login.keychain-db`, avoiding the user search-list side effect of a direct
  login-keychain create. On
  Windows its login credential is an OS-user-scoped
  vendor Keychain item: HOME still scopes mutable vendor state, but it does
  not create independent Google identities, so the effective policy permits
  only one enabled binding and deletion leaves the vendor credential unchanged
  with an explicit disposition. The doctor names the real cause and the
  Claudexor-owned in-app Native setup remedy (never a bare vendor login command
  that targets the ordinary store, never a bare "not authenticated"), and reviews of auth/
  readiness changes check every lane class — read-only scoped HOME, isolated
  envelopes, in-place — not just the host env. Reading, copying, exporting,
  snapshot-swapping, or persisting vendor credentials ("keychain surgery")
  stays forbidden; a filesystem bridge lets the vendor access its own
  OS-protected item, never Claudexor. verify: routeContext same-env probe
  tests; Claude-only native-home bridge tests + generic-home no-bridge test;
  W3.3 route-admission tests; CHECKLISTS review row.

  NOTE (external session-invalidation risk, INV-067 corollary): a browser-based
  OAuth login completed in a browser already signed into the same vendor can
  revoke that vendor's sibling sessions server-side within seconds — the
  2026-07-21 incident was an in-browser OpenAI account switch that 401'd the
  ChatGPT desktop app. The OpenAI backend also invalidates sessions with no
  local trigger. This is vendor backend behavior, outside Claudexor's control.
  Claudexor's only levers are its device-auth default for codex login, the
  isolation instruction (complete the link in a private window / a profile
  signed into no other vendor account), and honest disclosure of the risk. The
  product must NEVER claim to prevent it — mitigation and disclosure only.

## 7. Project Context Is Explicit

- **INV-070** Claudexor distinguishes the Claudexor product repo, the
  user-selected target project, temporary workspaces, and harness native
  homes. The app shows which project a run will use. verify: ProjectChip UI
  review; RunScope validation tests.
- **INV-071** `Ask` may answer general questions without a project, using a
  non-sensitive synthetic cwd and storing artifacts in the user-level
  Claudexor store. Project-aware modes require an explicit project and
  never silently fall back to a process cwd in the app; in the CLI the
  invoking directory stays the project scope by default, and only a new `Ask`
  with an explicit `--no-project` runs without a project. verify: canary
  `[INV-071:project-context-explicit]`, `[INV-071:cli-no-project-media]`;
  app no-project tests.
- **INV-072** Ordinary project runs (and Best-of candidates) execute in
  isolated envelopes under the external per-project runtime namespace
  (`~/.claudexor/v3/projects/<project-sha256>/workspaces/.../tree`), with the
  harness cwd at the envelope worktree. That is the project's own namespace even
  when another tree executes (an isolated thread worktree, a delegated
  workspace); a one-shot run of an explicitly ephemeral root keeps its envelopes
  in the one-shot namespace beside, never inside, its run trees. Each envelope records
  its execution root, and recovery, adoption and release act on its recorded
  location; an envelope adopted by a successor keeps its path
  (CONCEPT-CHANGE(INV-072), #503). Explicit directory execution uses either
  the selected live folder or an isolated copy of the caller-selected footprint,
  without initializing Git. Stable project identity and execution address remain
  separate facts. The repository's `.claudexor/`
  remains user-owned versioned config. verify: workspace manager tests.
- **INV-073** Chat thread WRITE turns run IN-PLACE in the thread's
  explicit execution tree — the live project for an `in_place` thread, the
  thread's persistent worktree for an `isolated` thread, or the caller-owned
  workspace a `delegated` thread binds once at creation — and the surface
  must disclose which applies. A read-only turn reuses an existing isolated
  worktree, but before the first write turn it reads the stable project
  directly and does not materialize Git state. Every turn and mode of a
  delegated thread reads and writes project work only in its bound workspace:
  Claudexor never provisions, promotes, resets, applies, deletes, or falls back
  from it, and an unavailable workspace is a typed refusal. A write turn's
  explicit caller-owned auxiliary service directories are side effects outside
  the product, never captured or applied. verify: thread schema defaults;
  in-place, lazy isolated-workspace, and delegated-workspace tests
  (`packages/cli/src/thread-delegated-workspace.test.ts`,
  `packages/control-api/src/thread-delegated.test.ts`); canary
  `[INV-073:delegated-thread-two-rounds]`.
- **INV-074** Capture follows the physical execution root, not a path's
  spelling: project work product is what the envelope worktree, live in-place
  tree, or selected directory footprint holds, plus declared run artifacts
  and the text answer. A root may itself live under `/tmp`. A write outside
  the root, such as an absolute `/tmp/...` host path, does not enter the
  project patch or directory capture automatically and is not by itself
  proof of delivered project work; capture neither refuses nor redirects it,
  and the access profile decides whether the harness may write there.
  verify: `packages/workspace/src/capture-boundary.test.ts`.
- **INV-075** Git-backed mutating run shapes need a Git boundary. A non-git
  project folder is initialized automatically (`git init` + a deterministic
  baseline commit) when the first mutating isolated turn or another Git-backed
  write envelope needs it. Selecting an isolated workspace does not itself
  authorize mutation: read-only Ask, Plan, and Agent turns reuse an existing
  worktree or read the stable project without creating one. Initialization is
  announced via a typed
  `project.git.initialized` event — never silent. Exception: a root equal to
  the user home directory or a filesystem root — or one that cannot be
  classified (no safe home resolves, or the root itself does not physically
  resolve) — is refused with a typed error naming the remediation BEFORE any
  mutation, instead of being initialized; a home that is already a healthy
  repository is respected untouched.
  Explicit directory workspaces, live or copied, need no Git boundary and never
  initialize the original folder or change the requested run strategy. Supported
  in-place paths that do not cross a Git boundary remain available without
  initialization. Claudexor never creates or edits the project's
  `.gitignore`; repo `.claudexor/` is user-owned state and runtime stays
  external. verify: git-init, boundary-root refusal, lazy isolated-thread,
  run-applicability, and gitignore non-interference workspace tests.

## 8. Plan-Driven Work Is First-Class

- **INV-080** When a task is ambiguous, Claudexor moves toward a READY plan:
  the plan lifecycle surfaces typed open questions, answers are ordinary
  turns in the same conversation, and readiness is derived by ONE
  server-side owner — surfaces consume the projection, never re-parse plan
  text. The interview is plan-owned, not a separate top-level identity.
  verify: plan question parser tests; planReadiness projection tests;
  CHECKLISTS plan-loop QA row.
- **INV-081** An implemented plan is a content-hashed contract: Implement
  FREEZES the plan (sha256 recorded on the turn), delivery to the executor
  is a server-owned file reference materialized outside every worktree, the
  engine verifies the hash before any harness spawns, and a tampered or
  unreadable plan fails loudly. Retry replays the reference verbatim — a
  retried implement can never silently run without its plan, and a client
  can never mint the reference (POST /runs rejects planRef). verify:
  `[INV-081:plan-brief-materialized]`, `[INV-081:plan-hash-mismatch]`,
  `[INV-081:plan-missing]`, `[INV-081:planref-boundary]`; thread-turn
  plan_hash/409 tests.
- **INV-082** Plans and repo config cannot carry protected-path approvals;
  operator approval is always supplied on the current run. verify:
  run-level approval schema strictness.

## 9. macOS UX Must Be Native, Honest, And Familiar

- **INV-090** The app is chat-first: ONE screen — thread list, conversation,
  persistent composer — with the current thread's workspace in the trailing
  region, not a separate kitchen-sink of tabs. Users of Claude Code, Cursor,
  and Codex should feel at home: you just type; the first message starts a
  thread; turns run in-place so the next turn sees the work. verify:
  DESIGN_SYSTEM contract; visual QA checklist.
- **INV-091** The trailing region is the CURRENT THREAD's workspace (D42),
  not a per-run inspector: three always-present tabs — Changes, Artifacts,
  Evidence — aggregated across the thread's runs on solid surfaces, plus a
  remote-only Terminal tab on remote threads. Selecting a chat
  receipt FILTERS the workspace to that run (its Outcome facts on top); run
  detail is demoted to this filtered view, never the panel's identity.
  Produced outputs (including any project preview) fold into Artifacts —
  there is no competing Canvas plane and no two-plane Workbench. Live run
  progress is a PERSISTENT inline receipt in the conversation (auto-expanded
  while active, then the collapsed log), never a disappearing pane. This is
  the sanctioned extension of the one-screen doctrine — no third top-level
  screen. verify: DESIGN_SYSTEM workspace contract; RootView /
  ThreadWorkspacePanel review.
- **INV-092** The composer is always live — an empty chat is never a silent
  no-op. While a turn runs, Send swaps to a server-owned Stop. verify:
  composer state tests (ComposerTurnState).
- **INV-093** Every turn shows its HONEST outcome: a plan says "no files
  changed" and offers to implement; a patch shows its diffstat, and a Git
  result with no rendered patch shows no diffstat but its typed absence:
  with the bounded list of its largest changed files in `claudexor inspect`
  and `summary.md`, with the number of its changed files in the macOS
  Changes view and the MCP result (the macOS candidate card hides the line
  counts); a race shows
  the adopted winner; a terminal failure with no output renders an inline
  failure card with the engine's reason. A turn whose run was refused BEFORE
  it started (trust gate, preflight) persists the refusal on the turn
  (`ThreadTurn.enqueue_error`) and renders it inline with a retry remedy —
  never an eternally-empty bubble whose reason lived only in one HTTP
  response. Working progress (reasoning + tool calls) streams into the turn
  as it happens. verify: canary `[INV-093:plan-honest-no-op]`; ThreadStore
  setTurnEnqueueError tests; turn-card UI review.
- **INV-094** The window is matte glass (behind-window material; Reduce
  Transparency falls back to solid). There is NO always-animating backdrop
  and NO perpetual pulsing: idle means zero animation. Liquid Glass belongs
  to navigation/chrome/the composer; content cards use one frosted material
  with a single soft shadow; code, diffs, transcripts, and dense text keep
  solid high-contrast surfaces. verify: DESIGN_SYSTEM tokens; visual QA.
- **INV-095** Money is typed, never a slider. Decorative UI that obscures
  state, glass-behind-code, and janky transitions are bugs. Both light and
  dark must be WCAG-legible; hover help is required on compact/non-obvious
  controls. verify: visual QA checklist.

## 10. Settings Are Preferences, Not Brochures

- **INV-100** macOS Settings owns app preferences and engine defaults
  exposed by the control API: appearance, routing, primary harness,
  harness-scoped model defaults, env inheritance, budget caps, auth status,
  and secret refs. Settings also hosts live Budget and the Harness Doctor
  (tabs). verify: settings DTO tests; Settings UI review.
- **INV-101** Project selection is NOT a Settings preference — it lives only
  in the chat composer's ProjectChip (MRU recents + Browse…). verify: grep
  for project pickers outside the composer; UI review.
- **INV-102** Review verdicts and run diagnostics live ON the turn and in
  the run inspector; there is no separate Review Queue screen. verify:
  docs-truth deleted-screen guard.
- **INV-103** Model choice is harness-scoped end-to-end: the engine keeps a
  per-harness model map (per-harness defaults + per-turn map recorded on the
  TaskContract as `routing_models`); no global cross-harness model value
  exists, and a scalar model convenience input expands only to the resolved
  primary — never to the pool (ambiguous scalars are rejected). verify:
  schema (no `routing.default_model`); canaries
  `[INV-103:scalar-model-primary-only]` and `[INV-103:no-global-model]`;
  routing tests. Locked operator decision.
- **INV-104** A model list is evidence of PRESENCE at one runtime identity,
  account and time. Whether an absence from it is evidence too is the
  HARNESS's own declaration (`model_inventory_absence`), honoured wherever its
  lists are read — the live inventory and the manifest known-good list alike,
  at settings-write, run preflight (typed failure WITH artifacts before any
  CLI spawns), doctor readiness and the explicit reviewer-resolution path,
  while `claudexor models` shows each list's source and hint marks and
  automatic reviewer selection keeps the zero-cost skip stated below.
  `authoritative` (the declaration a silent manifest gets) keeps the
  strict rule: a model outside the list is refused with the harness, the model
  and the truth source named, never forwarded to the vendor CLI to die as an
  opaque native error, and a harness with no list refuses every explicit model.
  `advisory` (claude: the picker is an alias menu of one binary version plus the
  account's bootstrap rows; codex: a `model/list` reply carries no provenance
  and the CLI serves a bundled default list when its remote fetch times out;
  cursor: `--list-models` is a fail-soft menu blind to routing variants;
  agy: the account menu can omit newer models) means
  presence still admits while absence decides nothing: on a model-id effort
  carrier (Cursor, Antigravity), an effort preference selects the listed level
  variant of the requested id's family from the running account's list (owner
  decision 2026-10-05 «2. B»), and a `family/<key>` selector is no vendor id:
  it takes the run's effort and resolves to a member that account lists, or is
  refused with the reason before the task is sent (an inventory read may
  already have run), never forwarded or sent bare (owner decision 2026-12-03
  «2»); otherwise the EXPLICIT model is forwarded
  byte-identical. The vendor accepts or refuses it, and the consumer
  that admitted it says so once — the settings read-back carries `notes`, the
  readiness row carries the note in its detail, the per-spawn gate discloses a
  status event. Hint ids count as present. No list is ever substituted for
  another to admit a model; model truth is surfaced to UIs (`source: api |
  manifest`); known-model hints carry a `verifiedAgainst` freshness note
  checked by the model-hints-freshness gate; automatic reviewer selection still
  skips an unlisted family at zero cost. Raw model sources declare their own
  absence policy: Codex HTTP operations forward an explicit unlisted model
  after a valid account catalog read at a named client version. Missing metadata
  remains unknown; ordinary explicit effort is sent unchanged with unverified
  capability disclosure, while known wire limits, authentication and model-scoped
  quota still bind. A failed catalog read is never a successful empty catalog.
  Negotiated requested-model admission tells callers they may attempt the model,
  not that it was listed or generation-proven; wait/readiness readers use the same
  declaration. Raw-api and opencode stay authoritative by declaration, not by
  proof of completeness. A failed live read is no list: it neither admits a model
  nor proves it absent. On an authoritative harness, when the catalog is
  temporarily unavailable or unusable (no answer, a timeout, another HTTP status,
  a malformed or partial answer), an EXPLICIT model is forwarded byte-identical on
  the same key with a visible note that it could not be verified, and the provider
  accepts or refuses it; a missing or rejected credential (HTTP 401/403), a
  harness-declared refused variant (OpenRouter `:online`), known limits and a
  prohibited route still refuse, and a successfully read absence stays a refusal.
  A failed read never erases a successful read of the same credential identity
  earlier in the same run: that read's presence, absences and window still
  answer, disclosed as such. No other account, key or model is substituted, and
  a forwarded attempt is not promised to be free (owner decision 2026-10-29
  «А»).
  Residuals, disclosed: the explicit reviewer panel discloses an unverified
  model on its review-preflight event rather than the per-spawn run event (its
  spawn does not pass the per-spawn gate); on the CLI
  run path a vendor model refusal arrives as an untyped error carrying the
  vendor's text; a mistyped explicit model on an advisory harness costs one
  spawn, and bounded account failover may spend one start per account before a
  typed account-independent stop exists. verify: canaries
  `[INV-104:model-truth-refusal]`, `[INV-104:models-manifest-fallback]`,
  `[INV-104:settings-write-strict]`, `[INV-104:settings-write-advisory]`,
  `[INV-104:models-catalog-unavailable]`, `[INV-104:models-catalog-key-rejected]`;
  settings-service tests; modelGovernance preflight and per-spawn tests;
  `packages/orchestrator/src/catalog-key-identity.test.ts`;
  `packages/cli/src/raw-api-context.integration.test.ts`;
  `packages/core/src/model.test.ts`; `packages/cli/src/model-truth.test.ts`;
  `packages/orchestrator/src/reviewerPanel.test.ts`;
  `packages/harness-codex/src/astra.test.ts`. Operator decisions 2026-09-21
  (strict wherever a truth source can prove absence) and 2026-09-24 (absence is
  the harness's declaration; claude, codex and cursor declare advisory), extended
  to account-scoped Antigravity discovery by owner decision 2026-10-04. Known
  model-family quota scopes still apply to newly named models; an unknown
  family stays disclosed as unknown and never borrows another family's limit.
- **INV-105** Per-harness knobs a manifest does not support are disclosed as
  `ignored_settings` on `harness.started` — never silently dropped. This
  covers max_turns, tool lists, and effort (an empty declared ladder), except
  that on a model-id effort carrier (Cursor, Antigravity) an effort preference
  selects the listed level variant of the requested id's family from the running
  account's list (owner decision 2026-10-05 «2. B»), and a `family/<key>`
  selector without an effort, or with a word outside the shared order, is
  refused (INV-104); otherwise the setting is
  recorded as before. An explicit MODEL reaches a route only where its truth
  source could not refuse it (INV-104), and then the run says so: the per-spawn
  gate discloses the
  unverified model, and the effort a model absent from the probed list resolves
  against the sibling ladders is sent verbatim, clamped-and-disclosed, or
  dropped-and-disclosed — never silently changed. verify: knob
  disclosure tests incl. the INV-105 effort-disclosure test;
  `packages/harness-codex/src/astra.test.ts` stale-list effort resolution.

## 11. Delivery Is Server-Owned

- **INV-110** Inspect/apply/check use control-api endpoints and run
  artifacts. The UI must not invent local accept/rebut/apply state.
  Read-only modes do not expose patch apply controls. Every product endpoint
  is under `/v2`; official clients negotiate `POST /v2/handshake` and send the
  negotiated major, while unversioned product aliases are refused. verify:
  control-api handshake/catalog tests; docs-truth catalog parity; UI review.
- **INV-111** Apply is allowed only for successful runs with a successful
  decision record and a digest-bound Git result, patch or copied-files WorkProduct for the original verified repo
  root — with one typed, server-owned exception: an operator decision
  (`POST /v2/runs/:id/decision`, `accept_risk`/`override_needs_human`)
  persists an auditable, result-digest-bound record that unblocks apply for a
  `blocked` run; a mutated result invalidates the override. The human
  decision is never client-faked state. Direct file effects are already in place
  and do not offer a second apply or an unproved full rollback. Explicit discard
  ends pending copy delivery without applying or reverting files; existing
  retention owns the retained result. Partial application preserves custody of
  unselected changes. verify: apply-gate tests; canary
  `[INV-112:apply-needs-verified-review]`.
- **INV-112** Ordinary Agent work defaults to no internal model review,
  independently of how its executor was selected. Explicit review controls
  request review; Best-of and until-clean retain it, while capped repair
  defaults to review unless explicitly disabled. The resolved intent is
  persisted separately from the observed result. Only a recorded opt-out
  permits successful unreviewed work to be applied normally, with honest
  `not_run` review facts and no extra risk-acceptance step for that absence.
  Required checks, independent policy findings, work-completion requirements,
  and fresh result-integrity verification remain enforced. Historical records
  without the intent field retain the previous review-required meaning.
  Requested review must actually pass; it is never fabricated as approved.
  A clean cross-family verified review is sufficient verification even
  without a deterministic test gate. `DecisionRecord.verification_basis`
  records actual evidence, including deterministic checks or none for an
  unreviewed result; an opt-out is not verification evidence. verify:
  arbitration verification_basis tests; `packages/orchestrator/src/review-policy.test.ts`;
  `packages/canary/src/review-policy.story.ts`; historical replay and delivery tests.
- **INV-113** Every path that can mutate the live project tree is
  enumerated in ARCHITECTURE with its fence, and each has one: envelope
  delivery, manual apply, race adoption, and thread apply
  go through the delivery-owned fresh verifier immediately before mutation;
  copied directory files use the same delivery owner with per-file preimages and
  complete content artifacts, while direct directory execution records observed
  effects without pretending they await application;
  (the retired `orchestrate-apply` path is gone — delegation sub-runs carry
  no apply tool, so the parent integrates their results through the ordinary
  apply path, CONCEPT-CHANGE(INV-113));
  race adoption applies only on a verified clean terminal; `revert_run` is
  content/preimage-fenced; thread apply considers every run not yet recorded
  as delivered and is serialized against active turns; the compatibility
  `CLAUDE.md` bridge is now envelope-local only (CONCEPT-CHANGE(INV-113)).
  It is exclusive-create + no-follow so it never overwrites a hand-written file
  or writes through a symlink, and it is excluded from a captured result only
  when Claudexor created it in that disposable envelope this run and its bytes
  still equal what that envelope's writer generation emitted (A-3). A project-root bridge is
  never created implicitly by run preparation; existing user files are never
  deleted or rewritten. File creation, event replay and CLI presentation are
  observations of a write, not proof that a model read the file. An
  unlisted mutation path is a release blocker. verify: mutation-path inventory
  in ARCHITECTURE; delivered-prefix and active-turn thread-apply tests;
  claude-bridge exclusive-create/no-follow/race/idempotency tests +
  envelope-bridge patch-cleanliness test (locked operator decision).
- **INV-114** Apply/adoption captures and rechecks the exact target preimage
  immediately around the mutation (as Git sees it: an edit that keeps a file's
  size and times stays invisible to a `branch`, `commit` or `pr` checkout, the
  limit `git checkout` has); stale or conflicting targets are refused
  without destructive rollback. `adopted:false`/`not_applied` means the tree
  is unchanged (as Git holds it), except after a copied directory result's
  partial delivery, which stays `not_applied` and lists the files it wrote in
  `appliedPaths`. Revert changes only the Claudexor-recorded postimage and
  refuses overlap with later user edits that differ from the reverted
  content; for a Git result, an identical outcome already present in the target
  is not a conflict, except at rename and copy endpoints. A Git result's apply,
  check or revert that must write or remove a path outside the target's
  sparse-checkout patterns refuses typed before writing
  (`delivery_outside_sparse_checkout`), naming those paths; where the target's
  Git cannot check those patterns (before 2.41), every apply, check and revert
  of a Git result in that sparse checkout refuses `git_failed` before writing.
  verify: protected-apply conflict and
  concurrent-edit tests (byte-identical index/worktree preservation).
- **INV-115** Before an envelope-produced result is applied or adopted —
  manual apply, race winner, thread delivery, or convergence result — it is
  re-verified by the delivery owner in a fresh
  envelope (a Git result: composed onto the current target, then written by
  checkout into a fresh private clone at the target snapshot; a legacy patch:
  `git apply` to a clean base; plus configured deterministic gates there)
  immediately before the target preimage check; a copied directory result
  instead verifies its manifest, full content hashes, and reproduction on the
  retained selected baseline through that same verifier owner. The result is recorded
  in the decision/receipt, and a missing, stale, or failed verifier
  infrastructure error blocks fail-closed exactly like a proven failure.
  A result that cannot survive a clean base does not touch the live tree.
  In-place turns are exempt: their diff is produced against the LIVE tree,
  and a bare snapshot worktree (no gitignored deps) would false-block
  green work. Deterministic gates must be hermetic to the checkout for the
  verify re-run to be meaningful.
  verify: FinalVerifier tests + the final_verify apply-gate consumer tests
  (locked operator decision).
- **INV-116** CONCEPT-CHANGE(INV-116): the run's TERMINAL truth is the D8
  independent axes — a lifecycle (`succeeded|failed|cancelled|interrupted`)
  that says how far the PROCESS got, plus the orthogonal outcome FACTS
  (`checks`, `review`, `noChanges`, `reason`) that say what the work amounted
  to — and this is separate from output readiness
  (`pending|finalizing|ready|diagnostic`). A needs-decision terminal (review
  blocked or checks failed) is a SUCCEEDED lifecycle awaiting a human, not a
  distinct state. A further orthogonal axis is the D-16 `work_state` — the
  model-attested WorkReport outcome (completed / needs_input / incomplete /
  unverified) — which can VETO applyability and the clean exit without flipping
  the lifecycle: a needs_input/incomplete run stays a succeeded lifecycle but is
  non-applyable, labels "Needs input"/"Incomplete", and exits non-zero through
  the outcome-aware exit projection beside `processExitCode`. A blocked
  read-only run that delivered nothing is a failure, never a succeeded "needs
  review" (QA-036). A hard wall-clock deadline keeps lifecycle `cancelled`
  because the process was stopped, but its typed `wall_clock_exceeded` reason
  presents as "Time limit reached" and as an ACP refusal; an explicit Stop
  remains `user_cancelled` and presents as cancelled. Surfaces never collapse
  those two reasons or rewrite the lifecycle to express presentation. Every
  announced run reaches a terminal event on every path — crash, cancel,
  pre-loop failure — so no observer waits forever. CLI and UI show the axes
  through the one projection owner (labels, exit code, needs decision). verify:
  canaries `[INV-116:output-ready-before-terminal]`,
  `[INV-116:cancel-fast]`, `[INV-116:stream-watchdog]`,
  `[INV-116:blockers-visible]`, `[INV-116:work-complete]`,
  `[INV-116:work-state-veto]`, `[INV-116:work-report-contract]`,
  `[INV-116:context-interrupted]`, `[INV-116:continuation]`; the
  whole-strategy terminal net and interrupt-stamping tests.
- **INV-144** A finished run ends every OS process it left. Every harness
  child the engine spawns for a run inherits the run's scope marker
  (`CLAUDEXOR_RUN_SCOPE_<id>=1`, minted and durably recorded before the first
  launch; the diff-review CLI has no run and is the one disclosed exception),
  the root's own process group and leader identity are recorded synchronously
  the moment it is registered (a shell that exits within milliseconds still
  leaves its group on record; a binary that left that group before any
  capture is the disclosed residual), and
  while the run is live the daemon records the run's descendants (pid,
  process group, birth) from kernel state. On every terminal — success,
  failure, cancel and timeout alike — the scope's members (marker members,
  members of recorded groups under the pgid-reuse rule, recorded
  descendants) are ended by measured identity, never by command line and
  never by a bare group id, and the run's terminal event is published only
  after that settlement and one attempt to write its record (the final
  process_scope.yaml artifact, projected into the run detail). A failed write
  is not retried and never changes the verdict; the detail still sends
  processScope as explicit null, meaning unknown, never clean. The next daemon start does the
  same for a crashed generation. What could not be ended or read is recorded
  instead of declared clean: a recorded group skipped because another birth now
  holds its id is proved gone, and any other skip leaves its possibly owned live
  members unread and unsignalled, so the scope stays unresolved until they leave.
  The record states its completeness honestly:
  provable only where the census read every same-uid environment (Linux),
  never on macOS for a system binary started in the background by a shell
  that exited before capture, never on Windows, never after a settlement
  that outran its single absolute budget — one deadline that starts when the
  daemon's custodian enters settlement for that run and bounds that run's own
  pending seed refinement together with every census, identity and table read
  and every signal, never waiting for another run's seeds (disclosed as
  incomplete, never a late signal, never a verdict). The outcome is a disclosure, not a
  verdict axis: it never turns a delivered answer into a failure. Work meant
  to outlive a run belongs to a longer-lived custodian, never to pid 1.
  CONCEPT-CHANGE(INV-144), #613: the expired attempt itself still never signals
  late. While the daemon that opened a FINISHED run's scope stays live, a scope
  left unresolved gets later attempts, one at a time and spaced by their own
  budget times the attempt number, each a new census and identity proof under
  the same pid, group and birth rules with its own budget; their number is not
  capped, none extends or resumes the expired attempt, and none touches an open
  run, another or an unreadable owner's scope, or a host without a census. Each is
  recorded beside the unchanged terminal record (`processScopeLater`); a settled
  one retires the index entry and may return a next message held only for that
  custody. A settled report that could not be recorded or returned is owed and
  repeated by that daemon without another reap, and an unsettled one gives way to
  the next attempt's report; after a restart the draft stays held. An index write
  that failed is repeated too, without a reap or a report. Reports bind
  with each store generation's executors and end before that store closes or the
  daemon stops; while none is bound no attempt starts, a reap already running finishes
  without retiring its entry, and a consumer is told before its entry is recorded, so
  nothing settles unreported.
  Rationale: on a loaded host the single terminal deadline expired before
  every source was read, leaving scopes unresolved although a later bounded proof
  could show their processes gone; the terminal verdict and record stay as they were.
  verify: core scope census/reap tests (fake kernel and real orphan
  fixtures incl. a platform-binary child ended through its recorded group),
  the orchestrator run-scope barrier tests (terminal after settlement), the
  cli run-scope index spawn-seed and start/settle tests,
  `packages/cli/src/run-scope-late-settlement.test.ts` (bounded, uncapped later attempts
  and owed reports and index writes), `packages/cli/src/claudexord-later-settlement.test.ts`
  (the built daemon's attach, store replacement and shutdown), the control-api
  run-detail projection test and CLI joined Codex drain/detail integration test.

## 12. Keep The Codebase Small And Direct

- **INV-120** Prefer simple, typed, local solutions over speculative
  abstractions. Add an abstraction only when it removes real duplication or
  captures an established boundary. Avoid overengineering, hidden state,
  silent fallback, and broad refactors unrelated to the user-visible
  problem. A new restriction bears the burden of proof: identify the
  demonstrated marginal danger and common path it affects, then prove the
  promised capability still works in a production-shaped positive E2E. A
  denial-only or policy-shape test cannot certify a restriction; capability
  loss blocks it. verify: review protocol scope checks; affected-path battery.
- **INV-121** Meta-solutions over patches: data-drive from declared
  capabilities, single producers with translational consumers, typed
  contracts over hardcoded enums-in-logic — so future
  values/harnesses/modes work without re-patching. Before closing any bug,
  ask the class question: "if this fix had existed earlier, could the same
  failure class have reached us through another surface?" If yes, fix the
  class. Generalize only from multiple reachable surfaces or a broken
  contract/SSOT boundary; a theoretical adjacent edge case is not evidence
  for a broader mechanism. verify: review protocol; reference example: the
  effort-ladder normalizer.
- **INV-122** SSOT/DRY/SOLID as pragmatic constraints: one owner per
  contract, no duplicated business rules across surfaces, no config path
  that lets a project self-grant sensitive powers. Existing trust, provenance,
  review, custody, rescue, and rollback controls count when judging marginal
  risk; do not duplicate them with a weaker second boundary. Prefer the broad
  capability plus explicit residual disclosure unless evidence shows those
  controls are insufficient. verify: review; trust gating tests; positive
  capability-preservation tests.
- **INV-142** Retained-command reads name an address or a bounded keyset page
  before public projection. Collection answers contain summary facts and a
  bounded prompt preview, never unrelated prompt bodies, instructions or full
  results. Full detail and Exact Retry remain addressed; transitive cancellation
  stays uncapped, and the synchronous durable enqueue owns successor admission.
  This bounds transport amplification, not resident journal history. verify:
  `[INV-142:addressed-reads]`;
  `packages/daemon/src/command-list-select.test.ts`;
  `packages/daemon/src/addressed-command-read.test.ts`.
- **INV-143** One SQLite engine store per data root owns command, conversation,
  resource metadata and event state.
  Normal row mutations commit synchronously under WAL `synchronous=NORMAL`;
  their request path uses write-through external files without Node storage-sync
  calls on the request thread. A separate flusher proves generation-numbered
  power-loss barriers for committed state and registered directory entries;
  `flushed()` waits for that proof. A checkpoint result alone is not a barrier,
  and synchronized backfill precedes WAL reuse. Maintenance has its own worker.
  State tables are projections; live scoped event streams contain only retained
  rows, so a superseded row need not be delivered. Receipt lifetime is separate
  from its stream copy. Collection reads omit bodies and command retention uses
  bounded indexed queries. Legacy journals and unreplayed upload-key files remain
  read-only migration evidence/authority and are not deleted by engine retirement.
  Integrity checking after admission does not promise to detect every index
  corruption before a read. verify: `packages/daemon/src/store/durability.test.ts`;
  `packages/daemon/src/store/main-thread-sync.test.ts`; flusher generation,
  retention query-plan, importer and recovery tests.
- **INV-145** Observing retained run history never requires the control plane
  to finish that history before it serves Stop, admission or an attention read.
  verify: `packages/control-api/src/bulk-worker-isolation.test.ts`
  ("serves admission, inbox attention and control requests, then stops while a real bulk worker is blocked");
  `packages/cli/src/thread-retirement.integration.test.ts`
  ("serves health, admission, inbox attention and Stop while an export's read holds the worker");
  `packages/control-api/src/bulk-server.test.ts`;
  `packages/control-api/src/bulk-executor.test.ts`.
- **INV-123** Dead code is deleted, not allowlisted (justified, dated
  baseline entries tied to a locked decision are the only exception). Docs
  claims about endpoints, mode ids, and CLI flags are checked against
  source by the docs-truth gate; adapter stream parsing is pinned by
  recorded fixtures with conformance parity tests. verify: knip;
  staged:check; docs-truth; fixture parity tests.
- **INV-124** Readability only degrades by explicit decision: the
  complexity ratchet fails CI when a tracked file grows past its committed
  baseline, and the baseline moves only down (or by a reviewed, justified
  hand edit). Known failure class this guards: god-files absorbing every
  fix because appending is cheapest. verify:
  `scripts/complexity-ratchet.mjs` in CI.
- **INV-125** Repository releases require a complete independent adversarial
  review of the exact candidate and a disposition of every finding. The
  responsible maintainer, including an explicitly authorized coding agent,
  reads the report, verifies accepted findings, and confirms release readiness.
  Any independent human or AI reviewer may provide the report; no model brand,
  family pair, concurrent execution interval, or signed review attestation is
  required. Review covers the complete candidate and accepted intent, not only
  isolated snippets. Corrections receive focused tests and delta review; another
  full wave needs a material architectural or authority change, and a third full
  wave needs an explicit owner checkpoint. Reviewer preference never overrides
  INV-139. The ordinary PR or CI evidence contains the report and disposition;
  private user dialogue stays in the private review packet. Publication binds
  the confirmed candidate to successful CI and promotes those exact artifact
  bytes. Platform checks belong in CI; local macOS and Cursor sessions are not
  contributor prerequisites. Historical signed reviews remain verifiable as
  archives, not current publication authority. Runtime-update signatures,
  archive identity/checksums, and Apple signing/notarization remain enforced.
  verify: `scripts/verify-release-input.mjs`; `scripts/release-workflow-check.mjs`;
  CHECKLISTS Release + Review Protocol sections.
- **INV-138** Derived surfaces are generated, never hand-maintained:
  operation catalogs, endpoint docs, capability/parity matrices,
  per-subject refresher lists, and similar projections are produced from a
  single declared source (route descriptors, adapter manifests, the profile
  registry). A hand-edited shadow of a generatable artifact is the same
  defect class as a staged field. verify: generated-catalog diff gates;
  review question "what declaration produces this list?".
- **INV-139** Review finds defects; it does not author concept. A blocking
  finding must cite a violated invariant or operator-approved criterion, carry
  reproducible evidence, and be reachable in the default configuration;
  reviewer `proposed_fix` text is advisory; consensus without evidence
  blocks nothing; later waves cannot open blockers on unchanged code
  without new evidence. Operator decisions and this Bible outrank reviewer
  preference — a finding that re-litigates a recorded operator decision is
  adjudicated out-of-scope and ledgered, never silently fixed. verify:
  review packet template (BLOCKER_FILTER, DECLINED_FINDINGS); adjudication
  ledger; CHECKLISTS Review Protocol.

## 13. Documentation Must Stay Current

- **INV-130** Public docs have separate jobs and are not mixed: `README.md`
  (entrypoint/quickstart), this Bible (constitution),
  `docs/ARCHITECTURE.md` (runtime/package/artifact/control-api map),
  `docs/INTEGRATIONS.md` (integration surfaces + stability tiers/disclosed limitations),
  `docs/DESIGN_SYSTEM.md` (macOS UI/UX contract — the single SSOT for app
  behavior and visuals), `docs/WHITEPAPER.md` (public rationale),
  `docs/DEVELOPMENT.md` (contributor workflow), `docs/CHECKLISTS.md` (human
  gates), `docs/FEATURES.md` (status ledger of non-solid features),
  `docs/AGENT_ONBOARDING.md` (external-agent orientation over the
  machine-readable surfaces),
  `CONTRIBUTING.md` (the agent session contract), app READMEs (build
  notes). verify: docs-truth; doc-taxonomy review question.
- **INV-131** Update the relevant docs in the same change that alters
  behavior; a feature listed in `docs/FEATURES.md` has its row updated or
  deleted in the same commit that changes it. verify: CONTRIBUTING
  self-check; review.
- **INV-132** Public docs stay free of raw planning packets, review
  transcripts, local operator notes, local paths, secrets, and one-off
  release scratch. verify: docs-hygiene checklist; secret scan.
- **INV-133** Docs describe current behavior in era-neutral language;
  version anchors (`v0.N`) belong to changelogs and explicit history
  sections, not to descriptions of the present. verify: docs-truth v2
  version-anchor lint.
- **INV-134** UI presentation discipline: every displayed fact has ONE
  presentational owner (one mapper — two surfaces showing the same fact
  compose the same producer, never fork vocabularies); a disabled control
  visibly explains why it is disabled; a new chip/badge/pill enters the UI
  only through an explicit DESIGN_SYSTEM section; layouts use fixed
  grids/anchors — an element's position and size never drift with the
  length of its text. verify: DESIGN_SYSTEM §1.1; review.
- **INV-135** UNIFIED ACCOUNTS: every credential identity of a harness is a
  named registry row — a durable NON-SECRET entry {profile_id, harness_id,
  display_name, credential_kind, isolation_locator|secret_ref, enabled}.
  Secret material lives only in the row's Claudexor-owned store dir or the
  namespaced secret store; readiness lives only in the doctor's projection.
  There is NO separate "default" / "CLI login" account type: a DETECTED
  legacy default-store login (claude/codex) auto-registers at daemon start
  as an ordinary `<harness>-default` row (bytes never move; progress is a
  crash-recoverable per-harness phase file OUTSIDE config.yaml, and an
  incomplete migration refuses that harness's runs typed while others keep
  working), and `auth login <harness>` is bootstrap sugar into that row —
  the bootstrap row has no routing privilege. The vendor's ordinary host
  stores (~/.claude, ~/.codex, the host Cursor Keychain login) are never
  read, probed, or mutated; cursor accounts live only in isolated
  file-store rows (operator decision D-U3: host CLI logins disappeared).
  **CONCEPT-CHANGE(INV-067, INV-135):** registry rows remain the one account
  model, while their effective identity isolation and cleanup policy is
  platform-declared. A platform may cap enabled rows when the vendor exposes
  only one OS-user credential (Windows Antigravity: one); create and enable
  enforce that cap atomically. A pre-existing over-cap set stays loadable but
  is typed `credential_profile_ambiguous`: targeted routing, setup, quota, and
  `next_up` fail loudly without selecting, probing, disabling, or deleting a
  row until the operator disables extras.
  ONE resolve owner (the orchestrator) resolves the per-harness EFFECTIVE
  account by the operator-locked order: (1) an explicit per-run/per-thread pin
  is STRICT — unknown/disabled/harness-mismatched ids refuse typed, a fresh
  exhausted window refuses typed (`subscription_window_exhausted` + reset
  time) unless that same row qualifies for the native-credit exception below,
  and a pin never silently rotates; (2) an unpinned THREAD turn stays
  on its durable bound account — derived from the thread's own lane
  evidence, never a second hand-maintained record — while that row is
  ready, and moves to a pool sibling ONLY with a disclosed lane switch;
  (3) otherwise the quota-aware POOL of enabled+ready subscription rows
  routes the run: fresh model-applicable headroom descending, unknown/stale
  quota after known-positive headroom but before exhausted (stale quota
  never authorizes routing — D3; an OBSERVED live block — a reactive
  vendor-limit cooldown or spent window, stale-but-live included — ranks a
  row exhausted with its release instant until superseded). A newer recognized
  authenticated primary observation can retire an older unclassified refusal
  for that subject and route, including an early purchased or vendor-granted
  reset; unknown usage is never zero. Independently scoped restrictions remain
  unless corresponding evidence replaces them. The same durable projection
  governs every consumer and survives restart.
  **CONCEPT-CHANGE(INV-135), #318:** a typed usage refusal that names no
  reopening time (`cooldown:reopening_unknown`) is not such an unclassified
  refusal: no read retires or moves it, whatever quota the read shows, and it
  ends only at its own bounded engine recheck, after which the next demanded
  attempt may try the row; nothing probes the vendor for it. Rationale: one
  vendor code covers a spent window and a workspace out of credits alike, and
  a successful read does not show that the refused usage or credits returned,
  so retiring the refusal on any read let a Refresh or the background poll
  re-admit an account the vendor had just refused. The operator accepted the
  cost: after a refill the row waits out that recheck.
  A row that recently answered this
  model's request with a different model (a live, self-expiring
  model-substitution observation), or whose session an unpinned run started
  on it recently ended before any progress for this same requested model (a
  live, self-expiring pre-progress refusal observation, scoped to that exact
  account and requested model and never recorded by a pin), ranks after
  every other selectable row, oldest observation first, and is never
  excluded by it; deterministic profile-id tie-break.
  **CONCEPT-CHANGE(INV-135):** before that profile-id tie-break, among
  otherwise-equal selectable rows with unknown headroom, the row that most
  recently SERVED this requested model ranks first. Service is a selected
  Agent or Ask try's own typed agent progress or error-free delivery on that
  row for that request, never the vendor's model label; Plan/Council and
  raw-model operations do not produce it, though the shared selectors read the
  same facts. The fact is durable across engine restarts, bound to the row's
  credential binding, kept by an Enabled toggle, and cleared by the other
  credential changes that void the row's evidence. It never outranks known
  headroom, a mark, a cooldown, a pin or a usable bound row, and it is
  ordering evidence only.
  **CONCEPT-CHANGE(INV-135):** an unpinned raw-model operation records the
  same pre-progress refusal observation when its provider refuses the request
  with a definite HTTP 4xx before generation, recognized as a capability refusal
  or not; recording it reads the status and typed codes, never the wording.
  Sign-in, timeouts, conflicts, rate and quota limits, the processing fallback,
  and typed request faults keep their own channels and record
  nothing, and service of that model on the row clears it; an older in-flight
  refusal never undoes a newer model operation's service. In raw-model catalog
  selection this observation, like a live model substitution of a non-preferred
  row, ranks after rows with neither an observation nor a capability mark and
  before capability-marked rows; neither excludes a row. Rationale: a refusal whose wording no rule recognized left the account
  first for every later request of that model, so one account that could not
  serve it absorbed all of them.
  **CONCEPT-CHANGE(INV-135), owner decision 2026-12-10:** an unpinned raw-model
  text operation that settles in a typed provider overload or server error
  records a bounded, self-expiring ordering-only observation in the unified
  account-observation ledger alongside pre-progress refusals and served-model
  substitutions, keyed by verified full account fingerprint (falling back to
  profile id) and requested model under the shared credential generation.
  Overload observations retain for the clamped vendor `retry-after` interval
  (up to 15 minutes; 15 minutes when undated, and 15 minutes for undated
  server errors), clear immediately on matching service or credential change,
  never exclude the last eligible account, never claim spent quota, and never
  write to the quota registry. Profiles sharing a verified full account
  fingerprint share soft ordering observations and are disclosed as duplicate
  identities in routing evidence without auto-disabling. A bound preferred
  account carrying a live overload or server-error observation yields to clean
  siblings just as a refusing preferred account does; explicit pins never yield.
  Rationale: deterministic headroom and lexical-id ranking otherwise pins every
  later unpinned call and bound retry onto an overloaded or duplicate account
  while clean siblings sit idle.
  **CONCEPT-CHANGE(INV-135), owner decision 2026-12-25:** to use quota before
  it expires without disabling other accounts, a harness can opt into
  `profile_policy.order: weekly_reset_first`. Without the key the orders above
  stand. Among eligible, unmarked subscriptions, prefer the soonest future reset
  of a started seven-day window for this request, then undated accounts. Break
  ties as before. Live refusal marks also defer a target in a rotation. After
  progress on an unnamed model, rank for the attested model, putting targets
  with a known block or reserve breach for it last. Pins, usable bindings,
  admission, reserves, credential kinds, paid routes and budgets do not change.
  Only the latest full usage poll can date a week. The sole exception to D3 is
  that its date can outlive its freshness; the date never proves headroom or
  admits work. Disregard unstarted weeks (#343), unknown polls, polls invalidated
  by a recorded reset or login, and denials of the usage in question. Withhold
  priority while a reported reserve breach still applies or the registry retains
  a `reopening: unknown` refusal (#558) unanswered by a later poll. Ordinary
  cooldowns only pause use; changes outside the engine await the next poll.
  See [Account order](docs/ARCHITECTURE.md#account-order-weekly-reset-first)
  for window scope, refusal lifetime and restart behavior.
  **CONCEPT-CHANGE(INV-135):** to protect capacity for other work, the operator
  may set rules for individual subscriptions. `manual` requires an explicit pin,
  even on the next turn of a bound thread. The optional Claude extra-usage skip
  works the same way when paid extra usage is known to be enabled; unknown
  status excludes nothing. A weekly reserve on a managed login refuses new work,
  pins included, when that share or less remains or no current poll shows the
  remaining share. These rules neither stop work in flight nor authorize payment.
  A usable thread binding stays on its account, even in `reserve`. A new pool
  choice tries eligible ordinary accounts before reserves. Within a role, live
  marks still defer accounts. Among unmarked accounts, the earliest enabled
  date wins (weekly reset, bonus expiry or the sooner of both), then the prior
  order breaks ties. Rotation also respects roles and enabled date priorities.
  Ordering never redeems a bonus.
  Count a proven shared allowance once and disclose the other registrations.
  Apply the highest weekly reserve saved on any of them, even a disabled one.
  Only enabled logins supply roles, readings and dates; the strictest role wins.
  An email, plan or organization alone cannot prove sharing. Each login keeps
  its own readiness and credit consent. See
  [Rules for single accounts](docs/ARCHITECTURE.md#rules-for-single-accounts).
  **CONCEPT-CHANGE(INV-135), owner decision 2026-11-12:** raw-model
  selection may reuse a dated positive raw login probe within the existing
  positive doctor TTL (90 seconds by default, `CLAUDEXOR_DOCTOR_TTL_MS`).
  Reuse requires the same profile, owned auth/settings file versions, known
  credential generation and observed vendor program identity. Hits never
  renew the physical probe date; negative, unknown, failed or stale probes
  and display projections cannot admit through this rule. After each wait a
  consumer judges again only the account it waited for, from that account's
  own live facts (enablement, live usage against the headroom threshold read
  at admission, a revoked or unusable credential, refusals, substitutions,
  capability marks); the selection keeps its fresh catalogs and exclusions,
  and a change about another account never restarts it or re-reads a
  catalog. Identical in-flight raw probes and
  catalog reads may share I/O, with independent waiter cancellation, but
  never share a selection; different or unknown identities run as separate
  reads. A read ends when its last
  waiter leaves, at shutdown, or when its own credential generation or
  program changes; accepted durable operations keep their own lifetime.
  **CONCEPT-CHANGE(INV-135), owner decision 2026-11-18:** a successful vendor
  catalog read, bounded as a transport including its body, may answer later
  selections of that account under this same rule, its key adding the
  harness, declared client version and route, and run start may reuse a dated
  positive login probe under this rule too; a failed or refused read, an
  unknown identity, a changed credential generation or program, and a definite
  vendor refusal of a generation on that account that contradicts the observed
  fact drop the remembered fact, and
  a hit never renews its date. Rationale: on one install over 19 hours catalog
  reads took 7.6 h, 95 % of them repeating the same account within 90 seconds
  (a replay of that window: 81.9 % hits, 4.9 h saved), and run-start login
  checks took 1.4 h.
  **CONCEPT-CHANGE(INV-135), #363:** an unpinned choice is admitted on FRESH
  readiness, with one bounded exception for Cursor rows: when a row's
  `cursor-agent status` probe did not answer within its own budget, that row
  store's last POSITIVE status answer, if younger than five minutes, may admit
  the row to an UNPINNED choice (bound row, pool, rotation, `next_up`). The
  row stays disclosed as stale unknown — never a fresh pass, never an
  identity — and a spawn on it says so. A logged-out answer from that store
  or any Claudexor-handled credential mutation revokes it. No positive answer,
  an expired one, any other probe failure, and an explicit pin keep the
  strict behavior: a pin is never admitted on it, and every other stale
  observation still serves only an already selected route. Rationale: an
  unanswered probe is not vendor evidence of either state, whatever delayed
  it; the row's own recent positive answer with no observed logout since is
  the best evidence at hand, and refusing it let unanswered probes alone
  report "no ready account". The exception widens only unpinned
  availability, where a wrong guess meets the pool's ordinary failover,
  and leaves the pin contract
  unchanged.
  **CONCEPT-CHANGE(INV-135), #785:** a regular unbound Antigravity Ask in
  Auto still probes the named account and prefers any fresh eligible row.
  Only an inconclusive local timeout with a confirmed probe stop may admit
  one native attempt on that same named row, on unchanged store, credential
  generation and program versions, using its own vendor-positive verification
  younger than 90 seconds. The selection discloses the old verification;
  it remains unknown readiness, not a fresh pass or billing entitlement.
  Changed stores, explicit denials and existing quota and access gates take
  precedence. No implicit paid route, retry, rotation or continuation is
  justified by the old answer. This does not extend to pins, older bindings,
  review, raw model calls or a platform-owned store that cannot be versioned.
  When a potentially eligible account has unknown readiness and none can be
  selected, the Ask can be retried; the failure promises no pool reset.
  The per-harness `limit_action` stored default is the kind-aware
  `auto` — it RESOLVES at decision time to `rotate` for subscription
  (`local_session`) subjects and `fail` for metered API-key or unknown
  routes, while explicitly persisted `fail`/`ask`/`rotate` keep their exact
  meaning and stored files are never rewritten (only the interpretation of
  an ABSENT key changed) — so a pool row's typed vendor limit fails over to
  the next ready pool sibling out of the box, never across credential kinds
  and never for a pin.
  **CONCEPT-CHANGE(INV-135)** A new Codex or Claude Code text request may use
  native credits only with the exact current revision of an explicit, default-off
  grant for its client, named profile and verified payer. The grant includes that
  client's background work and may be revoked for future sends. No new request
  inherits consent from history or replayed controls. A confirmed payer change
  retires the grant. In Auto, first exhaust selectable subscriptions for the same
  model, then consider credits for that model before a configured model fallback.
  A pin never moves. A Codex pin considers only its named row. Codex credits
  cover only an ordinary spent text window with fresh positive balance evidence
  for that payer.
  Even on a pin, Claude Code Extra usage requires proof that every Claude
  subscription eligible for automatic selection, reserves included, has used
  up its allowance for this model. The paying login must show fresh evidence
  of a spent window and remaining Extra usage for that account and organization.
  A personal plan also requires a positive prepaid balance. A Team
  member's remaining allowance permits an attempt when the shared balance is
  hidden. A known empty balance or provider denial blocks it. See
  [Native credit admission](docs/ARCHITECTURE.md#native-credit-admission).
  Independent provider and model refusals, account rules, reserves, paid policy
  and applicable budgets still bind at dispatch. Admission neither changes quota
  observations nor proves a debit. Without this admission an empty or exhausted
  pool is a TYPED TERMINAL: the
  run refuses `credential_pool_exhausted` (category `harness_unavailable`)
  carrying the pool's EARLIEST known reset, before the transient machinery
  can burn same-profile retries on an already-refused subject — waiting for
  the window is the default. The policy-governed API-key fallback from
  INV-061 may serve the exhausted pool ONLY over that terminal verdict and
  ONLY under the EXPLICIT `api_key` preference — an explicit, disclosed
  ROUTE, never a credential row, never an account count, never silently
  under `auto`. Enabled controls ordinary pool membership; the separate credit
  grant never sets membership or a preferred account. There is NO user-settable
  "Active" account. Accounts are SYMMETRIC: every row carries the same
  Enabled toggle and the same Delete (removal is provable — success means
  the row and all material Claudexor owns under the effective cleanup policy
  are gone; vendor-owned OS-user credentials may be deliberately left
  unchanged only when the typed receipt says so; a partial required cleanup is
  a typed retryable error, never a removed-with-warning receipt). ONE server
  projection — `accountPools` — owns the informational per-harness
  `next_up` verdict, computed by the same routing owner, so no surface
  re-derives it. A native session has ONE holder row at a time: resume is
  re-verified against the RESOLVED account at the engine boundary, and a
  session reaches another row only through a disclosed MOVE of its history
  file by the harness adapter (session files only, never credentials),
  recorded in the attempt's session capsule.
  Deletion retires the canonical id PLUS every migrated legacy alias (the
  null quota subject, default lane homes, durable pins, `rotation_eligible`
  entries) in one lifecycle operation, so an id cannot dangle or resurrect
  stale auth; the supported downgrade path is the engine's own migration
  rollback command, run BEFORE installing an older engine. verify: schema
  credential-profile.ts + accounts-migration.ts; orchestrator
  preflightProfile/account-pool tests; the accounts-unified-migration
  battery; threads binding/resume-isolation tests; profile-delete tests;
  `packages/orchestrator/src/weekly-reset-order.test.ts` +
  `packages/orchestrator/src/inrun-continuity-weekly-order.test.ts` +
  `packages/cli/src/weekly-reset-order.test.ts` +
  `packages/cli/src/account-pool-order.test.ts` +
  `packages/daemon/src/sql-quota.test.ts` (opt-in account order);
  `packages/orchestrator/src/account-policy.test.ts` +
  `packages/orchestrator/src/inrun-account-policy.test.ts` +
  `packages/cli/src/subscription-policies.test.ts` (roles, reserves, deadlines,
  extra usage and shared allowances);
  `packages/harness-cursor/src/status-cache.test.ts` +
  `packages/orchestrator/src/rowAdmission.test.ts` (#363 stale admission);
  `packages/daemon/src/store/account-service.test.ts` +
  `packages/cli/src/account-last-service.integration.test.ts` (last-served
  order across a restart); `packages/daemon/src/quota-recovery.integration.test.ts`
  + `packages/cli/src/codex-usage-refusal-recheck.integration.test.ts` (#318
  refusal recheck); `packages/cli/src/model-services.test.ts`,
  `packages/harness-codex/src/model.test.ts`,
  `packages/control-api/src/model-routes.test.ts` (raw-read ownership and dated login readiness);
  `packages/cli/src/credit-admission.test.ts` and the account-credit acceptance
  cases in [CHECKLISTS](docs/CHECKLISTS.md) (payer, revocation, ordering and receipts).
- **INV-136** High-volume UI evidence is PROGRESSIVE, BOUNDED, and honest:
  per-run milestone bursts are exactly one in-flight request plus at most one
  trailing refresh (events during the trailing load cannot chain more GETs);
  thread/run hydration loads typed summaries + artifact metadata, never raw
  event/rollout/log bodies or tab-only patch bytes; chat renders a disclosed
  bounded tail rather than every retained transcript row/character; long
  interviews use a lazy bounded scroller with fixed actions. Complete
  untruncated evidence remains reachable in the run artifact plane, and every
  omitted count/path is disclosed. No monospaced multi-megabyte `Text`, eager
  raw-artifact fetch, N+1 detail hydration, or unbounded card may enter a
  release. verify: DESIGN_SYSTEM §3.2; detail single-flight + diagnostics/
  patch no-fetch tests; >4 MiB/transient Diff failures disclose path + Retry
  rather than spin; transcript row/text-bound tests; Spec interview visual QA.
- **INV-141** Claudexor-owned presentation (UI strings, CLI output, docs,
  generated notices, dates and numbers) is English-only, independent of the
  host locale. User, model, and vendor content is never rewritten or
  translated. verify: product-copy locale scan (planned gate); runtime
  `ru_RU` spot check in visual QA.

## 14. Continuity Is The Product

- **INV-137** A Thread is ONE conversation regardless of which harness or
  account executes its turns. A lane is (thread, harness, profile). The same
  lane resumes its native vendor session — read-only modes included: their
  sessions persist per lane and are never disposable. Switching lanes
  hydrates the new lane with a bounded continuation packet (recent turns
  verbatim, a summarized older prefix, accepted decisions, the active plan
  reference, a workspace anchor), and the turn DISCLOSES the hydration
  visibly in both UI and CLI. Returning to a previously used lane resumes
  it natively and injects only the missed delta. A native session has one
  holder profile at a time (INV-135). In Agent and Ask, an in-run account hop
  MOVES the session file into the next profile's store and resumes it there —
  disclosed on the thread as a lane switch that resumed natively — rather than
  hydrating a packet; a session that cannot be moved continues as a fresh
  session re-grounded by the evidence index, disclosed as `packet`. Silent
  conversation loss on any switch is a release-blocking bug of the same
  class as data loss. verify: continuity canary
  `[INV-137:a-b-a-continuity]`; lane checkpoint + packet-builder tests
  (`packages/orchestrator/src/continuity.test.ts`,
  `packages/daemon/src/threads.test.ts`); in-run carrier contract
  (`packages/orchestrator/src/inrun-continuity.integration.test.ts`);
  disclosure UI/CLI review.
