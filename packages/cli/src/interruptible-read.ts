import { addAbortListener } from "node:events";

/** Bound a read even when an underlying operation cannot itself be cancelled. */
export async function interruptibleRead<T>(signal: AbortSignal, read: () => Promise<T>) {
  signal.throwIfAborted();
  let listener!: ReturnType<typeof addAbortListener>;
  const interrupted = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([interrupted, read()]);
  } finally {
    listener[Symbol.dispose]();
  }
}
