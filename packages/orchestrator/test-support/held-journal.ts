import { promises } from "node:fs";
import { sep } from "node:path";
import { onTestFinished, vi } from "vitest";
import { orderedAppender } from "@claudexor/util";

async function until(label: string, predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Hold writes under this run on demand. Wait for both actual I/O and backpressure. */
export function holdJournalWrites(runDir: string) {
  const global = globalThis as Record<symbol, unknown>;
  const pool = Symbol.for("claudexor.libuvPoolSize");
  const previous = global[pool];
  // Six write slots so the held writes never starve the run's other work.
  global[pool] = 8;
  let holding = false;
  let unblock!: () => void;
  const gate = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const held: string[] = [];
  const realOpen = promises.open;
  const open = vi.spyOn(promises, "open").mockImplementation((async (
    ...args: Parameters<typeof promises.open>
  ) => {
    const handle = await realOpen(...args);
    const path = String(args[0]);
    if (!path.startsWith(runDir + sep)) return handle;
    const write = handle.write.bind(handle) as (...writeArgs: unknown[]) => Promise<unknown>;
    handle.write = (async (...writeArgs: unknown[]) => {
      if (holding) {
        held.push(path);
        await gate;
      }
      return write(...writeArgs);
    }) as unknown as typeof handle.write;
    return handle;
  }) as typeof promises.open);

  onTestFinished(() => {
    unblock();
    open.mockRestore();
    if (previous === undefined) delete global[pool];
    else global[pool] = previous;
  });

  return {
    start() {
      holding = true;
    },
    async waitUntilFull(path: string) {
      await until("the run journal is full", () => orderedAppender.full(path));
      await until("the journal write to be held", () => held.includes(path));
    },
    release() {
      holding = false;
      unblock();
    },
  };
}
