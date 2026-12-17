/** Private native handover facts exchanged between custody and its owning run. */
import type { SessionCapsule } from "@claudexor/schema";

export interface MoveLimit {
  resetsAt: string | null;
  retryDelayMs: number | null;
  constraintId: string | null;
  reopening?: "unknown" | null;
}

export interface MovedSubscription {
  id: string;
  /** Hash of the registry binding, never a credential value. */
  binding: string;
}

export interface SessionMoveBinding {
  attemptId: string;
  source: SessionCapsule;
  target: SessionCapsule;
  sourceLimit: MoveLimit | null;
  subscriptions?: [MovedSubscription, MovedSubscription];
}

export interface MovedThreadHandover {
  threadId: string;
  turnId: string;
  runId: string;
  source: SessionCapsule;
  target: SessionCapsule;
}

export interface SettledSessionMove {
  outcome: "accepted" | "reversed";
  capsule: SessionCapsule;
  limit: MoveLimit | null;
  note: string | null;
}
