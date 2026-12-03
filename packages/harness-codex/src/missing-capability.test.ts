import { describe, expect, it } from "vitest";
import { codexAppServerVersion, missingCodexCapability } from "./missing-capability.js";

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

  it("reads only the vendor token, leaving unknown observations unknown", () => {
    expect(codexAppServerVersion("codex/0.42.1 (claudexor 6.6.0)")).toBe("0.42.1");
    expect(codexAppServerVersion("missing-version (claudexor/6.6.0)")).toBeUndefined();
    expect(missingCodexCapability("initialize", null, null, "darwin")).toContain("version unknown");
  });
});
