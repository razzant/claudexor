import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AccountCreditGrants,
  type AccountCreditGrant,
  type CredentialProfile,
} from "@claudexor/schema";
import { hashJson, userConfigDir } from "@claudexor/util";

export function accountCreditGrantsPath(): string {
  return join(userConfigDir(), "account-credit-grants.json");
}

export class AccountCreditStoreError extends Error {
  readonly status = 503;
  readonly code = "account_credit_store_unavailable";
  readonly requiredActions: string[];

  constructor(path: string, operation: "read" | "write", cause: unknown) {
    super(`Could not ${operation} the account-credit grant file at ${path}.`, { cause });
    this.requiredActions = [
      `Check access to ${path}. Do not restore an older copy of its permissions.`,
      "If the grant file is damaged, stop the engine before moving it aside; then explicitly grant any permissions still wanted.",
    ];
  }
}

/** Read the exact on-disk grants each time. Missing alone means unconfigured. */
export function readAccountCreditGrants(): AccountCreditGrant[] {
  const path = accountCreditGrantsPath();
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return [];
    if (!entry.isFile()) throw new Error("Expected the engine-owned grant file");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
    return AccountCreditGrants.parse(JSON.parse(text));
  } catch (error) {
    throw new AccountCreditStoreError(path, "read", error);
  }
}

/** Only the global-config lock owner writes this file. Readers see the old or
 * new complete generation; no backups or previous permissions are imported. */
export function writeAccountCreditGrants(grants: readonly AccountCreditGrant[]): void {
  const path = accountCreditGrantsPath();
  const tmp = `${path}.tmp-${randomUUID()}`;
  let written = false;
  try {
    const bytes = `${JSON.stringify(AccountCreditGrants.parse(grants), null, 2)}\n`;
    writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600, encoding: "utf8" });
    written = true;
    renameSync(tmp, path);
  } catch (error) {
    if (written) {
      try {
        unlinkSync(tmp);
      } catch {
        // The unpublished temporary file is never a read source.
      }
    }
    throw new AccountCreditStoreError(path, "write", error);
  }
}

/** Only the non-secret registration: label/Enabled changes keep the grant.
 * A new registration in the same slot must not adopt an older one's consent. */
export function creditProfileBinding(profile: CredentialProfile): string {
  return hashJson([
    "claudexor/account-credits/profile/v1",
    profile.credential_kind,
    profile.isolation_locator,
    profile.created_at,
  ]);
}

/** Called by the common registry writer under the global lock. Retire grants
 * before publishing the removal. If the config write fails later, the old
 * row may remain registered, but consent never comes back from a backup. */
export function retireRemovedCodexCreditGrants(
  previous: readonly CredentialProfile[],
  next: readonly CredentialProfile[],
): void {
  const retained = new Map(
    next.filter((p) => p.harness_id === "codex").map((p) => [p.profile_id, p]),
  );
  const removed = new Set(
    previous
      .filter((p) => p.harness_id === "codex" && p.credential_kind === "config_dir_login")
      .filter((p) => {
        const retainedProfile = retained.get(p.profile_id);
        return (
          !retainedProfile || creditProfileBinding(p) !== creditProfileBinding(retainedProfile)
        );
      })
      .map((p) => p.profile_id),
  );
  if (!removed.size) return;
  const grants = readAccountCreditGrants();
  const kept = grants.filter((g) => g.harness_id !== "codex" || !removed.has(g.profile_id));
  if (kept.length !== grants.length) writeAccountCreditGrants(kept);
}
