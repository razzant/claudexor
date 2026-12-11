import type {
  CredentialProfile,
  CredentialRoute,
  CredentialUnusableObservation,
  HarnessEvent,
  HarnessRunSpec,
} from "@claudexor/schema";
import { installCredentialBindingFence } from "./credential-binding-fence.js";

/** Runtime identity only. No credential material or durable generation store. */
export interface CredentialExecutionSubject {
  harnessId: string;
  profileId: string | null;
  route: CredentialRoute | null;
  requestedModel: string | null;
  /** The dispatched row's non-secret registration coordinates (the fields the
   * daemon's account binding digest keys service history on). Local proof of
   * the SAME registration, never a vendor account or payer identity. */
  registration?: CredentialRegistration | null;
}

export type CredentialRegistration = Pick<
  CredentialProfile,
  "credential_kind" | "secret_ref" | "isolation_locator" | "created_at"
>;

export interface CredentialExecutionBinding {
  subject: CredentialExecutionSubject;
  generation: number;
  /** Dispatch ordering within this daemon, independent of wall-clock changes. */
  order: number;
  startedAt: string;
}

export interface CredentialEvidenceAuthority {
  bind(subject: CredentialExecutionSubject): CredentialExecutionBinding;
  current(binding: CredentialExecutionBinding): boolean;
  recordBound(
    binding: CredentialExecutionBinding,
    observation: CredentialUnusableObservation,
  ): void;
  honorBound(
    binding: CredentialExecutionBinding,
    observedModel: string | null,
    observedAt?: string,
  ): void;
  honored?(): readonly CredentialHonoredObservation[];
}

/** Current managed-generation proof, never a quota response or local presence claim. */
export interface CredentialHonoredObservation {
  harness_id: string;
  profile_id: string | null;
  credential_route: CredentialRoute | null;
  model: string | null;
  observed_at: string;
}

export interface CredentialExecutionObserver {
  observe(event: HarnessEvent): void;
  finish(): void;
  /** Whether the credential binding this execution was dispatched on is still
   * the same (scoped to its own harness/profile). While the execution is
   * observed, a send it makes itself (an in-call continuation process) is
   * admitted only when this holds (`admitPreparedProcessing`). */
  bindingCurrent?(): boolean;
}

export type CredentialExecutionObserverFactory = (
  subject: CredentialExecutionSubject,
) => CredentialExecutionObserver;

const FACTORY_KEY = "credentialExecutionObserverFactory";

export function bindCredentialExecutionObserverFactory(
  spec: HarnessRunSpec,
  factory: CredentialExecutionObserverFactory | undefined,
): void {
  if (factory) spec.extra[FACTORY_KEY] = factory;
}

export function credentialExecutionSubject(
  harnessId: string,
  spec: HarnessRunSpec,
): CredentialExecutionSubject {
  const profile = spec.credential_profile;
  return {
    harnessId,
    profileId: profile?.profile_id ?? null,
    route: profile
      ? profile.credential_kind === "api_key"
        ? "managed_api_key"
        : "vendor_native"
      : spec.auth_preference === "api_key"
        ? "managed_api_key"
        : spec.auth_preference === "subscription"
          ? "vendor_native"
          : null,
    requestedModel: spec.model_hint ?? null,
    registration: profile
      ? {
          credential_kind: profile.credential_kind,
          secret_ref: profile.secret_ref ?? null,
          isolation_locator: profile.isolation_locator ?? null,
          created_at: profile.created_at ?? null,
        }
      : null,
  };
}

/** Observe before yielding: a consumer's break still finalizes received facts. */
export async function* observeCredentialExecution(
  harnessId: string,
  spec: HarnessRunSpec,
  source: AsyncIterable<HarnessEvent>,
  factory?: CredentialExecutionObserverFactory,
): AsyncGenerator<HarnessEvent> {
  const stored = spec.extra[FACTORY_KEY];
  const create =
    factory ??
    (typeof stored === "function" ? (stored as CredentialExecutionObserverFactory) : undefined);
  let observer: CredentialExecutionObserver | undefined;
  let removeFence: (() => void) | undefined;
  try {
    observer = create?.(credentialExecutionSubject(harnessId, spec));
    const current = observer?.bindingCurrent?.bind(observer);
    // Installed before the first pull: a lazy adapter reads its spec then.
    if (current) removeFence = installCredentialBindingFence(spec, current);
  } catch {
    // Evidence maintenance never replaces a native execution outcome.
  }
  try {
    for await (const event of source) {
      try {
        observer?.observe(event);
      } catch {
        // The injected daemon factory owns diagnostic reporting.
      }
      yield event;
    }
  } catch (error) {
    try {
      observer?.observe({
        type: "error",
        session_id: spec.session_id,
        ts: new Date().toISOString(),
        error: "native execution stream failed",
      });
    } catch {
      // Preserve the source exception, including its original custody.
    }
    throw error;
  } finally {
    removeFence?.();
    try {
      observer?.finish();
    } catch {
      // A received native result and its cleanup remain authoritative.
    }
  }
}
