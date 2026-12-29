import { CONTINUITY_PROFILE_LOCATOR_ENV, type AdapterRegistry } from "@claudexor/core";
import { loadConfig } from "@claudexor/config";
import type { DiskRetentionReferences, ProjectThreadPort } from "@claudexor/daemon";
import {
  isTerminalLifecycle,
  type CredentialProfile,
  type GcHold,
  type GcNativeHomeReport,
} from "@claudexor/schema";
import { measureSection, measureWork, noProjectRepoRoot } from "@claudexor/util";
import { buildRegistry } from "./registry.js";
import { collectNativeRunSessions, retainedNativeSessions } from "@claudexor/control-api";

export interface NativeRetentionRequest {
  signal?: AbortSignal;
  /** Borrowed from the enclosing run pass; that caller owns observer cleanup. */
  references?: DiskRetentionReferences;
  dryRun: boolean;
  olderThan: number;
  ignoredRunIds: ReadonlySet<string>;
  ignoredThreadIds: ReadonlySet<string>;
}
export interface NativeRetentionResult {
  reports: GcNativeHomeReport[];
  errors: string[];
  freedBytes: number;
  truncated: boolean;
  budgetExhausted?: boolean;
  heldHomes?: number;
  holds?: GcHold[];
}
export function createNativeHomeRetention(deps: {
  threads: ProjectThreadPort;
  /** Rechecked synchronously before every unlink; inventory never fences admission. */
  isBusy: () => boolean;
  registry?: () => AdapterRegistry;
  profiles?: () => CredentialProfile[];
  maxDeletions?: number;
}): (request: NativeRetentionRequest) => Promise<NativeRetentionResult> {
  return async (request) => {
    const result: NativeRetentionResult = {
      reports: [],
      errors: [],
      freedBytes: 0,
      truncated: false,
      budgetExhausted: false,
    };
    const holds: GcHold[] = [];
    result.holds = holds;
    result.heldHomes = 0;
    const hold = (kind: GcHold["class"], example: string) => {
      holds.push({ class: kind, count: 1, example });
      if (kind === "native_home_veto") result.heldHomes! += 1;
    };
    let closeReferences = () => {};
    try {
      let references = new Map<string, Set<string>>();
      /** Named only by runs past the window. */
      const namedByPastRuns = new Map<string, Set<string>>();
      let blocked: string | null = null;
      let canPrune = () => false;
      try {
        const snapshot =
          request.references ??
          (await deps.threads.retentionReferences(request.ignoredThreadIds, request.signal));
        if (!request.references) closeReferences = () => snapshot.close?.();
        request.signal?.throwIfAborted();
        const seenRunDirs = new Set<string>();
        references = snapshot.nativeSessions;
        canPrune = () => {
          if (request.signal?.aborted || deps.isBusy()) return false;
          const current = (snapshot.recheck ?? snapshot.isCurrent)();
          if (snapshot.blocked) throw new Error(snapshot.blocked);
          if (snapshot.protectedProjectRoots.size)
            throw new Error(
              `native homes kept: ${(snapshot.errors ?? [...snapshot.protectedProjectRoots]).join("; ")}`,
            );
          if (!current) return false;
          const uncertainty = snapshot.nativeReferenceError?.();
          if (uncertainty) throw new Error(uncertainty);
          const watched = snapshot.nativeWatchRunDirs;
          if (watched?.size)
            measureWork("file.walk", () => {
              for (const run of watched)
                collectNativeRunSessions(
                  run,
                  references,
                  seenRunDirs,
                  request.ignoredRunIds,
                  request.signal,
                );
            });
          return true;
        };
        await snapshot.refresh?.();
        if (!canPrune()) throw new Error("native references or setup state changed; homes kept");
        // A finished run past the window is a record: who goes on from it starts from that record.
        // Its conversation stays for a chat that has the run and for a younger run that went on.
        const ended = new Map(
          snapshot.records.map((run) => [
            run.runId,
            isTerminalLifecycle(run.state) ? Date.parse(run.finishedAt ?? "") : Infinity,
          ]),
        );
        const open = snapshot.openRunIds;
        const past = (runId: string) =>
          open !== undefined && !open.has(runId) && (ended.get(runId) ?? 0) < request.olderThan;
        const read = (into: Map<string, Set<string>>, skip?: (runId: string) => boolean) =>
          retainedNativeSessions(
            into,
            request.ignoredRunIds,
            request.signal,
            snapshot.nativeRunDirs,
            seenRunDirs,
            snapshot.readRunFiles,
            skip,
          );
        await read(references, past);
        await read(namedByPastRuns);
        await snapshot.refresh?.();
        if (!canPrune()) throw new Error("native references or setup state changed; homes kept");
      } catch (error) {
        blocked = error instanceof Error ? error.message : String(error);
        result.errors.push(`native retention: ${blocked}`);
      }
      const registry = (deps.registry ?? (() => buildRegistry({ includeFakes: false })))();
      const profiles = (
        deps.profiles ?? (() => loadConfig(noProjectRepoRoot()).global.credential_profiles)
      )();
      let remaining = deps.maxDeletions ?? 500;
      for (const [harness, adapter] of registry) {
        if (request.signal?.aborted) break;
        const lifetime = adapter.nativeHomeLifetime;
        if (!lifetime) continue; // API-only/fake adapters own no native home.
        const seen = new Set<string>();
        const homes = [
          null,
          ...profiles.filter(
            (profile) =>
              profile.harness_id === harness && profile.credential_kind === "config_dir_login",
          ),
        ];
        for (const profile of homes) {
          if (request.signal?.aborted) break;
          const report: GcNativeHomeReport = {
            harness_id: harness,
            profile_id: profile?.profile_id ?? null,
            home: null,
            status: "not_pruned",
            reason: "",
            deleted_files: [],
            errors: [],
            freed_bytes: 0,
            kept_referenced: 0,
            kept_recent: 0,
            kept_unknown: 0,
            truncated: false,
          };
          result.reports.push(report);
          if (lifetime.status === "not_pruned") {
            report.reason = lifetime.reason;
            continue;
          }
          try {
            report.home = lifetime.home(
              profile?.isolation_locator
                ? { [CONTINUITY_PROFILE_LOCATOR_ENV]: profile.isolation_locator }
                : {},
            );
            if (report.home === null) {
              report.reason = "this route uses the person's own vendor home, not one of the engine";
              continue;
            }
            if (seen.has(report.home)) {
              report.reason = "same native home already considered this pass";
              continue;
            }
            seen.add(report.home);
            if (!blocked && !canPrune()) {
              blocked = "native retention references or setup state changed; remaining homes kept";
              result.errors.push(`native retention: ${blocked}`);
            }
            if (blocked) {
              report.reason = blocked;
              hold("native_home_veto", `${report.home}: ${blocked}`);
              continue;
            }
            // Preserve this Set identity: SQL and producer rechecks add to it
            // while the adapter walks its home.
            const ids = references.get(harness) ?? new Set<string>();
            references.set(harness, ids);
            // An adapter that cannot look its conversation up would resume one that is gone.
            if (!adapter.continuity)
              for (const id of namedByPastRuns.get(harness) ?? []) ids.add(id);
            let vetoed = false;
            const pruned = await lifetime.prune({
              signal: request.signal,
              home: report.home,
              protectedSessionIds: ids,
              olderThan: request.olderThan,
              dryRun: request.dryRun,
              maxDeletions: remaining,
              canPrune: () => {
                try {
                  const current = measureSection("retention.inventory", canPrune);
                  vetoed ||= !current;
                  return current;
                } catch (error) {
                  vetoed = true;
                  throw error;
                }
              },
            });
            const { holdReason, budgetExhausted, ...counts } = pruned;
            const reason =
              holdReason ??
              (vetoed ? `ownership or setup changed during pruning: ${report.home}` : undefined);
            Object.assign(report, counts, {
              status: "checked",
              reason: reason ?? lifetime.preserves,
            });
            if (reason) hold("native_home_veto", reason);
            remaining -= pruned.deleted_files.length;
            result.freedBytes += pruned.freed_bytes;
            result.errors.push(...pruned.errors);
            result.truncated ||= pruned.truncated;
            if (budgetExhausted || (pruned.truncated && !request.signal?.aborted && remaining <= 0))
              result.budgetExhausted = true;
          } catch (error) {
            report.reason = error instanceof Error ? error.message : String(error);
            hold("native_home_veto", `${harness}: ${report.reason}`);
            result.errors.push(
              `native home ${harness}/${profile?.profile_id ?? "default"}: ${report.reason}`,
            );
          }
        }
      }
      // Last, because it may take minutes and the proofs above would age meanwhile.
      for (const report of request.dryRun ? [] : result.reports) {
        const lifetime = registry.get(report.harness_id)?.nativeHomeLifetime;
        if (report.status !== "checked" || lifetime?.status !== "managed") continue;
        if (request.signal?.aborted) break;
        try {
          const tidied = await lifetime.tidy?.(report.home!, request.signal);
          if (!tidied) continue;
          report.freed_bytes += tidied.freedBytes;
          result.freedBytes += tidied.freedBytes;
          report.truncated ||= tidied.more;
          result.truncated ||= tidied.more;
        } catch (error) {
          report.errors.push(String(error));
          result.errors.push(`native home ${report.harness_id}: ${String(error)}`);
        }
      }
      if (request.signal?.aborted) {
        result.truncated = true;
        result.errors.push("native retention cancelled; remaining homes kept for next pass");
      }
      return result;
    } finally {
      closeReferences();
    }
  };
}
