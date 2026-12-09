/**
 * The credential-mutation window of the daemon's setup lifecycle (#363).
 *
 * A native login may rewrite a credential store from the moment the daemon
 * issues its execution permit through terminal verification. Closing requires
 * the runner's hash-bound result or a process group proven empty (monitor,
 * cancel/timeout, restart or explicit reconciliation). Fresh verification can
 * run while the window is open. The durable job owns it; no second store,
 * lease or timer:
 * - an active job holding an execution permit is open, whoever attached its
 *   terminal and whether or not that client still lives;
 * - a terminal job whose termination is unconfirmed (a vendor that may still
 *   survive) stays open until a reconciliation proves its group empty;
 * - a deadline never closes it: expiry only starts the termination that must
 *   prove death, and an unproven one stays open;
 * - an unreadable setup journal, or a lifecycle generation that is not bound,
 *   proves nothing closed (the core reader fails closed on the throw).
 * Every durable transition that opens or closes a window runs the
 * login-lifecycle invalidation, so what was observed before the window, and
 * anything a fenced observer saw during it, is void after it.
 */
import type { ControlHarnessSetupHarness, ControlSetupJob } from "@claudexor/schema";
import { ACTIVE_SETUP_STATES, type SetupJobStorePort } from "./setup-job-projection.js";
import { hasUnconfirmedSetupTermination } from "./setup-job-reducer.js";

type WindowFacts = Pick<
  ControlSetupJob,
  "state" | "execution" | "outcome" | "terminationReconciliation"
>;
type ControlSetupJobFacts = Pick<ControlSetupJob, "nativeCommand">;

/** Whether this permitted login is unfinished or its termination is unproven. */
export function credentialMutationWindowOpenFor(job: WindowFacts): boolean {
  return (
    Boolean(job.execution?.permitIssuedAt) &&
    (ACTIVE_SETUP_STATES.has(job.state) || hasUnconfirmedSetupTermination(job))
  );
}

/** The daemon's projection for `credentialMutationWindowOpen` (core): any job of
 * `harness` (every harness when undefined) whose open window can mutate
 * `profileId` (every profile when undefined/null, or OS-user-scoped Windows AGY).
 * The store scan throws while the setup journal requires recovery. */
export function open(
  store: Pick<SetupJobStorePort, "some">,
  harness?: string,
  profileId?: string | null,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return store.some((job) => {
    if (harness !== undefined && job.harness !== harness) return false;
    if (!credentialMutationWindowOpenFor(job)) return false;
    if (profileId === undefined || profileId === null) return true;
    if (job.profileId == null) return true;
    if (job.harness === "agy" && platform === "win32") return true;
    return job.profileId === profileId;
  });
}

/** `loginCompleted` is true only on the CLOSING edge of a login whose native
 * command actually started and whose verification succeeded: this establishes a
 * completed sign-in attempt, NOT that a different account logged in or that
 * quota was replenished (AGY CLI probes do not expose account identity).
 * Opening the window (permit issued) and every login that never started, failed
 * or was cancelled report `false`. */
export type CredentialStateChangeCallback = (
  harness: ControlHarnessSetupHarness,
  profileId: string | null,
  loginCompleted: boolean,
) => void;

/** A started, verified login that has now closed its credential-mutation window. */
function completedStartedLogin(before: WindowFacts, after: WindowFacts & ControlSetupJobFacts) {
  return (
    credentialMutationWindowOpenFor(before) &&
    !credentialMutationWindowOpenFor(after) &&
    after.state === "succeeded" &&
    after.nativeCommand?.commandStarted === true
  );
}

export function mutationOpen(
  store: Pick<SetupJobStorePort, "some">,
  platform: NodeJS.Platform = process.platform,
): (harness?: string, profileId?: string | null) => boolean {
  return (harness, profileId) => open(store, harness, profileId, platform);
}

/**
 * The setup manager's ONE durable update path, with the window hook: the
 * login-lifecycle invalidation fires when a transition opens or closes a job's
 * window, never on any other update. A failed invalidation is logged, not
 * thrown after the durable write: the window itself stays derived from the
 * journal, so the fenced observers keep refusing while it is open.
 */
export function observedUpdate(
  store: Pick<SetupJobStorePort, "status" | "update">,
  options: { onCredentialStateMayHaveChanged?: CredentialStateChangeCallback },
  log: (jobId: string, line: string) => void,
): SetupJobStorePort["update"] {
  return (jobId, patch, idempotency) => {
    const before = store.status(jobId);
    const after = store.update(jobId, patch, idempotency);
    const onChange = options.onCredentialStateMayHaveChanged;
    if (
      onChange &&
      credentialMutationWindowOpenFor(before) !== credentialMutationWindowOpenFor(after)
    ) {
      try {
        onChange(after.harness, after.profileId ?? null, completedStartedLogin(before, after));
      } catch (error) {
        log(
          jobId,
          `credential observer invalidation failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return after;
  };
}
