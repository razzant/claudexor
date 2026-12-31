import {
  ControlAccountRoutingEvidenceResponse,
  type ControlHarnessAccountPool,
} from "@claudexor/schema";

/** The additive routing-evidence read joined beside an Accounts listing. */
export type RoutingEvidenceRead = {
  routingEvidence?: ControlAccountRoutingEvidenceResponse;
  routingEvidenceProblem?: string;
};

/** The opt-in queries, newest first: an engine that predates a query rejects
 * it with 400, so each step drops the newest one. */
const ROUTING_EVIDENCE_PATHS = [
  "/accounts/routing-evidence?includeCapabilities=true&includeCredentialUnusable=true&includeObservations=true",
  "/accounts/routing-evidence?includeCapabilities=true&includeCredentialUnusable=true",
  "/accounts/routing-evidence?includeCapabilities=true",
  "/accounts/routing-evidence",
];

/**
 * `GET /v2/accounts/routing-evidence` beside the primary listing, asking for the
 * capability marks and the model-scoped credential refusals. An engine that
 * predates the read answers 404: nothing new is shown; one that predates a
 * query answers 400 and is read again without the newest query. Any other
 * failure keeps the listing authoritative and adds one diagnostic; it never
 * fails the listing. `get` throws an error carrying the HTTP `status`.
 */
export async function readRoutingEvidence(
  get: (path: string) => Promise<unknown>,
): Promise<RoutingEvidenceRead> {
  try {
    const read = async (index: number): Promise<unknown> =>
      get(ROUTING_EVIDENCE_PATHS[index]!).catch((error: unknown) => {
        const older = index + 1 < ROUTING_EVIDENCE_PATHS.length;
        if (!older || (error as { status?: unknown } | null)?.status !== 400) throw error;
        return read(index + 1);
      });
    const parsed = ControlAccountRoutingEvidenceResponse.safeParse(await read(0));
    return parsed.success
      ? { routingEvidence: parsed.data }
      : {
          routingEvidenceProblem:
            "routing evidence unavailable: the response did not match its schema",
        };
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) return {};
    const reason = error instanceof Error ? error.message : String(error);
    return { routingEvidenceProblem: `routing evidence unavailable: ${reason}` };
  }
}

/** One account row's model-scoped evidence: live refusal/capability marks, its
 * live model-scoped credential refusals and its latest service per requested
 * model. Service is a routing observation, never a quota or authentication
 * verdict; a model-scoped refusal is dated evidence, never the row's status. */
export function routingEvidenceLines(
  read: RoutingEvidenceRead,
  harnessId: string,
  profileId: string,
  now = Date.now(),
): string[] {
  const evidence = read.routingEvidence;
  if (!evidence) return [];
  const model = (requested: string | null) => requested ?? "default model";
  const mine = <T extends { harness_id: string; profile_id: string }>(rows: readonly T[]) =>
    rows.filter((row) => row.harness_id === harnessId && row.profile_id === profileId);
  const live = <T extends { expires_at: string }>(rows: readonly T[]) =>
    rows.filter((row) => Date.parse(row.expires_at) > now);
  return [
    ...mine(evidence.capabilities ?? []).map(
      (mark) =>
        `model capability · ${mark.requested_model} · ${mark.state} · since ${mark.observed_at}, next probe ${mark.expires_at} · ${mark.provider_reason.length > 160 ? mark.provider_reason.slice(0, 159) + "…" : mark.provider_reason}`,
    ),
    ...live(mine(evidence.credentialUnusable ?? [])).map(
      (mark) =>
        `recent refusal · ${mark.model} · ${mark.code}${mark.detail ? ` (${mark.detail})` : ""} · observed ${mark.observed_at}, expires ${mark.expires_at}`,
    ),
    ...live(mine(evidence.refusals)).map(
      (mark) =>
        `recent refusal · ${model(mark.requested_model)} · observed ${mark.observed_at}, expires ${mark.expires_at}`,
    ),
    ...live(mine(evidence.overloads ?? [])).map(
      (mark) =>
        `recent ${mark.cause} · ${mark.requested_model} · observed ${mark.observed_at}, expires ${mark.expires_at}`,
    ),
    ...(evidence.duplicateIdentities ?? [])
      .filter((dup) => dup.harness_id === harnessId && dup.profile_ids.includes(profileId))
      .map(
        (dup) =>
          `shared account identity · ${dup.profile_ids.filter((id) => id !== profileId).join(", ")}`,
      ),
    ...mine(evidence.lastService).map(
      (service) => `last served · ${model(service.requested_model)} · ${service.observed_at}`,
    ),
  ];
}

/** What the engine says of choosing this account by itself (INV-135): the rules in force
 * with the facts they read, why it is skipped now, and a warning when it spends another
 * row's allowance. An account with nothing set or known, and an engine that reports no
 * policy, add nothing. */
export function accountPolicyLines(
  pools: readonly ControlHarnessAccountPool[],
  harnessId: string,
  profileId: string,
): string[] {
  const policy = pools.find((pool) => pool.harness_id === harnessId)?.policy;
  const rule = policy?.accounts.find((account) => account.profile_id === profileId);
  if (!policy || !rule) return [];
  const extra = rule.extra_usage_enabled;
  const facts = [
    rule.role === "auto" ? "" : `${rule.role} account`,
    rule.weekly_keep_percent > 0 ? `keeps ${rule.weekly_keep_percent}% of its week` : "",
    rule.bonus_expires_at ? `bonus reset expires ${rule.bonus_expires_at}` : "",
    extra ? "paid extra usage on" : "",
    extra === null && policy.skip_extra_usage ? "paid extra usage unknown" : "",
    rule.excluded_reason ? `skipped: ${rule.excluded_reason}` : "",
  ].filter((fact) => fact !== "");
  return [
    ...(rule.shared_with.length > 0
      ? [
          `warning · same subscription limit as ${rule.shared_with.join(", ")}. The highest weekly reserve applies even if its account is disabled. Only enabled accounts set the role.`,
        ]
      : []),
    ...(facts.length > 0 ? [`automatic choice · ${facts.join(" · ")}`] : []),
  ];
}

/** Every note an Accounts listing prints under one account row. */
export const accountNoteLines = (
  read: RoutingEvidenceRead,
  pools: readonly ControlHarnessAccountPool[],
  { harness_id, profile_id }: { harness_id: string; profile_id: string },
): string[] => [
  ...accountPolicyLines(pools, harness_id, profile_id),
  ...routingEvidenceLines(read, harness_id, profile_id),
];

/** How the text of an Accounts listing introduces a pool's `next_up`: the first
 * account for the configured default model, by the order the engine says it used
 * (INV-135). The default order and an engine that names none add nothing. */
export function poolOrderLabel({
  order,
  policy,
}: Pick<ControlHarnessAccountPool, "order" | "policy">): string {
  const applied = [
    ...(order && order !== "default" ? [order] : []),
    ...(policy?.prioritize_expiring_bonus ? ["prioritize_expiring_bonus"] : []),
    ...(policy?.skip_extra_usage ? ["skip_extra_usage"] : []),
  ];
  return `pool order (${["default model", ...applied].join(", ")})`;
}
