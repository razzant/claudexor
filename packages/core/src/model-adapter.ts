import type {
  ControlModelCatalogResponse,
  CredentialProfile,
  HarnessEvent,
  ImageCallRequest,
  ImageCallResult,
  ImageGenerationCapability,
  ModelCallRequest,
  ModelCallResult,
  ModelFailureEvidence,
  ModelInputClass,
  ModelRoute,
  QuotaSnapshot,
  ModelInventoryAbsence,
} from "@claudexor/schema";

/**
 * A thrown value as failure evidence records it: the original error, then its
 * `cause` chain and AggregateError members, depth first. An error met again
 * on its own path ends that branch and sets `causeCycle`.
 */
export function modelFailureErrors(
  error: unknown,
): Pick<ModelFailureEvidence, "errors" | "causeCycle"> {
  const errors: ModelFailureEvidence["errors"] = [];
  let causeCycle = false;
  const seen = new Set<object>();
  const visit = (error: unknown): void => {
    const value =
      error !== null && typeof error === "object" ? (error as Record<string, unknown>) : null;
    if (value && seen.has(value)) {
      causeCycle = true;
      return;
    }
    if (value) seen.add(value);
    errors.push({
      name: typeof value?.name === "string" ? value.name : null,
      message: typeof value?.message === "string" ? value.message : String(error),
      stack: typeof value?.stack === "string" ? value.stack : null,
      code:
        typeof value?.code === "string" ||
        (typeof value?.code === "number" && Number.isFinite(value.code))
          ? value.code
          : null,
    });
    if (value && "cause" in value) visit(value.cause);
    if (error instanceof AggregateError) for (const member of error.errors) visit(member);
    if (value) seen.delete(value);
  };
  visit(error);
  return { errors, causeCycle };
}

/** Runtime-only context. Credentials stay inside the adapter, never a DTO. */
export interface ModelAdapterContext {
  profile: CredentialProfile;
  signal: AbortSignal;
  /** Known credential epoch supplied by the engine; absent/NaN never joins raw I/O. */
  credentialGeneration?: number;
  /** Only raw-model selection may use a completed catalog observation. */
  reuseCatalog?: boolean;
  /** Operation-local discovery only. Revalidate against current adapter-owned
   * credentials before reuse; never a cross-operation/account catalog cache. */
  catalog?: ControlModelCatalogResponse;
  /** The very object `catalog()` returned for the read this operation selected;
   * `catalog` is the host's validated copy of it. Facts the adapter keeps about
   * that read bind to this identity, never to a capture time another read shares. */
  catalogRead?: object;
  /** Keep exact failed-response evidence in the existing private result resource. */
  captureFailureEvidence?: boolean;
  /** Preserve provider content refusals in the caller's error and assistant message. */
  typedRefusals?: boolean;
  /** Account evidence must ignore a provider content refusal even for legacy callers. */
  onContentRefusal?: () => void;
  /** An authenticated text response reported no credits. No amount or headers leave the adapter. */
  onCreditDepletion?: (observedAt: string) => void;
  /** The selected login's native rate-limit observations (measured windows and
   * refusals), at most once per launch whatever its terminal, never a foreign
   * key source's. The host records them under its own credential binding;
   * it never throws. */
  onRateLimits?: (events: readonly HarnessEvent[]) => void;
  /** Durably mark dispatch before the inference POST or Claude Code launch (INV-014). */
  onDispatch: (route: ModelRoute) => Promise<void>;
}

/** Image generation/edit is the same one-generation discipline over a
 * different wire: no text catalog read, no text quota, no retry. The facet is
 * absent on sources that have no image operations; absence is structural. */
export interface ModelImageFacet {
  readonly capability: ImageGenerationCapability;
  invoke(
    request: ImageCallRequest,
    context: Omit<
      ModelAdapterContext,
      | "catalog"
      | "catalogRead"
      | "typedRefusals"
      | "onContentRefusal"
      | "onCreditDepletion"
      | "onRateLimits"
    > & {
      imageTurnId: string;
      onQuota?: (snapshot: QuotaSnapshot) => void;
    },
  ): Promise<ImageCallResult>;
}

/** One caller-owned step. Only the opt-in Claude Code CLI can retry internally (INV-014). */
export interface ModelAdapter {
  readonly id: string;
  close?(): void;
  /** What a valid catalog miss proves; omitted keeps authoritative admission. */
  readonly inventoryAbsence?: ModelInventoryAbsence;
  /** The adapter resolves its own selectors (aliases, context selectors, dated
   * snapshots) and states `modelMismatch` on every result: null proves the
   * requested model answered, a value proves a substitution, absent proves
   * neither. The host never compares the strings for it. */
  readonly statesModelMismatch?: boolean;
  /** The exact model `model` resolves to in one catalog read (`catalogRead`,
   * the object `catalog()` returned); null when that read names none. Quota
   * admission asks about it too; requests, routes and marks keep `model`. */
  resolvedModel?(catalogRead: object, model: string): string | null;
  catalog(
    context: Omit<
      ModelAdapterContext,
      "onDispatch" | "typedRefusals" | "onContentRefusal" | "onCreditDepletion" | "onRateLimits"
    > & {
      /** Own this picker capture and bind its managed payer at capture time. */
      onCreditPicker?: (payerId: string | null) => void;
    },
  ): Promise<ControlModelCatalogResponse>;
  invoke(request: ModelCallRequest, context: ModelAdapterContext): Promise<ModelCallResult>;
  /** Inline content `invoke` verifies and forwards, enforced from this same
   * declaration. Structural transport only; never inferred from a model's
   * advertised modalities. Absent means none is declared. */
  readonly inputClasses?: readonly ModelInputClass[];
  readonly image?: ModelImageFacet;
}
