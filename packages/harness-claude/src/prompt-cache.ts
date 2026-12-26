import { composeSpawnEnv } from "@claudexor/core";
import type {
  HarnessEvent,
  HarnessRunSpec,
  ModelCallOptions,
  PromptCacheTtlReceipt,
} from "@claudexor/schema";
import { observedPromptCacheTtl, PromptCacheTtl } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import { exactSelection, sameModel } from "./model-verdict.js";

/** Claude Code reads the main-conversation lifetime and the lifetime of every
 * other request bucket (subagents, workflows, compaction, titles) from these
 * variables since 2.1.242. A process variable outranks the profile's
 * `promptCacheTtl`/`subagentPromptCacheTtl` settings and helper frontmatter;
 * only `FORCE_PROMPT_CACHING_5M` outranks it. */
export const CLAUDE_PROMPT_CACHE_TTL_ENV = [
  "CLAUDE_CODE_PROMPT_CACHE_TTL",
  "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL",
] as const;
const FIRST_READING_CLI = [2, 1, 242] as const;
/** The first release seen on a loopback stand to forward a caller's breakpoint
 * unchanged beside exactly three of its own, one below the provider's limit of
 * four (also seen on 2.1.357 and 2.1.358; model-cache-loopback.test.ts). */
const FIRST_FORWARDING_CLI = [2, 1, 355] as const;
/** Claude Code splits a `--system-prompt-file` at the first line that holds only
 * this, removes the line and ends each part in a cache breakpoint:
 * https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts */
export const SYSTEM_PROMPT_BOUNDARY = "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__";
/** The first release seen to split there and still place exactly three breakpoints.
 * The line is documented from 2.1.275; an older CLI would hand it to the model as text. */
const FIRST_SPLITTING_CLI = FIRST_FORWARDING_CLI;
/** Goes with every split prompt, and with no other. On a direct connection the
 * CLI otherwise marks the first part `scope: "global"`, and that part holds the
 * caller's own text. This documented control leaves both breakpoints without a
 * scope, unless a managed policy turns it off: a policy outranks the launch's
 * environment, and nothing here reads one. What else it takes from the request
 * is in docs/ARCHITECTURE.md; a raw step misses only the CLI's thinking
 * estimates, for which `generationOf` reads the counted tokens. */
export const SPLIT_PROMPT_ENV = { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1" };

/** An explicit lifetime governs both buckets. Default adds and removes nothing,
 * so native defaults, profile settings and inherited variables stay in effect. */
export function withClaudePromptCacheTtl(spec: HarnessRunSpec): HarnessRunSpec {
  const ttl = spec.prompt_cache_ttl;
  if (ttl === undefined) return spec;
  const env = { ...spec.env };
  for (const key of CLAUDE_PROMPT_CACHE_TTL_ENV) env[key] = ttl;
  return { ...spec, env };
}

/** The cache options a raw model step can honor on this CLI. An unknown version
 * proves nothing, so it lists none. */
export function modelStepCacheOptions(
  version: unknown,
): Array<"cachePrefixMessages" | "cacheSystemMessages" | "promptCacheTtl"> {
  const from = (first: readonly number[]) => (compareVersion(version, first) ?? -1) >= 0;
  return [
    ...(from(FIRST_FORWARDING_CLI) ? (["cachePrefixMessages"] as const) : []),
    ...(from(FIRST_SPLITTING_CLI) ? (["cacheSystemMessages"] as const) : []),
    ...(from(FIRST_READING_CLI) ? (["promptCacheTtl"] as const) : []),
  ];
}

export const asksForCache = (options: ModelCallOptions): boolean =>
  options.cachePrefixMessages !== undefined ||
  options.cacheSystemMessages !== undefined ||
  options.promptCacheTtl !== undefined;

/** The child's environment by the names the CLI looks up. Windows ignores their
 * case, so a control inherited there in another spelling is in force too. */
const asRead = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  process.platform === "win32"
    ? Object.fromEntries(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]))
    : env;

/** Whether a native control turns caching off for this model. The CLI applies
 * `DISABLE_PROMPT_CACHING_<FAMILY>` to the model that family's alias stands for,
 * and families come and go, so any such variable counts. It covers a request
 * that names the family, resolves to it, or asks for the model its alias
 * resolves to. A name no read resolved and that is no provider id
 * (`claude-<family>-…`) counts as covered: leaving out a hint is always safe. */
function cachingDisabled(
  model: string,
  resolutions: ReadonlyMap<string, string> | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (envFlag(env.DISABLE_PROMPT_CACHING)) return true;
  const off = Object.keys(env).flatMap((name) => {
    const family = /^DISABLE_PROMPT_CACHING_(.+)$/.exec(name)?.[1];
    return family && envFlag(env[name]) ? [family.toLowerCase()] : [];
  });
  if (off.length === 0) return false;
  const exact = exactSelection(resolutions, model);
  if (!/claude-(?:\d+-)*[a-z]{2}/i.test(exact)) return true;
  const aliases = [...(resolutions ?? [])].flatMap(([alias, target]) =>
    sameModel(target, exact) ? [alias] : [],
  );
  const names = [model, exact, ...aliases].join(" ").toLowerCase();
  return off.some((family) => names.includes(family));
}

/** Whether an extra request body has a `cache_control` key at any depth, however
 * JSON spells it. The body is read as the CLI reads it: a byte-order mark is
 * skipped, and text that is no JSON object adds nothing to the request. A parse
 * error stays here, because its message can quote the value. */
function bringsBreakpoint(extraBody: string | undefined): boolean {
  if (!extraBody) return false;
  let found = false;
  try {
    const body: unknown = JSON.parse(extraBody.replace(/^\uFEFF/, ""), (key, value: unknown) => {
      found ||= key === "cache_control";
      return value;
    });
    return found && !Array.isArray(body);
  } catch {
    return false;
  }
}

/**
 * What a raw model step does about the prompt cache: the lifetime its own
 * breakpoint carries (null places none), whether the system prompt may go out
 * in two parts, and the variable that gives the CLI's breakpoints that lifetime.
 * Lifetimes must agree: the provider refuses a one-hour entry after a
 * five-minute one, and the CLI's default depends on the login and its usage
 * credits. `childEnv` is the composed child environment. Its native controls
 * stay as they are and are followed in the CLI's own order:
 * `FORCE_PROMPT_CACHING_5M` over the caller's lifetime, that over an inherited
 * one. `resolutions` are those of the catalog read the operation selected. A
 * request that asks for nothing, or only for a breakpoint or a split this CLI is
 * not known to support, launches exactly as before. A lifetime the caller names
 * is set on any version, also on one that may not read it. A split alone names
 * none: both parts carry the CLI's own breakpoints, which agree without one.
 */
export function modelStepCache(
  options: ModelCallOptions,
  model: string,
  resolutions: ReadonlyMap<string, string> | undefined,
  childEnv: NodeJS.ProcessEnv,
  version: unknown,
): { breakpoint: PromptCacheTtl | null; splitSystem: boolean; env: Record<string, string> } {
  const env = asRead(childEnv);
  // An extra request body with a breakpoint of its own could make a fifth, which the
  // provider refuses: beside it the step places none and splits nothing. A lifetime the
  // caller names still governs the CLI's own breakpoints.
  const honored =
    cachingDisabled(model, resolutions, env) || bringsBreakpoint(env.CLAUDE_CODE_EXTRA_BODY)
      ? []
      : modelStepCacheOptions(version);
  const takes = (option: "cachePrefixMessages" | "cacheSystemMessages") =>
    options[option] !== undefined && honored.includes(option);
  const marks = takes("cachePrefixMessages");
  const splitSystem = takes("cacheSystemMessages");
  if (!marks && options.promptCacheTtl === undefined)
    return { breakpoint: null, splitSystem, env: {} };
  const variable = CLAUDE_PROMPT_CACHE_TTL_ENV[0];
  const inherited = PromptCacheTtl.safeParse(env[variable]).data;
  const ttl = envFlag(env.FORCE_PROMPT_CACHING_5M)
    ? "5m"
    : (options.promptCacheTtl ??
      inherited ??
      (envFlag(env.ENABLE_PROMPT_CACHING_1H) ? "1h" : "5m"));
  return { breakpoint: marks ? ttl : null, splitSystem, env: { [variable]: ttl } };
}

/** The lifetime one result's usage reports for its writes; null when it
 * reports none, both, or no split. */
export function reportedCacheTtl(usage: any): PromptCacheTtl | null {
  const split = addWriteSplit(undefined, usage?.cache_creation);
  const observed = observedPromptCacheTtl(split?.fiveMinute ?? null, split?.oneHour ?? null);
  return observed === "5m" || observed === "1h" ? observed : null;
}

/** Claude Code's own boolean variable parsing (`isEnvTruthy`). */
function envFlag(value: string | undefined): boolean {
  return value !== undefined && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/**
 * Native controls KNOWN to keep the submitted lifetime from governing this
 * session, read from the composed child environment with the CLI's semantics.
 * A per-family disable covers only the model its alias resolves to, which is
 * certain only when the session was asked for that bare alias; any other model
 * stays unclaimed and the observed split decides.
 */
export function claudePromptCacheOverrides(
  ttl: PromptCacheTtl,
  model: string | null,
  env: NodeJS.ProcessEnv,
): string[] {
  const reasons: string[] = [];
  if (ttl === "1h" && envFlag(env.FORCE_PROMPT_CACHING_5M))
    reasons.push("FORCE_PROMPT_CACHING_5M is set, which forces 5m for both buckets");
  if (envFlag(env.DISABLE_PROMPT_CACHING))
    reasons.push("DISABLE_PROMPT_CACHING is set, which disables prompt caching for every model");
  const alias = model?.trim().toLowerCase();
  if (alias === "haiku" || alias === "sonnet" || alias === "opus") {
    const key = `DISABLE_PROMPT_CACHING_${alias.toUpperCase()}`;
    if (envFlag(env[key]))
      reasons.push(`${key} is set, which disables prompt caching for the ${alias} alias model`);
  }
  return reasons;
}

/** Negative, zero or positive against a release; null for an unparseable
 * version, which proves nothing. */
function compareVersion(version: unknown, release: readonly number[]): number | null {
  const match = typeof version === "string" ? /(\d+)\.(\d+)\.(\d+)/.exec(version) : null;
  if (!match) return null;
  for (const [i, part] of release.entries()) {
    const difference = Number(match[i + 1]) - part;
    if (difference !== 0) return difference;
  }
  return 0;
}
/** True only for a parseable version older than the first reading release. */
const predatesTtlControls = (version: unknown): boolean =>
  (compareVersion(version, FIRST_READING_CLI) ?? 0) < 0;

type WriteSplit = { fiveMinute: number; oneHour: number };

/** Unknown on any result stays unknown; a later result cannot revive a partial sum. */
function addWriteSplit(acc: WriteSplit | null | undefined, creation: any): WriteSplit | null {
  const five = creation?.ephemeral_5m_input_tokens;
  const one = creation?.ephemeral_1h_input_tokens;
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  if (acc === null || !count(five) || !count(one)) return null;
  return { fiveMinute: (acc?.fiveMinute ?? 0) + five, oneHour: (acc?.oneHour ?? 0) + one };
}

/**
 * Stamps the session's lifetime receipt on its started and usage events and
 * discloses, once, the known reasons a submitted lifetime cannot govern it
 * (INV-105 `ignored_settings`). The observed split comes only from the result
 * usage the CLI reports; which request buckets that usage aggregates is not
 * established here.
 */
export function claudePromptCacheObserver(spec: HarnessRunSpec) {
  const submitted = spec.prompt_cache_ttl ?? null;
  const reasons = submitted
    ? claudePromptCacheOverrides(
        submitted,
        spec.model_hint,
        asRead(composeSpawnEnv(spec.env_inheritance, spec.env)),
      )
    : [];
  let split: WriteSplit | null | undefined;
  let initialized = false;
  const receipt = (): PromptCacheTtlReceipt => {
    const write5m = split ? split.fiveMinute : null;
    const write1h = split ? split.oneHour : null;
    return {
      requested: submitted,
      submitted,
      reason: reasons.length > 0 ? reasons.join("; ") : null,
      observed: observedPromptCacheTtl(write5m, write1h),
      write_5m_tokens: write5m,
      write_1h_tokens: write1h,
    };
  };
  return (obj: any, events: HarnessEvent[] | null, sessionId: string): HarnessEvent[] | null => {
    const first = obj?.type === "system" && obj.subtype === "init" && !initialized;
    if (first) {
      initialized = true;
      if (submitted && predatesTtlControls(obj.claude_code_version))
        reasons.push(
          `claude CLI ${String(obj.claude_code_version).trim()} predates 2.1.242, the first release that reads ${CLAUDE_PROMPT_CACHE_TTL_ENV.join(" and ")}`,
        );
    }
    if (obj?.type === "result") split = addWriteSplit(split, obj.usage?.cache_creation);
    const disclose = first && submitted !== null && reasons.length > 0;
    if (!events && !disclose) return events;
    const out = events ?? [];
    for (const event of out)
      if (event.type === "started" || event.type === "usage") event.prompt_cache_ttl = receipt();
    if (disclose) {
      const detail = `prompt_cache_ttl=${submitted} (${reasons.join("; ")})`;
      out.push({
        type: "status",
        session_id: sessionId,
        ts: nowIso(),
        text: `[prompt-cache] ignored: ${detail}`,
        payload: { ignored_settings: [detail] },
        prompt_cache_ttl: receipt(),
      });
    }
    return out;
  };
}
