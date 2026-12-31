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
import { isAbsolute } from "node:path";
import { loadConfig } from "@claudexor/config";
import type { CredentialMutationWindowSource } from "@claudexor/core";
import { noProjectRepoRoot } from "@claudexor/util";
import { locatorIsDefaultNativeStore } from "./accounts-unified-migration.js";
import type { ControlHarnessSetupHarness, ControlSetupJob } from "@claudexor/schema";
import {
  credentialMutationWindowOpenFor,
  type SetupJobStorePort,
  type SetupWindowFacts,
} from "./setup-job-projection.js";

export { credentialMutationWindowOpenFor };
type ControlSetupJobFacts = Pick<ControlSetupJob, "nativeCommand">;

/** An unnamed login still verifies the default store. Its unique registered
 * locator, never a reserved profile name, scopes policy reads and invalidation. */
export function defaultLoginScope(harness: string) {
  if (harness !== "codex" && harness !== "claude") return;
  const rows = loadConfig(noProjectRepoRoot()).global.credential_profiles.filter(
    (row) => row.harness_id === harness && row.credential_kind === "config_dir_login",
  );
  const matches = rows.filter((row) => locatorIsDefaultNativeStore(harness, row.isolation_locator));
  if (matches.length !== 1) return;
  const profileId = matches[0]!.profile_id;
  const independent = new Set(
    rows.flatMap((row) =>
      row.profile_id !== profileId && row.isolation_locator && isAbsolute(row.isolation_locator)
        ? [row.profile_id]
        : [],
    ),
  );
  return { profileId, independent };
}

// The projection replaces a job object on every durable update and on replay.
// Resolve an open job once, never once per account in a poll or pool read.
const independentStores = new WeakMap<Readonly<ControlSetupJob>, ReadonlySet<string>>();
function unaffected(job: Readonly<ControlSetupJob>, profileId: string) {
  let ids = independentStores.get(job);
  if (!ids) {
    try {
      ids = defaultLoginScope(job.harness)?.independent ?? new Set();
    } catch {
      ids = new Set(); // An unreadable registry proves no separation.
    }
    independentStores.set(job, ids);
  }
  return ids.has(profileId);
}

/** The daemon's projection for `credentialMutationWindowOpen` (core): any job of
 * `harness` (every harness when undefined) whose open window can mutate
 * `profileId` (every profile when undefined/null, or OS-user-scoped Windows AGY).
 * The store scan throws while the setup journal requires recovery. */
export function open(
  store: Pick<SetupJobStorePort, "some" | "someOpenWindow">,
  harness?: string,
  profileId?: string | null,
  platform: NodeJS.Platform = process.platform,
  purpose?: "account_policy",
): boolean {
  const matches = (job: Readonly<ControlSetupJob>) => {
    if (harness !== undefined && job.harness !== harness) return false;
    if (!credentialMutationWindowOpenFor(job)) return false;
    if (profileId === undefined || profileId === null) return true;
    if (job.profileId == null) return purpose !== "account_policy" || !unaffected(job, profileId);
    if (job.harness === "agy" && platform === "win32") return true;
    return job.profileId === profileId;
  };
  return store.someOpenWindow ? store.someOpenWindow(matches) : store.some(matches);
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
function completedStartedLogin(
  before: SetupWindowFacts,
  after: SetupWindowFacts & ControlSetupJobFacts,
) {
  return (
    credentialMutationWindowOpenFor(before) &&
    !credentialMutationWindowOpenFor(after) &&
    after.state === "succeeded" &&
    after.nativeCommand?.commandStarted === true
  );
}

export function mutationOpen(
  store: Pick<SetupJobStorePort, "some" | "someOpenWindow">,
  platform: NodeJS.Platform = process.platform,
): CredentialMutationWindowSource {
  return (harness, profileId, purpose) => open(store, harness, profileId, platform, purpose);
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
