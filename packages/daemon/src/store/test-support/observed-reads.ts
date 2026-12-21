import { vi } from "vitest";
import type { EngineStore } from "../store.js";

type Read = { sql: string; args: readonly unknown[]; rows: number; plan: () => string };
/** Record executions during one synchronous operation, including reuse of cached statements.
 * Explain the same SQL and bindings after detaching the observer. */
export function observeReads<T>(store: EngineStore, operation: (reads: readonly Read[]) => T) {
  const prepare = store.prepare.bind(store);
  const seen = new Set<object>();
  const restore: Array<() => void> = [];
  const reads: Read[] = [];
  const prepared = vi.spyOn(store, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (!seen.has(statement)) {
      seen.add(statement);
      for (const method of ["get", "all"] as const) {
        const native = statement[method];
        const spy = vi.spyOn(statement, method).mockImplementation((...args: unknown[]) => {
          const result = Reflect.apply(native, statement, args);
          reads.push({
            sql,
            args,
            rows: Array.isArray(result) ? result.length : Number(result !== undefined),
            plan() {
              const explain = prepare(`EXPLAIN QUERY PLAN ${sql}`);
              const plan = Reflect.apply(explain.all, explain, args) as ReturnType<
                typeof explain.all
              >;
              return plan.map((row) => String(row["detail"])).join("\n");
            },
          });
          return result;
        });
        restore.push(() => spy.mockRestore());
      }
    }
    return statement;
  });
  try {
    const result = operation(reads);
    return { result, reads, prepared: prepared.mock.calls.map(([sql]) => sql) };
  } finally {
    prepared.mockRestore();
    for (const reset of restore) reset();
  }
}
