import { measureWork } from "@claudexor/util";
import type { ProcessIdentityReader } from "./process-identity.js";

/** Only Darwin and Windows use synchronous helpers for identity reads. */
export function readTimedIdentity(reader: ProcessIdentityReader, pid: number, platform: string) {
  return platform === "darwin" || platform === "win32"
    ? measureWork({ operation: "process.sync", site: "identity" }, () => reader.read(pid))
    : reader.read(pid);
}
