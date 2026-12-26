/**
 * Whose rows of the daemon's run-scope index (`run-scope-index.ts`) are: this
 * daemon's own measured identity with the rows it opened, and whether the daemon
 * another row names still runs.
 */
import {
  compareProcessIdentity,
  type AsyncProcessIdentityReader,
  type KnownProcessIdentity,
  type ProcessIdentity,
} from "@claudexor/core";
import type { RunScopeEntry } from "./run-scope-index-rows.js";

type Measure = () => Promise<KnownProcessIdentity | null>;

const measured =
  (identity: AsyncProcessIdentityReader): Measure =>
  async () => {
    const self = await identity.read(process.pid);
    return self.status === "known" ? self : null;
  };

export class RunScopeOwner {
  private reading: Promise<KnownProcessIdentity | null> | null = null;
  /** The rows this life opened: this process owns them, measured or not. */
  private readonly opened = new WeakSet<RunScopeEntry>();
  private readonly measure: Measure;

  constructor(
    private readonly identity: AsyncProcessIdentityReader,
    private readonly entries: () => readonly RunScopeEntry[],
    measure?: Measure,
  ) {
    this.measure = measure ?? measured(identity);
  }

  own(entry: RunScopeEntry): RunScopeEntry {
    this.opened.add(entry);
    return entry;
  }

  /**
   * This daemon's own identity. A read that failed is no fact about it (on a loaded
   * Mac the helper outlasts its budget), so the next caller asks again; once it is
   * known, the rows opened without it get their owner and with it later attempts.
   */
  async self(): Promise<KnownProcessIdentity | null> {
    const reading = (this.reading ??= this.measure());
    const self = await reading;
    if (self) {
      for (const entry of this.entries()) if (this.opened.has(entry)) entry.owner ??= self;
    } else if (this.reading === reading) this.reading = null;
    return self;
  }

  /** Whether a recorded owner still runs, asked for many rows at once: those of one
   * daemon share one read. An owner nobody recorded is no proof of life. */
  liveness(): (owner: KnownProcessIdentity | null) => Promise<boolean> {
    const reads = new Map<number, Promise<ProcessIdentity>>();
    return async (owner) => {
      if (!owner) return false;
      const read = reads.get(owner.pid) ?? this.identity.read(owner.pid);
      reads.set(owner.pid, read);
      return compareProcessIdentity(owner, await read) === "same";
    };
  }
}
