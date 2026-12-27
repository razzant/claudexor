import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  birthEpochSeconds,
  createProcessTableReader,
  descendantProcessRows,
  parseProcessTableRow,
  type ProcessTableRow,
} from "./process-table.js";

/** How `ps` ends while set, instead of the real one: its exit code and what it says. */
const ps = vi.hoisted(() => ({
  ends: undefined as [code: number | string, stderr: string] | undefined,
}));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const execFile = (...args: unknown[]) => {
    if (!ps.ends) return (real.execFile as (...all: unknown[]) => unknown)(...args);
    const [code, stderr] = ps.ends;
    (args.at(-1) as (...told: unknown[]) => void)(Object.assign(new Error(), { code }), "", stderr);
  };
  return { ...real, execFile };
});

describe("process table rows", () => {
  it("parses pid/ppid/pgid/lstart rows, including a space-padded day, and rejects anything else", () => {
    expect(parseProcessTableRow("13235 90801 777 Mon Oct 12 14:08:47 2026    ")).toEqual({
      pid: 13235,
      ppid: 90801,
      pgid: 777,
      birth: "Mon Oct 12 14:08:47 2026",
    });
    expect(parseProcessTableRow("    1     0     1 Sat Oct  5 20:10:23 2026")).toEqual({
      pid: 1,
      ppid: 0,
      pgid: 1,
      birth: "Sat Oct 5 20:10:23 2026",
    });
    expect(parseProcessTableRow("garbage")).toBeNull();
    expect(parseProcessTableRow("12 34 56")).toBeNull();
    expect(parseProcessTableRow("")).toBeNull();
  });

  it("orders births by epoch seconds and refuses unparseable text", () => {
    const a = birthEpochSeconds("Mon Oct 12 14:00:00 2026")!;
    const b = birthEpochSeconds("Mon Oct 12 14:00:05 2026")!;
    expect(b - a).toBe(5);
    expect(birthEpochSeconds("not a date")).toBeNull();
  });

  it("walks descendants by ppid, including a setsid grandchild in its own group and the root itself", () => {
    const rows: ProcessTableRow[] = [
      { pid: 1, ppid: 0, pgid: 1, birth: "x" },
      { pid: 100, ppid: 1, pgid: 100, birth: "x" },
      { pid: 200, ppid: 100, pgid: 200, birth: "x" },
      { pid: 210, ppid: 200, pgid: 200, birth: "x" },
      { pid: 999, ppid: 1, pgid: 999, birth: "x" },
    ];
    expect(descendantProcessRows(100, rows).map((r) => r.pid)).toEqual([100, 200, 210]);
    expect(descendantProcessRows(555, rows)).toEqual([]);
  });
});

it.each([
  ["gone when `ps` finds no such process", 1, "", null, false],
  [
    "unreadable when `ps` says what went wrong",
    1,
    "ps: malloc: Cannot allocate memory\n",
    "unreadable",
    false,
  ],
  ["unreadable when `ps` ends otherwise", 2, "", "unreadable", false],
  ["unreadable on a host without `ps`, and says that", "ENOENT", "", "unreadable", true],
  [
    "unreadable where `ps` tells no births, and says that",
    1,
    "ps: unrecognized option: p\nBusyBox v1.36.1 multi-call binary.\n\nUsage: ps [-o COL1]\n",
    "unreadable",
    true,
  ],
])("takes a process for %s", async (_what, code, stderr, told, missing) => {
  ps.ends = [code, stderr];
  try {
    const reader = createProcessTableReader();
    expect(await reader.row(300)).toBe(told);
    expect(reader.missing!()).toBe(missing);
  } finally {
    ps.ends = undefined;
  }
});

describe.runIf(process.platform !== "win32")("createProcessTableReader (real ps)", () => {
  it("reads one pid's row, reports a vanished pid as null, and lists itself in the snapshot", async () => {
    const reader = createProcessTableReader();
    const self = await reader.row(process.pid);
    expect(self).toMatchObject({ pid: process.pid });
    expect(typeof (self as ProcessTableRow).birth).toBe("string");
    expect(birthEpochSeconds((self as ProcessTableRow).birth)).not.toBeNull();
    const rows = await reader.snapshot();
    expect(rows?.some((r) => r.pid === process.pid)).toBe(true);
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    const pid = child.pid!;
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    expect(await reader.row(pid)).toBeNull();
  });
});
