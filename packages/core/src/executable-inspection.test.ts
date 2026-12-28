import { SetupExecutableEvidence } from "@claudexor/schema";
import { expect, it, vi } from "vitest";
import { inspectExecutable } from "./executable-inspection.js";

// Simulate high-bit inode numbers without requiring a particular filesystem.
const inode = vi.hoisted(() => ({ opened: 0n, named: 0n }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    fstatSync: (fd: number) =>
      Object.assign(fs.fstatSync(fd, { bigint: true }), { ino: inode.opened }),
    lstatSync: (path: string) =>
      Object.assign(fs.lstatSync(path, { bigint: true }), { ino: inode.named }),
  };
});

it.each([
  [42n, "42"],
  [-9152520581188309671n, "9294223492521241945"],
  [-1n, "18446744073709551615"],
] as const)("encodes inode %s as unsigned setup evidence", (value, expected) => {
  inode.opened = inode.named = value;
  const info = inspectExecutable(process.execPath);
  expect(info.identityStable).toBe(true);
  expect(SetupExecutableEvidence.shape.inode.parse(info.inode)).toBe(expected);
});

it("still detects a different inode at the executable path", () => {
  inode.opened = -2n;
  inode.named = -1n;
  expect(inspectExecutable(process.execPath).identityStable).toBe(false);
});
