import { modelCredentialRead } from "./model-credential-read.js";
import { inputRequirementsShortfall, type ModelAdapter } from "@claudexor/core";
import type {
  ModelCapabilityLedger,
  CredentialUnusableLedger,
  QuotaRegistry,
} from "@claudexor/daemon";
import {
  ControlModelCatalogResponse,
  ControlProblem,
  type CreditAdmission,
  type CredentialProfile,
  type ModelAccountChoice,
  type ModelInputRequirements,
  type ModelRoutingEvidence,
} from "@claudexor/schema";
import { describeCodexClientVersion } from "@claudexor/harness-codex";
import {
  BOUND_YIELD_OBSERVATION_KINDS,
  liveSoftObservationMarks,
  type AccountPoolCause,
  type SoftObservationKind,
  type SoftObservationRecord,
} from "@claudexor/orchestrator";
import { redactSecrets } from "@claudexor/util";
import { bindModelAccountEvidence } from "./model-account-evidence.js";
import type { ModelAccountJudgement } from "./model-account-admission.js";
import { modelCreditMatchesRoute } from "./model-credit-admission.js";
import {
  catalogChanged,
  modelError,
  modelRefusal,
  refusalProblem,
  sharedCatalogOutage,
} from "./model-service-refusals.js";

const SUBSTITUTION_KINDS: ReadonlySet<SoftObservationKind> = new Set(["substituted"]);

/** One phrasing of the client a catalog was served to. Codex keeps its own
 * HTTP client-version wording; every other source names only what it declared. */
export function describeCatalogClient(
  sourceId: string,
  catalog: Pick<ControlModelCatalogResponse, "clientVersion" | "clientVersionSource">,
): string {
  if (sourceId === "codex") return describeCodexClientVersion(catalog);
  if (!catalog.clientVersion) return `the ${sourceId} model source`;
  return `the ${sourceId} model source (client_version ${catalog.clientVersion}${
    catalog.clientVersionSource === "installed_cli" ? ", the installed CLI" : ""
  })`;
}

interface CatalogRead {
  catalog: ControlModelCatalogResponse;
  /** The adapter's own object for that read (`ModelAdapterContext.catalogRead`). */
  catalogRead?: object;
  /** Absent without a Claude credit approval, null for an unidentified payer. */
  pickerPayer?: string | null;
  /** Bound at this read for a named model, even without an account fingerprint. */
  binding?: ReturnType<ModelCapabilityLedger["bind"]>;
}

export interface ModelCatalogSelection extends CatalogRead {
  profile: CredentialProfile;
  reason: ModelRoutingEvidence["selectionReason"];
  /** The selected account needed credits during that account's live recheck. */
  creditAdmission?: CreditAdmission;
  /** A shared-endpoint outage PROVEN while selecting. The operation carries
   * it, so no later catalog read may follow a proven shared outage. */
  catalogOutage?: Error;
}

/** Whether the clean-alternative scan passed an account that may still serve:
 * its read (`seen`) is not proven stale now. A catalog that changed during the
 * scan does not count and is not read again; an unknown generation proves nothing. */
export function capableAlternative(
  capabilities: Pick<ModelCapabilityLedger, "changed">,
  seen: ReadonlyArray<ModelCatalogSelection["binding"]>,
): boolean {
  return seen.some((binding) => binding === undefined || !capabilities.changed(binding));
}

/** Live per-operation discovery. Within a funding tier, listed beats advisory
 * misses and marks beat neither. A pin keeps exact admission. */
export async function selectModelCatalog(args: {
  adapter: ModelAdapter;
  reuseCatalog?: boolean;
  harnessId: string;
  account: ModelAccountChoice;
  model: string | null;
  /** A client's explicit requirement, proved on each candidate by its own fresh catalog. */
  inputRequirements?: ModelInputRequirements;
  signal: AbortSignal;
  capabilities: ModelCapabilityLedger;
  unusable: CredentialUnusableLedger;
  quota: () => QuotaRegistry;
  warn?: (message: string) => void;
  excluded?: Set<string>;
  excludedFingerprint?: string | null;
  /** Generation can reuse a fallback after a shared outage only when its read
   * is bound to a known account (a fingerprint). */
  requireBoundFallbackOnOutage?: boolean;
  /** Generation reserves an eligible candidate without restarting discovery. */
  reserve?: (selection: ModelCatalogSelection) => boolean;
  /** A differential needs a comparator with no known model deficiency first. */
  correlatedRetry?: boolean;
  /** Only a clean alternative can authorize the host's one differential retry. */
  unmarkedOnly?: boolean;
  /** Whether the request's historical native continuation belongs to this account. */
  boundHistory?: (profileId: string, fingerprint: string | null) => boolean;
  /** Unified live soft ordering observations (refusals, substitutions, server failures). */
  observations?: () => readonly SoftObservationRecord[] | undefined;
  /** Known profile -> verified accountFingerprint map for alias mark matching. */
  fingerprints?: () => ReadonlyMap<string, string>;
  /** Record an accepted catalog's verified fingerprint into the shared observation ledger. */
  onFingerprint?: (profileId: string, fingerprint: string | null, generation: number) => void;
  /** The picked account's own live facts after a wait, given the read being
   * judged (the adapter's own object), whose resolution of the selector counts too. */
  recheck: (
    profile: CredentialProfile,
    useCredits: boolean,
    catalogRead?: object,
  ) => Promise<ModelAccountJudgement>;
  /** A pin can use its consent directly; Auto first exhausts ordinary choices. */
  allowCredits?: boolean;
  /** Filled by the clean-alternative scan with the binding of each read it passes
   * with no capability row: a soft observation may belong to one request, so that
   * account may still serve while its read is not proven stale (capableAlternative).
   * A read already proven stale is not reported; none is read again. */
  seen?: Array<ModelCatalogSelection["binding"]>;
  admissionCauses?: ReadonlySet<AccountPoolCause>;
  pick: (
    excluded: Set<string>,
    refusals: Map<string, ControlProblem>,
    useCredits: boolean,
  ) => Promise<{ profile: CredentialProfile; onCredits: boolean }>;
}): Promise<ModelCatalogSelection> {
  const excluded = new Set(args.excluded);
  const refusals = new Map<string, ControlProblem>();
  // Absent: no catalog was attempted (e.g. quota changed during a login probe).
  // Null: the catalog failed. A successful read stays available across tiers.
  const ordinaryCatalogs = new Map<string, CatalogRead | null>();
  const fallback: Array<{
    selection: ModelCatalogSelection;
    tier: number;
    priority: number;
    bound: number;
  }> = [];
  const fundingTier = (credit?: CreditAdmission, standby?: boolean) =>
    (credit ? 2 : 0) + Number(standby === true);
  let lastBusy: ModelCatalogSelection | undefined;
  let useCredits = args.allowCredits === true && args.account.mode === "pin";
  // Nothing is selected on a read a newer, different read of that account
  // proved stale, and no other read is made for it. An unknown generation
  // proves nothing.
  const stale = ({ binding }: Pick<CatalogRead, "binding">) =>
    binding !== undefined && args.capabilities.changed(binding);
  const fresh = (selection: ModelCatalogSelection): ModelCatalogSelection => {
    if (stale(selection)) throw catalogChanged();
    return selection;
  };
  // Judged before a reservation exists, so a refusal leaves none behind. The
  // clean-alternative scan sends nothing: it passes over a stale read and goes
  // on, so a later clean account still answers it.
  const reserve = (selection: ModelCatalogSelection): boolean => {
    if (args.unmarkedOnly && stale(selection)) return false;
    fresh(selection);
    if (!args.reserve || args.reserve(selection)) return true;
    lastBusy = selection;
    return false;
  };
  // After a wait only the account it was for is judged again; unrelated
  // facts never restart discovery or invalidate a read.
  const judge = async (profile: CredentialProfile, read: CatalogRead) => {
    const { catalog } = read;
    const id = profile.profile_id;
    let { refusal, creditAdmission, reserve } = await args.recheck(
      profile,
      useCredits,
      read.catalogRead,
    );
    args.signal.throwIfAborted();
    if (
      (!refusal && !modelCreditMatchesRoute(creditAdmission, catalog, read.pickerPayer)) ||
      (useCredits &&
        ordinaryCatalogs.get(id) &&
        read.binding &&
        args.capabilities.changed(read.binding))
    ) {
      refusal = modelError(
        "auth_changed",
        "The selected account or its model catalog changed before credit admission.",
      );
      creditAdmission = undefined;
    }
    if (refusal && args.account.mode === "pin") throw refusal;
    if (refusal) refusals.set(id, refusalProblem(refusal));
    return { refusal, creditAdmission, reserve };
  };
  const rechecked = async (selection: ModelCatalogSelection) => {
    const { refusal, creditAdmission } = await judge(selection.profile, selection);
    return refusal ? null : { ...selection, creditAdmission };
  };
  // A retained read can move in either direction during another login or catalog wait.
  // Rank the local verdicts once, before reserving any paid candidate. A busy probe
  // stays last within its funding source and cannot serve during a shared outage.
  const refreshFunding = async (outage = false) => {
    for (const candidate of fallback.splice(0)) {
      const { selection } = candidate;
      if (outage && args.requireBoundFallbackOnOutage && !selection.binding?.fingerprint) continue;
      const { refusal, creditAdmission, reserve } = await judge(selection.profile, selection);
      if (refusal) continue;
      candidate.selection = { ...selection, creditAdmission };
      candidate.tier = fundingTier(creditAdmission, reserve);
      fallback.push(candidate);
    }
    if (!outage && lastBusy) lastBusy = (await rechecked(lastBusy)) ?? undefined;
  };
  const rankedFallbacks = () =>
    fallback.sort((a, b) => a.tier - b.tier || a.priority - b.priority || a.bound - b.bound);
  // The pool can offer a payer while an earlier catalog still has included usage.
  // Keep that pick while checking the retained reads, so a busy login that drops
  // out neither strands the payer nor makes the pool repeat its login probes.
  const retainedChoice = async (anotherPayer: boolean) => {
    await refreshFunding();
    for (const candidate of rankedFallbacks().splice(0)) {
      const { selection } = candidate;
      if (selection.creditAdmission) {
        if (lastBusy && !lastBusy.creditAdmission) break;
        // An unread payer may beat a reserve, an advisory miss or a marked row.
        if (
          anotherPayer &&
          (candidate.tier > fundingTier(selection.creditAdmission) || candidate.priority >= 0)
        ) {
          fallback.push(candidate);
          continue;
        }
      }
      if (reserve(selection)) return selection;
      if (lastBusy === selection) lastBusy = (await rechecked(selection)) ?? undefined;
    }
    if (lastBusy && (!anotherPayer || !lastBusy.creditAdmission))
      return fresh({ ...lastBusy, reason: "marked_fallback" });
    return null;
  };
  for (;;) {
    args.signal.throwIfAborted();
    let picked: Awaited<ReturnType<typeof args.pick>>;
    try {
      picked = await args.pick(excluded, refusals, useCredits);
    } catch (error) {
      const pool = ControlProblem.safeParse(
        error && typeof error === "object" && "problem" in error ? error.problem : null,
      );
      if (
        !pool.success ||
        !pool.data.context.poolCause ||
        pool.data.context.networkScope === "shared_endpoint"
      )
        throw error;
      if (useCredits && (fallback.length || lastBusy)) {
        const chosen = await retainedChoice(false);
        if (chosen) return chosen;
        continue;
      }
      const candidate = rankedFallbacks().shift();
      if (!candidate) {
        // A busy probe alone did not bar generation when the catalog was healthy.
        const busy = lastBusy && (await rechecked(lastBusy));
        if (busy) return fresh({ ...busy, reason: "marked_fallback" });
        // Reconsider only spent-window refusals, not failed catalogs or other
        // exclusions. The shared pool still decides eligibility and order.
        if (args.allowCredits && !useCredits) {
          let reconsidered = false;
          for (const [id, refusal] of refusals) {
            const read = ordinaryCatalogs.get(id);
            if (
              refusal.context.refusal_basis === "provider_window" &&
              (read === undefined ||
                read?.catalog.accountFingerprint ||
                (args.harnessId === "claude" &&
                  read?.binding &&
                  !args.capabilities.changed(read.binding))) &&
              !args.excluded?.has(id)
            ) {
              reconsidered = excluded.delete(id) || reconsidered;
            }
          }
          if (
            reconsidered ||
            pool.data.context.poolCause === "quota" ||
            args.admissionCauses?.has("quota")
          ) {
            useCredits = true;
            lastBusy = undefined;
            continue;
          }
        }
        throw error;
      }
      const selection = await rechecked(candidate.selection);
      if (selection && reserve(selection)) return selection;
      continue;
    }
    if (picked.onCredits && (fallback.length || lastBusy)) {
      const chosen = await retainedChoice(true);
      if (chosen) return chosen;
    }
    const { profile } = picked;
    const id = profile.profile_id;
    excluded.add(id);
    const kept = useCredits ? ordinaryCatalogs.get(id) : undefined;
    const read = kept ?? (await readCatalog(args, profile, refusals));
    if (args.allowCredits && !useCredits) ordinaryCatalogs.set(id, read);
    if (!read) {
      const outage = refusals.get(profile.profile_id);
      if (
        outage?.code !== "catalog_unavailable" ||
        outage.context.cause !== "network" ||
        outage.context.networkScope !== "shared_endpoint" ||
        typeof outage.context.errorCode !== "string"
      )
        continue;
      // No untried profile can supply a new catalog on this source. Keep only
      // the already-read candidates, in their ordinary priority order.
      // The outage rides with the kept candidate: the operation must not
      // pick and read again after the shared endpoint is proven down.
      if (useCredits) await refreshFunding(true);
      for (const candidate of rankedFallbacks()) {
        args.signal.throwIfAborted();
        if (args.requireBoundFallbackOnOutage && !candidate.selection.binding?.fingerprint)
          continue;
        const selection = useCredits ? candidate.selection : await rechecked(candidate.selection);
        // Generation and credits keep a bound read only while it is current.
        // An ordinary catalog read passes over only a proven stale binding.
        if (
          !selection ||
          (selection.binding &&
            (args.requireBoundFallbackOnOutage || args.allowCredits
              ? !args.capabilities.current(selection.binding)
              : args.capabilities.changed(selection.binding)))
        )
          continue;
        const kept = {
          ...selection,
          catalogOutage: sharedCatalogOutage(outage, refusals, args.admissionCauses),
        };
        if (reserve(kept)) return kept;
      }
      args.signal.throwIfAborted();
      throw sharedCatalogOutage(outage, refusals, args.admissionCauses);
    }
    const { catalog, binding } = read;
    const { refusal, creditAdmission, reserve: standby } = await judge(profile, read);
    if (refusal || (args.unmarkedOnly && stale(read))) continue;
    if (args.excludedFingerprint && catalog.accountFingerprint === args.excludedFingerprint)
      continue;
    const listed = args.model === null || catalog.models.some((m) => m.id === args.model);
    if (!listed && args.adapter.inventoryAbsence !== "advisory") {
      const refusal = ControlProblem.parse({
        code: "model_unavailable",
        message: `The selected account does not advertise the requested model in its catalog as served to ${describeCatalogClient(args.adapter.id, catalog)}`,
        retryable: false,
        context: {
          source: args.adapter.id,
          credentialProfileId: profile.profile_id,
          requestedModel: args.model,
          clientVersion: catalog.clientVersion,
          clientVersionSource: catalog.clientVersionSource,
        },
      });
      if (args.account.mode === "pin") throw modelRefusal(refusal);
      refusals.set(profile.profile_id, refusal);
      continue;
    }
    const shortfall = inputRequirementsShortfall(args.inputRequirements, args.model ?? "", catalog);
    if (shortfall) {
      const refusal = ControlProblem.parse({
        code: shortfall.code,
        message: shortfall.message,
        retryable: false,
        context: {
          source: args.adapter.id,
          credentialProfileId: profile.profile_id,
          requestedModel: args.model,
          ...shortfall.context,
        },
      });
      if (args.account.mode === "pin") throw modelRefusal(refusal);
      refusals.set(profile.profile_id, refusal);
      continue;
    }
    if (args.account.mode === "pin")
      return fresh({ profile, ...read, creditAdmission, reason: "pinned" });
    const state = args.capabilities.state(args.harnessId, profile.profile_id, args.model);
    const now = Date.now();
    const obsRows = args.observations?.();
    const fingerprints = args.fingerprints?.();
    const yieldMarks = liveSoftObservationMarks({
      observations: obsRows,
      harnessId: args.harnessId,
      model: args.model,
      now,
      fingerprints,
      kinds: BOUND_YIELD_OBSERVATION_KINDS,
    });
    const subMarks = liveSoftObservationMarks({
      observations: obsRows,
      harnessId: args.harnessId,
      model: args.model,
      now,
      fingerprints,
      kinds: SUBSTITUTION_KINDS,
    });
    const yielded = yieldMarks.isMarked(profile.profile_id, catalog.accountFingerprint);
    // A usable preferred account is resolved before the substitution ordering (INV-135).
    const substituted =
      subMarks.isMarked(profile.profile_id, catalog.accountFingerprint) &&
      args.account.preferredProfileId !== profile.profile_id;
    // Funding can change again during this catalog read.
    const tier = fundingTier(creditAdmission, standby);
    if (creditAdmission && (fallback.length || lastBusy)) await refreshFunding();
    // An included pick may have been a binding, before any siblings were tried.
    const deferred =
      (creditAdmission && !picked.onCredits) ||
      fallback.some((prior) => prior.tier < tier) ||
      (creditAdmission && lastBusy && !lastBusy.creditAdmission);
    // A conversation whose native history was produced on its preferred account
    // replays only there: while that account carries no capability row and has
    // no live refusal or overload mark it stays first even when its catalog
    // omits the model (catalogs can lag). A marked, refusing or overloaded
    // preferred account yields to clean siblings.
    if (
      state === null &&
      !deferred &&
      !yielded &&
      args.account.mode === "auto" &&
      args.account.preferredProfileId === profile.profile_id &&
      args.boundHistory?.(profile.profile_id, catalog.accountFingerprint)
    ) {
      const preferred = { profile, ...read, creditAdmission, reason: "preferred" } as const;
      if (reserve(preferred)) return preferred;
      continue;
    }
    if (args.unmarkedOnly && (state !== null || yielded || substituted)) {
      // By its read's binding: a catalog that changes after this is judged when
      // the report is read (capableAlternative).
      if (state === null) args.seen?.push(binding);
      continue;
    }
    const marked =
      yielded ||
      substituted ||
      state === "provisional" ||
      state === "confirmed" ||
      state === "probing" ||
      (args.correlatedRetry && state !== null);
    const reason = marked
      ? "marked_fallback"
      : state === "probe_due"
        ? "probe"
        : !listed
          ? "unlisted_fallback"
          : args.account.preferredProfileId === profile.profile_id
            ? "preferred"
            : "listed";
    const selected: ModelCatalogSelection = { profile, ...read, creditAdmission, reason };
    if (listed && !marked && !deferred) {
      if (reserve(selected)) return selected;
      continue;
    }
    // A soft observation may belong to one request; a capability row is the
    // account's own. A probe already in flight is still usable when nothing
    // else remains. Among equal-priority marked fallbacks (e.g. aliases sharing
    // one fingerprint), prefer the exact profile that can replay bound history.
    const boundMatch =
      args.account.mode === "auto" &&
      args.account.preferredProfileId === profile.profile_id &&
      Boolean(args.boundHistory?.(profile.profile_id, catalog.accountFingerprint));
    fallback.push({
      selection: selected,
      tier,
      priority:
        state === "probing" ? 3 : marked && state !== null ? 2 : marked ? 1 : listed ? -1 : 0,
      bound: boundMatch ? 0 : 1,
    });
  }
}

async function readCatalog(
  args: Parameters<typeof selectModelCatalog>[0],
  profile: CredentialProfile,
  refusals: Map<string, ControlProblem>,
): Promise<CatalogRead | null> {
  args.signal.throwIfAborted();
  const bind = () =>
    bindModelAccountEvidence({
      harnessId: args.harnessId,
      profileId: profile.profile_id,
      model: args.model,
      unusable: args.unusable,
      quota: args.quota,
    });
  let evidence = bind();
  let pickerPayer: string | null = null;
  // Auto can retain this first read for the later credit pass.
  const ownPicker = args.allowCredits && args.harnessId === "claude";
  const onCreditPicker = (payer: string | null) => {
    pickerPayer = payer;
  };
  try {
    const { value, generation } = await modelCredentialRead(
      args.capabilities.credentials,
      args.harnessId,
      profile,
      args.signal,
      (signal, credentialGeneration) => {
        // A repeated read records its evidence under its own generation.
        if (!evidence.current()) {
          evidence.finish();
          evidence = bind();
        }
        pickerPayer = null;
        return args.adapter.catalog({
          profile,
          signal,
          credentialGeneration,
          ...(ownPicker ? { onCreditPicker } : {}),
          // A requirement is proved only by a catalog read for this operation.
          reuseCatalog: args.inputRequirements ? false : args.reuseCatalog,
        });
      },
    );
    const catalog = ControlModelCatalogResponse.parse(value);
    if (catalog.source !== args.adapter.id || catalog.credentialProfileId !== profile.profile_id)
      throw modelError(
        "model_catalog_identity_mismatch",
        "The model catalog does not identify the selected account",
      );
    if (catalog.provenance === "provider_http" && catalog.observedAt)
      evidence.honorCatalog(catalog.observedAt);
    const recorded = args.capabilities.observeCatalog(args.harnessId, catalog, generation);
    if (recorded) args.onFingerprint?.(profile.profile_id, catalog.accountFingerprint, generation);
    // Every read that names a model is bound at this read, even with no
    // fingerprint (Claude names none): a retained fallback whose catalog another
    // read later changed is refused, and so is a read that finished after a
    // newer, different one was recorded. A display that names none is not.
    const binding = args.model
      ? recorded
        ? args.capabilities.bind(args.harnessId, catalog, args.model)
        : args.capabilities.bindSuperseded(args.harnessId, catalog, generation, args.model)
      : undefined;
    // The adapter's own object stays beside the validated copy (catalogRead).
    return { catalog, catalogRead: value, binding, ...(ownPicker ? { pickerPayer } : {}) };
  } catch (error) {
    const parsed = ControlProblem.safeParse(
      error && typeof error === "object" && "problem" in error ? error.problem : null,
    );
    if (!parsed.success) throw error;
    const refusal = {
      ...parsed.data,
      context: {
        ...parsed.data.context,
        source: args.adapter.id,
        credentialProfileId: profile.profile_id,
      },
    };
    refusals.set(profile.profile_id, refusal);
    try {
      evidence.observe(refusal);
    } catch (error) {
      args.warn?.(`Model quota evidence was not recorded: ${redactSecrets(String(error))}`);
    }
    if (args.account.mode === "pin") throw modelRefusal(refusal);
    return null;
  } finally {
    try {
      evidence.finish();
    } catch (error) {
      args.warn?.(`Model account evidence finalization failed: ${redactSecrets(String(error))}`);
    }
  }
}
