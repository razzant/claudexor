import type { ModelAdapterContext } from "@claudexor/core";
import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { join } from "node:path";
import { hashJson, readFileUtf8BoundedSync } from "@claudexor/util";
import { canonicalProfileConfigDir } from "./profile.js";

/** The same canonical login metadata selects the prepaid organization and
 * identifies the payer at launch. Never read credentials or a Keychain here.
 * The vendor's local account record is not a server attestation of the token. */
export function claudeCreditIdentity(locator?: string | null) {
  if (!locator) return null;
  try {
    const file = join(canonicalProfileConfigDir(locator), ".claude.json");
    const account = JSON.parse(readFileUtf8BoundedSync(file, 8 * 1024 * 1024))?.oauthAccount;
    return claudeCreditPrincipal(account?.accountUuid, account?.organizationUuid);
  } catch {
    return null;
  }
}

export function claudeCreditPrincipal(user: unknown, org: unknown) {
  if (![user, org].every((id) => typeof id === "string" && id.trim() && id === id.trim()))
    return null;
  return {
    payerId: hashJson(["claudexor/claude-credit-payer/v1", user, org]),
    organizationId: hashJson(["claudexor/claude-organization/v1", org]),
  };
}

type Launch = { profileId: string; principal: ReturnType<typeof claudeCreditIdentity> };

// Each raw step calls itself "model-operation", and a session can move between
// logins. Associate the observation itself with the launch, never a session id.
// The nested measurement survives shallow event decoration. Neither a serialized
// event nor a copy from a vendor frame can supply this association.
const launches = new WeakMap<object, Launch>();
const measurement = (event: HarnessEvent) =>
  event.account_usage ?? event.quota ?? event.rate_limit ?? event;

export function claudeCreditOrigin(event: HarnessEvent, current: boolean) {
  const launch = launches.get(measurement(event));
  return launch && { ...launch, current };
}

/** Capture after the raw operation's dispatch barrier, before spawning. The
 * mapper withholds all observations of an announced foreign key source. */
export function claudeModelCreditEvents(context: ModelAdapterContext, dir?: string | null) {
  const { onRateLimits } = context;
  if (!onRateLimits) return;
  const launch = { profileId: context.profile.profile_id, principal: claudeCreditIdentity(dir) };
  return (events: readonly HarnessEvent[]) => {
    for (const event of events) launches.set(measurement(event), launch);
    onRateLimits(events);
  };
}

/** Read the same launch store for ordinary and paid runs. Leave the shared
 * run loop's ordinary quota gate and the session move's last check in place. */
export function claudeCreditSend(
  spec: HarnessRunSpec,
  env: Record<string, string | null | undefined>,
  source: "native_session" | "oauth_token_env" | null,
  stale: boolean,
) {
  const admit = spec.extra?.beforeAccountCreditSend;
  const profile = spec.credential_profile;
  let launch: Launch | undefined;
  const capture = () => {
    if (source === "native_session" && profile?.credential_kind === "config_dir_login") {
      const principal = claudeCreditIdentity(env.CLAUDE_CONFIG_DIR);
      launch = { profileId: profile.profile_id, principal };
    }
  };
  return {
    admitSend:
      typeof admit === "function"
        ? () => {
            if (!stale) capture();
            admit(launch?.principal?.payerId ?? null, spec.model_hint ?? null);
          }
        : undefined,
    beforeSpawn: (move?: () => void) => () => {
      if (typeof admit !== "function") capture();
      move?.();
    },
    stamp(event: HarnessEvent) {
      event.credential_route = source ? "vendor_native" : "managed_api_key";
      event.credential_source = source ?? "api_key_env";
      if (profile) event.credential_profile_id = profile.profile_id;
      if (launch && event.type === "status") launches.set(measurement(event), launch);
    },
  };
}
