import type { ModelCallResult } from "@claudexor/schema";
import type { ParsedStream } from "./model-frames.js";

/**
 * Which model answered one Claude Code launch, and what that proves about the
 * requested one. Pure.
 *
 * The answer is the provider's own id on the last response the stream
 * disclosed: after a retry or a correction, the response that decided. Never
 * `init`, which names the model the CLI was asked for, not one that answered.
 * A selector is compared without its context suffix (`[1m]`), and either side
 * may name the dated snapshot of the other's undated id.
 *
 * An alias (`haiku`, `default`) names an exact model only through the picker
 * resolution of the catalog read this operation selected. A requested id is
 * exact when it is dated or that read resolves an alias to it. An answer under
 * another name than an exact expectation proves a substitution; otherwise the
 * verdict is unknown (`modelMismatch` absent), neither a match nor a
 * substitution.
 */

/** The `[1m]`-style context selector is part of the request, not the model id. */
function baseSelector(model: string): string {
  return model.replace(/\[[^\]]*\]$/, "");
}
/** That selector alone; empty when the name carries none. */
export function contextSelector(model: string): string {
  return model.slice(baseSelector(model).length);
}
/** The id without a dated snapshot suffix (`<id>-YYYYMMDD`). */
function undated(model: string): string {
  return model.replace(/-\d{8}$/, "");
}
/** Comparison only: the provider's string is what a result reports. */
export function sameModel(observed: string, expected: string): boolean {
  const a = baseSelector(observed);
  const b = baseSelector(expected);
  return a === b || undated(a) === b || a === undated(b);
}

export interface ModelVerdict {
  /** The answering model exactly as the provider disclosed it. */
  model: string | null;
  /** null: the requested model answered; a value: a proven substitution;
   * undefined: unknown. */
  mismatch: ModelCallResult["modelMismatch"];
}

/** The exact model one catalog read's picker resolved a selector to (the
 * selector itself, else without its context suffix); undefined when it names none. */
export function resolvedSelector(
  resolutions: ReadonlyMap<string, string> | undefined,
  requested: string,
): string | undefined {
  return resolutions?.get(requested) ?? resolutions?.get(baseSelector(requested));
}

/** The exact model a selector stands for, its context selector kept: the one the
 * request itself names, else the one its resolution names. */
export function exactSelection(
  resolutions: ReadonlyMap<string, string> | undefined,
  requested: string,
): string {
  const exact = resolvedSelector(resolutions, requested) ?? requested;
  return baseSelector(exact) + (contextSelector(requested) || contextSelector(exact));
}

/** Every distinct model the launch's provider responses named, in order of
 * first appearance: more than one means an earlier response was another
 * model's, whatever the verdict on the last says. */
export function respondingModels(stream: ParsedStream): string[] {
  const models = stream.messages.flatMap((message) => (message.model ? [message.model] : []));
  return [...new Set(models)];
}

export function answeredModel(
  stream: ParsedStream,
  requested: string,
  resolutions: ReadonlyMap<string, string> | undefined,
): ModelVerdict {
  const model = stream.messages.at(-1)?.model ?? null;
  if (model === null) return { model, mismatch: undefined };
  const resolved = resolvedSelector(resolutions, requested);
  if (sameModel(model, requested) || (resolved !== undefined && sameModel(model, resolved)))
    return { model, mismatch: null };
  const base = baseSelector(requested);
  const exact =
    resolved !== undefined ||
    undated(base) !== base ||
    [...(resolutions?.values() ?? [])].some((target) => sameModel(target, requested));
  return { model, mismatch: exact ? { requested, observed: model } : undefined };
}
