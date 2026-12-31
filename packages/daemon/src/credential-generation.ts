import {
  credentialMutationWindowOpen,
  type CredentialExecutionBinding,
  type CredentialExecutionSubject,
} from "@claudexor/core";

/** The registered rows a credential change voided (null = every row). */
export type CredentialInvalidation = { harnessId: string; profileId: string } | null;

/** Which credential bindings a login/replacement could have changed
 * (null = every harness and profile; `profileId: null | undefined` = every
 * profile of `harnessId`). */
export type CredentialBindingScope = { harnessId: string; profileId?: string | null } | null;

/** Extracted from the pre-progress ledger: one managed lifecycle for all observations. */
export class CredentialGeneration {
  private changes = 0;
  private everyAccountChangedAt = 0;
  private everyBindingChangedAt = 0;
  private defaultChangedAt = 0;
  private accountChangedAt = new Map<string, number>();
  private harnessBindingChangedAt = new Map<string, number>();
  private bindingChangedAt = new Map<string, number>();
  private dispatchOrder = 0;
  private retired = false;
  private readonly listeners = new Set<(scope: CredentialInvalidation) => void>();

  /** Raw reads stop immediately when their credential epoch ends. Only rows
   * whose generation moved are told; the default subject has no row reader. */
  onChange(listener: (scope: CredentialInvalidation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(scope: CredentialInvalidation): void {
    for (const listener of this.listeners) listener(scope);
  }

  constructor(
    private readonly mutating: (
      harnessId: string,
      profileId?: string | null,
    ) => boolean = credentialMutationWindowOpen,
    /** Durable facts about registered rows that the same change voids. Called
     * after the generation moved, so a failing hook can never leave a stale
     * binding current. */
    private readonly onInvalidated: (scope: CredentialInvalidation) => void = () => {},
  ) {}

  generation(harnessId: string, profileId: string | null): number {
    if (this.retired || this.mutating(harnessId)) return Number.NaN;
    return Math.max(
      this.everyAccountChangedAt,
      profileId === null ? this.defaultChangedAt : 0,
      this.accountChangedAt.get(key(harnessId, profileId)) ?? 0,
    );
  }

  /** Credential-binding epoch for this subject: moves on login/invalidation
   * affecting this harness/profile (`noteCredentialChange(scope)`,
   * `clearSubject(..., false)`, `clearDefaultSubjects`, open mutation window
   * for this store, or store retirement), but stays stable across
   * binding-preserving metadata edits (`clearSubject(..., true)`, e.g. Enabled
   * toggle) and logins for unrelated harnesses or isolated sibling profiles. */
  bindingGeneration(harnessId: string, profileId: string | null): number {
    if (this.retired || this.mutating(harnessId, profileId)) return Number.NaN;
    return Math.max(
      this.everyBindingChangedAt,
      this.harnessBindingChangedAt.get(harnessId) ?? 0,
      profileId === null ? this.defaultChangedAt : 0,
      this.bindingChangedAt.get(key(harnessId, profileId)) ?? 0,
    );
  }

  /** A poll discovers its subjects asynchronously. Every changed binding
   * has a strictly newer epoch than the clock captured before that I/O.
   * NaN (a login in progress or a retired store) never passes. */
  bindingFence(harnessId: string) {
    const before = this.changes;
    return (profileId: string) => this.bindingGeneration(harnessId, profileId) <= before;
  }

  bind(
    subject: CredentialExecutionSubject,
    startedAt = new Date().toISOString(),
  ): CredentialExecutionBinding {
    return {
      subject,
      generation: this.generation(subject.harnessId, subject.profileId),
      order: ++this.dispatchOrder,
      startedAt,
    };
  }

  current(binding: CredentialExecutionBinding): boolean {
    return (
      this.generation(binding.subject.harnessId, binding.subject.profileId) === binding.generation
    );
  }

  /** The owning store closed: no binding is current any more, so a late
   * outcome of a run from the closed graph neither records nor clears. */
  retire(): void {
    this.retired = true;
    this.changed(null);
    this.listeners.clear();
  }

  noteCredentialChange(bindingScope: CredentialBindingScope = null): void {
    const next = ++this.changes;
    this.accountChangedAt.clear();
    this.everyAccountChangedAt = next;
    if (bindingScope === null) {
      this.bindingChangedAt.clear();
      this.harnessBindingChangedAt.clear();
      this.everyBindingChangedAt = next;
    } else if (bindingScope.profileId == null) {
      this.harnessBindingChangedAt.set(bindingScope.harnessId, next);
    } else {
      this.bindingChangedAt.set(key(bindingScope.harnessId, bindingScope.profileId), next);
    }
    this.changed(null);
    this.invalidated(null);
  }

  /** A change that keeps the row's binding (its Enabled toggle) still moves the
   * generation, so no try bound before it records or clears anything after it,
   * but leaves that binding's durable facts and `bindingGeneration` intact. */
  clearSubject(harnessId: string, profileId: string | null, keepsBinding = false): void {
    const next = ++this.changes;
    this.accountChangedAt.set(key(harnessId, profileId), next);
    if (!keepsBinding) this.bindingChangedAt.set(key(harnessId, profileId), next);
    // Readers and durable facts exist only for registered rows, never the default subject.
    if (profileId !== null) this.changed({ harnessId, profileId });
    if (profileId !== null && !keepsBinding) this.invalidated({ harnessId, profileId });
  }

  clearDefaultSubjects(): void {
    this.defaultChangedAt = ++this.changes;
  }

  private invalidated(scope: CredentialInvalidation): void {
    // A retired generation's store is closed; its facts died with the graph.
    if (!this.retired) this.onInvalidated(scope);
  }
}

function key(harnessId: string, profileId: string | null): string {
  return `${harnessId}\0${profileId ?? "\u0001"}`;
}
