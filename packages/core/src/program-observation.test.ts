import { afterEach, expect, it, vi } from "vitest";
import { defineHarnessProgram } from "./program-registry.js";
import { invalidateProgramObservations, observeHarnessProgram } from "./program-observation.js";

import * as processRunner from "./proc.js";

afterEach(() => {
  vi.restoreAllMocks();
  invalidateProgramObservations();
}, 0);

const program = defineHarnessProgram({
  id: "console-fixture",
  overrideEnv: "CONSOLE_FIXTURE_BIN",
  launchers: [{ name: "console-fixture" }],
  installationEnv: [],
  platforms: {},
});

it("asks its version under the caller's Windows console policy, keyed without it", async () => {
  const bin = process.execPath;
  const capture = vi.spyOn(processRunner, "runCapture");
  const plain = await observeHarnessProgram(program, undefined, bin, { fresh: true });
  const none = await observeHarnessProgram(program, undefined, bin, {
    fresh: true,
    windowsConsole: "none",
  });
  const cached = await observeHarnessProgram(program, undefined, bin);
  for (const answer of [plain, none, cached]) {
    expect(answer.program).toEqual({ path: bin, version: process.version });
  }
  expect(cached.versionSource).toBe("remembered");
  expect(cached.key).toBe(plain.key);
  expect(capture.mock.calls.map(([, , options]) => options?.windowsConsole)).toEqual([
    undefined,
    "none",
  ]);
  expect(none.key).toBe(plain.key);
});
