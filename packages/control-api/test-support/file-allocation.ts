import { statSync } from "node:fs";

/** Before removal, measure the test file itself in 512-byte blocks. A zero
 * count for resident data on Windows is not a measure of the space held. */
export function fileAllocation(path: string): number {
  const info = statSync(path);
  const unmeasured =
    info.blocks === undefined ||
    (process.platform === "win32" && info.blocks === 0 && info.size > 0);
  return unmeasured ? info.size : info.blocks * 512;
}
