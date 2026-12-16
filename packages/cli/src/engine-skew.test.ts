import { afterEach, describe, expect, it } from "vitest";
import { CLAUDEXOR_VERSION } from "@claudexor/util";
import {
  ENGINE_STOP_REMEDY,
  consumeHandshakeIdentity,
  observedEngineSkew,
  recordEngineSkew,
  stampEngineSkew,
} from "./engine-skew.js";

afterEach(() => recordEngineSkew(null));

function canonical(version: string, sha = "unknown"): unknown {
  return {
    protocolMajor: 3,
    compatible: true,
    operationsPath: "/v2/operations",
    engine: { version, sha, entry: "/e" },
  };
}

describe("consumeHandshakeIdentity", () => {
  it("records a validated same-major skew with the daemon sha and returns the advisory", () => {
    const sha = "f".repeat(40);
    consumeHandshakeIdentity(canonical("3.2.1"));
    const first = observedEngineSkew();
    expect(first).toEqual({ daemonVersion: "3.2.1", cliVersion: CLAUDEXOR_VERSION });
    first!.daemonVersion = "tampered";
    expect(observedEngineSkew()?.daemonVersion).toBe("3.2.1");
    const identity = consumeHandshakeIdentity(canonical("9.9.9", sha));
    expect(identity.engine).toEqual({
      engineVersion: "9.9.9",
      engineBuildSha: sha,
      servingMode: "normal",
    });
    expect(identity.skewAdvisory).toContain("daemon is engine 9.9.9");
    expect(identity.skewAdvisory).toContain(ENGINE_STOP_REMEDY);
    expect(observedEngineSkew()).toEqual({
      daemonVersion: "9.9.9",
      daemonSha: sha,
      cliVersion: CLAUDEXOR_VERSION,
    });
  });

  it("treats a non-canonical body as no identity and clears the record", () => {
    recordEngineSkew({ daemonVersion: "9.9.9", cliVersion: CLAUDEXOR_VERSION });
    const identity = consumeHandshakeIdentity({
      ok: true,
      engine: { version: "9.9.9", sha: "x", entry: "/e" },
    });
    expect(identity).toEqual({
      engine: { engineVersion: null, engineBuildSha: null, servingMode: "normal" },
      skewAdvisory: null,
    });
    expect(observedEngineSkew()).toBeNull();
  });

  it("echo hygiene: an unvalidated version never reaches the advisory or the record", () => {
    const identity = consumeHandshakeIdentity(canonical("9.9.9 $(rm -rf /)", "x".repeat(40)));
    expect(identity.engine.engineVersion).toBeNull();
    expect(identity.skewAdvisory).toBeNull();
    expect(observedEngineSkew()).toBeNull();
  });
});

describe("stampEngineSkew (the controlProblemError choke point)", () => {
  it("dedupes a remedy the problem already names and appends explicit actions", () => {
    recordEngineSkew({ daemonVersion: "3.2.1", cliVersion: CLAUDEXOR_VERSION });
    const stamped = stampEngineSkew({ requiredActions: [ENGINE_STOP_REMEDY] }, [
      ENGINE_STOP_REMEDY,
    ]);
    expect(stamped.requiredActions).toEqual([ENGINE_STOP_REMEDY]);
    const appended = stampEngineSkew({}, ["use control protocol major 4"]);
    expect(appended.requiredActions).toEqual(["use control protocol major 4", ENGINE_STOP_REMEDY]);
  });
});
