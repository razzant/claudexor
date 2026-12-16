import { hashJson } from "@claudexor/util";

export const CODEX_INCLUDED_USAGE = "quota.codex.included_usage";

/** Internal journal adjunct to a measured full poll. `denied: false` retires
 * a previous denial; no record is a credit entitlement or a public window. */
export interface CodexIncludedUsage {
  version: 1;
  profileId: string;
  binding: string;
  observedAt: string;
  denied: boolean;
}

export function codexIncludedUsageBinding(payerId: string): string {
  return hashJson(["claudexor/codex-included-usage/v1", payerId]);
}

export function parseCodexIncludedUsage(raw: unknown): CodexIncludedUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { version, profileId, binding, observedAt, denied } = raw as Partial<CodexIncludedUsage>;
  if (
    version === 1 &&
    typeof profileId === "string" &&
    profileId !== "" &&
    typeof binding === "string" &&
    /^sha256:[a-f0-9]{64}$/.test(binding) &&
    typeof observedAt === "string" &&
    Number.isFinite(Date.parse(observedAt)) &&
    typeof denied === "boolean"
  )
    return { version, profileId, binding, observedAt, denied };
}
