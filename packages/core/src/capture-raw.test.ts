import { afterEach, expect, it, vi } from "vitest";
import { CaptureBuffers } from "./capture-buffer.js";
import { CAPTURE_BUFFER_BUDGET_BYTES, CaptureOutputExceeded, runCaptureRaw } from "./proc.js";

afterEach(() => vi.restoreAllMocks());

it.each(["stdout", "stderr"] as const)(
  "refuses a chunk past the combined budget on %s; the owner releases both streams",
  (stream) => {
    const buffers = new CaptureBuffers(8);
    buffers.append("stdout", Buffer.alloc(5));
    buffers.append("stderr", Buffer.alloc(3));
    expect(buffers.bufferedBytes).toBe(8);
    expect(() => buffers.append(stream, Buffer.from("x"))).toThrow(CaptureOutputExceeded);
    // Nothing past the budget is held; the in-budget bytes wait for the owner.
    expect(buffers.bufferedBytes).toBe(8);
    buffers.clear();
    expect(buffers.bufferedBytes).toBe(0);
    expect(buffers.text("stdout")).toBe("");
    expect(buffers.text("stderr")).toBe("");
  },
);

it.each([
  // The budget cuts stdout itself: the prefix read in budget, no EOF.
  ["stdout", "w(1, 'ab'); setTimeout(() => w(1, 'cdef'), 300)", false],
  // stderr fails after stdout's EOF: the stdout read is whole.
  ["stderr", "w(1, 'ab'); fs.closeSync(1); setTimeout(() => w(2, 'cdef'), 300)", true],
] as const)(
  "byte mode keeps the in-budget stdout prefix and its EOF on a %s overflow",
  async (stream, script, ended) => {
    const append = CaptureBuffers.prototype.append;
    vi.spyOn(CaptureBuffers.prototype, "append").mockImplementation(function (
      this: CaptureBuffers,
      target,
      chunk,
    ) {
      (this as unknown as { budget: number }).budget = 4;
      return append.call(this, target, chunk);
    });
    const error = await runCaptureRaw(
      process.execPath,
      ["-e", `const fs = require('node:fs'); const w = fs.writeSync; ${script}`],
      { stdoutBytes: true },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CaptureOutputExceeded);
    expect(error).toMatchObject({
      stream,
      bufferBudgetBytes: 4,
      stdoutBytes: Buffer.from("ab"),
      stdoutEnded: ended,
    });
  },
);

it.each([1, 2] as const)(
  "refuses overflow on fd %s before concatenation and preserves the typed cause",
  async (fd) => {
    const concat = vi.spyOn(Buffer, "concat");
    vi.spyOn(CaptureBuffers.prototype, "append").mockImplementation((stream) => {
      throw new CaptureOutputExceeded(stream);
    });
    let error: unknown;
    try {
      await runCaptureRaw(process.execPath, [
        "-e",
        `
      const fs = require('node:fs');
      const block = Buffer.alloc(1024 * 1024, 65);
      let remaining = ${128 * 1024};
      while (remaining) {
        const count = Math.min(remaining, block.length);
        let offset = 0;
        while (offset < count) offset += fs.writeSync(${fd}, block, offset, count - offset);
        remaining -= count;
      }
    `,
      ]);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CaptureOutputExceeded);
    expect(error).not.toBeInstanceOf(RangeError);
    expect(error).toMatchObject({
      stream: fd === 1 ? "stdout" : "stderr",
      bufferBudgetBytes: CAPTURE_BUFFER_BUDGET_BYTES,
    });
    expect(
      concat.mock.calls.filter(
        ([chunks]) => chunks.reduce((sum, chunk) => sum + chunk.length, 0) > 0,
      ),
    ).toEqual([]);
  },
);

it("preserves exact UTF-8/CRLF bytes, stderr, and the native exit code under budget", async () => {
  const result = await runCaptureRaw(process.execPath, [
    "-e",
    "require('node:fs').writeSync(1, 'a\\r\\n☺b'); require('node:fs').writeSync(2, 'error\\r\\n'); process.exit(7)",
  ]);
  expect(result).toEqual({ code: 7, signal: null, stdout: "a\r\n☺b", stderr: "error\r\n" });
});

it("returns stdout as its exact bytes, invalid UTF-8 included, with the reader's EOF", async () => {
  const result = await runCaptureRaw(
    process.execPath,
    ["-e", "require('node:fs').writeSync(1, Buffer.from([0x7b, 0xff, 0x0d, 0x0a, 0x61]))"],
    { stdoutBytes: true },
  );
  expect(result).toEqual({
    code: 0,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutBytes: Buffer.from([0x7b, 0xff, 0x0d, 0x0a, 0x61]),
    stdoutEnded: true,
  });
});

it("hands onOutput each chunk of each stream, stdout in the order its bytes are kept", async () => {
  const seen = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  const result = await runCaptureRaw(
    process.execPath,
    ["-e", "const w = require('node:fs').writeSync; w(1, 'a\\n'); w(2, 'e'); w(1, 'b\\n')"],
    {
      stdoutBytes: true,
      onOutput: (stream, chunk) => {
        seen[stream].push(chunk);
      },
    },
  );
  expect(result.stdoutBytes).toEqual(Buffer.from("a\nb\n"));
  expect(Buffer.concat(seen.stdout)).toEqual(result.stdoutBytes);
  expect(Buffer.concat(seen.stderr).toString()).toBe("e");
});
