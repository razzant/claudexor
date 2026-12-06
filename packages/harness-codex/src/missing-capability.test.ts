import { describe, expect, it } from "vitest";
import {
  codexAppServerVersion,
  codexInvalidRequestDiagnostic,
  missingCodexCapability,
} from "./missing-capability.js";

describe("observed Codex compatibility miss", () => {
  it.each([
    ["linux", "/engine/old npm/bin/codex", "a shell"],
    ["win32", String.raw`C:\engine\old npm\codex.cmd`, "PowerShell"],
  ] as const)("names the program and remedy on %s", (platform, bin, shell) => {
    const message = missingCodexCapability("account/login/start", bin, "0.42.1", platform);
    expect(message).toContain(bin);
    expect(message).toContain("0.42.1");
    expect(message).toContain("account/login/start");
    expect(message).toContain(`in ${shell}`);
    expect(message).toContain("claudexor harness inspect codex --latest");
    expect(message).toContain("CLAUDEXOR_CODEX_BIN");
  });

  it("advises an update after Invalid Request only if one is offered", () => {
    const message = codexInvalidRequestDiagnostic(
      "turn/start",
      "refused",
      "/bin/codex",
      "9.0.0",
      "linux",
    );
    expect(message).toContain("rejected turn/start (JSON-RPC -32600): refused");
    expect(message).toContain("claudexor harness inspect codex --latest");
    expect(message).toContain("If it offers a newer version, use its Update action");
    expect(message).toContain("Invalid Request alone does not prove a missing method.");
    expect(message).not.toContain("Use the offered Update action");
    expect(missingCodexCapability("turn/start", "/bin/codex", "0.1.0", "linux")).toContain(
      "Use the offered Update action",
    );
  });

  it("reads only the vendor token, leaving unknown observations unknown", () => {
    expect(codexAppServerVersion("codex/0.42.1 (claudexor 6.6.0)")).toBe("0.42.1");
    expect(codexAppServerVersion("missing-version (claudexor/6.6.0)")).toBeUndefined();
    expect(missingCodexCapability("initialize", null, null, "darwin")).toContain("version unknown");
  });
});
