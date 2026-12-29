import { processTiming } from "@claudexor/util";
import type { StatementSync } from "node:sqlite";

type Failure = (error: unknown, context: string) => unknown;

/** Observe execution on the native object, preserving its prototype, options,
 * accessors and bindings. A prepared statement may fail long after prepare(). */
export function observeStatement(statement: StatementSync, failure: Failure): StatementSync {
  for (const method of ["get", "all", "run", "iterate"] as const) {
    const native = statement[method];
    // Classify by API, not SQL text: a RETURNING statement can also read rows.
    const kind = method === "run" ? "store.sqlite_exec" : "store.sqlite_read";
    Object.defineProperty(statement, method, {
      configurable: true,
      writable: true,
      value: function (this: StatementSync, ...args: unknown[]) {
        try {
          const start = performance.now();
          let value;
          try {
            value = Reflect.apply(native, this, args);
          } finally {
            processTiming.recordIo(kind, performance.now() - start);
          }
          return method === "iterate" ? observeIterator(value, failure) : value;
        } catch (error) {
          throw failure(error, `executing statement.${method}`);
        }
      },
    });
  }
  return statement;
}

/** SQLite steps lazily in next(). Keep the actual iterator and its native
 * return/reset behavior, including early for-of exit and iterable identity. */
function observeIterator<T extends Iterator<unknown>>(iterator: T, failure: Failure): T {
  for (const method of ["next", "return"] as const) {
    const native = iterator[method];
    if (!native) continue;
    Object.defineProperty(iterator, method, {
      configurable: true,
      writable: true,
      value: function (this: T, ...args: unknown[]) {
        try {
          const start = performance.now();
          try {
            return Reflect.apply(native, this, args);
          } finally {
            processTiming.recordIo("store.sqlite_read", performance.now() - start);
          }
        } catch (error) {
          throw failure(error, `executing statement iterator.${method}`);
        }
      },
    });
  }
  return iterator;
}
