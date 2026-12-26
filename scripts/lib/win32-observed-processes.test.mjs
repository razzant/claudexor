import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  descendantsOf,
  describeProcesses,
  expectProcessesAlive,
  expectProcessesGone,
  observeProcesses,
  processBirthReader,
  remainingProcesses,
  unrecordedProcesses,
} from "./win32-observed-processes.mjs";

// As numbers these three would be equal: births exceed the safe integers.
const BORN = "134110000000000000";
const ONE_TICK_EARLIER = "134109999999999999";
const ONE_TICK_LATER = "134110000000000001";
const helper = { pid: 202, role: "ConPTY helper", birth: BORN };
const vendor = { pid: 303, role: "in-app vendor", birth: BORN };

/** A reader that answers from one table per call and repeats the last one. */
const answers = (...tables) =>
  vi.fn((pids) => {
    const now = tables.length > 1 ? tables.shift() : tables[0];
    return new Map(pids.filter((pid) => pid in now).map((pid) => [pid, now[pid]]));
  });

let kill;

beforeEach(() => {
  kill = vi.spyOn(process, "kill").mockReturnValue(true);
});

// Whatever a check concludes, it must not signal a PID, not even with signal 0.
afterEach(() => {
  const signals = [...kill.mock.calls];
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(signals).toEqual([]);
}, 0);

describe("Win32 observed processes", () => {
  it("read an original as alive under its own birth", () => {
    expect(remainingProcesses([helper], answers({ 202: BORN }))).toEqual([
      { ...helper, state: "alive" },
    ]);
  });

  it.each([
    ["a birth one tick earlier", ONE_TICK_EARLIER],
    ["a birth one tick later", ONE_TICK_LATER],
    ["no process", "gone"],
  ])("prove an original gone when its PID now has %s", (_case, now) => {
    expect(remainingProcesses([helper], answers({ 202: now }))).toEqual([]);
  });

  it.each([
    ["an unread first birth", undefined, { 202: BORN }, "first birth unread"],
    ["a refused first birth", "error-5", { 202: BORN }, "first birth error-5"],
    ["a refused later birth", BORN, { 202: "error-5" }, "error-5"],
    ["a later birth nobody answered", BORN, {}, "unread"],
  ])("keep %s a visible unknown that fails the check", async (_case, birth, now, reason) => {
    const original = { ...helper, birth };
    expect(remainingProcesses([original], answers(now))).toHaveLength(1);
    await expect(expectProcessesGone([original], answers(now), 0, "survived:")).rejects.toThrow(
      `survived: 202 unknown ${reason} (ConPTY helper)`,
    );
  });

  it("prove an original with an unread birth gone only by a free PID", () => {
    const unread = { ...helper, birth: "error-5" };
    expect(remainingProcesses([unread], answers({ 202: "gone" }))).toEqual([]);
  });

  it("name only the live original when the unchanged deadline passes", async () => {
    vi.useFakeTimers();
    const readBirths = answers({ 202: BORN, 303: ONE_TICK_LATER });
    const outcome = expectProcessesGone([helper, vendor], readBirths, 5_000, "survived:").then(
      () => "gone",
      (error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(4_900);
    await expect(Promise.race([outcome, "waiting"])).resolves.toBe("waiting");
    await vi.advanceTimersByTimeAsync(100);
    await expect(outcome).resolves.toBe("survived: 202 alive (ConPTY helper)");
  });

  it("keep an original gone once it was proven gone", async () => {
    vi.useFakeTimers();
    const readBirths = answers({ 202: "gone", 303: BORN }, { 202: "error-5", 303: "gone" });
    const outcome = expectProcessesGone([helper, vendor], readBirths, 5_000, "survived:");
    await vi.advanceTimersByTimeAsync(100);
    await outcome;
    expect(readBirths.mock.calls).toEqual([[[202, 303]], [[303]]]);
  });

  it("take only the original's own birth for a running original", () => {
    expect(() => expectProcessesAlive([helper], answers({ 202: BORN }), "misread:")).not.toThrow();
    const readBirths = answers({ 202: ONE_TICK_LATER, 303: "error-5" });
    expect(() => expectProcessesAlive([helper, vendor], readBirths, "misread:")).toThrow(
      "misread: 202 gone (ConPTY helper); 303 unknown error-5 (in-app vendor)",
    );
  });

  it("read every PID in one native call and nothing from a failed one", () => {
    const run = vi.fn(() => ({
      status: 0,
      stdout: `BIRTH|202|${BORN}|END\r\nBIRTH|303|error-5|END\r\nBIRTH|404|13411`,
    }));
    const readBirths = processBirthReader("fixture.exe", Infinity, run);
    const processes = [202, 303, 404].map((pid) => ({ pid, role: "observed" }));
    expect(observeProcesses(processes, readBirths).map(({ birth }) => birth)).toEqual([
      BORN,
      "error-5",
      undefined,
    ]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0].slice(0, 2)).toEqual([
      "fixture.exe",
      ["--process-births", "202", "303", "404"],
    ]);

    run.mockReturnValueOnce({ status: null, stdout: `BIRTH|202|${BORN}|END` });
    expect(readBirths([202]).size).toBe(0);
    expect(readBirths([]).size).toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("end every native call by the caller's own limit and start none after it", () => {
    vi.useFakeTimers();
    const run = vi.fn(() => ({ status: 0, stdout: `BIRTH|202|${BORN}|END` }));
    const readBirths = processBirthReader("fixture.exe", performance.now() + 7_000.5, run);
    const states = () => remainingProcesses([helper], readBirths).map(({ state }) => state);
    const limits = () => run.mock.calls.map(([, , { timeout }]) => timeout);

    expect(states()).toEqual(["alive"]);
    vi.advanceTimersByTime(4_000);
    expect(states()).toEqual(["alive"]);
    expect(limits()).toEqual([5_000, 3_000]);

    // A limit of 0 would be none at all, so the process stays unknown instead.
    vi.advanceTimersByTime(3_000);
    expect(states()).toEqual(["unknown unread"]);
    expect(limits()).toHaveLength(2);
  });

  it("adopt no process born before its supposed parent, nor what is below it", () => {
    const row = (pid, ppid, birth) => ({ pid, ppid, birth });
    const conpty = row(202, 101, BORN);
    const conhost = row(303, 202, ONE_TICK_LATER);
    const unread = row(404, 202, "error-5");
    const orphan = row(505, 202, ONE_TICK_EARLIER);
    const belowOrphan = row(606, 505, ONE_TICK_LATER);
    const rows = [orphan, belowOrphan, conpty, conhost, unread];
    expect(descendantsOf(rows, { pid: 101, birth: BORN })).toEqual([conpty, conhost, unread]);
  });

  it("find what the host's Job still holds and nobody recorded, by PID and birth", () => {
    const left = [
      `BIRTH|202|${BORN}|END`,
      `BIRTH|303|${ONE_TICK_LATER}|END`,
      `BIRTH|404|error-5|END`,
      "HOST_REPORT|0|listed|END",
    ].join("\r\n");
    expect(unrecordedProcesses(left, [helper, vendor])).toEqual([
      { pid: 303, role: "unrecorded", birth: ONE_TICK_LATER },
      { pid: 404, role: "unrecorded", birth: "error-5" },
    ]);
  });

  it("describe every process by PID, state and role", () => {
    expect(
      describeProcesses([
        { ...helper, state: "alive" },
        { ...vendor, state: "unknown error-5" },
      ]),
    ).toBe("202 alive (ConPTY helper); 303 unknown error-5 (in-app vendor)");
  });
});
