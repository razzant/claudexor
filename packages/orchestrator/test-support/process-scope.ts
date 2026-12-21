import { rmSync } from "node:fs";
import { vi } from "vitest";
import { afterEachClosed } from "../../cli/src/test-support/after-each-closed.js";
import { endIdentified, type Identity } from "../../core/src/test-support/process-fixtures.js";
import { join } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import { RunProcessScopeOutcome } from "@claudexor/schema";

/** Read the settled record independently of the active custodian. */
export function scopeFacts(repo: string, runDir: string) {
  return RunProcessScopeOutcome.parse(
    new ArtifactStore(repo).readYaml(join(runDir, "final", "process_scope.yaml")),
  );
}

/** Release only this test's directories after closing its own children (#376). */
export function cleanupAfterChildren(roots: string[], own: Identity[], release?: () => void) {
  afterEachClosed(async () => {
    const dirs = roots.splice(0);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    release?.();
    await endIdentified(own.splice(0));
    return () => {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    };
  });
}
