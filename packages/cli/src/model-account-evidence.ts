import type { ModelAdapterContext, ModelImageFacet } from "@claudexor/core";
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
  return {
    current: () => args.unusable.current(binding),
    honorCatalog: (observedAt: string) => args.unusable.honorBound(binding, null, observedAt),
    finish: () => observer.finish(),
    observe: (
      problem: ControlProblem | null,
      usage?: ModelUsage,
      model?: string | null,
      dispatched = false,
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
      if (!isServerFailure && allowsPacing && (dated || undatedUsageRefusal)) {
        event.rate_limit = {
          applies_to_request_kinds: ["text"],
          resets_at: typeof context.resetsAt === "string" ? context.resetsAt : null,
          retry_delay_ms: typeof context.retryAfterMs === "number" ? context.retryAfterMs : null,
          ...(undatedUsageRefusal ? { reopening: "unknown" as const } : {}),
        };
      }
      observer.observe(event);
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
