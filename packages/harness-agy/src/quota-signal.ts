import type { RateLimitSignal } from "@claudexor/schema";
import { AGY_KNOWN_MODELS } from "./known-models.js";

/** The vendor names these two quota groups explicitly. Declare known family
 * prefixes alongside historical ids so newly enumerated siblings keep their
 * actual quota without assigning arbitrary unknown ids to either group. */
export const AGY_QUOTA_MODEL_GROUPS = {
  gemini: {
    applies_to_models: AGY_KNOWN_MODELS.filter((id) => id.startsWith("gemini-")),
    applies_to_model_prefixes: ["gemini-"],
  },
  thirdParty: {
    applies_to_models: AGY_KNOWN_MODELS.filter(
      (id) => id.startsWith("claude-") || id.startsWith("gpt-"),
    ),
    applies_to_model_prefixes: ["claude-", "gpt-"],
  },
};

const THIRD_PARTY_QUOTA_RE = /\bthird[- ]party quota reached\b/i;
const INDIVIDUAL_QUOTA_RE = /\bindividual quota reached\b/i;
const RESETS_IN_RE =
  /\bresets\s+in\s+((?:\d+(?:\.\d+)?(?:ms|d|h|m|s)(?:\s+(?=\d))?)+)(?!(?:\s*\d|[a-z0-9]))/i;
const DURATION_PART_RE = /(\d+(?:\.\d+)?)(ms|d|h|m|s)/gi;

const UNIT_MS: Record<string, number> = {
  d: 24 * 60 * 60 * 1000,
  h: 60 * 60 * 1000,
  m: 60 * 1000,
  s: 1000,
  ms: 1,
};

const UNIT_RANK: Record<string, number> = {
  d: 0,
  h: 1,
  m: 2,
  s: 3,
  ms: 4,
};

/** Parse AGY's relative reset phrase (`Resets in 3h32m4s`, `Resets in 141h45m8s`,
 * `Resets in 2d 3h 4m`, etc.) into a positive integer millisecond delay, or
 * null when absent, zero, malformed, or carrying duplicate/out-of-order units. */
export function parseAgyResetDurationMs(words: string): number | null {
  const match = RESETS_IN_RE.exec(words);
  if (!match?.[1]) return null;
  let totalMs = 0;
  let lastRank = -1;
  let matchedChars = 0;
  const raw = match[1].trim();
  for (const part of raw.matchAll(DURATION_PART_RE)) {
    const amount = Number(part[1]);
    const unit = part[2]!.toLowerCase();
    const rank = UNIT_RANK[unit];
    const unitMs = UNIT_MS[unit];
    if (!Number.isFinite(amount) || rank === undefined || unitMs === undefined) return null;
    if (rank <= lastRank) return null;
    lastRank = rank;
    totalMs += amount * unitMs;
    matchedChars += part[0].length;
  }
  // Ensure only recognized duration tokens and whitespace appeared in the capture.
  if (matchedChars !== raw.replace(/\s+/g, "").length) return null;
  const delayMs = Math.ceil(totalMs);
  return Number.isSafeInteger(delayMs) && delayMs > 0 ? delayMs : null;
}

function errorWords(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    try {
      return JSON.stringify(error);
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * Translate AGY's structured inference-quota refusal (`Third-party quota reached`
 * or `Individual quota reached`) on a failure channel (`result.error`, non-tool
 * error step, or stderr/`AGY_ERROR`) into a typed `RateLimitSignal`.
 *
 * Neither vendor phrase distinguishes the 5-hour window from the weekly window
 * (both 3h and 141h resets use identical wording), so `constraint_id` stays
 * unset rather than invented. When the vendor explicitly names a relative reset
 * duration (`Resets in <duration>`), `retry_delay_ms` and an absolute
 * `resets_at` (`observedAtIso + delay`) are derived so in-run continuation
 * chooses `afterLimit` (rotation / pinned terminal) instead of `backoffOnly`
 * transport retries and cross-run cooldown holds until that instant. When no
 * duration is named, `reopening: "unknown"` preserves the #658 contract without
 * deriving a reset.
 *
 * Scope: `Third-party quota reached` explicitly names the third-party pool
 * (`AGY_QUOTA_MODEL_GROUPS.thirdParty`), keeping Gemini usable on the same
 * profile; `Individual quota reached` names no model group (observed across
 * both Gemini and third-party models) and stays account-wide so reactive
 * cooldown cools the profile until reset or the next authoritative `/quota`
 * read replaces it with per-group windows.
 */
export function agyInferenceQuotaSignal(
  error: unknown,
  observedAtIso: string,
): RateLimitSignal | undefined {
  const words = errorWords(error);
  const thirdParty = THIRD_PARTY_QUOTA_RE.test(words);
  const individual = !thirdParty && INDIVIDUAL_QUOTA_RE.test(words);
  if (!thirdParty && !individual) return undefined;

  const scope = thirdParty
    ? {
        applies_to_models: [...AGY_QUOTA_MODEL_GROUPS.thirdParty.applies_to_models],
        applies_to_model_prefixes: [...AGY_QUOTA_MODEL_GROUPS.thirdParty.applies_to_model_prefixes],
      }
    : {};

  const delayMs = parseAgyResetDurationMs(words);
  const observedMs = Date.parse(observedAtIso);
  if (delayMs !== null && Number.isFinite(observedMs)) {
    const resetDate = new Date(observedMs + delayMs);
    if (Number.isFinite(resetDate.getTime())) {
      return {
        ...scope,
        resets_at: resetDate.toISOString(),
        retry_delay_ms: delayMs,
      };
    }
  }
  return {
    ...scope,
    resets_at: null,
    retry_delay_ms: null,
    reopening: "unknown",
  };
}
