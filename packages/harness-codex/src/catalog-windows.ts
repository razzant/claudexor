/** By exact model slug: the longer window its catalog row announces, or null when
 * the row announces none. A missing slug was not listed, or not unambiguously. */
export type CodexCatalogWindows = ReadonlyMap<string, number | null>;

export function contextWindowTokens(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** The window sizes of one `codex debug models` answer; null when it has no model rows. */
export function readCodexCatalogWindows(catalog: unknown): CodexCatalogWindows | null {
  const rows = (catalog as { models?: unknown } | null)?.models;
  if (!Array.isArray(rows)) return null;
  const windows = new Map<string, number | null>();
  const seen = new Set<string>();
  for (const raw of rows) {
    const row = raw as Record<"slug" | "context_window" | "max_context_window", unknown> | null;
    if (typeof row?.slug !== "string") continue;
    const repeated = seen.has(row.slug);
    seen.add(row.slug);
    windows.delete(row.slug);
    const ordinary = contextWindowTokens(row.context_window);
    const maximum = contextWindowTokens(row.max_context_window);
    const unreadable = ordinary === null || (maximum === null && row.max_context_window != null);
    if (repeated || unreadable) continue;
    windows.set(row.slug, maximum !== null && maximum > ordinary ? maximum : null);
  }
  return windows;
}

/** The bound of the effort cache (effort-probe.ts), whose key and clear these share. */
const MAX_ENTRIES = 64;
const remembered = new Map<string, CodexCatalogWindows>();
let generation = 0;

/** Called by `clearCodexEffortCache`: a login keeps a home's key while changing its account. */
export function clearCodexCatalogWindows(): void {
  generation += 1;
  remembered.clear();
}

/** Open before a read. After a clear the handle neither answers nor stores anything,
 * because the read, or the key taken before it, may describe the earlier account. */
export function openCodexCatalogWindows() {
  const opened = generation;
  return {
    /** Only a longer window is worth ending a read for: a model listed without one may
     * have got it since, and the read under way would say so. */
    longer(key: string, model: string): number | undefined {
      return opened === generation ? (remembered.get(key)?.get(model) ?? undefined) : undefined;
    },
    remember(key: string, windows: CodexCatalogWindows): void {
      if (opened !== generation) return;
      remembered.delete(key);
      for (const oldest of remembered.keys()) {
        if (remembered.size < MAX_ENTRIES) break;
        remembered.delete(oldest);
      }
      remembered.set(key, windows);
    },
  };
}
