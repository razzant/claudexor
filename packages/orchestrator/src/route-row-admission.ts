/**
 * Row admission for one harness lane, split from the credential cluster
 * (complexity ratchet). The cluster passes its registry and the explicit pin.
 */
import type { CredentialProfile, CredentialUnusableObservation } from "@claudexor/schema";
import type { ProfileProbe } from "./account-admission-probes.js";
import { accountPoolRows } from "./account-pool.js";
import {
  selectedProfileAvailability,
  type VendorQuotaObservations,
} from "./credential-profiles.js";
import type { RunInput } from "./orchestrator.js";

export interface RouteRowAdmissionArgs {
  input: RunInput;
  harnessId: string;
  defaultReady: boolean;
  model: string | null;
  quota: VendorQuotaObservations;
  unusable: readonly CredentialUnusableObservation[];
  probe: ProfileProbe | undefined;
}

export interface RouteRowAdmission {
  admitted: boolean;
  pinVerdict: string | null;
  unreadyRows: string | null;
}

/**
 * Row admission for one harness lane (INV-135): an explicit pin is judged
 * alone (bounded stale LKG allowed, a last positive after a timeout not);
 * otherwise, when the default login is not ready, the bound row and then
 * every enabled pool row are judged on their OWN readiness until one admits
 * (only the bound row may consume stale LKG; any unpinned row may consume a
 * last positive after a timeout, #363). When unpinned rows exist and
 * none admits, `unreadyRows` names each row with what its probe observed —
 * the default login's doctor advice never speaks for registered rows (#363).
 * Every probe runs under the run's cancellation; the pin's probe also carries
 * the pin fact, so a slow native sign-in check is awaited, never guessed,
 * while unpinned rows keep the ordinary probe budget (#532).
 */
export async function admitRouteRows(
  registry: readonly CredentialProfile[],
  explicitPin: string | null,
  args: RouteRowAdmissionArgs,
): Promise<RouteRowAdmission> {
  const { input, harnessId } = args;
  const bound = input.threadAccountBindings?.[harnessId] ?? null;
  const candidateIds: string[] = [];
  if (explicitPin) {
    candidateIds.push(explicitPin);
  } else if (!args.defaultReady) {
    const pool = accountPoolRows(registry, harnessId);
    candidateIds.push(
      ...(bound && pool.some((row) => row.profile_id === bound) ? [bound] : []),
      ...pool.map((row) => row.profile_id).filter((rowId) => rowId !== bound),
    );
  }
  const verdicts: string[] = [];
  let lastVerdict: string | null = null;
  const adapterProbe = args.probe;
  const pinned = explicitPin ? { pinned: true } : undefined;
  const probe =
    adapterProbe && ((profile: CredentialProfile) => adapterProbe(profile, input.signal, pinned));
  for (const candidateId of candidateIds) {
    const verdict = await selectedProfileAvailability({
      registry,
      profileId: candidateId,
      harnessId,
      probe,
      // `verification: passed` from the local store only means a login file
      // is present. The poller's authenticated vendor call is the only
      // liveness evidence; admission must act on it or dispatch may use a revoked token.
      quota: args.quota,
      unusable: args.unusable,
      model: args.model,
      // Only an explicit/bound route may consume bounded stale LKG evidence;
      // only an unpinned one may consume a last positive after a timeout.
      allowStale: explicitPin !== null || bound === candidateId,
      unpinned: explicitPin === null,
    });
    if (verdict === "available") return { admitted: true, pinVerdict: null, unreadyRows: null };
    lastVerdict = verdict;
    verdicts.push(`${candidateId}: ${verdict ?? "not ready"}`);
  }
  return {
    admitted: false,
    pinVerdict: explicitPin ? lastVerdict : null,
    unreadyRows:
      !explicitPin && verdicts.length > 0
        ? `${harnessId} has no ready account (${verdicts.join("; ")})`
        : null,
  };
}
