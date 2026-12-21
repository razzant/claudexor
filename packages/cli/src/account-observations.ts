import {
  observeHarnessProgram,
  assertSameProgram,
  waitForRead,
  type ProgramObservation,
} from "@claudexor/core";
import type { HarnessProgram } from "@claudexor/schema";
import { globalConfigPath } from "@claudexor/config";
import type { CredentialAccountProbeReceipt, HarnessAdapter } from "@claudexor/core";
import { probeCredentialProfileStatus } from "@claudexor/orchestrator";
import {
  AccountIdentity as AccountIdentitySchema,
  CredentialProfileStatus as ProfileStatusSchema,
  isUnsupportedLocationStatus,
  type CredentialProfile,
  type CredentialProfileStatus,
} from "@claudexor/schema";
import { claudeAccountIdentity, selectorFreeEnv } from "@claudexor/harness-claude";
import { codexAccountIdentity } from "@claudexor/harness-codex";
import { registerStatusProjection, STATUS_PROJECTION_TTL_MS } from "./status-projection-cache.js";
import type { CurrentLoginReadiness, ModelLoginReadiness } from "./model-login-readiness.js";

/** A Claude `--version` child these reads start carries no provider selector,
 * as the model path's own reads; PATH and the program override stay, so it is
 * the same observation. Other harnesses keep the daemon's environment. */
const observeProgram = (program?: HarnessProgram, options?: { fresh?: boolean }) =>
  observeHarnessProgram(
    program,
    program?.id === "claude" ? selectorFreeEnv() : undefined,
    undefined,
    options,
  );

interface Observation<T> {
  value: T;
  at: number;
}
export interface AccountObservation<T> extends Observation<T> {
  sequence: number;
  programKey: string;
  isCurrent(): boolean;
}
/** #793: a read's observation and the newest vendor refusal that the card it
 * started or joined, or a same-program card that replaced it, has taken since
 * (each asked after that card's own question), read when asked. */
type Read<T> = AccountObservation<T> & {
  later: () => Observation<CredentialAccountProbeReceipt> | undefined;
};
/** A display read's receipt and its later refusal (`Read.later`), displayed alike. */
export type DisplayRead = CredentialAccountProbeReceipt & {
  later: () => CredentialAccountProbeReceipt | undefined;
};
interface Entry {
  /** When this observation began (before its program was known): the fence
   * that keeps a delayed `--version` answer from displacing a later read. */
  sequence: number;
  fingerprint: string;
  /** The profile it reads (#793): another binding's refusal never answers it. */
  binding: string;
  promise: Promise<Observation<unknown>>;
  pending: boolean;
  controller?: AbortController;
  readers?: number;
  /** #793: when the vendor was asked for the answer it holds or awaits. */
  asked?: number;
  /** #793: a vendor refusal asked after the card's own question. */
  refusal?: Observation<CredentialAccountProbeReceipt>;
  /** #793: whether the answer it holds is a location refusal; unknown while its
   * own read is in flight and it holds no location refusal. */
  located?: boolean;
  /** #793: the same-program card that replaced it, which asks after it. */
  next?: Entry;
}

/** Display acquisition is cold-once, including failure. TTL ages evidence; it
 * never schedules another vendor call. Credential invalidation and explicit
 * Refresh discard it. A caller's `retain` may decline a settled value: every
 * reader already sharing that acquisition gets it, and the next read acquires
 * again. Run admission does not read this display cache. */
class AccountObservations {
  private entries = new Map<string, Entry>();
  private generation = 0;
  private catalogGeneration = 0;
  private harnessGenerations = new Map<string, number>();
  private sequence = 0;

  constructor() {
    registerStatusProjection(this);
  }

  invalidate(): void {
    for (const entry of this.entries.values()) entry.controller?.abort();
    this.entries.clear();
    this.generation += 1;
    this.harnessGenerations.clear();
  }

  generationFor(harnessId: string): string {
    return `${this.generation}:${this.harnessGenerations.get(harnessId) ?? 0}`;
  }

  startObservation(): number {
    return ++this.sequence;
  }

  /** #793: order one physical question about `profile`. A card's own read
   * (identified by its abort signal) records it as the question it awaits. */
  asking(profile: CredentialProfile, signal?: AbortSignal): number {
    const asked = this.startObservation();
    const entry = this.entries.get(profileKey(profile));
    if (signal && entry?.controller?.signal === signal) entry.asked = asked;
    return asked;
  }

  /** One harness's observations only (e.g. after its CLI was replaced). */
  invalidateHarness(harnessId: string): void {
    this.harnessGenerations.set(harnessId, (this.harnessGenerations.get(harnessId) ?? 0) + 1);
    for (const key of this.entries.keys())
      if (key.split("\0")[2] === harnessId) {
        this.entries.get(key)?.controller?.abort();
        this.entries.delete(key);
      }
  }

  invalidateCatalogs(): void {
    this.catalogGeneration += 1;
    for (const key of this.entries.keys())
      if (key.split("\0")[1] !== "profile") {
        this.entries.get(key)?.controller?.abort();
        this.entries.delete(key);
      }
  }

  observeProfile(
    profile: CredentialProfile,
    receipt: CredentialAccountProbeReceipt,
    generation: string,
    program?: ProgramObservation,
    sequence = this.startObservation(),
    asked = sequence,
  ): void {
    if (generation !== this.generationFor(profile.harness_id)) return;
    const key = profileKey(profile);
    // The display acquisition already receives this same adapter response, and
    // an answer the vendor was asked for later is newer than this one.
    const current = this.entries.get(key);
    if (
      current?.pending ||
      (current && (current.sequence > sequence || (current.asked ?? 0) > asked))
    )
      return;
    const status = ProfileStatusSchema.safeParse(receipt.status);
    if (
      !status.success ||
      status.data.profile_id !== profile.profile_id ||
      status.data.harness_id !== profile.harness_id
    )
      return;
    this.replaceProfile(key, {
      sequence,
      fingerprint: JSON.stringify([profile, program?.key ?? "no-program"]),
      binding: JSON.stringify(profile),
      pending: false,
      asked,
      located: isUnsupportedLocationStatus(status.data),
      promise: Promise.resolve({ value: { ...receipt, status: status.data }, at: Date.now() }),
    });
  }

  /** #793: an explicit vendor refusal that another necessary read of this
   * binding met (an agy quota cycle's) is its card's answer when the vendor was
   * asked after the card's own question, a sign-in rejection only in place of a
   * location refusal (any other stays with its poller and login readiness): it
   * replaces a settled answer, or that of a read still in flight as it settles.
   * It never touches when that read began, so a program change still re-reads.
   * A card keeps its own answer when its question is newer, it reads another
   * binding, credentials changed, or it has not asked yet; a binding with no
   * card yet acquires on its next read. */
  observeVendorRefusal(profile: CredentialProfile): (status: CredentialProfileStatus) => void {
    const key = profileKey(profile);
    const binding = JSON.stringify(profile);
    const generation = this.generationFor(profile.harness_id);
    const asked = this.startObservation();
    return (status) => {
      const current = this.entries.get(key);
      if (!current || current.binding !== binding || (current.asked ?? Infinity) > asked) return;
      const located = isUnsupportedLocationStatus(status);
      if (
        generation !== this.generationFor(profile.harness_id) ||
        status.profile_id !== profile.profile_id ||
        status.harness_id !== profile.harness_id ||
        (!located && current.located === false)
      )
        return;
      const value = { status, identity: profileAccountIdentity(profile) };
      current.asked = asked;
      current.refusal = { value, at: Date.now() };
      // Over a read in flight, a sign-in rejection waits for that read's answer.
      if (located || current.located) current.located = located;
      if (!current.pending) current.promise = Promise.resolve(current.refusal);
    };
  }

  async read<T>(
    kind: string,
    profile: CredentialProfile,
    acquire: (signal: AbortSignal) => Promise<T>,
    fresh = false,
    program?: HarnessProgram,
    signal: AbortSignal = new AbortController().signal,
    options: {
      retain?: (value: T) => boolean;
      transient?: boolean;
      basedOn?: AccountObservation<unknown>;
    } = {},
  ): Promise<Read<T>> {
    signal.throwIfAborted();
    const key = [globalConfigPath(), kind, profile.harness_id, profile.profile_id].join("\0");
    const generation = this.generationFor(profile.harness_id);
    const catalogGeneration = this.catalogGeneration;
    const { basedOn } = options;
    const assertBasis = () => {
      if (basedOn && !basedOn.isCurrent())
        throw Object.assign(new Error("The underlying catalog changed during acquisition"), {
          code: "account_observation_superseded",
        });
    };
    assertBasis();
    const sequence = this.startObservation();
    const observed = await waitForRead(observeProgram(program, { fresh }), signal);
    if (
      generation !== this.generationFor(profile.harness_id) ||
      (kind !== "profile" && catalogGeneration !== this.catalogGeneration)
    )
      throw new Error("Account changed during program observation; read it again");
    assertBasis();
    if (basedOn && basedOn.programKey !== observed.key)
      throw new Error("The catalog came from a different program; refresh again");
    const fingerprint = JSON.stringify(
      basedOn ? [profile, observed.key, basedOn.sequence] : [profile, observed.key],
    );
    const current = this.entries.get(key);
    // A delayed --version answer must not displace a later acquisition. A
    // later read of the same identity already satisfies this caller's refresh.
    if (current && current.sequence > sequence) {
      if (current.fingerprint !== fingerprint)
        throw Object.assign(new Error("A newer program observation superseded this account read"), {
          code: "account_observation_superseded",
        });
      return this.wait<T>(key, current, observed.key, signal);
    }
    if (current?.fingerprint === fingerprint && (!fresh || current.pending))
      return this.wait<T>(key, current, observed.key, signal);
    current?.controller?.abort();
    const controller = new AbortController();
    const entry: Entry = {
      controller,
      readers: 0,
      sequence,
      fingerprint,
      binding: JSON.stringify(profile),
      pending: true,
      promise: Promise.resolve(null as never),
    };
    entry.promise = waitForRead(
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        assertBasis();
        return acquire(controller.signal);
      }),
      controller.signal,
    )
      .then(async (value) => {
        assertSameProgram(observed, await waitForRead(observeProgram(program), controller.signal));
        controller.signal.throwIfAborted();
        if (this.entries.get(key) !== entry)
          throw Object.assign(
            new Error("Account observation changed during acquisition; refresh again"),
            { code: "account_observation_superseded" },
          );
        assertBasis();
        if (options.transient || options.retain?.(value) === false) this.entries.delete(key);
        // #793: a refusal asked after this read's own question is its newer
        // answer. Settled from here, a later one replaces it in place.
        entry.pending = false;
        settle(entry, value);
        return entry.refusal ?? { value, at: Date.now() };
      })
      .catch((error: unknown) => {
        const code = (error as { code?: string } | null)?.code;
        if (
          (options.transient ||
            controller.signal.aborted ||
            code === "program_changed_during_observation" ||
            code === "account_observation_superseded") &&
          this.entries.get(key) === entry
        )
          this.entries.delete(key);
        throw error;
      })
      .finally(() => {
        entry.pending = false;
        settle(entry);
      });
    if (kind === "profile") this.replaceProfile(key, entry);
    else this.entries.set(key, entry);
    return this.wait<T>(key, entry, observed.key, signal);
  }

  /** #793: a same-program successor passes on the refusals it takes to the
   * reads of the card it replaced; another program or binding, or a cleared
   * slot (credential or harness change), passes on none. */
  private replaceProfile(key: string, entry: Entry): void {
    const current = this.entries.get(key);
    if (current?.fingerprint === entry.fingerprint) current.next = entry;
    this.entries.set(key, entry);
  }

  private async wait<T>(
    key: string,
    entry: Entry,
    programKey: string,
    signal: AbortSignal,
  ): Promise<Read<T>> {
    entry.readers = (entry.readers ?? 0) + 1;
    try {
      const observed = (await waitForRead(entry.promise, signal)) as Observation<T>;
      return {
        ...observed,
        sequence: entry.sequence,
        programKey,
        isCurrent: () => this.entries.get(key) === entry,
        // `observeVendorRefusal` sets a refusal only on the card holding the
        // slot, this one or a same-binding, same-program successor.
        later: () => latest(entry),
      };
    } finally {
      entry.readers -= 1;
      if (entry.pending && entry.readers === 0) {
        if (this.entries.get(key) === entry) this.entries.delete(key);
        entry.controller?.abort();
      }
    }
  }
}

export const accountObservations = new AccountObservations();

/** Non-secret identity from this binding's owned store, never an ambient login. */
export function profileAccountIdentity(profile: CredentialProfile) {
  if (!profile.isolation_locator) return null;
  if (profile.harness_id === "codex") return codexAccountIdentity(profile.isolation_locator);
  if (profile.harness_id === "claude") return claudeAccountIdentity(profile.isolation_locator);
  return null;
}

function profileKey(profile: CredentialProfile): string {
  return [globalConfigPath(), "profile", profile.harness_id, profile.profile_id].join("\0");
}

/** #793: a read's own answer decides a sign-in rejection asked while it was in
 * flight, which stays only in place of a location refusal; an error is none. */
function settle(entry: Entry, value?: unknown): void {
  if (entry.located !== undefined) return;
  const located = isUnsupportedLocationStatus(
    (value as { status?: CredentialProfileStatus } | undefined)?.status,
  );
  if (!located) entry.refusal = undefined;
  entry.located = located && !entry.refusal;
}

/** #793: the newest refusal of a card and its successors, skipping a sign-in
 * rejection that a successor's own read still in flight may yet decide. */
function latest(entry: Entry): Observation<CredentialAccountProbeReceipt> | undefined {
  let refusal: Observation<CredentialAccountProbeReceipt> | undefined;
  for (let card: Entry | undefined = entry; card; card = card.next)
    if (card.refusal && card.located !== undefined) refusal = card.refusal;
  return refusal;
}

/** #793: the agy quota cycle's explicit vendor refusals reach login readiness
 * and, as `observeVendorRefusal` admits them, the card of the binding read. */
export function withDisplayedRefusals(readiness?: CurrentLoginReadiness): CurrentLoginReadiness {
  return () => ({
    observeVendorRefusal: (profile) => {
      const retire = readiness?.()?.observeVendorRefusal(profile);
      const show = accountObservations.observeVendorRefusal(profile);
      return (status) => {
        retire?.(status);
        show(status);
      };
    },
  });
}

/** One acquisition shared by profile hydration and account-catalog display. */
export async function displayAccountObservation(
  profile: CredentialProfile,
  adapter?: HarnessAdapter,
  fresh = false,
  signal?: AbortSignal,
  readiness?: ModelLoginReadiness,
): Promise<DisplayRead> {
  const observed = await accountObservations.read(
    "profile",
    profile,
    async (physicalSignal) => {
      let identity = profileAccountIdentity(profile);
      const finishProbe =
        adapter?.credentialProfileIdentity &&
        (adapter.probeCredentialAccount || adapter.probeCredentialProfile)
          ? readiness?.observeDisplayProbe(
              profile,
              adapter.recentAskReadinessMaxAgeMs !== undefined,
            )
          : undefined;
      let localTimeout = false;
      const status = await probeCredentialProfileStatus(
        profile,
        adapter?.probeCredentialAccount
          ? async (candidate) => {
              const receipt = await adapter.probeCredentialAccount!(candidate, physicalSignal);
              if (
                receipt.status.profile_id !== candidate.profile_id ||
                receipt.status.harness_id !== candidate.harness_id
              )
                throw new Error("Account probe returned a different profile");
              identity =
                receipt.identity === null ? null : AccountIdentitySchema.parse(receipt.identity);
              return receipt.status;
            }
          : adapter?.probeCredentialProfile
            ? (candidate) =>
                adapter.probeCredentialProfile!(
                  candidate,
                  physicalSignal,
                  adapter.recentAskReadinessMaxAgeMs !== undefined
                    ? {
                        onLocalTimeout: () => {
                          localTimeout = true;
                        },
                      }
                    : undefined,
                )
            : undefined,
      );
      physicalSignal.throwIfAborted();
      if (localTimeout) finishProbe?.(status, true);
      else finishProbe?.(status);
      return { status, identity };
    },
    fresh,
    adapter?.program,
    signal,
  );
  const later = () => {
    const refusal = observed.later();
    return refusal && displayed(refusal);
  };
  return { ...displayed(observed), later };
}

/** An observation as a display read shows it: past the TTL it keeps what the
 * probe observed and states when that was. */
function displayed(
  observed: Observation<CredentialAccountProbeReceipt>,
): CredentialAccountProbeReceipt {
  const age = Math.max(0, Date.now() - observed.at);
  if (age <= STATUS_PROJECTION_TTL_MS) return observed.value;
  const { detail = "" } = observed.value.status;
  const checked = `Last checked ${new Date(observed.at).toISOString()}`;
  return {
    ...observed.value,
    status: {
      ...observed.value.status,
      // Retain what the probe observed. Display age does not revoke that fact
      // or decide whether the binding may make its first catalog read. Actual
      // run admission performs its own probe outside this display cache. A
      // typed vendor refusal (#793) keeps its sentence first: no refresh cures it.
      detail: isUnsupportedLocationStatus(observed.value.status)
        ? `${detail} ${checked}.`.trim()
        : `${checked}; refresh to verify current readiness. ${detail}`.trim(),
    },
  };
}

/** Existing necessary probes feed the same display owner; observing a run
 * never starts an extra probe. Credential or harness changes reject late receipts. */
export function retainAccountProbeObservations(adapter: HarnessAdapter): HarnessAdapter {
  const profileProbe = adapter.probeCredentialProfile?.bind(adapter);
  const accountProbe = adapter.probeCredentialAccount?.bind(adapter);
  return {
    ...adapter,
    ...(adapter.program
      ? {
          discover: async () => {
            const program = await observeProgram(adapter.program);
            const manifest = await adapter.discover();
            assertSameProgram(program, await observeProgram(adapter.program));
            return { ...manifest, sourceProgram: program.program };
          },
        }
      : {}),
    ...(profileProbe
      ? {
          probeCredentialProfile: async (
            ...args: Parameters<NonNullable<HarnessAdapter["probeCredentialProfile"]>>
          ) => {
            const generation = accountObservations.generationFor(args[0].harness_id);
            const sequence = accountObservations.startObservation();
            const program = adapter.program ? await observeProgram(adapter.program) : undefined;
            const asked = accountObservations.asking(args[0], args[1]);
            const status = await profileProbe(...args);
            if (program) assertSameProgram(program, await observeProgram(adapter.program));
            accountObservations.observeProfile(
              args[0],
              { status, identity: profileAccountIdentity(args[0]) },
              generation,
              program,
              sequence,
              asked,
            );
            return status;
          },
        }
      : {}),
    ...(accountProbe
      ? {
          probeCredentialAccount: async (
            ...args: Parameters<NonNullable<HarnessAdapter["probeCredentialAccount"]>>
          ) => {
            const generation = accountObservations.generationFor(args[0].harness_id);
            const sequence = accountObservations.startObservation();
            const program = adapter.program ? await observeProgram(adapter.program) : undefined;
            const asked = accountObservations.asking(args[0], args[1]);
            const receipt = await accountProbe(...args);
            if (program) assertSameProgram(program, await observeProgram(adapter.program));
            accountObservations.observeProfile(
              args[0],
              receipt,
              generation,
              program,
              sequence,
              asked,
            );
            return receipt;
          },
        }
      : {}),
  };
}
