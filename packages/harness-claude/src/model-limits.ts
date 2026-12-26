import type {
  ControlModelCatalogResponse,
  ModelCallResult,
  ModelCatalogEntry,
} from "@claudexor/schema";
import type { SelectedCatalogRead } from "./model-catalog-read.js";
import { counter, record, type ParsedStream } from "./model-frames.js";
import { contextSelector, exactSelection, sameModel, type ModelVerdict } from "./model-verdict.js";

/**
 * The context window and output limit Claude Code states for a model. Nothing
 * names them before a generation: the picker rows and `init` carry no number,
 * and a refused request reports an empty `modelUsage`. A result's row for the
 * model that answered does. The number is that CLI's own statement for that
 * login, never derived from a model name or its `[1m]` suffix.
 */
export type ModelLimits = NonNullable<ModelCallResult["modelLimits"]>;

const limit = (value: unknown) => counter(value) || null;

/** The limits on the answering model's own `modelUsage` row. A model the CLI
 * does not know gets assumed numbers there: it states no list price for that
 * row either (`costBasis: "unknown"`), so only a listed row counts. `x` and
 * `x[1m]` are one model with two windows, so once the requested model answered,
 * a row that names another context selector than the request selected is not its
 * own. A bare row contradicts none: 2.1.358 keeps `[1m]` in the row's name only
 * for a model whose two windows differ and drops it for every other one. */
export function statedLimits(
  frame: Record<string, unknown>,
  answered: ModelVerdict,
  requested: string,
  resolutions: ReadonlyMap<string, string> | undefined,
): ModelLimits | undefined {
  const { model: answering, mismatch } = answered;
  if (answering === null) return undefined;
  const rows = Object.entries(record(frame.modelUsage) ?? {}).filter(([model]) =>
    sameModel(model, answering),
  );
  const [model, value] = rows[0] ?? [];
  const row = record(value);
  if (rows.length !== 1 || !model || row?.costBasis !== "list") return undefined;
  const selected = contextSelector(exactSelection(resolutions, requested));
  // An unknown verdict is an alias no read resolved: only its own selector counts.
  const known = mismatch === null || (mismatch === undefined && selected !== "");
  const named = contextSelector(model);
  if (known && named !== "" && named !== selected) return undefined;
  const contextWindow = limit(row.contextWindow);
  const maxOutputTokens = limit(row.maxOutputTokens);
  return contextWindow || maxOutputTokens ? { model, contextWindow, maxOutputTokens } : undefined;
}

/**
 * The input the provider counted for the launch's first response: what this
 * request became as a prompt, while the result's own total adds every internal
 * correction. Undefined unless the stream proves both that nothing came before
 * that response and that no request is hidden: the responses it shows add up to
 * the launch's `total` exactly. A retried or resumed launch is never read, since
 * its first response may be a cut one.
 */
export function firstInput(
  stream: ParsedStream,
  answered: ModelVerdict,
  total: number | null,
): number | undefined {
  const [first] = stream.messages;
  if (!first?.leads || first.before.length > 0 || !first.input) return undefined;
  if (first.model === null || answered.model === null || !sameModel(first.model, answered.model))
    return undefined;
  if (answered.mismatch || stream.inits.length !== 1) return undefined;
  if (stream.apiRetries.length > 0 || stream.resumes > 0 || (stream.refusal?.retries ?? 0) > 0)
    return undefined;
  if (stream.compacting || stream.compaction !== null) return undefined;
  let seen = 0;
  for (const message of stream.messages) {
    if (message.input === null || !message.inputAgreed) return undefined;
    seen += message.input;
  }
  return seen === total ? first.input : undefined;
}

/** One login under one sign-in and one program: any other knows nothing. */
function epochOf({ credentialGeneration, identity, revision }: SelectedCatalogRead): string | null {
  return Number.isFinite(credentialGeneration) && identity !== null
    ? JSON.stringify([credentialGeneration, identity, revision])
    : null;
}

/** One model's limits; the prompt size beside them was that one request's alone. */
type ObservedRow = Omit<ModelLimits, "firstInputTokens"> & { observedAt: string };

/** The last limits each login's results stated per exact model, in memory only.
 * The exact id keeps its context selector: `x` and `x[1m]` may differ. A catalog
 * read, never a result, opens a login's next epoch, so a step that outlived its
 * sign-in or program cannot replace what the newer one stated. */
export class ObservedModelLimits {
  private readonly logins = new Map<string, { epoch: string; rows: Map<string, ObservedRow> }>();

  /** Remember what one result stated about the requested model, for the read its
   * operation selected. Only a proven match says which exact model that was. */
  note(
    result: ModelCallResult,
    requested: string,
    read: SelectedCatalogRead | undefined,
    at: Date,
  ) {
    const { modelLimits: limits, modelMismatch, route } = result;
    if (!limits || modelMismatch !== null || !read) return;
    const { credentialProfileId: profileId } = read.catalog;
    const login = this.logins.get(profileId);
    if (route.credentialProfileId !== profileId || login?.epoch !== epochOf(read)) return;
    const { model, contextWindow, maxOutputTokens } = limits;
    login.rows.set(exactSelection(read.resolutions, requested), {
      model,
      contextWindow,
      maxOutputTokens,
      observedAt: at.toISOString(),
    });
  }

  /** Fill a fresh read's rows whose exact model was observed, each marked. A row
   * named without the selector still counts only for the selection asked for. */
  apply(catalog: ControlModelCatalogResponse, read: SelectedCatalogRead): void {
    const epoch = epochOf(read);
    if (!epoch) return;
    const profileId = catalog.credentialProfileId;
    const login = this.logins.get(profileId);
    if (login?.epoch !== epoch) return void this.logins.set(profileId, { epoch, rows: new Map() });
    catalog.models = catalog.models.map((entry): ModelCatalogEntry => {
      const seen = login.rows.get(exactSelection(read.resolutions, entry.id));
      if (!seen) return entry;
      const { model, contextWindow, maxOutputTokens, observedAt } = seen;
      return {
        ...entry,
        contextWindow,
        maxOutputTokens,
        limitsObservation: { model, observedAt },
      };
    });
  }
}
