import type { ModelAdapterContext, ModelImageFacet } from "@claudexor/core";
import { claudeCreditOrigin } from "@claudexor/harness-claude";
import { redactSecrets } from "@claudexor/util";
import {
  codexCreditPayerId,
  type CredentialUnusableLedger,
  type QuotaRegistry,
} from "@claudexor/daemon";
import { createCredentialExecutionObserver } from "@claudexor/orchestrator";
import {
  ModelFailureFact,
  type ControlProblem,
  type CredentialProfile,
  type HarnessEvent,
  type ModelRoute,
  type ModelUsage,
} from "@claudexor/schema";
import type { Dependencies } from "./model-service-dependencies.js";

/** The credential observer's categories for an account-wide subscription denial. */
const ENTITLEMENT_DENIALS = new Set(["oauth_org_not_allowed", "verification_required"]);

/** Bind at the real catalog/inference boundary, before any provider work.
 * Raw models translate their typed result into the same observation owner
 * as native sessions; the original result and dispatch custody are unchanged. */
export function bindModelAccountEvidence(args: {
  harnessId: string;
  profileId: string;
  model: string | null;
  unusable: CredentialUnusableLedger;
  quota: () => QuotaRegistry;
  /** Images share credential revocation, but never text usage/quota or entitlement. */
  authenticationOnly?: boolean;
}) {
  const binding = args.unusable.bind({
    harnessId: args.harnessId,
    profileId: args.profileId,
    route: "vendor_native",
    requestedModel: args.model,
  });
  const observer = createCredentialExecutionObserver(args.unusable, binding);
  // A native refusal the adapter reported paces this login on its own scope and
  // time; the unscoped fallback below never stands in for it.
  let nativePacing = false;
  // Native observations the quota owner refused once: one more attempt at finish.
  const unrecorded: HarnessEvent[] = [];
  // When the requested selector itself provably answered (see `observe`).
  let answeredAt: string | null = null;
  /** Each observation independently; the first failure is rethrown after all. */
  const ingestNative = (events: readonly HarnessEvent[], failed: HarnessEvent[] | null) => {
    let failure: { error: unknown } | undefined;
    for (const event of events) {
      try {
        const current = args.unusable.current(binding);
        const launch = args.harnessId === "claude" ? claudeCreditOrigin(event, current) : undefined;
        // A stale launch can still veto its own payer. No other stale event crosses.
        if (!current && !launch) continue;
        args
          .quota()
          .ingest(
            args.harnessId,
            { ...event, credential_route: "vendor_native", credential_profile_id: args.profileId },
            launch,
          );
      } catch (error) {
        failed?.push(event);
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
  };
  return {
    current: () => args.unusable.current(binding),
    honorCatalog: (observedAt: string) => args.unusable.honorBound(binding, null, observedAt),
    finish: () => {
      const retry = unrecorded.splice(0);
      try {
        observer.finish();
        // The same dispatch and time that heal the exact id that answered.
        if (answeredAt !== null && args.model !== null)
          args.unusable.honorBound(binding, args.model, answeredAt);
      } finally {
        if (retry.length > 0) ingestNative(retry, null);
      }
    },
    /** The adapter's native rate-limit observations of this login (measured
     * windows and refusals), recorded under this binding exactly as the native
     * session route records them: each keeps its own reset, scope or none, and
     * one the quota owner refused is tried once more, unchanged, at finish. */
    rateLimits: (events: readonly HarnessEvent[]) => {
      if (args.authenticationOnly) return;
      if (events.some((event) => event.rate_limit)) nativePacing = true;
      ingestNative(events, unrecorded);
    },
    /** `dispatched`: a generation that provably never started (a failed
     * outcome); `sent`: the request reached the provider, whatever followed;
     * `asRequested`: the adapter stated that the requested selector answered. */
    observe: (
      problem: ControlProblem | null,
      usage?: ModelUsage,
      model?: string | null,
      dispatched = false,
      sent = dispatched,
      asRequested = false,
    ) => {
      if (args.authenticationOnly) {
        if (problem?.code !== "auth_required") return;
        usage = undefined;
      }
      const event: HarnessEvent = {
        type: usage ? "usage" : "error",
        ts: new Date().toISOString(),
        session_id: "model-operation",
        credential_route: "vendor_native",
        credential_profile_id: args.profileId,
        observed_model: model ?? undefined,
        ...(usage
          ? {
              usage: {
                input_tokens: usage.input_tokens ?? undefined,
                output_tokens: usage.output_tokens ?? undefined,
                cached_input_tokens: usage.cached_input_tokens ?? undefined,
              },
            }
          : {}),
      };
      // A served reply of the requested selector, as stated by the adapter,
      // heals that selector's refusal too (INV-135); a hint heals nothing.
      if (
        asRequested &&
        sent &&
        problem === null &&
        ((usage?.input_tokens ?? 0) > 0 || (usage?.output_tokens ?? 0) > 0)
      )
        answeredAt = event.ts;
      const context = args.authenticationOnly ? {} : (problem?.context ?? {});
      const parsedFailure = ModelFailureFact.safeParse(context.failure);
      const failureCause = parsedFailure.success ? parsedFailure.data.cause : null;
      const httpStatus = typeof context.httpStatus === "number" ? context.httpStatus : null;
      // Only quota, rate-limit, and vendor-dated auth refresh pacing write text cooldowns.
      // Server failures (overload/5xx) and request faults (400 overflow/bad_request) never write quota.
      const isServerFailure =
        failureCause === "overload" ||
        failureCause === "server_error" ||
        (httpStatus !== null && httpStatus >= 500) ||
        (failureCause === null && problem?.code === "provider_failed");
      const allowsPacing =
        failureCause !== null
          ? failureCause === "quota" || failureCause === "rate_limit" || failureCause === "auth"
          : !isServerFailure;
      const dated =
        typeof context.resetsAt === "string" || typeof context.retryAfterMs === "number";
      // A typed Codex quota refusal without timing can be an exhausted credit
      // balance. Feed it to the existing bounded recheck, not a quota reset.
      const undatedUsageRefusal =
        dispatched && args.harnessId === "codex" && failureCause === "quota" && !dated;
      if (!nativePacing && !isServerFailure && allowsPacing && (dated || undatedUsageRefusal)) {
        event.rate_limit = {
          applies_to_request_kinds: ["text"],
          resets_at: typeof context.resetsAt === "string" ? context.resetsAt : null,
          retry_delay_ms: typeof context.retryAfterMs === "number" ? context.retryAfterMs : null,
          ...(undatedUsageRefusal ? { reopening: "unknown" as const } : {}),
        };
      }
      observer.observe(event);
      // A sent request's typed subscription denial refuses this login for
      // every model, after a partial reply too; the credential observer owns it.
      const entitlement =
        sent &&
        problem?.code === "provider_refused" &&
        typeof context.entitlementDenial === "string" &&
        ENTITLEMENT_DENIALS.has(context.entitlementDenial)
          ? (context.entitlementDenial as "oauth_org_not_allowed" | "verification_required")
          : null;
      if (entitlement) {
        observer.observe({
          ...event,
          type: "status",
          usage: undefined,
          rate_limit: undefined,
          status: { kind: "api_retry", error_category: entitlement },
          payload: { entitlement_denied: true },
        });
      }
      // model_unavailable also names local preparation/catalog failures.
      // Only a dispatched generation's typed refusal can condemn that model.
      const category =
        problem?.code === "auth_required"
          ? "authentication_failed"
          : dispatched &&
              args.model !== null &&
              (problem?.code === "model_unavailable" ||
                (problem?.code === "model_capability_refused" &&
                  problem.context.vendorCode === "model_not_found"))
            ? "model_not_found"
            : null;
      if (category) {
        observer.observe({
          ...event,
          type: "error",
          usage: undefined,
          rate_limit: undefined,
          status: { kind: "api_retry", error_category: category },
        });
      }
      observer.observe({
        ...event,
        type: "completed",
        usage: undefined,
        rate_limit: undefined,
        payload: { exit_code: problem ? 1 : 0, harness_reported_error: problem !== null },
      });
      if (!args.authenticationOnly && args.unusable.current(binding))
        args.quota().ingest(args.harnessId, event);
    },
  };
}

/** Bind the authenticated route once at dispatch. The quota owner checks the
 * still-current payer and can only invalidate older paired credit evidence. */
export function bindModelCreditDepletion(
  profile: CredentialProfile,
  route: ModelRoute,
  { unusable, quota, warn }: Pick<Dependencies, "unusable" | "quota" | "warn">,
): ModelAdapterContext["onCreditDepletion"] {
  const { profile_id: profileId } = profile;
  if (
    profile.harness_id !== "codex" ||
    profile.credential_kind !== "config_dir_login" ||
    route.source !== "codex" ||
    route.credentialProfileId !== profileId ||
    !route.accountFingerprint
  )
    return undefined;
  const { accountFingerprint } = route;
  const { credentials } = unusable;
  const generation = credentials.bindingGeneration("codex", profileId);
  return (ts) => {
    if (credentials.bindingGeneration("codex", profileId) !== generation) return;
    try {
      quota().ingest(
        "codex",
        {
          type: "status",
          session_id: "model-operation",
          ts,
          credential_route: "vendor_native",
          credential_profile_id: profileId,
          payload: { codex_credits_depleted: true },
        },
        codexCreditPayerId(accountFingerprint),
      );
    } catch (error) {
      warn?.(`Model credit evidence was not recorded: ${redactSecrets(String(error))}`);
    }
  };
}

/** Bind each image invocation before auth/dispatch; share only authentication
 * evidence, under the same credential generation as text/native execution. */
export function withImageAccountEvidence(
  image: ModelImageFacet,
  args: Omit<Parameters<typeof bindModelAccountEvidence>[0], "model" | "authenticationOnly"> & {
    sourceId: string;
    warn?: (message: string) => void;
  },
): ModelImageFacet {
  return {
    ...image,
    async invoke(input, context) {
      const evidence = bindModelAccountEvidence({ ...args, model: null, authenticationOnly: true });
      try {
        const result = await image.invoke(input, {
          ...context,
          onQuota: (snapshot) => {
            if (
              !evidence.current() ||
              snapshot.subject.harness !== args.harnessId ||
              snapshot.subject.subject_id !== args.profileId ||
              snapshot.subject.credential_route !== "vendor_native"
            )
              return;
            try {
              args.quota().upsert(snapshot);
            } catch (error) {
              args.warn?.(`Image quota evidence was not recorded: ${redactSecrets(String(error))}`);
            }
          },
        });
        try {
          if (
            result.route.source === args.sourceId &&
            result.route.credentialProfileId === args.profileId
          )
            evidence.observe(result.problem);
        } catch (error) {
          args.warn?.(`Model account evidence was not recorded: ${redactSecrets(String(error))}`);
        }
        return result;
      } finally {
        try {
          evidence.finish();
        } catch (error) {
          args.warn?.(
            `Model account evidence finalization failed: ${redactSecrets(String(error))}`,
          );
        }
      }
    },
  };
}
