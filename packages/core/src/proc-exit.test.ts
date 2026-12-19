import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCapture, runCaptureRaw } from "./proc.js";

// POSIX-only inheritance proof: Windows libuv puts a non-detached child in
// its parent's kill-on-close Job Object, so immediate parent exit kills this
// descendant before it can write. The direct-child proof below runs everywhere.
const exitsBeforePipesClose = [
  "const wait = `const fs = require('node:fs');",
  "const end = Date.now()+1500;",
  "const timer = setInterval(()=>{",
  "  const exited=fs.existsSync(process.argv[1]);",
  "  if(!exited && Date.now()<end)return;",
  "  clearInterval(timer);console.log(exited?'tail':'late exit notification');",
  "},10);`;",
  "require('node:child_process').spawn(process.execPath,['-e',wait,process.argv[1]],{stdio:'inherit'});",
  "process.exit(1);",
].join("\n");

const captures = [
  ["line capture", runCapture],
  ["raw capture", runCaptureRaw],
] as const;

describe("capture native exit observation", () => {
  it.each(captures)(
    "observes native exit before %s completes and retains the child's bytes",
    async (_label, capture) => {
      let completed = false;
      const exits: Array<{
        code: number | null;
        signal: NodeJS.Signals | null;
        completed: boolean;
      }> = [];
      // A synchronous direct-child write is guaranteed before exit on every
      // platform; no descendant or inherited-pipe lifetime is assumed.
      const result = await capture(
        process.execPath,
        ["-e", "require('node:fs').writeSync(1, 'direct\\n'); process.exit(1)"],
        {
          onExit: (code, signal) => exits.push({ code, signal, completed }),
        },
      ).then((value) => {
        completed = true;
        return value;
      });
      expect(exits).toEqual([{ code: 1, signal: null, completed: false }]);
      expect(result).toEqual({ code: 1, signal: null, stdout: "direct\n", stderr: "" });
    },
  );

  it.skipIf(process.platform === "win32").each(captures)(
    "on POSIX, notifies exit before inherited pipe drain without completing %s early",
    async (_label, capture) => {
      const dir = mkdtempSync(join(tmpdir(), "capture-exit-"));
      const marker = join(dir, "exited");
      try {
        let resolveExit!: () => void;
        const exited = new Promise<void>((resolve) => {
          resolveExit = resolve;
        });
        let completed = false;
        const exits: Array<[number | null, NodeJS.Signals | null]> = [];
        const result = capture(process.execPath, ["-e", exitsBeforePipesClose, marker], {
          onExit: (code, signal) => {
            exits.push([code, signal]);
            writeFileSync(marker, "");
            resolveExit();
          },
        }).then((value) => {
          completed = true;
          return value;
        });
        await Promise.race([exited, result]);
        expect(exits).toEqual([[1, null]]);
        expect(completed).toBe(false);
        expect(await result).toEqual({ code: 1, signal: null, stdout: "tail\n", stderr: "" });
        expect(exits).toHaveLength(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
