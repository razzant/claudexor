import { describe, expect, it } from "vitest";
import { ControlRunStartRequest } from "@claudexor/schema";
import { commandDigests } from "./command-store.js";
import { hashJson } from "@claudexor/util";
import { idempotencyWireProjection } from "./idempotency-wire-projection.js";
import { threadCreationIdempotency, turnIdempotency } from "./thread-store-support.js";

/** The parse of this exact wire body as published 3.2.1 stored it: execution
 * exists (isolation only) and the project scope has no `ephemeral` property —
 * neither `execution.delegated` nor `scope.ephemeral` was in that schema. */
const legacyParsedShape = {
  prompt: "fix the bug",
  mode: "agent",
  scope: { kind: "project", root: "/tmp/proj", context: "auto" },
  execution: { isolation: "envelope" },
};
// v3.2.1 SHA-256 of the sorted, parsed request above, before the two new defaults.
const legacyDigest = "sha256:e9ceffe3a44341518c01a118bde6a0016c2ca284455da7ce8bcae683ba00de18";

const wireBody = {
  prompt: "fix the bug",
  mode: "agent",
  scope: { kind: "project", root: "/tmp/proj" },
  execution: { isolation: "envelope" },
};

describe("idempotencyWireProjection (upgrade replay must return the original handle)", () => {
  it("hashes a current parse of a pre-3.3.7 wire body to the pre-3.3.7 digest", () => {
    const parsed = ControlRunStartRequest.parse(wireBody);
    // The current schema injects the two defaults the legacy engines never saw.
    expect(parsed.execution.delegated).toBe(false);
    expect(parsed.scope).toMatchObject({ ephemeral: false });
    const projected = idempotencyWireProjection(parsed) as Record<string, unknown>;
    expect(projected["execution"]).toEqual({ isolation: "envelope" });
    expect(projected["scope"]).toEqual({ kind: "project", root: "/tmp/proj", context: "auto" });
    expect(hashJson(projected)).toBe(legacyDigest);
    expect(hashJson(idempotencyWireProjection(legacyParsedShape))).toBe(legacyDigest);
    expect(
      commandDigests("p1", { params: parsed, idempotencyKey: "k", clientId: "c" }).requestDigest,
    ).toBe(legacyDigest);
  });

  it("keeps an explicit delegation or one-shot declaration in the digest", () => {
    const delegated = ControlRunStartRequest.parse({
      ...wireBody,
      execution: { isolation: "live", delegated: true },
    });
    const ephemeral = ControlRunStartRequest.parse({
      ...wireBody,
      scope: { kind: "project", root: "/tmp/proj", ephemeral: true },
    });
    const base = hashJson(idempotencyWireProjection(ControlRunStartRequest.parse(wireBody)));
    expect(hashJson(idempotencyWireProjection(delegated))).not.toBe(base);
    expect(hashJson(idempotencyWireProjection(ephemeral))).not.toBe(base);
    const projected = idempotencyWireProjection(delegated) as Record<string, unknown>;
    expect(projected["execution"]).toEqual({ isolation: "live", delegated: true });
  });

  it("leaves foreign shapes alone (no scope/execution, kind none, non-objects)", () => {
    expect(idempotencyWireProjection(null)).toBe(null);
    expect(idempotencyWireProjection("x")).toBe("x");
    expect(idempotencyWireProjection({ retryOf: "run-1" })).toEqual({ retryOf: "run-1" });
    const noneScope = { scope: { kind: "none" }, execution: { isolation: "envelope" } };
    expect(idempotencyWireProjection(noneScope)).toEqual(noneScope);
  });

  it("gives thread create/turn records the same digest for legacy and current parses", () => {
    const parsed = ControlRunStartRequest.parse(wireBody);
    for (const request of [legacyParsedShape, parsed]) {
      const input = { key: "k", client: "c", request };
      expect(threadCreationIdempotency("p1", input)?.requestDigest).toBe(legacyDigest);
      expect(turnIdempotency("p1", "t1", input)?.requestDigest).toBe(legacyDigest);
    }
  });
});
