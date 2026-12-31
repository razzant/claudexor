import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { isRunScopeMarkerName } from "./process-scope.js";

// Metadata lives in the CREATE_NEW name, not a second write that could be
// torn or zero-filled. Earlier readers still recognize marker.*.pending.
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

export function jobTicketName(marker: string, boot?: string): string {
  const stem = `${marker}.${randomUUID()}`;
  if (!boot) return `${stem}.pending`;
  const record = `${stem}.${boot}`;
  return `${record}.${digest(record)}.pending`;
}

function previousBoot(name: string, current: string): boolean {
  const [marker, nonce, boot, check, suffix, extra] = name.split(".");
  if (
    !marker ||
    !isRunScopeMarkerName(marker) ||
    !nonce ||
    !boot ||
    suffix !== "pending" ||
    extra !== undefined
  )
    return false;
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(nonce) ||
    !/^b1-[0-9a-f]{32}-[0-9a-f]{8}-[0-9a-f]{16}$/.test(boot) ||
    check !== digest(`${marker}.${nonce}.${boot}`)
  )
    return false;
  const [, place, sequence, birth] = boot.split("-");
  const [, here, now, system] = current.split("-");
  // Neither a loader attempt nor a time reading alone releases a workspace.
  return (
    place === here &&
    sequence !== "00000000" &&
    sequence < now &&
    birth !== "0000000000000000" &&
    birth !== system
  );
}

/** Under root authority, before purge replay or workspace recovery. The
 * native helper never recycles a name and denies sharing while it owns it.
 * A failed move stays pending; all consumers reread the actual directory. */
export async function recoverJobTickets(
  directory: string,
  probe: () => Promise<string>,
  log: (message: string) => void,
): Promise<string | undefined> {
  let boot: string | undefined;
  try {
    await mkdir(directory, { recursive: true });
    const match = /^cx-job-v1 ([0-9a-f]{8}) ([0-9a-f]{16}) ([0-9a-f]{160})\n$/.exec(await probe());
    if (
      !match ||
      !/[1-9a-f]/.test(match[3]) ||
      match[1] === "00000000" ||
      match[2] === "0000000000000000"
    )
      throw new Error("No boot identity");
    boot = `b1-${digest(match[3])}-${match[1]}-${match[2]}`;
    let archive: string | undefined;
    let moved = 0,
      held = 0;
    for (const name of await readdir(directory)) {
      if (!name.endsWith(".pending")) continue;
      if (previousBoot(name, boot)) {
        try {
          const file = join(directory, name);
          const info = await lstat(file);
          if (info.isFile() && info.size === 0 && info.nlink === 1) {
            archive ??= await mkdtemp(join(directory, "previous-boot-"));
            await rename(file, join(archive, name));
            moved++;
            continue;
          }
        } catch {
          /* Lost race or I/O failure: no clearance inferred. */
        }
      }
      held++;
    }
    if (moved || held)
      log(`Windows Job tickets: ${moved} archived after reboot, ${held} not cleared`);
  } catch {
    log("Windows Job boot recovery unavailable; unresolved tickets remain pending");
  }
  return boot;
}
