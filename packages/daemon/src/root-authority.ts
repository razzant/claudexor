/**
 * Persistent root-authority barrier for a shared data root (issue #165).
 *
 * D1: before ANY journal recovery or destructive startup work, the fixed
 * daemon publishes a permanent, legacy-opaque barrier at the canonical writer
 * address. The barrier is a lease DIRECTORY carrying `root-authority-v2.json`
 * and NO top-level owner.json, so a pre-fix claimant's owner parse fails
 * closed forever — it can neither adopt nor quarantine the address. The
 * barrier is never removed, including on clean shutdown: a failed fixed
 * candidate leaves a protected recovery/offline state instead of reopening
 * the process-reaping race.
 *
 * D2: the barrier record persists two SEPARATE facts — the writer protocol
 * epoch (pre-fix and newer-than-supported epochs are refused) and the
 * semantic version floor of the last fixed runtime that PROVED it could
 * serve (strictly lower fixed versions are refused; equal versions contend
 * normally — build SHA/entry path are evidence, not ordering).
 *
 * D3: an already-running pre-fix contender that passed its dead-owner check
 * before this barrier existed cannot be retroactively revoked — a LIVE flat
 * owner refuses this candidate through the shared lease machinery. Migration
 * of an owned flat generation is an in-place atomic owner replacement: the
 * owner record is atomically swapped for an unparseable migration sentinel,
 * so the address is never absent and never carries a dead parseable owner.
 * This module makes no stronger claim.
 *
 * D4: authority follows the data root. The barrier anchors at the canonical
 * DEFAULT socket address of the daemon root even when the serving socket
 * spelling differs, so every fixed runtime sharing one
 * CLAUDEXOR_CONFIG_DIR/daemon root contends on one root authority.
 *
 * This module builds ON the writer-lease owner (single-writer acquisition,
 * owner classification, stale quarantine) and never re-implements liveness.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { ProcessIdentityReader } from "@claudexor/core";
import { compareRuntimeSemver, isRuntimeSemver } from "@claudexor/util";
import { canonicalDefaultSocketPath } from "./token.js";
import { WindowsWriterLock } from "./windows-writer-lock.js";
import {
  acquireDaemonWriterLease,
  inspectDaemonWriterLease,
  resolveWriterLeaseFilesystem,
  writerLeaseAnchorPath,
  writerLeasePath,
  ROOT_AUTHORITY_MARKER_FILE,
  type DaemonLeaseOwner,
  type DaemonWriterLease,
  type DaemonWriterLeaseDependencies,
  type DaemonWriterLeaseFilesystem,
} from "./writer-lease.js";

export const ROOT_AUTHORITY_SCHEMA_VERSION = 2;
/** First fixed writer-protocol epoch. Pre-fix runtimes have no epoch at all;
 * a record with a lower OR higher epoch than this build supports is refused. */
export const ROOT_AUTHORITY_EPOCH = 2;

export interface RootAuthorityRecord {
  schemaVersion: typeof ROOT_AUTHORITY_SCHEMA_VERSION;
  epoch: number;
  /** `vacant` until some fixed runtime proved it could serve this root;
   * `served` afterwards (with `floor` recording that runtime's version). */
  state: "vacant" | "served";
  /** Semantic version of the last fixed runtime that proved it could serve. */
  floor?: string;
}

export type RootAuthorityRefusalCode =
  | "root_authority_unreadable"
  | "root_authority_epoch_unsupported"
  | "root_authority_floor_regression"
  | "root_authority_candidate_invalid"
  | "root_authority_grant_stale";

function rootAuthorityRefusal(
  code: RootAuthorityRefusalCode,
  message: string,
): Error & { code: RootAuthorityRefusalCode; status: number } {
  return Object.assign(new Error(message), { code, status: 409 });
}

export type RootAuthorityStatus =
  | { status: "absent"; markerPath: string }
  | { status: "valid"; markerPath: string; record: RootAuthorityRecord }
  | { status: "invalid"; markerPath: string; reason: string };

function parseRootAuthorityRecord(raw: string): RootAuthorityRecord | string {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return "marker is not valid JSON";
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "marker is not a JSON object";
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== ROOT_AUTHORITY_SCHEMA_VERSION) {
    return `marker schemaVersion is not ${ROOT_AUTHORITY_SCHEMA_VERSION}`;
  }
  if (!Number.isSafeInteger(record.epoch) || (record.epoch as number) <= 0) {
    return "marker epoch is not a positive integer";
  }
  if (record.state !== "vacant" && record.state !== "served") {
    return "marker state is not vacant/served";
  }
  if (record.floor !== undefined && !isRuntimeSemver(record.floor)) {
    return "marker floor is not an x.y.z semver";
  }
  return {
    schemaVersion: ROOT_AUTHORITY_SCHEMA_VERSION,
    epoch: record.epoch as number,
    state: record.state,
    ...(record.floor !== undefined ? { floor: record.floor as string } : {}),
  };
}

/** Fail-closed barrier read: only a physically missing marker is `absent`.
 * C9c: the marker is validated like the startup-diagnostics target — a
 * symlink, a multi-linked file, a foreign uid, or group/other-accessible
 * permissions cannot carry root authority. */
export function readRootAuthority(anchorPath: string): RootAuthorityStatus {
  const markerPath = join(anchorPath, ROOT_AUTHORITY_MARKER_FILE);
  let raw: string;
  try {
    const stat = lstatSync(markerPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { status: "invalid", markerPath, reason: "marker is not a regular file" };
    }
    if (stat.nlink !== 1) {
      return { status: "invalid", markerPath, reason: "marker is not singly linked" };
    }
    if (process.platform !== "win32") {
      const uid = process.getuid?.();
      if (uid !== undefined && stat.uid !== uid) {
        return { status: "invalid", markerPath, reason: "marker has a foreign uid" };
      }
      if ((stat.mode & 0o077) !== 0) {
        return { status: "invalid", markerPath, reason: "marker permissions are not private" };
      }
    }
    raw = readFileSync(markerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { status: "absent", markerPath };
    }
    return { status: "invalid", markerPath, reason: "marker is unreadable" };
  }
  const record = parseRootAuthorityRecord(raw);
  if (typeof record === "string") return { status: "invalid", markerPath, reason: record };
  return { status: "valid", markerPath, record };
}

/** D2 admission: refuse foreign epochs and strictly lower semantic versions. */
export function assertRootAuthorityAdmits(record: RootAuthorityRecord, version: string): void {
  if (record.epoch !== ROOT_AUTHORITY_EPOCH) {
    throw rootAuthorityRefusal(
      "root_authority_epoch_unsupported",
      record.epoch < ROOT_AUTHORITY_EPOCH
        ? `root authority epoch ${record.epoch} predates the supported writer epoch ${ROOT_AUTHORITY_EPOCH}`
        : `root authority epoch ${record.epoch} is newer than the supported writer epoch ${ROOT_AUTHORITY_EPOCH}`,
    );
  }
  if (record.floor === undefined) return;
  if (!isRuntimeSemver(version)) {
    // Fail closed: a candidate that cannot be ORDERED against the proven
    // floor cannot prove it is not a regression.
    throw rootAuthorityRefusal(
      "root_authority_floor_regression",
      `candidate version '${version}' cannot be ordered against the proven serving floor ${record.floor}`,
    );
  }
  if (compareRuntimeSemver(version, record.floor) < 0) {
    throw rootAuthorityRefusal(
      "root_authority_floor_regression",
      `candidate version ${version} is below the proven serving floor ${record.floor}`,
    );
  }
}

/** Atomic (tmp + rename), link-refusing marker write inside the barrier dir. */
function writeRootAuthorityRecord(anchorPath: string, record: RootAuthorityRecord): void {
  const markerPath = join(anchorPath, ROOT_AUTHORITY_MARKER_FILE);
  const temp = join(anchorPath, `.${ROOT_AUTHORITY_MARKER_FILE}.${process.pid}-${randomUUID()}`);
  writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx", flush: true });
  try {
    renameSync(temp, markerPath);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export interface RootAuthorityGrant {
  /** The daemon's operational writer lease (socket-adjacent address). */
  readonly lease: DaemonWriterLease;
  /** The barrier record that admitted this candidate. */
  readonly record: RootAuthorityRecord;
  /** Barrier anchor directory (also the canonical lease anchor). */
  readonly anchorPath: string;
  /** D5 stage 4: persist that this exact runtime PROVED it could serve.
   * Monotonic — never lowers an existing floor. Returns the stored record. */
  advanceFloor(): RootAuthorityRecord;
  /** Release the live writer claim(s). The barrier itself persists (D1). */
  release(): void;
}

export interface AcquireRootAuthorityInput {
  socketPath: string;
  /** Candidate's semantic runtime version (engine build identity). */
  version: string;
  identity?: ProcessIdentityReader;
  deps?: Omit<DaemonWriterLeaseDependencies, "identity">;
  /** Test seam: canonical default endpoint of this data root. */
  canonicalSocketPath?: string;
}

/** Migration sentinel that atomically replaces the owned flat owner record.
 * It parses as NO lease owner anywhere (no pid/token), so from the instant it
 * lands, pre-fix AND fixed claimants alike fail closed on the flat address;
 * only this module recognizes it and completes the interrupted migration. */
const MIGRATION_SENTINEL = { rootAuthority: "migrating" } as const;

function isMigrationSentinel(anchorPath: string): boolean {
  try {
    const value = JSON.parse(readFileSync(join(anchorPath, "owner.json"), "utf8")) as {
      rootAuthority?: unknown;
    };
    return value?.rootAuthority === MIGRATION_SENTINEL.rootAuthority;
  } catch {
    return false;
  }
}

/** Publish the marker over an already-neutralized generation, then retire the
 * sentinel. Every intermediate state keeps the address occupied and opaque. */
function completeBarrierInstallation(anchorPath: string): void {
  writeRootAuthorityRecord(anchorPath, {
    schemaVersion: ROOT_AUTHORITY_SCHEMA_VERSION,
    epoch: ROOT_AUTHORITY_EPOCH,
    state: "vacant",
  });
  rmSync(join(anchorPath, "owner.json"), { force: true });
}

/** In-place preservation name for a stale flat owner record (C4). The name
 * never parses as the owner record, marks a migration as begun for crash
 * completion, and keeps the dead owner's bytes as evidence (authority
 * artifacts are never deleted). */
function staleFlatOwnerPreservationName(owner: DaemonLeaseOwner): string {
  const digest = createHash("sha256")
    .update(String(owner.pid))
    .update("\0")
    .update(owner.token)
    .digest("hex");
  return `owner.stale-${owner.pid}-${digest}.json`;
}

function hasStaleFlatOwnerPreservation(anchorPath: string): boolean {
  try {
    return readdirSync(anchorPath).some(
      (name) => name.startsWith("owner.stale-") && name.endsWith(".json"),
    );
  } catch {
    return false;
  }
}

/** A missing or unreadable owner alone never authorizes a new start. */
export function interruptedRootMigration(anchor: string, reason: string): boolean {
  return reason === "owner_malformed"
    ? isMigrationSentinel(anchor)
    : reason === "owner_missing" && hasStaleFlatOwnerPreservation(anchor);
}

/** Atomically install the migration sentinel as owner.json (temp + rename). */
function installMigrationSentinel(anchorPath: string, fs: DaemonWriterLeaseFilesystem): void {
  const temp = join(anchorPath, `.owner.json.${process.pid}-${randomUUID()}`);
  fs.writeOwner(temp, `${JSON.stringify(MIGRATION_SENTINEL)}\n`);
  fs.rename(temp, join(anchorPath, "owner.json"));
}

/**
 * C4: convert a PROVEN-STALE flat legacy generation into the barrier IN
 * PLACE, before any claim. The shared lease machinery's stale quarantine
 * renames the WHOLE directory to the tombstone and recreates it — an absence
 * window a newly arriving legacy claimant wins, beyond D3's accepted
 * already-running limitation. On this migration path the directory is never
 * absent and owner.json is never a parseable dead owner after our first
 * mutation:
 *   1. atomically rename owner.json to the in-dir stale-owner preservation
 *      file (a legacy claimant fails closed on the missing owner record and
 *      never writes one into an existing directory);
 *   2. atomically install the migration sentinel as owner.json;
 *   3. publish the marker and retire the sentinel.
 * A crash between 1 and 2 leaves {preservation file, no owner.json} — a
 * state only this module produces — and the next fixed candidate completes
 * the installation deterministically; a crash between 2 and 3 is the
 * existing sentinel-completion path. Nested-slot (#159) semantics are
 * untouched: this runs only on the barrier-less flat address.
 */
function migrateStaleFlatGenerationInPlace(
  anchorPath: string,
  canonical: string,
  deps: DaemonWriterLeaseDependencies,
  guard?: WindowsWriterLock,
): void {
  const status = inspectDaemonWriterLease(canonical, deps, guard);
  if (status.path !== anchorPath) return; // a barrier already resolved the nested slot
  const fs = resolveWriterLeaseFilesystem(deps);
  try {
    if (status.status === "owned" && status.capability.status === "proven_stale") {
      fs.rename(
        join(anchorPath, "owner.json"),
        join(anchorPath, staleFlatOwnerPreservationName(status.owner)),
      );
      installMigrationSentinel(anchorPath, fs);
      completeBarrierInstallation(anchorPath);
      return;
    }
    if (
      status.status === "unknown" &&
      status.reason === "owner_missing" &&
      hasStaleFlatOwnerPreservation(anchorPath)
    ) {
      // A previous migration crashed after preserving the stale owner.
      installMigrationSentinel(anchorPath, fs);
      completeBarrierInstallation(anchorPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      // A concurrent fixed contender is migrating the same generation; the
      // claim below arbitrates through the shared single-writer machinery.
      return;
    }
    throw rootAuthorityRefusal(
      "root_authority_unreadable",
      `root authority barrier could not be installed over the stale flat generation at ${anchorPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Stage-1 startup admission: validate/install the permanent barrier, apply
 * the epoch + floor refusals, and claim single-writer authority for this
 * root. On a barrier-less root the flat legacy address is claimed through
 * the shared lease machinery first (live owners refuse, proven-stale owners
 * are quarantined), then the owned generation becomes the barrier in place:
 * owner record atomically swapped for the migration sentinel, marker
 * published, sentinel retired, claim reacquired in the nested slot.
 */
export function acquireRootAuthority(input: AcquireRootAuthorityInput): RootAuthorityGrant {
  // C9b: a candidate that cannot be ORDERED against serving floors must not
  // serve — even on a fresh floorless root, where it would otherwise be
  // admitted and then leave the root floorless forever.
  if (!isRuntimeSemver(input.version)) {
    throw rootAuthorityRefusal(
      "root_authority_candidate_invalid",
      `candidate version '${input.version}' is not an x.y.z semantic version; refusing to serve this data root`,
    );
  }
  const canonical = input.canonicalSocketPath ?? canonicalDefaultSocketPath();
  const anchorPath = writerLeaseAnchorPath(canonical);
  const guard = WindowsWriterLock.take(anchorPath, () =>
    Object.assign(new Error(`another claudexor daemon owns ${writerLeasePath(canonical)}`), {
      code: "daemon_writer_busy",
      status: 409,
    }),
  );
  try {
    return claimRoot(input, canonical, anchorPath, guard);
  } catch (error) {
    guard?.release();
    throw error;
  }
}

function claimRoot(
  input: AcquireRootAuthorityInput,
  canonical: string,
  anchorPath: string,
  guard?: WindowsWriterLock,
): RootAuthorityGrant {
  const effectiveDeps: DaemonWriterLeaseDependencies = {
    identity: input.identity,
    ...(input.deps ?? {}),
  };
  const acquireClaim = (socketPath: string): DaemonWriterLease =>
    acquireDaemonWriterLease(socketPath, { identity: input.identity }, input.deps ?? {}, guard);

  const before = readRootAuthority(anchorPath);
  if (before.status === "invalid") {
    throw rootAuthorityRefusal(
      "root_authority_unreadable",
      `root authority barrier at ${before.markerPath} is unusable (${before.reason}); refusing to serve this data root`,
    );
  }
  if (before.status === "valid") {
    assertRootAuthorityAdmits(before.record, input.version);
  } else if (isMigrationSentinel(anchorPath)) {
    // A previous fixed candidate crashed between neutralizing the owner and
    // publishing the marker. The address stayed opaque throughout; finish the
    // interrupted installation deterministically.
    completeBarrierInstallation(anchorPath);
  } else {
    // C4: a PROVEN-STALE flat generation migrates in place BEFORE any claim,
    // so the shared quarantine's rename-away/recreate absence window never
    // opens on the legacy-visible address.
    migrateStaleFlatGenerationInPlace(anchorPath, canonical, effectiveDeps, guard);
    // Never expose a bare mkdir on a fresh Windows root. A competing old
    // daemon wins or loses this directory rename; either way it sees a barrier.
    if (guard && !lstatSync(anchorPath, { throwIfNoEntry: false })) {
      const staging = join(dirname(anchorPath), `.install-${randomUUID()}`);
      resolveWriterLeaseFilesystem(effectiveDeps).createLeaseDirectory(staging);
      try {
        completeBarrierInstallation(staging);
        renameSync(staging, anchorPath);
      } catch (error) {
        rmSync(staging, { recursive: true, force: true });
        throw error;
      }
    }
  }

  // Claim the canonical root address. With a barrier installed the lease
  // machinery resolves the nested active slot; without one it wins (or
  // refuses with the shared typed errors) the flat legacy address.
  let rootClaim = acquireClaim(canonical);
  if (rootClaim.path === anchorPath) {
    // First migration (D1/D3): we own the FLAT generation with a live owner
    // record. Convert it in place — the directory never disappears and its
    // owner record is either this live pid or the unparseable sentinel, so a
    // pre-fix claimant fails closed at every instant.
    try {
      const temp = join(anchorPath, `.owner.json.${process.pid}-${randomUUID()}`);
      writeFileSync(temp, `${JSON.stringify(MIGRATION_SENTINEL)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temp, join(anchorPath, "owner.json"));
      completeBarrierInstallation(anchorPath);
    } catch (error) {
      throw rootAuthorityRefusal(
        "root_authority_unreadable",
        `root authority barrier could not be installed at ${anchorPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    rootClaim = acquireClaim(canonical);
  }
  // An older binary can advance the floor between preflight and claim.
  let record: RootAuthorityRecord;
  let socketLease: DaemonWriterLease | null;
  try {
    const installed = readRootAuthority(anchorPath);
    if (installed.status !== "valid") {
      throw rootAuthorityRefusal(
        "root_authority_unreadable",
        `root authority barrier at ${anchorPath} did not settle after installation`,
      );
    }
    assertRootAuthorityAdmits(installed.record, input.version);
    record = installed.record;
    // D4: a custom endpoint also needs its own socket-adjacent lease.
    const sameEndpoint =
      input.socketPath === canonical ||
      (guard && relative(anchorPath, writerLeaseAnchorPath(input.socketPath)) === "");
    socketLease = sameEndpoint ? null : acquireClaim(input.socketPath);
  } catch (error) {
    rootClaim.release();
    throw error;
  }
  const lease = socketLease ?? rootClaim;
  let released = false;
  return {
    lease,
    record,
    anchorPath,
    advanceFloor: () => {
      // C9a generation fence: only the LIVE writer of the root address may
      // promote the floor. A released grant, or one superseded by a newer
      // generation, refuses instead of clobbering the successor's authority.
      if (released) {
        throw rootAuthorityRefusal(
          "root_authority_grant_stale",
          "root authority grant was released; refusing to advance the serving floor",
        );
      }
      // C9a: missing/corrupt current state is a typed refusal, never a
      // silent rewrite — the barrier record is authority evidence. Checked
      // BEFORE the lease fence: a vanished marker also breaks the nested
      // address resolution, and the honest cause is the marker itself.
      const current = readRootAuthority(anchorPath);
      if (current.status !== "valid") {
        throw rootAuthorityRefusal(
          "root_authority_unreadable",
          current.status === "absent"
            ? `root authority marker at ${current.markerPath} disappeared; refusing to recreate it during floor advancement`
            : `root authority marker at ${current.markerPath} is unusable (${current.reason}); refusing to overwrite it during floor advancement`,
        );
      }
      const claim = inspectDaemonWriterLease(canonical, effectiveDeps);
      if (
        claim.status !== "owned" ||
        claim.path !== rootClaim.path ||
        claim.owner.pid !== rootClaim.owner.pid ||
        claim.owner.token !== rootClaim.owner.token
      ) {
        throw rootAuthorityRefusal(
          "root_authority_grant_stale",
          `root authority grant is no longer the live writer of ${rootClaim.path}; refusing to advance the serving floor`,
        );
      }
      // Monotonic floor: input.version is a proven semver (C9b admission).
      const floor =
        current.record.floor !== undefined &&
        compareRuntimeSemver(current.record.floor, input.version) >= 0
          ? current.record.floor
          : input.version;
      const next: RootAuthorityRecord = {
        schemaVersion: ROOT_AUTHORITY_SCHEMA_VERSION,
        epoch: ROOT_AUTHORITY_EPOCH,
        state: "served",
        floor,
      };
      writeRootAuthorityRecord(anchorPath, next);
      return next;
    },
    release: () => {
      if (released) return;
      released = true;
      try {
        socketLease?.release();
      } finally {
        try {
          rootClaim.release();
        } finally {
          guard?.release();
        }
      }
    },
  };
}
