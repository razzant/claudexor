/** Bounded string/lane helpers for the live event formatter (split out of
 * live.ts at the 600-line complexity-ratchet cap). */

export function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}\u2026` : s;
}

/**
 * Lane key for per-attempt dedup state — the same pair the line renders,
 * bounded so a pathological id never bloats the map (confirm review, minor).
 */
export function laneOf(p: Record<string, unknown>): string {
  return truncate([p["attempt_id"], p["harness_id"]].filter(Boolean).join("/"), 256);
}

const AMOUNT_LABELS = {
  cash: "spend",
  valuation: "list-price valuation, not spend:",
  unknown: "reported cost of unknown meaning:",
} as const;
const AMOUNT_KINDS = ["cash", "valuation", "unknown"] as const;

/** One reported amount, called spend only when its row says it is cash. A review
 * panel's row names its parts instead of one kind; an older row names nothing. */
export function amountLine(p: Record<string, unknown>): string | null {
  const usd = p["usd"];
  if (typeof usd !== "number") return null;
  const amount = (label: string, value: number) => `${label} +$${value.toFixed(4)}`;
  const parts = AMOUNT_KINDS.flatMap((kind) => {
    const part = p[`${kind}_usd`];
    return typeof part === "number" && part !== 0 ? [amount(AMOUNT_LABELS[kind], part)] : [];
  });
  if (parts.length > 0) return `review panel: ${parts.join("; ")}`;
  const kind = AMOUNT_KINDS.find((known) => known === p["amount_kind"]);
  return amount(kind ? AMOUNT_LABELS[kind] : "reported cost", usd);
}
