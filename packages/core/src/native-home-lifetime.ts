import type { GcNativeHomeReport } from "@claudexor/schema";
import type { EnvMap } from "./adapter.js";

export interface NativeHomeRetentionInput {
  signal?: AbortSignal;
  home: string;
  /** Live protections only grow during a pass; rechecks add to this same Set. */
  protectedSessionIds: ReadonlySet<string>;
  olderThan: number;
  dryRun: boolean;
  maxDeletions: number;
  /** Fresh reference/setup proof. Call immediately before each unlink, with no intervening await. */
  canPrune: () => boolean;
}
export type NativeHomeRetentionResult = Pick<
  GcNativeHomeReport,
  | "deleted_files"
  | "errors"
  | "freed_bytes"
  | "kept_referenced"
  | "kept_recent"
  | "kept_unknown"
  | "truncated"
> & { holdReason?: string; budgetExhausted?: boolean };
/** Inventory yields to admission. Each retirement rechecks its proof and file
 * identity synchronously. Unknown formats are never guessed. */
export type NativeHomeLifetime =
  | { status: "not_pruned"; reason: string }
  | {
      status: "managed";
      preserves: string;
      /** Null where the route uses the person's own vendor home, which the engine never prunes. */
      home(env: EnvMap): string | null;
      prune(input: NativeHomeRetentionInput): Promise<NativeHomeRetentionResult>;
      /** Shrink what the vendor only derives from its conversations. A pass asks once every home is
       * pruned: this needs no proof of ownership and may take minutes. `more`: a later pass goes on. */
      tidy?(home: string, signal?: AbortSignal): Promise<{ freedBytes: number; more: boolean }>;
    };
