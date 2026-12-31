import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { acquireRootAuthority } from "./root-authority.js";
import { canonicalDefaultSocketPath } from "./token.js";
import { writerLeaseAnchorPath } from "./writer-lease.js";

const mode = process.argv[2] ?? "claim";
const canonicalSocketPath = process.env.CX_LEGACY_CANONICAL_SOCK ?? canonicalDefaultSocketPath();
const socketPath = process.env.CLAUDEXOR_DAEMON_SOCK ?? canonicalSocketPath;
const version = process.env.CX_LEGACY_VERSION ?? "6.12.1";
const advance = process.env.CX_LEGACY_ADVANCE_FLOOR === "1";

function send(payload: Record<string, unknown>): void {
  if (typeof process.send === "function") process.send(payload);
}

try {
  mkdirSync(dirname(writerLeaseAnchorPath(canonicalSocketPath)), { recursive: true, mode: 0o700 });
  const grant = acquireRootAuthority({ socketPath, canonicalSocketPath, version });
  const record = advance ? grant.advanceFloor() : grant.record;
  if (mode === "hold") {
    const keepAlive = setInterval(() => {}, 1_000);
    process.on("message", (message) => {
      if (message === "ping") {
        send({ ok: true, event: "pong", pid: process.pid });
        return;
      }
      if (message === "release") {
        clearInterval(keepAlive);
        grant.release();
        send({ ok: true, event: "released", pid: process.pid });
        process.disconnect?.();
      }
    });
    send({
      ok: true,
      event: "acquired",
      pid: process.pid,
      path: grant.lease.path,
      owner: grant.lease.owner,
      record,
    });
  } else {
    const result = {
      ok: true,
      pid: process.pid,
      path: grant.lease.path,
      owner: grant.lease.owner,
      record,
    };
    grant.release();
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
} catch (error) {
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "legacy_v6_claim_failed";
  const failure = {
    ok: false,
    event: "refused",
    code,
    message: error instanceof Error ? error.message : String(error),
  };
  send(failure);
  process.stdout.write(`${JSON.stringify(failure)}\n`);
  process.exitCode = 1;
  process.disconnect?.();
}
