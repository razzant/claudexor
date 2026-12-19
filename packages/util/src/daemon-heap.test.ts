import { expect, it } from "vitest";
import { selectDaemonHeap } from "./daemon-heap.js";
import { effectiveNodeHeapArgs } from "./node-heap-args.js";

const GiB = 2 ** 30;
it.each([
  [128, 0, 4, ["--max-old-space-size=16384"], "physical"],
  [16, 0, 4, ["--max-old-space-size=8192"], "physical"],
  [8, 0, 3, ["--max-old-space-size=4096"], "physical"],
  [8, 0, 4, [], "physical"],
  [128, 2, 4, [], "cgroup"],
  [128, 16, 4, ["--max-old-space-size=8192"], "cgroup"],
  // A cgroup limit at or above physical memory is no constraint.
  [8, 8, 2, ["--max-old-space-size=4096"], "physical"],
  // Linux's unlimited UINT64_MAX rounds to 2 ** 64 in Node.
  [8, 2 ** 64 / GiB, 2, ["--max-old-space-size=4096"], "physical"],
] as const)(
  "selects capacity for host=%s GiB, cgroup=%s GiB, default=%s GiB",
  (host, cgroup, baseline, args, source) => {
    expect(
      selectDaemonHeap({
        physicalMemoryBytes: host * GiB,
        constrainedMemoryBytes: cgroup * GiB,
        defaultHeapLimitBytes: baseline * GiB,
      }),
    ).toEqual({
      nodeArgs: args,
      basis: { memoryBytes: (source === "cgroup" ? cgroup : host) * GiB, source },
    });
  },
);

it.each([
  ["--max-old-space-size=2048", []],
  ["--max-old-space-size 2048", []],
  ["--max_old_space_size=2048", []],
  ['--trace-warnings "--max-old-space-size=2048"', []],
  ["--trace-warnings", ["--max-old-space-size=16384"]],
] as const)("honors operator NODE_OPTIONS %s", (nodeOptions, expected) => {
  const input = {
    physicalMemoryBytes: 128 * GiB,
    constrainedMemoryBytes: 0,
    defaultHeapLimitBytes: 4 * GiB,
  };
  expect(selectDaemonHeap({ ...input, nodeOptions }).nodeArgs).toEqual(expected);
});

it("reports only the effective heap setting, with command-line precedence and Node aliases", () => {
  expect(effectiveNodeHeapArgs([], "--trace-warnings")).toEqual([]);
  expect(effectiveNodeHeapArgs([], '--trace-warnings --max-old-space-size="2048"')).toEqual([
    "--max-old-space-size=2048",
  ]);
  expect(
    effectiveNodeHeapArgs(["--max_old_space_size", "4096"], "--max-old-space-size=2048"),
  ).toEqual(["--max-old-space-size=4096"]);
  expect(
    effectiveNodeHeapArgs(
      ["--max_old_space_size", "4096", "--max-old-space-size=8192"],
      "--max-old-space-size=2048",
    ),
  ).toEqual(["--max-old-space-size=8192"]);
  expect(effectiveNodeHeapArgs([], '"--max-old-space-size=3072"')).toEqual([
    "--max-old-space-size=3072",
  ]);
});
