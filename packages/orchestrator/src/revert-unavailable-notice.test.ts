import type { EventLog } from "@claudexor/event-log";
import { expect, it, vi } from "vitest";
import { noteRevertUnavailable } from "./continuation-custody.js";

// A synthetic token-shaped file name, assembled at runtime.
const SECRET = ["ghp", "W0rk7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0Yc2Ae"].join("_");

it("masks a secret-like file name in the Revert warning", () => {
  const emitAside = vi.fn();
  noteRevertUnavailable({ emitAside } as unknown as EventLog, `Changed outside: "${SECRET}".`);
  expect(emitAside).toHaveBeenCalledTimes(1);
  const [type, payload] = emitAside.mock.calls[0]!;
  expect(type).toBe("harness.event");
  expect(payload).toMatchObject({
    type: "status",
    source: "claudexor",
    phase: "workspace.revert_unavailable",
  });
  expect(payload.text).toContain("Changed outside");
  expect(JSON.stringify(payload)).not.toContain(SECRET);
});

it("does not fail the turn when the journal refuses the line", () => {
  const emitAside = vi.fn(() => {
    throw new Error("closed");
  });
  expect(() =>
    noteRevertUnavailable({ emitAside } as unknown as EventLog, "A snapshot is missing."),
  ).not.toThrow();
  expect(emitAside).toHaveBeenCalledTimes(1);
});
