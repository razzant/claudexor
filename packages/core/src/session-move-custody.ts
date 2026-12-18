/** Private native handover facts exchanged between custody and its owning run. */
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { SessionCapsule } from "@claudexor/schema";

/** Run-local evidence survives reuse of the native session's current journal. */
export function moveReversalEvidencePath(runDir: string, attemptId?: string, tryId?: string) {
  const dir = join(runDir, "context", "reversed-native-tries");
  if (attemptId === undefined || tryId === undefined) return dir;
  return join(
    dir,
    createHash("sha256")
      .update(JSON.stringify([attemptId, tryId]))
      .digest("hex"),
  );
}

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
  runDir?: string;
  thread?: { threadId: string; turnId: string };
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

export const NATIVE_SESSION_SOURCE_CHANGED = "native_session_source_changed";

export type SettledSessionMove =
  | { kind: "absent" }
  | { kind: "unverified"; note: string; code?: typeof NATIVE_SESSION_SOURCE_CHANGED }
  | {
      kind: "verified";
      outcome: "accepted" | "reversed";
      capsule: SessionCapsule;
      limit: MoveLimit | null;
      note: string | null;
      /** The accepted destination launch whose own termination this handover verified. */
      writerLaunchId?: string;
      sourceProof?: SessionMoveSourceProof;
    };

export interface SessionMoveReversal {
  restored: boolean;
  targetUsable: boolean;
  /** A's named transcript still matches the original move proof. */
  sourceVerified?: boolean;
  /** The verified version at A's public name, held through another pool decision. */
  sourceProof?: SessionMoveSourceProof;
  note: string;
}

export interface SessionMoveSourceProof {
  file: string;
  dev: number;
  ino: number;
  size: number;
  hash: string;
}

export interface SessionMoveSource {
  file: string;
  sidecars: string[];
  nativeSessionId?: string;
  expectedSource?: SessionMoveSourceProof;
}
