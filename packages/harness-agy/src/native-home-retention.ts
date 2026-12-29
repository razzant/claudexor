import { existsSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToAdmission } from "node:timers/promises";
import {
  CONTINUITY_PROFILE_LOCATOR_ENV,
  type NativeHomeLifetime,
  type NativeHomeRetentionInput,
  type NativeHomeRetentionResult,
} from "@claudexor/core";
import type { AgyPrintCommandResult } from "./print-command.js";
import { canonicalAgyProfileHome } from "./profile.js";
import { extractAgySemver, isAgyVersionAtLeast } from "./vendor-cli-version.js";

/** The first release that deletes a conversation by its id, its own index entry included. */
const AGY_CLEAN_MIN_CLI_VERSION = "1.5.19";
/** One vendor call: a short command line, and little left undone when a pass is stopped. */
const IDS_PER_CALL = 50;
const CONVERSATION = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.db$/;
const COMPANION = /\.db-(?:wal|shm)$/;

export interface AgyConversationCleaner {
  version(): Promise<string | null>;
  clean(home: string, ids: readonly string[], signal?: AbortSignal): Promise<AgyPrintCommandResult>;
}

/** The last write and the bytes of a conversation: its database, the log beside it, and the
 * working folder the vendor keeps for it. What is absent counts for nothing. */
async function measure(store: string, id: string): Promise<{ bytes: number; lastWrite: number }> {
  const total = { bytes: 0, lastWrite: 0 };
  const add = async (path: string) => {
    const stat = await lstat(path).catch(() => null);
    if (!stat?.isFile()) return;
    total.bytes += stat.size;
    total.lastWrite = Math.max(total.lastWrite, stat.mtimeMs);
  };
  const database = join(store, "conversations", `${id}.db`);
  const folder = join(store, "brain", id);
  await add(database);
  await add(`${database}-wal`);
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  for (const entry of entries) await add(join(entry.parentPath, entry.name));
  return total;
}

/** Old conversations that nothing names go through the vendor's own command. The engine then takes
 * the working folder the command leaves behind, only for a conversation it saw disappear. */
async function prune(
  input: NativeHomeRetentionInput,
  vendor: AgyConversationCleaner,
): Promise<NativeHomeRetentionResult> {
  const result: NativeHomeRetentionResult = {
    deleted_files: [],
    errors: [],
    freed_bytes: 0,
    kept_referenced: 0,
    kept_recent: 0,
    kept_unknown: 0,
    truncated: false,
  };
  const hold = (reason: string) => {
    result.holdReason = reason;
    result.errors.push(reason);
    return result;
  };
  const cancelled = () => (result.truncated ||= input.signal?.aborted === true);
  const store = join(input.home, ".gemini", "antigravity-cli");
  const conversations = join(store, "conversations");
  const due: Array<{ id: string; bytes: number }> = [];
  for (const name of existsSync(conversations) ? await readdir(conversations) : []) {
    if (cancelled()) return result;
    const id = CONVERSATION.exec(name)?.[1];
    if (!id) {
      if (!COMPANION.test(name)) result.kept_unknown += 1;
      continue;
    }
    if (input.protectedSessionIds.has(id)) {
      result.kept_referenced += 1;
      continue;
    }
    const { bytes, lastWrite } = await measure(store, id);
    if (lastWrite >= input.olderThan) result.kept_recent += 1;
    else due.push({ id, bytes });
  }
  if (due.length === 0) return result;
  const installed = extractAgySemver(await vendor.version());
  if (isAgyVersionAtLeast(installed, AGY_CLEAN_MIN_CLI_VERSION) !== true)
    return hold(
      `${due.length} old Antigravity conversations kept in ${input.home}: CLI ${installed ?? "of unknown version"} cannot delete one by id, ${AGY_CLEAN_MIN_CLI_VERSION} can`,
    );
  while (due.length > 0) {
    await yieldToAdmission();
    if (cancelled()) return result;
    const room = input.maxDeletions - result.deleted_files.length;
    if (room <= 0) {
      result.truncated = true;
      result.budgetExhausted = true;
      return result;
    }
    // Nothing is awaited between this proof, the last look at the references and the call.
    if (!input.canPrune()) return hold(`native references or setup state changed: ${input.home}`);
    const batch = due.splice(0, Math.min(IDS_PER_CALL, room)).filter(({ id }) => {
      const late = input.protectedSessionIds.has(id);
      if (late) result.kept_referenced += 1;
      return !late;
    });
    const ids = batch.map(({ id }) => id);
    const ran =
      input.dryRun || ids.length === 0 ? null : await vendor.clean(input.home, ids, input.signal);
    for (const { id, bytes } of batch) {
      const database = join(conversations, `${id}.db`);
      if (!input.dryRun) {
        // The vendor passes over a conversation that some process has open: it stays whole.
        if (existsSync(database)) {
          result.kept_recent += 1;
          continue;
        }
        await rm(join(store, "brain", id), { recursive: true, force: true });
      }
      result.deleted_files.push(database);
      result.freed_bytes += bytes;
    }
    if (ran && (ran.kind === "failed" || ran.code !== 0))
      return hold(
        `Antigravity did not finish cleaning ${input.home}: ${ran.kind === "failed" ? ran.detail : `exit ${ran.code}`}`,
      );
  }
  return result;
}

export function agyNativeHomeLifetime(vendor: AgyConversationCleaner): NativeHomeLifetime {
  return {
    status: "managed",
    preserves:
      "Login, settings, vendor logs, and every conversation that a retained run or thread names, that was written inside the window or that a process has open.",
    // Without a profile the CLI runs in the person's own HOME, and those conversations are theirs.
    home: (env) => {
      const locator = env[CONTINUITY_PROFILE_LOCATOR_ENV];
      return typeof locator === "string" && locator.trim()
        ? canonicalAgyProfileHome(locator)
        : null;
    },
    prune: (input) => prune(input, vendor),
  };
}
