import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KnownProcessIdentity } from "@claudexor/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireRootAuthority,
  assertRootAuthorityAdmits,
  readRootAuthority,
  ROOT_AUTHORITY_EPOCH,
  type RootAuthorityRecord,
} from "./root-authority.js";
import {
  acquireDaemonWriterLease,
  inspectDaemonWriterLease,
  writerLeaseAnchorPath,
  writerLeasePath,
  ROOT_AUTHORITY_MARKER_FILE,
} from "./writer-lease.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function tempSocket(): { socketPath: string; anchor: string; marker: string } {
  const root = mkdtempSync(join(tmpdir(), "claudexor-root-authority-"));
  roots.push(root);
  const socketPath = join(root, "claudexord.sock");
  const anchor = writerLeaseAnchorPath(socketPath);
  return { socketPath, anchor, marker: join(anchor, ROOT_AUTHORITY_MARKER_FILE) };
}

function writeMarker(anchor: string, record: Record<string, unknown>): void {
  mkdirSync(anchor, { recursive: true, mode: 0o700 });
  writeFileSync(join(anchor, ROOT_AUTHORITY_MARKER_FILE), `${JSON.stringify(record)}\n`, {
    mode: 0o600,
  });
}

function grantFor(socketPath: string, version: string) {
  return acquireRootAuthority({ socketPath, version, canonicalSocketPath: socketPath });
}

describe("root authority barrier installation", () => {
  it("installs the permanent opaque barrier on a barrier-less root and claims the nested slot", () => {
    const { socketPath, anchor, marker } = tempSocket();
    const grant = grantFor(socketPath, "3.4.0");
    const record = JSON.parse(readFileSync(marker, "utf8")) as RootAuthorityRecord;
    expect(record).toEqual({ schemaVersion: 2, epoch: ROOT_AUTHORITY_EPOCH, state: "vacant" });
    // The barrier carries NO top-level owner record a pre-fix parse could use.
    expect(() => readFileSync(join(anchor, "owner.json"))).toThrow();
    // The live claim moved to the nested slot behind the barrier.
    expect(grant.lease.path).toBe(join(anchor, "active.writer"));
    expect(JSON.parse(readFileSync(join(grant.lease.path, "owner.json"), "utf8"))).toMatchObject({
      pid: process.pid,
    });
    grant.release();
  });

  it("converts an owned stale flat legacy lease in place (D3 first migration)", () => {
    const { socketPath, anchor } = tempSocket();
    // A dead pre-fix owner: flat directory with a parseable owner.json whose
    // pid can no longer exist.
    mkdirSync(anchor, { recursive: true, mode: 0o700 });
    const raw = '{"pid":2147483646,"token":"legacy"}\n';
    writeFileSync(join(anchor, "owner.json"), raw, { mode: 0o600 });
    const grant = grantFor(socketPath, "3.4.0");
    expect(readRootAuthority(anchor).status).toBe("valid");
    expect(() => readFileSync(join(anchor, "owner.json"))).toThrow();
    expect(grant.lease.path).toBe(join(anchor, "active.writer"));
    const archived = readdirSync(anchor).filter(
      (name) => name.startsWith("owner.stale-2147483646-") && name.endsWith(".json"),
    );
    expect(archived).toHaveLength(1);
    expect(readFileSync(join(anchor, archived[0]!), "utf8")).toBe(raw);
    grant.release();
  });

  it("completes a migration that crashed after preserving the stale owner (C4)", () => {
    const { socketPath, anchor } = tempSocket();
    // The only producer of {preservation file, no owner.json} is a crashed
    // step-1 migration; the next candidate must finish the installation.
    mkdirSync(anchor, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(anchor, `owner.stale-2147483646-${"a".repeat(64)}.json`),
      '{"pid":2147483646,"token":"legacy"}\n',
      { mode: 0o600 },
    );
    const grant = grantFor(socketPath, "3.4.0");
    expect(readRootAuthority(anchor)).toMatchObject({
      status: "valid",
      record: { state: "vacant", epoch: ROOT_AUTHORITY_EPOCH },
    });
    expect(() => readFileSync(join(anchor, "owner.json"))).toThrow();
    expect(grant.lease.path).toBe(join(anchor, "active.writer"));
    grant.release();
  });

  it("refuses while a live flat legacy owner holds the address", () => {
    const { socketPath, anchor } = tempSocket();
    mkdirSync(anchor, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(anchor, "owner.json"),
      `${JSON.stringify({ pid: process.pid, token: "live-legacy" })}\n`,
      { mode: 0o600 },
    );
    expect(() => grantFor(socketPath, "3.4.0")).toThrow(
      expect.objectContaining({ code: "daemon_writer_busy" }),
    );
    // The live owner's record was not disturbed.
    expect(JSON.parse(readFileSync(join(anchor, "owner.json"), "utf8"))).toMatchObject({
      pid: process.pid,
      token: "live-legacy",
    });
  });

  it("completes an interrupted migration whose owner record is the sentinel", () => {
    const { socketPath, anchor } = tempSocket();
    mkdirSync(anchor, { recursive: true, mode: 0o700 });
    writeFileSync(join(anchor, "owner.json"), '{"rootAuthority":"migrating"}\n', { mode: 0o600 });
    const grant = grantFor(socketPath, "3.4.0");
    expect(readRootAuthority(anchor)).toMatchObject({
      status: "valid",
      record: { state: "vacant", epoch: ROOT_AUTHORITY_EPOCH },
    });
    expect(() => readFileSync(join(anchor, "owner.json"))).toThrow();
    grant.release();
  });
});

describe("root authority epoch and floor admission", () => {
  it.each([1, ROOT_AUTHORITY_EPOCH + 1])("refuses unsupported writer epoch %i", (epoch) => {
    const { socketPath, anchor } = tempSocket();
    writeMarker(anchor, { schemaVersion: 2, epoch, state: "vacant" });
    expect(() => grantFor(socketPath, "3.4.0")).toThrow(
      expect.objectContaining({ code: "root_authority_epoch_unsupported" }),
    );
  });

  it("refuses a candidate strictly below the proven serving floor", () => {
    const { socketPath, anchor } = tempSocket();
    writeMarker(anchor, {
      schemaVersion: 2,
      epoch: ROOT_AUTHORITY_EPOCH,
      state: "served",
      floor: "3.5.0",
    });
    expect(() => grantFor(socketPath, "3.4.9")).toThrow(
      expect.objectContaining({ code: "root_authority_floor_regression" }),
    );
  });

  it("fails closed on a candidate version that cannot be ordered against a floor", () => {
    expect(() =>
      assertRootAuthorityAdmits(
        { schemaVersion: 2, epoch: ROOT_AUTHORITY_EPOCH, state: "served", floor: "3.4.0" },
        "not-a-semver",
      ),
    ).toThrow(expect.objectContaining({ code: "root_authority_floor_regression" }));
  });

  it("fails closed on a malformed or foreign-schema marker", () => {
    const malformed = tempSocket();
    writeMarker(malformed.anchor, { schemaVersion: 3, epoch: 9, state: "vacant" });
    expect(() => grantFor(malformed.socketPath, "3.4.0")).toThrow(
      expect.objectContaining({ code: "root_authority_unreadable" }),
    );
    const garbage = tempSocket();
    mkdirSync(garbage.anchor, { recursive: true, mode: 0o700 });
    writeFileSync(join(garbage.anchor, ROOT_AUTHORITY_MARKER_FILE), "not json\n", {
      mode: 0o600,
    });
    expect(() => grantFor(garbage.socketPath, "3.4.0")).toThrow(
      expect.objectContaining({ code: "root_authority_unreadable" }),
    );
  });
});

describe("root authority floor advancement and persistence", () => {
  it("advances the floor only through advanceFloor and keeps it monotonic", () => {
    const { socketPath, anchor, marker } = tempSocket();
    const grant = grantFor(socketPath, "3.4.0");
    expect(grant.advanceFloor()).toEqual({
      schemaVersion: 2,
      epoch: ROOT_AUTHORITY_EPOCH,
      state: "served",
      floor: "3.4.0",
    });
    grant.release();
    expect(readRootAuthority(anchor)).toMatchObject({
      status: "valid",
      record: { state: "served", floor: "3.4.0" },
    });
    // The nested claim is gone, the barrier is not.
    expect(inspectDaemonWriterLease(socketPath)).toMatchObject({ status: "absent" });
    expect(readFileSync(marker, "utf8")).toContain('"state":"served"');
    expect(() => lstatSync(join(anchor, "owner.json"))).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    );

    const same = grantFor(socketPath, "3.4.0");
    expect(same.record.floor).toBe("3.4.0");
    same.release();

    const unproven = grantFor(socketPath, "3.5.0");
    expect(readRootAuthority(anchor)).toMatchObject({
      status: "valid",
      record: { floor: "3.4.0", state: "served" },
    });
    unproven.release();
    expect(readRootAuthority(anchor)).toMatchObject({
      status: "valid",
      record: { floor: "3.4.0", state: "served" },
    });

    // A later, higher candidate raises the floor after its own proof…
    const higher = grantFor(socketPath, "3.6.0");
    expect(higher.advanceFloor().floor).toBe("3.6.0");
    higher.release();

    // …and an equal-floor candidate can never lower it.
    const equal = grantFor(socketPath, "3.6.0");
    expect(equal.advanceFloor().floor).toBe("3.6.0");
    equal.release();
    expect(readRootAuthority(anchor)).toMatchObject({
      status: "valid",
      record: { floor: "3.6.0", state: "served" },
    });
  });
});

describe("root authority validation hardening (C9, sol SCOPE-07)", () => {
  it("a released grant superseded by a newer generation cannot advance the floor", () => {
    const { socketPath, anchor, marker } = tempSocket();
    const stale = grantFor(socketPath, "3.4.0");
    stale.release();
    // A newer generation owns the root now; the stale grant must be fenced.
    const live = grantFor(socketPath, "3.5.0");
    const before = readFileSync(marker, "utf8");
    expect(JSON.parse(before)).toEqual({
      state: "vacant",
      epoch: ROOT_AUTHORITY_EPOCH,
      schemaVersion: 2,
    });
    expect(() => stale.advanceFloor()).toThrow(
      expect.objectContaining({ code: "root_authority_grant_stale" }),
    );
    // The live generation's authority is undisturbed by the stale attempt.
    expect(readFileSync(marker, "utf8")).toBe(before);
    expect(readRootAuthority(anchor)).toMatchObject({ status: "valid" });
    expect(live.advanceFloor().floor).toBe("3.5.0");
    live.release();
  });

  it("refuses to overwrite a missing or corrupt marker at floor advancement", () => {
    const { socketPath, marker } = tempSocket();
    const grant = grantFor(socketPath, "3.4.0");
    // The marker vanishes underneath the serving daemon: refusal, no rewrite.
    rmSync(marker);
    expect(() => grant.advanceFloor()).toThrow(
      expect.objectContaining({ code: "root_authority_unreadable" }),
    );
    expect(existsSync(marker)).toBe(false);
    // A corrupt marker is typed-refused and its bytes stay untouched.
    writeFileSync(marker, "not json\n", { mode: 0o600 });
    expect(() => grant.advanceFloor()).toThrow(
      expect.objectContaining({ code: "root_authority_unreadable" }),
    );
    expect(readFileSync(marker, "utf8")).toBe("not json\n");
    grant.release();
  });

  it("refuses to overwrite damaged, foreign, or raced markers at floor advancement", () => {
    const { socketPath, marker } = tempSocket();
    const grant = grantFor(socketPath, "3.4.0");
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { schemaVersion: 2, epoch: ROOT_AUTHORITY_EPOCH, state: "served" },
        "root_authority_unreadable",
      ],
      [
        { schemaVersion: 2, epoch: ROOT_AUTHORITY_EPOCH, state: "vacant", floor: "3.4.0" },
        "root_authority_unreadable",
      ],
      [{ schemaVersion: 2, epoch: 1, state: "vacant" }, "root_authority_epoch_unsupported"],
      [
        { schemaVersion: 2, epoch: ROOT_AUTHORITY_EPOCH + 1, state: "served", floor: "9.0.0" },
        "root_authority_epoch_unsupported",
      ],
      [
        { schemaVersion: 2, epoch: ROOT_AUTHORITY_EPOCH, state: "served", floor: "9.0.0" },
        "root_authority_floor_regression",
      ],
    ];
    for (const [badRecord, code] of cases) {
      const raw = `${JSON.stringify(badRecord)}\n`;
      writeFileSync(marker, raw, { mode: 0o600 });
      expect(() => grant.advanceFloor()).toThrow(expect.objectContaining({ code }));
      expect(readFileSync(marker, "utf8")).toBe(raw);
    }
    grant.release();

    // A barrier corrupted or moved to a foreign epoch/floor during lease inspection refuses too.
    const raced = tempSocket();
    const selfIdentity: KnownProcessIdentity = {
      status: "known",
      pid: process.pid,
      platform: "linux",
      source: "procfs_stat",
      startToken: "linux:424242",
      processGroupId: process.pid,
    };
    let mutateMarker: string | null = null;
    const racedGrant = acquireRootAuthority({
      socketPath: raced.socketPath,
      canonicalSocketPath: raced.socketPath,
      version: "3.4.0",
      identity: {
        self: () => selfIdentity,
        read: () => {
          if (mutateMarker !== null) writeFileSync(raced.marker, mutateMarker, { mode: 0o600 });
          return selfIdentity;
        },
      },
    });
    const validMarker = readFileSync(raced.marker, "utf8");
    try {
      for (const [raw, code] of [
        [
          `${JSON.stringify({ schemaVersion: 2, epoch: 99, state: "served", floor: "9.0.0" })}\n`,
          "root_authority_epoch_unsupported",
        ],
        ["{corrupt-during-lease-read\n", "root_authority_unreadable"],
      ] as const) {
        writeFileSync(raced.marker, validMarker, { mode: 0o600 });
        mutateMarker = raw;
        expect(() => racedGrant.advanceFloor()).toThrow(expect.objectContaining({ code }));
        expect(readFileSync(raced.marker, "utf8")).toBe(raw);
      }
      writeFileSync(raced.marker, validMarker, { mode: 0o600 });
      mutateMarker = null;
      expect(racedGrant.advanceFloor().floor).toBe("3.4.0");
    } finally {
      racedGrant.release();
    }
  });

  it("refuses a malformed candidate semantic version even on a fresh floor", () => {
    const { socketPath, anchor } = tempSocket();
    expect(() => grantFor(socketPath, "not-a-semver")).toThrow(
      expect.objectContaining({ code: "root_authority_candidate_invalid" }),
    );
    // Nothing was installed by the refused candidate.
    expect(readRootAuthority(anchor)).toMatchObject({ status: "absent" });
  });

  it("refuses a world-writable/foreign-mode marker (validated like startup diagnostics)", () => {
    if (!process.getuid) return; // POSIX-only privacy semantics
    const { socketPath, anchor, marker } = tempSocket();
    writeMarker(anchor, { schemaVersion: 2, epoch: ROOT_AUTHORITY_EPOCH, state: "vacant" });
    chmodSync(marker, 0o666);
    expect(readRootAuthority(anchor)).toMatchObject({ status: "invalid" });
    expect(() => grantFor(socketPath, "3.4.0")).toThrow(
      expect.objectContaining({ code: "root_authority_unreadable" }),
    );
    // The foreign-mode bytes were not repaired or replaced.
    expect(lstatSync(marker).mode & 0o777).toBe(0o666);
  });
});

describe("writer lease address redirect under a barrier", () => {
  it("resolves the flat anchor without a barrier and the nested slot with one", () => {
    const { socketPath, anchor } = tempSocket();
    expect(writerLeasePath(socketPath)).toBe(anchor);
    writeMarker(anchor, { schemaVersion: 2, epoch: ROOT_AUTHORITY_EPOCH, state: "vacant" });
    expect(writerLeasePath(socketPath)).toBe(join(anchor, "active.writer"));
  });

  it("routes plain lease acquisition and inspection through the nested slot", () => {
    const { socketPath, anchor } = tempSocket();
    writeMarker(anchor, { schemaVersion: 2, epoch: ROOT_AUTHORITY_EPOCH, state: "vacant" });
    const lease = acquireDaemonWriterLease(socketPath);
    expect(lease.path).toBe(join(anchor, "active.writer"));
    expect(inspectDaemonWriterLease(socketPath)).toMatchObject({
      status: "owned",
      owner: { pid: process.pid },
    });
    lease.release();
    expect(inspectDaemonWriterLease(socketPath)).toMatchObject({ status: "absent" });
    // Releasing the nested claim never releases the barrier.
    expect(readRootAuthority(anchor).status).toBe("valid");
  });
});
