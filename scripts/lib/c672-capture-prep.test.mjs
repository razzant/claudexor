import { expect, test, vi } from "vitest";
import { fetchHandle64 } from "./c672-capture-prep.mjs";

test("fetchHandle64 spawns powershell with PSModulePath removed and admits only a valid Microsoft signature", () => {
  const kept = { Path: "C:\\Windows", SystemRoot: "C:\\Windows", Keep: "c" };
  const removed = { PSModulePath: "C:\\PS7\\Modules", psmodulepath: "a", PSMODULEPATH: "b" };
  const source = { ...kept, ...removed };
  const modulePath = "x".repeat(1000);
  const spawn = vi.fn(() => ({
    status: 0,
    stdout: JSON.stringify({
      status: "Valid",
      subject: "CN=Microsoft Corporation, O=Microsoft Corporation",
    }),
    stderr: [
      "noise",
      "c672-ps version=5.1",
      "c672-ps edition=Desktop",
      "c672-ps other=ignored",
      `c672-ps PSModulePath=${modulePath}y`,
      "c672-ps securityModule=3.0.0.0 C:\\...\\Microsoft.PowerShell.Security.psd1",
    ].join("\n"),
  }));
  const result = fetchHandle64({
    toolsDir: "T",
    zip: "T\\Handle.zip",
    exe: "T\\handle64.exe",
    source,
    spawn,
  });

  expect(spawn).toHaveBeenCalledTimes(1);
  const [binary, , options] = spawn.mock.calls[0];
  expect(binary).toBe("powershell.exe");
  // The actually invoked env must NOT carry PSModulePath — the regression guard.
  expect(options.env).toStrictEqual(kept);
  expect(source).toStrictEqual({ ...kept, ...removed });

  expect(result.handle).toEqual({
    path: "T\\handle64.exe",
    signer: "CN=Microsoft Corporation, O=Microsoft Corporation",
  });
  expect(result.gap).toBe(null);
  expect(result.evidence.removedPsModulePath).toStrictEqual(removed);
  expect(result.evidence.facts).toEqual({
    version: "5.1",
    edition: "Desktop",
    PSModulePath: modulePath + "…[+1 chars]",
    securityModule: expect.stringMatching(/Microsoft\.PowerShell\.Security/),
  });
});

const microsoft = "CN=Microsoft Corporation, O=Microsoft Corporation";
test.each([
  ["unsigned", 0, "NotSigned", null],
  ["invalid Microsoft signature", 0, "NotSigned", microsoft],
  ["wrong signer", 0, "Valid", "CN=Someone Else"],
  ["download failure", 1, null, null],
  ["nonzero exit with a valid-looking signature", 1, "Valid", microsoft],
])("fetchHandle64 records a gap for %s", (_, exit, status, subject) => {
  const result = fetchHandle64({
    toolsDir: "T",
    zip: "T\\z",
    exe: "T\\h.exe",
    source: {},
    spawn: () => ({
      status: exit,
      stdout: status ? JSON.stringify({ status, subject }) : "",
      stderr: exit ? "download failed" : "",
    }),
  });
  expect(result.handle).toBeNull();
  expect(result.gap).toContain("unavailable");
});
