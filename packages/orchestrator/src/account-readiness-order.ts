import type { CredentialProfile, CredentialProfileStatus } from "@claudexor/schema";
import { AccountRules } from "./account-policy.js";
import type { PoolCandidate, rankAccountPool } from "./account-pool.js";
import type { AccountResolutionContext } from "./account-resolution.js";
import type { VendorQuotaObservations } from "./credential-profiles.js";

type LoginProbe = (profile: CredentialProfile) => Promise<CredentialProfileStatus>;

/** The one comparator's input for a decision over these ready rows. The readings and
 * the account facts come from one observation, so neither outlives the other. */
export const poolRankArgs = (
  ctx: AccountResolutionContext,
  { snapshots, accountFacts }: Pick<VendorQuotaObservations, "snapshots" | "accountFacts">,
  ready: ReadonlySet<string>,
): Parameters<typeof rankAccountPool>[0] => ({
  registry: ctx.registry,
  harnessId: ctx.harnessId,
  snapshots,
  rules: new AccountRules({ ...ctx, facts: accountFacts, creditEvidence: () => ctx }),
  readyProfileIds: ready,
  excludedProfileIds: ctx.excludedProfileIds,
  headroomThreshold: ctx.policy.headroom_threshold,
  order: ctx.policy.order,
  requestKind: ctx.requestKind,
  model: ctx.model,
  observations: ctx.observations,
  fingerprints: ctx.fingerprints,
  substitutions: ctx.substitutions,
  refusals: ctx.refusals,
  lastService: ctx.lastService,
});

/** One decision asks each login once: a later pass over the pool reads the
 * status an earlier one got, the bound row's included. */
export function askOnce(probe: LoginProbe, known?: CredentialProfileStatus): LoginProbe {
  const asked = new Map<string, Promise<CredentialProfileStatus>>();
  if (known) asked.set(known.profile_id, Promise.resolve(known));
  return (profile) => {
    const answer = asked.get(profile.profile_id) ?? probe(profile);
    asked.set(profile.profile_id, answer);
    return answer;
  };
}

/** The check itself gave no verdict (it timed out or could not run). */
const unanswered = (status: CredentialProfileStatus | undefined): boolean =>
  status?.availability === "unknown" && status.verification === "not_run";

/**
 * The ready set of a pool whose every login check is a child process (INV-135).
 * The comparator never reads a login, so the pool is ranked first, as if every
 * row were ready, and logins are proved in that order until a selectable one is
 * admitted: the row a proof of the whole pool would choose. A row passed over
 * gave its own refusal; a row after the choice was not asked, and nothing is
 * said about it. With no choice every remaining row is asked too, so a refusal
 * still names each login's own state and only ready rows date a reset.
 *
 * Each check that gives no verdict doubles how many are asked next, so a stuck
 * CLI costs a few timeouts, not one per login. A login the same selection already
 * found not ready is passed over: its answer costs nothing and widens nothing.
 */
export async function readyInRankOrder(args: {
  pool: readonly CredentialProfile[];
  /** These rows under the comparator, judged on current evidence at each call. */
  rank: (ready: ReadonlySet<string>) => readonly PoolCandidate[];
  /** Prove these rows' logins together; all the pool's without a list. */
  prove: (rows?: readonly CredentialProfile[]) => Promise<ReadonlySet<string>>;
  known?: (row: CredentialProfile) => boolean;
  observed: ReadonlyMap<string, CredentialProfileStatus>;
}): Promise<ReadonlySet<string>> {
  const selectable = (ready: ReadonlySet<string>) =>
    args.rank(ready).flatMap((row) => (row.verdict.kind === "exhausted" ? [] : [row.profile]));
  const order = selectable(new Set(args.pool.map((row) => row.profile_id))).filter(
    (row) => !args.known?.(row),
  );
  let width = 1;
  for (let next = 0; next < order.length;) {
    const rows = order.slice(next, next + width);
    next += rows.length;
    const ready = await args.prove(rows);
    if (ready.size > 0 && selectable(ready).length > 0) return ready;
    if (rows.some((row) => unanswered(args.observed.get(row.profile_id)))) width *= 2;
  }
  return args.prove();
}
