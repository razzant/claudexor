import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { runAgyPrintCommand } from "./print-command.js";

it("does not report lost supervision as a command that never launched", async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const result = runAgyPrintCommand(
    "agy",
    "/model",
    {},
    {
      platform: "win32",
      resolveBinary: () => "/fake/agy.exe",
      spawnProcess: () => child as unknown as ChildProcess,
    },
  );
  child.stdout.end("partial");
  child.stderr.end();
  child.emit("error", Object.assign(new Error("lost"), { code: "windows_job_unconfirmed" }));
  await expect(result).resolves.toMatchObject({
    kind: "failed",
    reason: "termination_unconfirmed",
  });
});
