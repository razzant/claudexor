import { withPoolWriteSlot } from "../src/libuv-pool.js";

// Occupy the only write slot until the operation's preceding read has completed.
export async function holdWriteSlot(start: () => Promise<void>, whileHeld: () => Promise<void>) {
  const key = Symbol.for("claudexor.libuvPoolSize");
  const global = globalThis as Record<symbol, unknown>;
  const previous = global[key];
  let work: Promise<void> | undefined;
  global[key] = 3;
  try {
    await withPoolWriteSlot(undefined, async () => {
      work = start();
      await whileHeld();
    });
  } finally {
    if (previous === undefined) delete global[key];
    else global[key] = previous;
    await work;
  }
}
