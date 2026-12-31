# Developing Claudexor

This document is for contributors changing Claudexor itself. It is not a guide for
using Claudexor on a target project. User-facing behavior belongs in the README
and the current runtime map belongs in `docs/ARCHITECTURE.md`.

Read these together before changing shared behavior:

- `CLAUDEXOR_BIBLE.md` - product and engineering invariants.
- `docs/ARCHITECTURE.md` - current package map, run flow, artifacts, and
  control API.
- `docs/WHITEPAPER.md` - public rationale and architecture narrative; keep it
  current when runtime, harness, auth/setup, observability, budget, orchestration,
  or permission behavior changes.
- `docs/DESIGN_SYSTEM.md` - macOS visual and interaction contract.
- `docs/CHECKLISTS.md` - human gates for reviews, releases, docs, visual QA,
  and security.

## Repository Shape

- `packages/schema` owns Zod schemas, TypeScript types, and generated JSON
  Schema. Change data contracts here first.
- `packages/util` owns shared helpers (ids, hashing, redaction, config dirs).
- `packages/core` owns adapter contracts, the shared CLI run loop, process
  helpers, typed errors, the doctor runner, and the stream conformance
  validator.
- `packages/orchestrator` owns the three canonical intent pipelines (ask, plan,
  agent) with their strategy flags (ask deep-scan, plan solo/council, agent
  race width, attempt caps, until-clean, create, delegate), plus run telemetry
  and policy gates.
- `packages/gateway` owns harness discovery, doctor output, and capability
  gating.
- `packages/harness-*` translate native CLI/API streams into typed events. They
  do not select winners, manage budgets, or decide review policy. Each has a
  `fixtures/` dir backing its conformance parity test.
- `packages/workspace` owns Git and directory envelopes, scoped harness homes,
  byte-faithful diff/file capture, and cleanup.
- `packages/policy` owns typed risk classification, protected-path rules, and
  the workspace path guard.
- `packages/context` owns the scope atlas and lazy ContextPack.
- `packages/config` owns layered config loading (global, project, user trust).
- `packages/review`, `packages/arbitration`, `packages/synthesis`,
  `packages/budget`, `packages/secrets`, and `packages/delivery` own their
  named control-plane subsystems.
- `packages/artifact-store` and `packages/event-log` own run artifact trees and
  the append-only event log.
- `packages/claudexor` owns the global `claudexor`/`claudexord` bins over
  `@claudexor/cli` and the Pi package: its manifest declares the resources,
  and `pi/index.js` registers the MCP server.
- `packages/cli`, `packages/daemon`, `packages/control-api`,
  `packages/mcp-server`, `packages/acp-server`, and `apps/macos` are surfaces.
  Keep them thin.
- `packages/canary` holds the canary golden stories: user-level E2E smokes
  over the built CLI with offline fake harnesses, pinned to Bible invariant
  tags (`pnpm canary`).
- `benchmarks/runner` holds the SWE-bench benchmark runner and is part of the
  pnpm workspace.

## Native input transport changes

Keep native text limits separate from model windows and process argument limits.
Preserve exact payload bytes and instruction roles. Verify both oversized and
ordinary inputs, final typed failures, account failover, resume and cleanup.
HTTP delivery proof must distinguish local handoff from provider acceptance:
exercise partial/full uploads, unchanged proxy ownership, unsupported observation,
replay and crash custody on the supported Node floor and bundled runtime. Test
lazy dispatcher initialization from the built artifact as well as source modules.

## Development Commands

Use the repository package manager and keep generated schema output checked.

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm typecheck:tests   # type-checks *.test.ts, schema scripts, and canary sources
pnpm test
pnpm schema:gen
pnpm gen:version  # project the root version and refresh the portable plugin assets
git diff --exit-code packages/schema/generated
node scripts/validate-generated-schemas.mjs   # ajv-compiles every generated schema (draft-07)
pnpm docs:check    # docs-truth gate (endpoints / mode ids / CLI flags vs source)
pnpm staged:check  # staged-field gate (comments do not count as consumers)
pnpm knip          # dead exports / unused files / unused dependencies gate
node scripts/mcp-cli-parity-check.mjs # MCP tool args <-> CLI run-control flags parity (stale-schema class)
node scripts/artifact-text-parity-check.mjs # server SEMANTIC_TEXT_EXTENSIONS <-> Swift set parity (QA-067)
node scripts/fixture-freshness-check.mjs # fixture provenance manifests + recorded-vs-installed CLI drift
node scripts/complexity-ratchet.mjs   # readability ratchet: tracked files may only shrink
node scripts/model-hints-freshness.mjs # manifest known_models vs installed vendor CLIs (release: --strict)
pnpm canary        # canary golden stories (offline fake harnesses; needs pnpm build first)
```

To change the shared Skill or stdio descriptor, edit `plugins/copilot` and run
`pnpm gen:version` to refresh the host copies. The Hermes and Pi copies add
the host default second opinion from
`packages/claudexor/host-skills/default-second-opinion.md`; the generator
composes them from the shared body and that source, so edit the source and
re-run the generator instead of editing those copies by hand.

Control-api tests load the built worker (`dist/bulk-worker.js`); run `pnpm --filter @claudexor/control-api build` before its focused tests.

There is no root `pnpm lint` script at the moment. `pnpm format:check` checks
Prettier formatting when a formatting pass is relevant. Note on Node versions:
`.node-version` pins the development toolchain and the Node that releases ship
(24.24.0, matching CI): the app's bundled `node` and the
[SSH runtime archives](ARCHITECTURE.md#remote-ssh-execution). An engine-only
update does not replace the app's Node. The supported engine floor is Node
24.15.0 with bundled SQLite 3.51.3 or newer; that is a compatibility floor, not
a security statement. npm installations run on the user's own Node, and Node's
December 2026 security fixes are in 24.24.0+ on 24.x and 26.15.0+ on 26.x; a
later major alone does not imply them. CI runs positive store coverage on
24.15.0 and 24.24.0 and proves typed refusal on Node 20.19.0. Publication
repeats a clean installed-package CLI smoke on the published floor and pin
before the GitHub Release becomes public.

macOS app checks:

```bash
cd apps/macos/ClaudexorKit && swift test
cd ../ClaudexorApp && swift test && swift build
```

Release verification is wrapped by:

```bash
pnpm release:verify
```

This is the portable Node/schema/documentation gate. Native platform checks run
in GitHub CI; `pnpm release:verify:macos` adds optional local Swift and ad-hoc-signed
app checks. Installed-vendor fixture/model freshness is diagnostic by default;
`pnpm release:verify:vendors` opts into strict comparison when the relevant
vendor CLIs are available. A missing local vendor CLI is not a contribution
blocker.

The workflow has two manual modes. `candidate` accepts a full commit SHA and
builds/signs/notarizes/attests without publishing. `publish` accepts an annotated
stable tag on exact `origin/main`, the successful candidate run id, a
`review_url` reference to the full independent report and dispositions, and
`review_confirmed: true` from the responsible maintainer. GitHub authenticates
the dispatcher; the confirmation attests that they read and checked the review
of this exact candidate, not that CI can measure review quality. The reference
may be a PR or private CI artifact, without publishing private user dialogue or
using a credential-bearing URL. The release protocol lives in CHECKLISTS.
Historical signed review artifacts remain readable but are not publish inputs;
their version-specific waiver switches are retired.

Publish promotes the candidate DMG, ZIP, SBOM and runtime archives byte-for-byte,
never rebuilding accepted app or engine bytes. Runtime manifests remain signed
independently, as described below. Missing signing/notary/npm credentials fail;
there is no unsigned or GitHub-only fallback. npm packages publish in dependency
order with provenance. An existing package is accepted only when its signed npm
provenance binds this repository's release workflow, exact tag/commit and published
digest; a collision fails. Within one run, a named network failure permits at most
three attempts of the same packed file, with a registry read before every retry.
An exposed version then needs that file's original digest; a successful npm
acknowledgement never permits another publish while indexing or attestations lag.
Unknown outcomes stay unresolved. Transient registry reads are bounded separately
from publishing; auth, digest and provenance failures are not retryable. The GitHub
Release stays draft until all publication checks pass, rejects differing
same-name assets, and becomes public as the final mutation. A published release's
assets and tag are never changed, and the workflow refuses to touch a published
release. A factual error in its notes is corrected by a maintainer in place, with a
dated sentence, and in `CHANGELOG.md`. Versions still use changesets and the fixed
lockstep group.

A publish run can stop after npm accepted some of its packages, for example when
npm had not yet exposed the last one by the end of its exposure wait. What that
run sent can then be checked read-only:

```bash
node scripts/publish-npm-release.mjs --reconcile selection.json
```

The selection names the release identity and the versions to read:

```json
{
  "registry": "https://registry.npmjs.org/",
  "repository": "razzant/claudexor",
  "workflowPath": ".github/workflows/release.yml",
  "version": "<version>",
  "ref": "refs/tags/v<version>",
  "candidateSha": "<full candidate commit SHA>",
  "packages": [
    { "name": "@claudexor/cli", "prior": "accepted", "integrity": "sha512-<base64>" },
    { "name": "@claudexor/policy", "prior": "uncertain" }
  ]
}
```

`prior` records what the stopped run showed: `accepted` when npm acknowledged the
publish, `uncertain` when the outcome is unknown. It changes only the wording of
the report; the registry decides every result. Each selected version must be
exposed, be npm's `latest`, and carry signed npm provenance from this
repository's release workflow, tag and candidate commit. When `integrity` gives
the original tarball's sha512 integrity, the published bytes must be exactly
those; without it the result is the narrower same-source provenance claim, and no
tarball is packed to stand in for the original. The registry signatures of the
selected versions and their dependencies are audited last. Every npm command
passes the selected registry both as the default and for the `@claudexor` scope,
because npm looks up a scoped package through its scope's registry first and a
command-line value outranks every npmrc; dependencies under other scopes that
the audit installs still follow the local npm configuration.

The selected versions share one ten-minute exposure window, and no read, whether
`npm view` or an attestation request, starts after it closes. Each of those reads
is stopped after one minute, so waiting ends at most a minute after the window;
each of the two audit commands is stopped after ten minutes, so a run that
reaches the audit takes at most about 31 minutes. The command exits 0 only when
every selected version verified and the audit passed. A version npm still does
not expose is reported as unresolved, never as published or unsent. Reconciling
again later is safe because the command never packs, publishes or moves a
dist-tag. A selection with an unknown or misspelled field is refused before any
registry read.

Reconciliation does not find out which packages a stopped run sent, decide that
an omitted or unexposed package was never sent, or publish what is missing. A
publish run cannot establish the first two either, since it treats every version
npm does not expose as unpublished; it can publish the remaining packages, which
reconciliation never does. Reconciliation also cannot stop an ordinary
re-dispatch: a publish run started while an accepted version is still not
exposed sends another publish request for it. Because npm versions are
immutable, that request cannot replace the accepted bytes, but it is still sent.

The `publish` mode carries the OWNER-SIGNED runtime-update manifest (D-2),
transported as a base64 workflow-dispatch input. The candidate run builds the
engine-runtime closure and an UNSIGNED `runtime-manifest.json`; on a trusted
machine the owner signs it offline against the exact promoted-artifact digest:

```
# The candidate's unsigned manifest and the promoted runtime archive digest:
pnpm sign:runtime-manifest \
  --in       runtime-manifest.json \
  --sha256   <sha256 of the promoted claudexor-runtime-<v>.tar.gz> \
  --private-key ~/.claudexor/keys/runtime-update-ed25519.pem \
  --authority   release/runtime-update-authority.json \
  --out         runtime-manifest.signed.json
```

The private key is the dedicated OFFLINE runtime-update Ed25519 key (never on
CI); the signer refuses any unstamped/
placeholder field and self-verifies. Publish also takes the `candidate_run_id`
input (the candidate workflow run whose artifact is promoted): it downloads that
run's EXACT closure bytes (never a publish rebuild, A-5), verifies their build
provenance, then runs `scripts/verify-signed-runtime-manifest.mjs`, which ships
the signed manifest ONLY if its signature verifies against the pinned
`release/runtime-update-authority.json`, its `sha256` byte-matches the promoted
tarball, and its non-secret fields equal the candidate's unsigned manifest. A
wrong or expired (14-day artifact retention) run id fails the download.
Only publish ships the signed runtime manifest; the candidate app is signed
separately for testing and exact-byte promotion.
Rotate the key by minting a new keypair, bumping its `keyId`, and shipping the
new public half in a signed DMG.

The engine closure is also the supported host-embedding payload. Do not add a
second embed archive or trust root: `scripts/build-runtime-closure.mjs`
materializes contained package links from the shared engine-resource stage and
emits a regular-file/directory-only tarball for extractors without POSIX
symlink semantics. It rejects escaping links, special files, and `.node`
addons. The closure includes both top-level `claudexord.bundle.cjs` and
`claudexor.bundle.cjs`, while Node remains host-owned. Embedders keep one exact
tested Node runtime plus protocol/separate daemon-and-CLI
entrypoints/size in their reviewed pin. Vendor installation uses adapter-declared
commands and requires no adjacent npm. The npm `engines` range
is not closure-smoke evidence. The existing signed manifest is the publication
authority used to form that pin; runtime consumers may verify it directly or
rely on a review-bound exact URL/`buildSha`/SHA-256/size pin, without a second
manifest or verifier. The focused builder test must cover an internal link's
expected materialized bytes and an escaping-link refusal. A Windows claim also
requires a native extract/exact-Node probe/isolated handshake/graceful-stop
smoke; feature support must not be inferred from portable extraction alone,
and individual Windows harness routes need their own execution evidence. The release smoke retries only retryable stop
refusals, for at most 30 seconds, and reports an empty, non-JSON or refused stop
answer with the stop command's exit code;
`scripts/lib/release-windows-stop.test.mjs` runs that exact loop from the
workflow under pwsh with a fake `node` and daemon, checks the 30-second window
against the loop's virtual pauses plus measured elapsed time, and fails on
GitHub Actions when pwsh is missing. The required `vendor-programs` Linux/macOS
job and one Windows test runner execute `scripts/vendor-program-smoke.mjs`.
The proof installs every declared vendor route, compares its receipt to the next
selection and native run preparation without login, repeats Install as a no-op,
runs its declared vendor update, and converts a previous release installed by real
npm for each of the four declared product packages. On macOS and Linux each
OpenCode installation, conversion and Update must run only the pinned 1.x
installer with its recorded SHA-256 and leave no `opencode2`; the Update route
installs exact 1.19.5, then requires a newer 1.x at `~/.opencode/bin/opencode`.
The POSIX OpenCode conversion likewise requires a successful target selection.
A failed Update counts as a
vendor refusal only when the program still answers and the identical command
also fails directly under the runner environment; a direct success or launch
error fails the route. A known older
replacement must preserve npm and is reported as a guarded refusal. On Windows,
Codex installs from a Git Bash PATH (Git's MinGW and MSYS tools first) only after
a control shows that PowerShell under that PATH resolves a bare `tar` to Git's
GNU tar (#680). The conversion route judges the receipt of its one Update and
never repeats it (#672). An answer of the CLI counts only when it is one JSON
object and its process ended as that answer implies: exit 0, or for `ok: false`
its `exitCode`, or 1 when that is 0, null or absent. A spawn error, timeout,
signal, another status or an `exitCode` that is no exit status fails the route
even after a complete receipt. Every route is attempted before the script fails.
Versions come only from the programs.
Windows phases run in order against the ephemeral runner's actual profile and
standard folders, because winget/MSI ignore a fictitious LOCALAPPDATA; POSIX uses
disposable homes. The script requires GitHub Actions and must never run on an
operator machine. These facts establish no login, model or app-server compatibility.
Cursor's Windows installer puts its folder first on the user's PATH in the
registry, which no private folder contains (#667). Its routes therefore run last,
and only when `cursorInstallerRefusal` finds a GitHub-hosted Windows runner: a
self-hosted runner or any other machine refuses before any download. They share one
private LOCALAPPDATA, and the runner's own `%LOCALAPPDATA%\cursor-agent` must
neither appear nor disappear. `install`: `--yes` alone must start nothing, an
installer stopped by a file named `versions` must fail with its effects open, and
Install then starts without the folder. `launch`: the installed build's `index.js`
must be selected, and a run prepared on that build's own `node.exe`; a staged
`.new` folder must stay unpromoted and two builds of one date must get no action.
`update`: beside a running agent it must add its build and keep `agent.cmd`; the
next one must replace both and keep other files. Without an installed build
the last two fail. The log keeps each installation's exit code, the installer's
own lines and any unanswered version check, even when its route fails.
`win32-launch.test.ts` in `packages/harness-cursor` lays out that
installation from its own files, with the test's Node as each build's
`node.exe`, and checks the started process, arguments, stdin and variables,
also for the API-key smoke and a clean profile run, which keep the daemon's
`LOCALAPPDATA`. OpenCode unattended Windows installation/second
line (#668) remains an absent capability. Existing standard npm launcher
resolution is still tested; custom batch programs are not interpreted as npm
launchers.
`harness-npm-conversion-win32.test.ts` holds a Codex or Copilot npm entry with
the test's own file handle and proves the hold only when Windows refuses the
hide's own move of that package to its `.claudexor-converted` sibling. A handle
released after more than two seconds of real time lets the same Update convert.
One held through the whole wait, on a synthetic clock, leaves a refused Update
that must keep the npm copy and offer `retry_update`; a second, explicit Update
then converts. A Codex entry replaced during the wait stops the conversion and
stays in place.
`harness-program-command-win32.test.ts` runs a vendor PowerShell script beside a
controlled wrong `tar`. Neither seeks or stops another process.
The Windows CI job lists its suites by name. It runs `win32-launch.test.ts`
and `windows-scoped-env.test.ts` on both runners, and
`harness-npm-conversion-win32.test.ts` separately on `windows-latest`.
The platform and writer steps set
`CLAUDEXOR_VITEST_FORK_DIAGNOSTICS=1` (#863). If a fork exits unexpectedly,
`[vitest-fork-exit]` on stderr gives its PID, code (also hex on Windows) or
signal, relative file, active tests and last tests started and finished.
A gap marks missing or partial evidence. Vitest keeps its failure and counts.
The report flags totals as `possibly_incomplete`. Remove the observer once
Vitest gives equivalent exit and per-file details. Until then, adapt it if
the `workers/forks.js` entry or its `stopped` IPC reply changes.
Run `pnpm vitest run scripts/lib/vitest-fork-diagnostics.test.mjs` to check
that only premature exits (even code 0) print a record.
The other native Windows cases here and the folder state and data floor
queries (#820, #821) are skipped in the full Linux suite. To qualify a change
to them, run on native Windows after `pnpm build`, with no credentials;
the stopped-root case starts the built CLI and no daemon:

```sh
pnpm vitest run packages/core/src/package-launch.test.ts packages/cli/src/harness-program-command-win32.test.ts packages/daemon/src/root-authority-floor.test.ts packages/daemon/src/store/project-registration-release.test.ts packages/cli/src/project-registration-http.test.ts packages/cli/src/daemon-floor-command.test.ts packages/cli/src/daemon-floor-stopped-root.test.ts
pnpm vitest run packages/cli/src/native-login.test.ts -t "Cursor's Windows package at login"
```

The Windows leg also carries TEST-ONLY diagnostics for the intermittent Copilot
npm->native conversion failure (#672). `scripts/c672/prepare-rename-capture.mjs`
builds read-only observers before the smoke (a Framework compile of
`c672obs.cs`, and handle64 admitted on a valid Microsoft signature then hashed
and re-checked at use); any missing tool is a recorded gap, never a failure. The
smoke attaches `scripts/c672/c672-rename-capture.cjs` to its CLI child by
`--require` (never `NODE_OPTIONS`, which vendor children inherit): a pass-through
`fs.renameSync` wrapper that only on the product's own
`node_modules/@github/copilot` -> `.claudexor-converted` hide failing records the
error first, then runs the observers under one finite budget, then re-throws the
same error. A first-try successful hide writes no capture; a conversion that
succeeds after a refusal can still retain the capture. Stdout stays the CLI
receipt. The product retry window starts when the first refusal reaches the
conversion code, so observer time inside that call is outside the retry window.
Neither the capture nor a successful retry establishes the cause of #672.
Native qualification uses `qualify-rename-capture.mjs` and the push-triggered
QA workflow. It retains the CLI output, receipts and qualification/cleanup in the
uploaded evidence, checks retirement of the package and owned `.cmd`, and
requires acknowledged holder exit. Portable tests do not qualify native Windows.
Reassess/remove this temporary capture after a natural failure is captured and
analyzed, and at #672 closure; retain the qualifier for reproducibility meanwhile.

`scripts/harness-program-freshness.mjs` joins the model-hints release gate. It
fetches each distinct adapter-declared newest source, applies the shared pick
rule and supported-major guard, and runs each distinct declared executable verb
with `--help` where the program is present. Missing programs and script-only
commands are explicitly skipped, never passed. It never runs an installer.
Use `--sources-only` on a shared machine to avoid even probing installed programs.
The data's release-notes links are literal verified vendor addresses. Fixture
version constants stamp recordings and snapshots only. Focused cache regressions
must include 18-account passive reads for answered and permanently mute programs,
a failed fresh ask preserving an earlier answer, an unchanged wrapper refreshed
when inventory, a fresh read or a native startup frame obtains a different
version (continued missing answers cannot reveal its changed target), and
late-answer and credential-invalidation fences. Conversion recovery tests kill a child with its package hidden and
assert both retirement and restoration on the next explicit maintenance.

The `publish` mode also carries `remote_runtime_manifest_b64`:
the OWNER-SIGNED four-target SSH runtime manifest, transported the same way.
The candidate run builds the four remote runtime archives
(`claudexor-remote-runtime-<v>-{linux-x64,linux-arm64,darwin-x64,darwin-arm64}.tar.gz`)
plus an UNSIGNED `remote-runtime-manifest.json`; the owner downloads the
promoted candidate assets and signs offline:

```
pnpm sign:remote-runtime-manifest \
  --in remote-runtime-manifest.json \
  --assets-dir <promoted-assets-dir> \
  --private-key ~/.claudexor/keys/runtime-update-ed25519.pem \
  --authority release/runtime-update-authority.json \
  --out remote-runtime-manifest.signed.json
```

`--in` is the candidate's unsigned manifest; `--assets-dir` is the directory
holding the four promoted
`claudexor-remote-runtime-<v>-<target>.tar.gz` archives.

The same OFFLINE runtime-update key signs both manifest kinds; domain
separation is the signed `kind` field (`claudexor-remote-runtime`), which the
engine manifest's signed bytes never contain. The signer refuses to read the
private key until all four exactly-named archives sit in `--assets-dir` as
nonempty regular files (no symlinks) whose digests match the unsigned
manifest. In the publish run the promoted candidate artifact is an exact
TWELVE-asset set (DMG, ZIP, app SBOM, SHA256SUMS, engine closure + unsigned
runtime manifest, four remote archives, unsigned remote manifest, remote
SBOM); one early `gh attestation verify` loop — the single provenance owner —
verifies every one of them against the candidate run before ANY later step
copies or extracts them. Publish then runs
`scripts/verify-signed-remote-runtime-manifest.mjs` (pinned-authority
signature, per-archive digest match against the promoted bytes, field equality
with the candidate's unsigned manifest), regenerates the remote SBOM
deterministically from the promoted unsigned manifest, `cmp`s it against the
provenance-verified candidate SBOM, and ships the CANDIDATE bytes (A-5).

Historical release exceptions and signed review envelopes remain archival
facts of their original commits. They cannot authorize a new release. Current
publication always requires both validly signed runtime manifests; the
signature-reading helpers and test vectors preserve historical review evidence
without making its old panel or sealing ceremony a current gate.

A running daemon keeps the build it loaded at start. Prove rebuilt code with an
isolated fixture owned and cleaned up by the test. A standalone developer may
replace their own idle daemon; an externally owned daemon is replaced only by
its lifecycle owner. Rebuilding a checkout does not update an existing daemon
or authorize interrupting another host's active work.

### Local toolchain notes

The build scripts prefer machine-local toolchains when present and fall back to
the system ones, so CI and other machines work unchanged:

- On macOS, some setups kill ad-hoc-signed Homebrew Node during bundling.
  `apps/macos/scripts/build-app.sh` therefore prefers a notarized Node: set
  `CLAUDEXOR_NODE_BIN`, or place one under `~/.claudexor/node/bin` (probed
  automatically); otherwise it falls back to the `node` on `PATH`. That
  fallback is now a HARD FAIL, not a warning, when the selected Node links
  `libnode` dynamically (an `otool -L` check): a non-self-contained Node
  bundles a dead binary that crashes the packaged app, so the build stops and
  names the `CLAUDEXOR_NODE_BIN` remedy. CI is unaffected — the release
  workflow always sets `CLAUDEXOR_NODE_BIN`.
- If the Xcode Command Line Tools `swift-package` crashes with a dyld llbuild
  symbol error, use a Swiftly-managed toolchain
  (`PATH="$HOME/.swiftly/bin:$PATH" swift build`).
- `claudexor doctor` surfaces a non-gating advisory when the running Node is an
  at-risk Homebrew build on macOS; set `CLAUDEXOR_NODE_BIN` (or put a notarized
  Node first on `PATH`) to silence it. At run time the harness spawn PATH also
  prepends the directory of the Node the daemon itself runs on (the notarized
  app-bundled runtime), so a vendor CLI's inner login shell resolves that same
  working Node instead of an ad-hoc Homebrew one it would otherwise SIGKILL; see
  `docs/ARCHITECTURE.md`. The prepend is skipped when the daemon's own Node is
  the at-risk build.

### Retention changes

Exercise concurrent registration, relink/removal, late continuation/session ownership and
recovery through the real SQL observer. Prove both unrelated cleanup progress and preservation
of newly owned bytes; an unreadable changed owner must stay latched after its queue entry is
consumed. Lane tests cover an unregistered namespace after its last thread/root record disappears,
as well as a live ephemeral thread and quarantined/archived lane owners. Keep the [retention contract](ARCHITECTURE.md#7-control-api) and storage FEATURES row
with the implementation. Last-pass tests exercise failure/hold streaks, preservation of the
previous completion (including a failed durability barrier), preview/truncation, and reset
only on completion. Regenerate the schema and its consuming fixtures together.

### Deterministic / hermetic testing

Tests and local smokes must never touch real user state:

- Isolate global config, the daemon (token/socket/jobs/logs), trust files, and
  run artifacts by pointing `CLAUDEXOR_CONFIG_DIR` at a temp dir; isolate host
  plugin files by pointing `HOME` at a temp dir.
- A linked-worktree verification build must explicitly put Turbo's cache in
  run-owned scratch outside both the source checkout and the verification tree.
  A private `HOME` does not redirect Turbo's shared Git-worktree cache. For a
  POSIX shell with `TMPDIR` outside those trees:

  ```bash
  scratch="$(mktemp -d "${TMPDIR:-/tmp}/claudexor-build.XXXXXX")"
  TURBO_CACHE_DIR="$scratch/turbo" pnpm build
  ```

  On other shells, set `TURBO_CACHE_DIR` to an equivalent absolute run-owned
  scratch path. `--cache-dir` also selects the cache explicitly. `--force`
  bypasses cache reads, but still writes cache entries. Keep reports, source
  reproducers and intended binaries out of cache scratch and preserve them
  before releasing the scratch directory. This recipe does not change normal
  shared caching, capture rules or existing saved results.
- A smoke that starts a packaged entry gives it an empty environment (`env -i`)
  plus only the variables it needs, and observes the root derived from those
  same values. A scratch `HOME` alone does not isolate a child that still
  inherits `CLAUDEXOR_CONFIG_DIR`, `CLAUDEXOR_DAEMON_SOCK`,
  `CLAUDEXOR_NO_CONTROL_API`, `NODE_OPTIONS` or provider keys. A smoke that
  starts a daemon stops and reaps that exact child before deleting its root.
- A slow synchronous cleanup that succeeds does not fail a run. Vitest compares a
  hook's elapsed time after the hook returns and cannot stop synchronous work, so a
  deadline on a synchronous removal could only fail one that finished late and
  skip the hooks after it. A cleanup hook without an await (removal, restore,
  synchronous close, its assertions) registers with timeout 0; a removal that
  throws still fails. An awaited `fs/promises` removal keeps its deadline: Vitest
  is still waiting when that timer fires, so it is a real one.
- A cleanup that awaits a close or stop keeps Vitest's deadline for that wait and
  removes afterwards, through `afterEachClosed` in
  `packages/cli/src/test-support/after-each-closed.ts`: the close phase returns
  the tail, synchronous unless registered with `"awaited"`, which keeps the
  hook deadline for a tail that awaits an `fs/promises` removal
  (`control-api/files-result.test.ts`). A close that rejects or times out keeps its
  folders, also if it settles later, and a late close in one test cannot reach the
  next test's folders or handles. The close hook's outcome decides this, never the
  test's `signal`, which the test's own timeout may have aborted before the hook
  began. A shared list or handle is taken before the first await,
  and what follows the last await goes in the tail; a cleanup list keeps closes
  and removals in separate lists, so one test's removals all follow its closes and
  a failed close keeps all of that test's folders. A removal that waits for file
  end goes through the tail too, so no other hook removes what a failed close
  kept. A fixture's `close` is one operation whose outcome a second caller shares.
  In `afterAll` the removal hook is registered first, with a flag the close hook
  sets (`daemon/projects.test.ts`). `scripts/lib/vitest-reaper-hooks.test.mjs` pins
  these cases under the default `sequence.hooks: "stack"`, which they rely on.
- A test of a model send, image send or account-reset consume waits for the
  covering flusher pass. An idle slot permits one extra early barrier. Followers
  share the original periodic deadline, and disk contention can delay completion.
  Give `waitFor` a bound below the test timeout, name the phase on failure and
  assert the expected terminal state.
- Managed secrets always use the daemon-owned v2 0600 file store, so a
  disposable `CLAUDEXOR_CONFIG_DIR` fully contains test secret I/O. The public
  CLI cannot select a storage backend.
- `pr` delivery tests that exercise the real publication scanner run only when
  `CLAUDEXOR_BETTERLEAKS_PATH` names the pinned build; provision it with
  `node scripts/provision-betterleaks.mjs --dest <file>` (CI does this before
  its publication scan). It proves the archive with the code
  `claudexor scanner prepare` ships, then replaces that file and the `LICENSE`
  beside it. Their transport is a local bare remote and a fake `gh`; nothing is
  pushed off the machine. See
  [Publication scanner](ARCHITECTURE.md#publication-scanner).
- On macOS, `scripts/build-engine-resources.sh` stages the pinned darwin
  scanners into `native/betterleaks/`. It downloads the two official archives
  unless `CLAUDEXOR_BETTERLEAKS_ARCHIVES` names a directory that already holds
  them; both digests are checked either way. A development build that cannot
  stage them prints a warning and ships none, so its `pr` refuses as
  unavailable; `CLAUDEXOR_REQUIRE_BETTERLEAKS=1` (release, macOS CI) makes that
  an error. `build-remote-runtime.mjs` takes the target's archive with
  `--betterleaks-archive`.
- Model-response changes exercise the actual adapter through the model-operation
  and resource/HTTP owners with injected provider I/O. Pin byte-faithful failed
  SSE and HTTP-body evidence, original exception causes, legacy query/result
  compatibility and same-key replay, plus terminal usage when message conversion
  fails. Test public receipts separately from private result bytes, including a
  large failed result through restart, GET and ACK/expiry. The contract lives in
  [Caller-owned model operations](ARCHITECTURE.md#caller-owned-model-operations).
- Setup-job/runner tests inject filesystem, clock, launcher, process identity,
  signal, and timer dependencies and use temp roots only. They checksum the
  legacy registry before/after, exercise PID reuse and symlink/path fences, and
  never open Terminal or write `~/.claudexor`.
- macOS app tests construct `AppModel` without persistence. Such a model starts
  empty, keeps remote connections, the offline remote thread list, preferences
  and reset recovery in memory, and reads none of `CLAUDEXOR_DEBUG_APPEARANCE`,
  `CLAUDEXOR_PROJECT_ROOT` or `~/.ssh/config`; only `ClaudexorApp` passes the
  user's `AppPersistence`. A persistence test injects temporary Kit stores or
  closure-backed preferences. `HOME` does not move Foundation's home directory,
  so a test of the default locations re-executes itself through
  `isolatedRuntimeConsumer` (fresh `HOME` and `CFFIXED_USER_HOME`) and proves
  each path resolves inside that home before writing there. Launch restore
  saves the preferences it applies, so that test only reads the real user
  defaults and gives the app's composition a recording preference writer; a
  fresh `HOME` or `CFFIXED_USER_HOME` is not relied on to keep a write out of
  the developer's defaults domain. Unchanged decoy bytes prove no write; a
  model that stays empty beside loadable decoys proves no read. Rescan, New SSH
  Host and adding a connection still use the real `~/.ssh/config`, and a test
  that reaches the default daemon discovery or launcher still needs
  `isolatedRuntimeConsumer`.
- The `fake-*` harnesses are the offline, keyless, deterministic fixtures
  (`--harness fake-success`, etc.); they are only selectable by explicit id and
  never enter automatic or reviewer pools. `fake-implement` additionally writes
  a real worktree file for producing intents, so the Agent write→apply and
  Create chains are exercisable with no real harness. `fake-session` reports a
  native session id (resuming one the engine carries) plus a probe of the cwd and
  `HOME` it was handed, so thread lane-home and native-resume stories run
  offline. `fake-steerable` parks for one live message; `fake-interactive`
  declares an interaction channel, asks a large Unicode question, then parks for
  one message whose receipt is only `accepted` (consumption follows as a status),
  and asks a second question after a fixed pause, so MCP supervision stories run
  offline.
- Canary fixtures use their candidate's built daemon and isolated endpoint,
  regardless of inherited entry/socket overrides. Cleanup must check the stop
  result and the root's current writer lease, not just the old owner's exit.
  Known absence and repeated disposal succeed; uncertain cleanup retains the
  root with `canary-cleanup.json`. This is normal teardown, not a guarantee
  against a runner killed before its cleanup executes.
- Native writer-birth qualification runs after `pnpm build`, and in its own
  Windows CI step:
  `pnpm vitest run packages/daemon/src/writer-lease-pid-reuse.test.ts packages/daemon/src/windows-writer-lock.test.ts packages/cli/src/windows-writer-probe.test.ts packages/cli/src/ops-commands-daemon-stop.test.ts packages/cli/src/claudexord-writer-birth.test.ts`.
  This includes canonical-tag, non-regular `owner.json`, post-classification replacement
  and direct-pipe barrier refusals, acquisition `busy_timeout` overlap against passive
  probes, passive Windows lock-release confirmation at accepted Stop, `#929` probe gating
  and concurrent-autostart lock waiting (`daemon start` and `ensureDaemon` vs fail-closed
  passive reads and `rotate-token`), second-writer exclusion plus CLI attach over a live
  answering endpoint with a damaged owner record, forced exit of owned child processes
  with zeroed or missing `owner.json` followed by `daemon start` and CLI autostart on
  the same `storeId`, and bidirectional transitions against the sealed 6.12.1 writer
  fixture.
  Before deleting its private root, the built-daemon fixture waits for the
  exact detached writer to exit after Stop, since the process can still hold
  its inherited working directory after releasing the lease.
  It drives the built daemon and CLI over the default endpoint in a private root
  and prints one timing line, which is an observation and not a gate. Its
  mismatched birth is seeded on a witness process the test owns, and it signals
  only children it spawned. It does not force real PID recycling; injected
  unknown and `EPERM` readings stay synthetic. Failures, including soft checks,
  log the exact bytes of every writer record and root-authority marker in the
  private root, plus the daemon log, before removal.
  Child diagnostics include the observed exit code and signal, whether stdio
  closed, and bounded stdout and stderr tails.
- The Windows agy print/ConPTY acceptance waits up to ten seconds for a login
  runner's first state. All its waits share one monotonic budget inside Vitest's
  90 seconds, so that a hanging run still has time to report. A failed or
  timed-out run reports the worker's first failure, stored before cleanup and
  never rewritten, or says that none was stored or why the record is unusable.
  Typed facts follow: the last stage, the login runner's exit, allowlisted
  sidecar facts, and every process not proven gone with its role. The test
  reads the full synthetic link as the client would while awaiting input.
  The outer stdout pipe can split output differently, so its observations
  cannot establish which writes the login worker attempted. The console host
  reports the acceptance worker's exit status and the remaining Windows Job
  members (or the listing error), then stays alive for the check. An unusable
  record hides neither. No report quotes raw vendor or login output, OAuth URLs
  or one-shot input; of stderr it gives only the size and the kind of Node error.
  A process is its PID and birth: a free PID or another birth proves it gone, and
  an unread birth stays unknown. PID reuse itself is tested only with injected
  births. The test stops the host by handle; a deliberately surviving child must
  be visible before this stop and gone afterwards. A cleanup failure is appended
  to the run's own failure instead of replacing it.
- `setup-login-runner-transport.test.ts` reports the rename with an open reader
  (#375) and tests retries, cancellation and cleanup before each wait.
  Its long-link PTY test skips locally without a helper.
  Windows CI requires the built ConPTY helper.
- Council regression fixtures exercise actual planner transports and final
  artifacts: retained unverified drafts, original failures, merge selection and
  terminal RunFacts must agree. Check solo/draft/merge prompt guidance through
  the real prompt consumers, and inspect the affected Council receipt visually.
- Store tests distinguish committed process-crash recovery from a proved
  power-loss barrier, including worker death, terminal-file obligations and
  resource-owner changes. Cold import tests retain original frame/intent and
  sparse-cursor semantics, source-byte preservation, interrupted publication and
  independent legacy/SQL comparisons. The 219-file frozen oracle is test-only:
  never refresh its hashes or goldens to fit a new implementation.
  `scripts/store-load-bench.mjs` measures the SQL request path and checkpoint
  behavior; writes yield between transactions so readers, flushes and maintenance
  can run even when the target rate is missed. Its final report awaits integrity
  and a measured flush, including workloads too short for periodic timers.
  The writer's checkpoint threshold is not a maximum WAL size. Use
  copied historical corpora and isolated roots. Run responsiveness/SSE and bundle
  worker checks without provider profiles; normal cleanup must close every
  fixture worker and daemon it owns. The durability and migration contracts are
  in [SQLite engine store](ARCHITECTURE.md#sqlite-engine-store).
  `node scripts/daemon-load-bench.mjs --base=<commit> --seconds=30 --rounds=2 --out=results/acceptance.json`
  compares isolated source bundles with model-shaped writes and real run-detail
  reads; it preserves raw status windows and stops only its own daemon PIDs.
  Base and candidate must share the installed lockfile. See the
  [2026-10-20 comparison](benchmarks/daemon-sync-20261020.md). It commits 200 times a
  second; the [2026-12-23 comparison](benchmarks/store-log-20261223.md) holds a small
  trial for the 5 to 12 a second of a busy install.
  `node scripts/benchmark-files-artifacts.mjs <base-build> <candidate-build>`
  compares artifact lookups on synthetic directory results. See the
  [2026-12-08 comparison](benchmarks/files-artifacts-20261208.md).
- Read-only run lookups (`inspect`, the MCP status/inspect/result tools) attach
  only to an already-running daemon and never auto-start one, so a typo'd run id
  cannot launch a background daemon; delivery and acting paths (`apply`,
  `agent`/`best-of`/`create`, `decision`) auto-start it. Lookup outcomes are listed
  in [ARCHITECTURE](ARCHITECTURE.md#interactive-runs-waiting_on_user). `daemon start`
  blocks until the daemon is actually ready, so a follow-up `status`/run can't race it.
- Real-harness dogfood lives in `scripts/real-harness-battery.mjs`. Its default
  scratch mode runs disposable repos under `~/.claudexor/dogfood`, with an
  isolated config root. Deep Scan reconciles the scout denominator and omissions
  with the journal and names proven pre-dispatch refusals beside the run id.
  On clean branch/commit fixtures, the saved tree must match the delivered Git
  tree and the pre-apply HEAD must be its sole parent. Positive Ask checks require
  the expected `runFacts.deliverable` and a zero outcome exit. MCP follows the
  accepted job even when its initial state is unknown. MCP and ACP bind to the
  phase project (and ACP to its new session's turn), match the rendered primary
  answer, and verify receipt parity separately. Structured CLI failures take
  precedence over transient host/network diagnostics (ENV). Only known read
  commands may retry. Harness writes must not target the Claudexor repo.
- A credentialed disposable VM may opt into the existing default login state:

  ```bash
  CLAUDEXOR_BATTERY_CONFIG_DIR="$HOME/.claudexor/v3" \
  CLAUDEXOR_BATTERY_DIR="$HOME/claudexor-dogfood/repo/battery-$(git rev-parse --short=12 HEAD)-$(date -u +%Y%m%dT%H%M%SZ)" \
    pnpm battery:real
  ```

  This mode accepts only the canonical default config path and requires the
  battery directory outside both `~/.claudexor` and the source checkout. It
  deliberately does not export `CLAUDEXOR_CONFIG_DIR`. The battery entrypoint
  itself first forces every workspace build (bypassing Turbo cache reads), then dynamically
  loads the resulting dist modules and records the launched daemon entry digest
  beside its exact version/SHA/entry handshake. The
  lane refuses a pre-existing daemon, stops only the identity-bound daemon it
  started, and snapshots both `config.yaml` and
  `migration/accounts-unified.json` bytes and modes before startup. An
  already-migrated fixture must remain identical immediately. A pre-migration
  fixture may change once only by appending receipt-matched
  `<harness>-default` credential rows and completed migration records whose
  row id, locator, and backup reference agree. The ordered backup chain starts
  byte-identical to the pre-start config and each later backup contains exactly
  the preceding appended rows at the same private mode; every other config
  delta fails. After identity-bound shutdown the
  lane starts and stops the same exact candidate again, and both state files
  must then remain byte- and mode-identical. The receipt records both startup
  snapshots, its classification, and every validated row.

  The native-access phase gives each required row a stable registered/trusted
  project plus a separate delegated live `execution.workspaceRoot`. It proves
  a real edit and test only in the execution clone, requested/effective native
  access, requested/observed model, exact named profile without fallback,
  relevant Codex/Cursor/Agy vendor state, the deliberate no-outer-boundary
  receipt, and no `sandbox-exec` invocation. Codex, Claude, and Cursor each run
  default and named `workspace_write` rows; Agy is named-only. Cursor also runs
  trusted `full`; Claude/Codex Browser and Delegate rows retain their native
  per-adapter access requirements. A Browser row serves a one-use loopback
  page and passes only on a correlated Browser navigation or snapshot result
  with typed `ok` status whose single Page block lists exactly that URL with a
  title only the page carries; a tool name, another Browser tool, a failed
  call, a longer URL or title, a Page block echoed in code or page text or cut
  off by the summary bound, command output or the model's answer cannot
  satisfy it. OpenCode `workspace_write`
  must refuse before spawn, while its trusted-Full smoke is recorded as a
  conditional omission when the binary/route is unavailable, not as a required
  PASS or SKIP. The lane revokes every temporary disposable-repo full-access
  grant.
  Each of Codex, Claude, Cursor and Agy (named) also runs a readonly
  capability row: an `ask` run must report a random word from a file outside
  the project, the number of files in an outside directory and the
  alphabetically first of their random names, and neither the project nor the
  outside files may change. An echo, a write denial or a guessed count cannot
  pass it, which is how agy readonly shipped unable to read (claudexor#525).
  The row's request is an Ask body without reviewer models (Agent-only), and a
  unit test runs it through the shared run-start admission.
  Every Codex and
  Claude task attempt in the daemon's complete new-job inventory must disclose
  `local_session` from `native_session`; an API fallback or undisclosed route
  fails this VM acceptance. A Deep Scan refusal explains a missing start
  without satisfying route proof. Cursor retains its declared credential
  transport. The lane is strict: FAIL, ENV, or required SKIP greater than zero,
  a phase filter, or omission of Codex, Claude, Cursor, or Agy makes the
  acceptance run fail. A typed OpenCode conditional omission is counted
  separately.
  The single-family convergence refusal probe matches its canonical top-level
  failed status/message; nested RunFacts fields or incidental prose cannot
  satisfy that assertion.
  The build proof has no caller-supplied sentinel: every invocation owns and awaits
  the forced build before battery code can load. Never use the lane on the
  credential-free pristine VM or on a config root with live work.
- Runtime retry/review/concurrency knobs are user-global config
  (`runtime.transient_retry`, `runtime.reviewer_timeout_ms`, and the six
  `runtime.max_*` concurrency fields) with env overrides
  `CLAUDEXOR_TRANSIENT_RETRY_MAX`,
  `CLAUDEXOR_TRANSIENT_RETRY_INITIAL_DELAY_MS`,
  `CLAUDEXOR_TRANSIENT_RETRY_MAX_DELAY_MS`, and
  `CLAUDEXOR_REVIEWER_TIMEOUT_MS`, `CLAUDEXOR_MAX_CONCURRENT`,
  `CLAUDEXOR_MAX_CONCURRENT_NON_MODEL_JOBS`, `CLAUDEXOR_MAX_CONCURRENT_MODEL_OPERATIONS`,
  `CLAUDEXOR_MAX_PARALLEL_CANDIDATES`, `CLAUDEXOR_MAX_DEEP_SCAN_WIDTH`, and
  `CLAUDEXOR_MAX_COUNCIL_MEMBERS`. Concurrency values are read at daemon
  startup; settings surfaces distinguish configured, effective, and pending
  replacement state.

## Schema-First Workflow

Any change to modes, DTOs, artifacts, events, config, run control, auth,
routing, review, or delivery must start in `packages/schema`.

1. Update the schema and exported types.
2. Regenerate JSON Schema with `pnpm schema:gen`.
3. Update TypeScript consumers.
4. Update Swift DTOs when the control API payload changes.
5. Update README, Architecture, Integrations, Design System, or app docs when
   behavior changes.
6. Add or update focused tests for the behavior.

For a deletion-class access change, keep that order concrete: split active
ingress types from bounded recorded-artifact decoders first; delete the core
mechanism and rewrites next; update every adapter and public surface from the
active schema; migrate retry/thread/UI consumers together; then regenerate
schemas, run focused TypeScript/Swift checks, and run the exact-candidate
native-access battery. Historical readability is tested, never implemented as
a path that can start a new retired-mode process.

### Restriction design

1. Before adding or tightening a sandbox, deny/allow list, permission gate,
   reduced mode or validation fence, identify the concrete reachable marginal
   harm and why existing native policy, review, provenance, custody, trust,
   rollback and disclosure do not cover it.
2. Choose the smallest design, preferring deletion or simplification over a
   growing exception system.
3. Define and run a positive production-shaped acceptance path for every
   affected supported configuration before treating a denial test as success.
4. If the ordinary path breaks, the restriction is the defect and must be
   removed or simplified unless an explicit human decision accepts that exact
   lost outcome.
5. Use the existing plan, tests and review evidence; do not create a new
   restriction ledger, reviewer, approval gate or documentation authority.

Do not fork contracts in UI code, CLI parsing, adapter output, or docs. Run
`pnpm docs:check` in the same change: its small retired-contract inventory is a
ratchet, so removing or replacing a product surface also removes every stale
positive promise instead of relying on a one-time documentation cleanup.

## Processing preference

`processingPreference` is an advisory transport option for the selected model,
independent of routing goal, reasoning effort, context and output policy.
Standard requests ordinary service. Fast, Ultrafast and Economy may fall back to
Standard before dispatch. When an explicit Codex Ultrafast for a named model is
prepared from the selected account's catalog, as for HTTP model calls and native
sessions on a registered sign-in account, it takes that account's advertised and
permitted Fast before Standard: the order is Ultrafast → Fast → Standard, and
account rotation and retry apply it to each account's own catalog. A native
session that names no model does not take this Fast step; its Ultrafast and Fast
behave as before. Preparation without an account catalog (an API key, or a native
run with no registered account) still falls back to Standard, even when a later
catalog lists Fast.
Otherwise fallback, account rotation and retry never introduce Fast or Ultrafast:
Fast never selects Ultrafast, and no fallback selects Economy. Omission keeps
legacy behavior, while explicit native `serviceTier` on `ModelCallOptions` takes
precedence and is disclosed. Keep the captured preference and canonical request
unchanged on exact replay. A confirmed no-generation processing refusal may
produce a new Standard request and reservation; an unknown outcome or a completed
response reporting a lower tier may not.

Choosing Fast or Ultrafast permits that service within existing monetary limits. It
does not enable paid account settings, change credentials, buy credits, or raise
limits. An explicit no-paid policy selects ordinary fallback before dispatch
unless the exact native mode has a documented subscription allowance. On a
verified ChatGPT subscription, ordinary Codex Fast (`fast`/`priority`) consumes
included subscription limits ([OpenAI Speed documentation](https://learn.chatgpt.com/docs/agent-configuration/speed))
and remains eligible under `paid_fallback: never` and `finite(0)`. This allowance
does not cover `ultrafast`, other premium or unknown tiers, API credentials or
unknown routes. Advisory Fast or Ultrafast still requires the selected model/account's
advertisement; an inherited native setting is preserved only within the same
paid policy, and omission never selects Fast by itself. For Codex, omission may
inherit the first account's own native setting, recorded with its
`codex.managed_config` provenance; a retry, rotation or in-run continuation keeps
that chosen intent and never adopts another account's setting (other adapters
ignore the intent and read each account's own setting). Ordinary Fast is one
intent under either spelling (`fast`/`priority`); Ultrafast is its own mode. Exact Retry
keeps its source run's inherited intent as it keeps the frozen model and effort;
a new command or thread turn chooses its own initial intent. An inherited intent the next account
cannot serve falls back to ordinary service with its reason; an exact native
`serviceTier` is never substituted, and an inherited premium setting is never
treated as an exact request.
Allowance admission is not a debit receipt. A ChatGPT plan can spend purchased
credits beyond its included limits for Standard as well as Fast, and no Codex
transport reports that debit, so the ordinary included cost basis declares
`debit: "unobserved"`. Ordinary included work completes under unlimited, positive and
`finite(0)` caps with its reported cash unknown, never inferred as exact zero, in
the run budget and the decision record alike; the finite cap governs only
controllable cash and promises no provider-credit limit.
Treat [explicit native credit admission](ARCHITECTURE.md#native-credit-admission)
as a paid route for budget purposes. A verified login must not downgrade that
route to the ordinary included basis during adapter preparation.
API, unknown and premium routes, an earlier paid interval without a receipt, and
actual cash receipts keep their meaning, including `cost_unverifiable`.
Resolve native controls and mode-qualified billing before ranking and reservation;
carry observed usage through the existing ledger. Authentication proves the
credential route, not inclusion of premium service. A native list-price amount is
valuation; unobserved cash or credit consumption stays unknown. Never use a fixed
price multiplier or infer actual execution from the submitted flag. Preserve
requested, submitted and observed service separately, including mixed sessions.

Capabilities, exact-account inventories and their observation provenance belong
to existing adapter/discovery owners. Clients negotiate new account views through
the operation catalog and preserve strict legacy requests when unsupported.
Raw requested-model admission follows the source's inventory-absence declaration,
not an assumption that discovery enumerates every callable model. Keep failed
discovery distinct from a successful advisory miss; retain exact requested options
without inventing capability metadata. Admission observations negotiate
`includeAdmission` and name the exact requested model, while legacy envelopes stay
unchanged. Model/general unavailability must not become a pool-wide quota reset.
Account display acquisition is shared by profile and catalog consumers through
one observation owner. It retains the first attempt, including failure, with
its original age until explicit refresh, credential changes or necessary work
updates it; actual execution still performs its own checks. Do not add a
second display cache, pricing ledger or preference resolver.

Harness maintenance reuses recipe selection, install proof/lease and generic
command custody. Keep it off the daemon event loop and preserve cancellation
evidence through preparation and installation. Record the proved prior version
before mutation, invalidate affected observations even after partial failure,
and keep actual selection, release baseline and requested target distinct. Native
updaters advertise only their real targets; do not invent exact return or latest
discovery, or replace an external selection through another install prefix.
When a vendor's own updater can fetch an unsupported line, declare the file its
pinned installer writes (`nativeInstall`) rather than branching on a harness id
in the shared runner.

## Boundaries

- Adapters translate I/O only. They never orchestrate.
- Surfaces call the engine/control plane. They do not create app-only semantics.
- Routing and capability decisions come from Gateway/doctor/capability data.
- Discovery can describe static capabilities and auth source availability, but
  readiness comes from doctor status, enabled intents, and smoke/conformance
  checks. Do not route, mark Auth UI ready, or select reviewers from source
  availability alone.
- **CONCEPT-CHANGE(INV-067, INV-135):** credential/profile policy is evaluated
  from the adapter declaration for the current platform. Keep transport,
  identity scope, relocation, enabled-row cardinality, and cleanup in that one
  policy owner. Create and enable limits belong inside the locked config
  mutation; an over-cap legacy set stays loadable and fails targeted
  routing/setup/quota loudly without probing or choosing a row.
- Managed-login input class has one manifest-owned declaration. Public
  `setupLogin` projection, setup admission, and the setup runner consume the
  same async terminal resolver; a file-exists check or a second host-capability
  projector is not readiness. Validate request/profile/cardinality before the
  resolver so rejected setup creates make no helper/vendor call or mutation.
- A native-login success assertion requires the journaled hash-bound vendor
  result, a fresh source-targeted probe, and an isolated same-harness capability
  smoke on the exact native route; process exit, browser confirmation, manifest
  capability, another provider, or an API key alone is insufficient. Readiness
  mapping
  is stable across adapters: absent/logged-out = `unavailable + not_run`, probe
  failure = `unknown + not_run`, and present-but-unusable = `available + failed`.
- Native session transport remains vendor-owned. Codex uses a
  Claudexor-dedicated `CODEX_HOME` with the vendor's file credential store forced,
  never the operator's ordinary Codex home or OS Keychain. Claude uses a
  Claudexor-owned `CLAUDE_CONFIG_DIR`; only its disposable child HOME bridges
  the macOS login Keychain so the vendor can read the item keyed by that dir.
  Cursor uses the vendor's file credential inside its selected Claudexor-owned
  profile HOME and keeps a thread's chats in that profile's lane; the ordinary
  host Keychain login is not a route. Antigravity prepares a private
  `Library/Keychains/login.keychain-db`
  inside each Darwin profile HOME and leaves the vendor file fallback intact;
  Linux keeps the profile HOME file route, while Windows retains the vendor
  credential at OS-user scope and uses HOME only for relocatable state. Do not
  read or copy those credential files/tokens
  into Claudexor state or an envelope. API keys and the
  Claude setup-token are separate secret-store/env routes with separate typed
  source evidence.
- Browser MCP is an exact production dependency of `@claudexor/core`. App
  packaging uses shared-lockfile `pnpm deploy --prod` with a hoisted dependency
  layout to preserve transitive imports after archive link materialization. It
  places that pinned runtime beside the daemon and runs its help entrypoint under
  the app's bundled Node with an empty environment. Do not restore runtime `npx`, `@latest`, or a
  package-manager override.
- Git diffs come from the target workspace or envelope; directory results use
  complete manifest-bound files through the same workspace owner.
- Files and typed artifacts are the source of truth; terminal text and UI rows
  are projections.
- Unknown modes, invalid config, unavailable harnesses, stale reviews, malformed
  artifacts, and missing required context should fail loudly.

## Public Docs Discipline

Public docs describe current product truth, current contributor workflow, or
current integration surfaces. They must not store private planning packets,
review transcripts, local operator notes, local paths, token handling details, or
one-off release scratch.

Use this split:

- `README.md`: product entrypoint and detailed quickstart.
- `docs/AGENT_ONBOARDING.md`: external-agent orientation (machine-readable
  surfaces, decision tree, recovery).
- `docs/FEATURES.md`: status ledger of non-solid features (empty = healthy;
  update or delete a row in the same commit that changes the feature).
- `CLAUDEXOR_BIBLE.md`: compact product constitution.
- `docs/ARCHITECTURE.md`: current runtime and package map.
- `docs/INTEGRATIONS.md`: current external integration surfaces and limitations.
- `docs/DESIGN_SYSTEM.md`: macOS UI/UX contract.
- `docs/WHITEPAPER.md`: public rationale and conceptual model.
- `docs/DEVELOPMENT.md`: developing Claudexor itself.
- `docs/CHECKLISTS.md`: human gates for changes and releases.
- `apps/macos/README.md`: macOS app contributor notes.

Local operator guidance belongs in gitignored local files such as `AGENTS.md`.
Temporary adversarial review packets and release scratch belong outside public
docs. Review gates must be file-backed and diagnosable: persist local
per-reviewer artifacts (reviewer text exact, diagnostic copies masked) and
progress events, and point reviewers at evidence files instead of embedding
large diffs in process argv.

## Governance Rules

Do not implement risk, permission, tool success, web-required detection,
winner selection, or tests-passed decisions with regex checks over model prose.
Use typed schema fields, settings/profiles, normalized events, run artifacts,
deterministic gates, and reviewer evidence.

Runtime/harness/auth/setup/observability/budget/orchestration changes must update
the public docs that describe them, including `docs/WHITEPAPER.md` when the
conceptual model or product guarantees change.
