import { execFileSync } from "node:child_process";
import { objectStorePath, storeEnv } from "@claudexor/workspace";
import { vi } from "vitest";
// The same module instance @claudexor/core's dist uses (its buffer owner is not re-exported).
import { CaptureBuffers } from "../../core/dist/capture-buffer.js";

/** Force every rendered patch VIEW past a 4 KiB buffer; all other Git reads stay real. */
export function overflowEveryRender(): void {
  const append = CaptureBuffers.prototype.append;
  vi.spyOn(CaptureBuffers.prototype, "append").mockImplementation(function (
    this: CaptureBuffers,
    stream,
    chunk,
  ) {
    if (stream === "stdout" && chunk.includes("diff --git"))
      (this as unknown as { budget: number }).budget = 4096;
    return append.call(this, stream, chunk);
  });
}

/** Read a saved blob, including its trailing bytes, from the project store alone. */
export const savedBlob = (root: string, tree: string, path: string) => {
  const store = objectStorePath(root);
  return execFileSync("git", ["-C", store, "cat-file", "-p", `${tree}:${path}`], {
    env: { ...process.env, ...storeEnv(store) },
  }).toString("utf8");
};
