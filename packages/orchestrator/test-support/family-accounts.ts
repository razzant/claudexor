import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import {
  CredentialProfile,
  REOPENING_UNKNOWN_COOLDOWN_ID,
  type QuotaSnapshot,
} from "@claudexor/schema";

/** A separate committed repository for each family-selection run. */
export function familyRepo() {
  const root = mkdtempSync(join(tmpdir(), "family-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }), 0);
  execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "pipe" });
  writeFileSync(join(root, "README.md"), "fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: root });
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "f"],
    { cwd: root, stdio: "pipe" },
  );
  return root;
}

export function familyProfiles(
  root: string,
  ids: readonly string[],
  disabled: readonly string[] = [],
) {
  return ids.map((id) => {
    const home = join(root, "homes", id);
    mkdirSync(home, { recursive: true });
    return CredentialProfile.parse({
      profile_id: id,
      harness_id: "carrier",
      display_name: id,
      credential_kind: "config_dir_login",
      isolation_locator: home,
      enabled: !disabled.includes(id),
    });
  });
}

/** A cooldown on `profileId`: on `models` only, or on the whole account when
 * `models` is null; `until` is its end, `unknown` a refusal with no reopening. */
export function cooled(
  profileId: string | null,
  models: string[] | null,
  until = "2099-01-01T00:00:00.000Z",
): QuotaSnapshot {
  return {
    subject: {
      harness: "carrier",
      credential_route: "vendor_native",
      subject_id: profileId,
      plan_label: null,
    },
    constraints: [
      {
        id:
          until === "unknown"
            ? REOPENING_UNKNOWN_COOLDOWN_ID
            : `cooldown-${profileId ?? "default"}`,
        label: "model cooldown",
        used_ratio: null,
        window_seconds: null,
        resets_at: null,
        cooldown_until: until === "unknown" ? "2099-01-01T00:00:00.000Z" : until,
        applies_to_models: models,
      },
    ],
    source: "cursor_rate_limit",
    observed_at: new Date().toISOString(),
    freshness: "fresh",
  } as QuotaSnapshot;
}
