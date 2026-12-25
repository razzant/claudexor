import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  CLAUDEXOR_ARTIFACT_DIR,
  claudexorArtifactRunDirectory,
  WorkspaceError,
} from "@claudexor/core";
import type { WorkspaceEnvelope } from "@claudexor/schema";
import { samePlace } from "./git.js";

/** What the next attempt or run in an envelope has to know about its artifact child: which
 * files there nobody answered for yet. Where nothing is stated, as in the marker of an
 * earlier release, all of them are answered for. */
export interface ArtifactHandover {
  /** An attempt is at work, or was cut off: the files answered for when it started, by path
   * and state (null when nobody could look at the file or its folder then, or tell whose it
   * is). What differs from them is not saved, unless `copies` has it. */
  found?: Record<string, string | null>;
  /** Where that attempt puts its copies. They tell what it saved if it ended and could not
   * replace this record. */
  copies?: string;
  /** It ended: what it did not save, by path and state. Null: nobody could look at the file or
   * folder then, or tell whose it is, and the checks that came next may have changed it. */
  unsaved?: Record<string, string | null>;
}

interface ArtifactOwnershipMarker extends ArtifactHandover {
  version: 1;
  envelope_id: string;
  relative_path: string;
  root_created: boolean;
  /** The child stays when its envelope ends: it may hold the only copy of a file. */
  kept?: boolean;
}

/** Owns the lifecycle of one marker-bound browser-artifact child. */
export class ArtifactOwnership {
  constructor(private readonly markerPathFor: (env: WorkspaceEnvelope) => string) {}

  private marker(env: WorkspaceEnvelope): ArtifactOwnershipMarker | null {
    try {
      const parsed = JSON.parse(
        readFileSync(this.markerPathFor(env), "utf8"),
      ) as Partial<ArtifactOwnershipMarker>;
      const relative = claudexorArtifactRunDirectory(env.id);
      if (
        parsed.version !== 1 ||
        parsed.envelope_id !== env.id ||
        // Earlier releases wrote this path with `\` on Windows.
        parsed.relative_path?.replace("\\", "/") !== relative ||
        typeof parsed.root_created !== "boolean"
      ) {
        return null;
      }
      return { ...parsed, relative_path: relative } as ArtifactOwnershipMarker;
    } catch {
      return null;
    }
  }

  /** Lazily reserve the one run-owned artifact subtree. A pre-existing shared
   * root is ordinary user state; only this marker-bound child is excluded,
   * collected, and cleaned. */
  ensureDirectory(env: WorkspaceEnvelope): string {
    const relative = claudexorArtifactRunDirectory(env.id);
    const root = join(env.worktree_path, CLAUDEXOR_ARTIFACT_DIR);
    const path = join(env.worktree_path, relative);
    const marker = this.marker(env);
    if (marker) {
      this.ensureSafeRoot(root);
      if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new WorkspaceError("owned artifact path is no longer a private directory");
      }
      return path;
    }

    let rootCreated = false;
    try {
      mkdirSync(root, { mode: 0o700 });
      rootCreated = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    this.ensureSafeRoot(root);
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if (rootCreated) {
        try {
          rmdirSync(root);
        } catch {
          /* preserve a raced/non-empty root */
        }
      }
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new WorkspaceError("owned artifact path unexpectedly already exists");
      }
      throw error;
    }
    const ownership: ArtifactOwnershipMarker = {
      version: 1,
      envelope_id: env.id,
      relative_path: relative,
      root_created: rootCreated,
    };
    try {
      writeFileSync(this.markerPathFor(env), `${JSON.stringify(ownership)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      rmSync(path, { recursive: true, force: true });
      if (rootCreated) {
        try {
          rmdirSync(root);
        } catch {
          /* preserve a raced/non-empty root */
        }
      }
      throw error;
    }
    return path;
  }

  relativeDirectory(env: WorkspaceEnvelope): string | null {
    return this.marker(env)?.relative_path ?? null;
  }

  /** Add to the valid marker, or throw: a reader sees the old record or the new one. */
  private update(env: WorkspaceEnvelope, facts: Partial<ArtifactOwnershipMarker>): void {
    const marker = this.marker(env);
    if (!marker)
      throw new WorkspaceError("no valid ownership record for the artifact folder was found");
    const path = this.markerPathFor(env);
    const next = `${path}.${process.pid}.tmp`;
    writeFileSync(next, `${JSON.stringify({ ...marker, ...facts })}\n`, { mode: 0o600 });
    renameSync(next, path);
  }

  handover(env: WorkspaceEnvelope): ArtifactHandover {
    const marker = this.marker(env);
    return { found: marker?.found, copies: marker?.copies, unsaved: marker?.unsaved };
  }

  /** Best effort: when it fails, the previous record stays whole. */
  handOver(env: WorkspaceEnvelope, { found, copies, unsaved }: ArtifactHandover): void {
    try {
      this.update(env, { found, copies, unsaved });
    } catch {
      // The attempt goes on; only a run that continues here reads the record.
    }
  }

  /** The child outlives its envelope, also when a crash leaves the cleanup to another
   * process. Throws unless the marker says so. */
  keepDirectory(env: WorkspaceEnvelope): void {
    if (!this.marker(env)?.kept) this.update(env, { kept: true });
  }

  /** Every name a capture can meet the owned child under. Where the filesystem ignores
   * letter case, a shared root that was already there may be spelled another way on disk:
   * a listing gives that spelling, and a reported path may use either. */
  excludedDirectories(env: WorkspaceEnvelope, reported: readonly string[] = []): string[] {
    const relative = this.relativeDirectory(env);
    if (relative === null) return [];
    const tree = env.worktree_path;
    try {
      const others = [
        ...readdirSync(tree).map((name) => `${name}/${env.id}`),
        ...reported.map((path) => path.split("/", 2).join("/")),
      ].filter(
        (path) =>
          path.toLowerCase() === relative.toLowerCase() &&
          samePlace(join(tree, path), join(tree, relative)),
      );
      return [...new Set([relative, ...others])];
    } catch {
      return [relative]; // The capture itself reports a tree it cannot read.
    }
  }

  private ensureSafeRoot(root: string): void {
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new WorkspaceError("shared artifact root is not a real directory");
    }
  }

  removeDirectory(env: WorkspaceEnvelope): void {
    const marker = this.marker(env);
    if (!marker || marker.kept) return;
    const root = join(env.worktree_path, CLAUDEXOR_ARTIFACT_DIR);
    const path = join(env.worktree_path, marker.relative_path);
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      /* best-effort: never broaden cleanup beyond the marker-bound child */
    }
    if (!marker.root_created) return;
    try {
      const stat = lstatSync(root);
      if (stat.isDirectory() && !stat.isSymbolicLink() && readdirSync(root).length === 0) {
        rmdirSync(root);
      }
    } catch {
      /* preserve a missing, replaced, raced, or non-empty shared root */
    }
  }
}
