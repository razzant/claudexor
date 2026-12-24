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
const ARRIVAL = Symbol("credential observation at arrival");
type ArrivalEvent = HarnessEvent & { [ARRIVAL]?: symbol };
const arrivalObservers = new WeakMap<HarnessRunSpec["extra"], (event: ArrivalEvent) => void>();

/** A native transport may receive an admission fact while its event consumer
 * is suspended. Let the same bound observer see it now, without yielding out
 * of order or changing the event's serialized shape. */
export function observeCredentialEventOnArrival(spec: HarnessRunSpec, event: HarnessEvent): void {
  arrivalObservers.get(spec.extra)?.(event);
}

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

const ACCESS_REFUSALS: ReadonlySet<string | undefined> = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
  "verification_required",
]);

/** The vendor's final refusal of the login itself (#318): the category a failed
 * result carries, never a retry notice, from which the CLI may still recover. */
export function isFinalAccessRefusal(event: Pick<HarnessEvent, "status" | "payload">): boolean {
  return ACCESS_REFUSALS.has(event.status?.error_category) && event.payload?.["api_retry"] !== true;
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
  const arrivalIdentity = Symbol();
  const observe = (event: HarnessEvent): void => {
    try {
      observer?.observe(event);
    } catch {
      // The injected daemon factory owns diagnostic reporting.
    }
  };
  const observeOnArrival = (event: ArrivalEvent): void => {
    if (event[ARRIVAL] === arrivalIdentity) return;
    // A symbol survives shallow event decoration but never JSON serialization.
    event[ARRIVAL] = arrivalIdentity;
    observe(event);
  };
  try {
    observer = create?.(credentialExecutionSubject(harnessId, spec));
    if (observer) arrivalObservers.set(spec.extra, observeOnArrival);
    const current = observer?.bindingCurrent?.bind(observer);
    // Installed before the first pull: a lazy adapter reads its spec then.
    if (current) removeFence = installCredentialBindingFence(spec, current);
  } catch {
    // Evidence maintenance never replaces a native execution outcome.
  }
  try {
    for await (const event of source) {
      if ((event as ArrivalEvent)[ARRIVAL] !== arrivalIdentity) observe(event);
      yield event;
    }
  } catch (error) {
    observe({
      type: "error",
      session_id: spec.session_id,
      ts: new Date().toISOString(),
      error: "native execution stream failed",
    });
    throw error;
  } finally {
    if (arrivalObservers.get(spec.extra) === observeOnArrival) arrivalObservers.delete(spec.extra);
    removeFence?.();
    try {
      observer?.finish();
    } catch {
      // A received native result and its cleanup remain authoritative.
    }
  }
}
