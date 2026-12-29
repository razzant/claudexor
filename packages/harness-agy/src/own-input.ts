import { realpathSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { fields, reported } from "./attachments.js";
import type { AgyInputParts } from "./input-file.js";
import {
  AGY_RESULT_DENIAL_SOURCE,
  deniedActionNames,
  isFileReadAction,
  nonSuccessEvidence,
} from "./parse.js";
import type { AgyPermissionRules } from "./read-grant.js";
import { AGY_FOLDER_RULE_BESIDE_SANDBOX_MIN_CLI_VERSION } from "./vendor-cli-version.js";

/** A wildcard broadens the rule. Malformed parentheses could cost the session its denials. */
function fitsRule(path: string): boolean {
  let open = 0;
  for (const char of path) {
    if (char === "*") return false;
    if (char === "(") open += 1;
    if (char === ")" && --open < 0) return false;
  }
  return open === 0;
}

/** Only the engine's context directory, as given and as resolved. The vendor
 * documents Windows path comparison but no drive-specific session rule. */
export function agyOwnInputRules(
  dir: string | null,
  resolve: (path: string) => string = realpathSync.native,
): string[] {
  if (!dir || process.platform === "win32") return [];
  let resolved: string;
  try {
    resolved = resolve(dir);
  } catch {
    return []; // Nothing was saved there for this run to read.
  }
  return [...new Set([dir, resolved])].filter(fitsRule).map((path) => `read_file(${path})`);
}

/** The lists with these allow rules added; every rule they hold stays as it is. */
export function withAllowRules(
  lists: AgyPermissionRules,
  rules: readonly string[],
): AgyPermissionRules {
  return { ...lists, allow: [...new Set([...lists.allow, ...rules])] };
}

type Denial = NonNullable<HarnessEvent["permission_denial"]>;
type Options = {
  profileId?: string;
  access: HarnessRunSpec["access"];
  oldCli?: boolean;
  ruleWritten?: boolean;
  settingsFailed?: boolean;
};

type Part = { path: string; instructionDigest?: string; asked?: boolean; read?: boolean };
export class AgyInputReads {
  readonly byPath = new Map<string, Part>();
  conversation?: string;
  denial?: Denial;
  folderFailed = false;
  constructor(readonly profile?: string) {}

  get tasks() {
    return [...this.byPath.values()].filter((file) => basename(file.path).startsWith("task-"));
  }

  /** A retry sends the instructions again. Inline replaces their files outright.
   * For identical numbered parts either copy can satisfy the same read. */
  offer(parts: AgyInputParts | null): Part[] {
    const repeated = new Map<string, Part>();
    for (const [key, file] of this.byPath) {
      const name = basename(file.path);
      if (!name.startsWith("instructions-")) continue;
      if (file.instructionDigest && file.instructionDigest === parts?.instructionDigests?.get(name))
        repeated.set(name, file);
      else this.byPath.delete(key);
    }
    if (parts) {
      for (const name of parts.names) {
        const path = join(parts.directory, name);
        const key = suffix(path);
        const file = repeated.get(name) ??
          this.byPath.get(key) ?? {
            path,
            instructionDigest: parts.instructionDigests?.get(name),
          };
        file.path = path;
        this.byPath.set(key, file);
      }
    }
    return [...new Set(this.byPath.values())];
  }
}

// Session ids change on every try. The controller supplies a fresh object
// per attempt, even when another round reuses the same files and conversation.
const attempts = new WeakMap<object, AgyInputReads>();
export function readsForTry(spec: HarnessRunSpec): AgyInputReads {
  const token = spec.extra.agyInputAttempt;
  const profile = spec.credential_profile?.profile_id;
  if (!token || typeof token !== "object") return new AgyInputReads(profile);
  const prior = attempts.get(token);
  if (
    prior &&
    prior.profile === profile &&
    spec.resume_session_id &&
    prior.conversation === spec.resume_session_id.trim()
  )
    return prior;
  const fresh = new AgyInputReads(profile);
  attempts.set(token, fresh);
  return fresh;
}

export type AgyOwnInputWatch = {
  turn: () => (obj: unknown) => void;
  confirmConversation: (id: string) => void;
  settle: (
    stream: AsyncIterable<HarnessEvent>,
    confirmed: () => boolean,
  ) => AsyncGenerator<HarnessEvent>;
  missingPaths: () => string[];
};

/** A file URL, symlink or device prefix does not change the part's identity. */
function suffix(path: string): string {
  return posix.normalize(path.replaceAll("\\", "/")).split("/").slice(-2).join("/");
}

export function watchAgyOwnInput(
  parts: AgyInputParts | null,
  options: Options,
  reads = new AgyInputReads(),
): AgyOwnInputWatch | undefined {
  const files = reads.offer(parts);
  if (!files.length) return;
  const missingPaths = () => files.filter((file) => !file.read).map((file) => file.path);
  const folders = new Set([...reads.byPath.keys()].map((key) => posix.dirname(key)));
  let askedHere = false;
  let result: Record<string, unknown> | undefined;

  function turn() {
    const active = new Map<number, string>();
    result = undefined;
    return (obj: unknown) => {
      const frame = fields(obj);
      if (frame.event === "result") {
        result = fields(frame.result);
        const actions = deniedActionNames(result.denied_actions);
        if (result.status === "SUCCESS" && actions.some(isFileReadAction))
          reads.denial = { permission: actions.join(","), source: AGY_RESULT_DENIAL_SOURCE };
      }
      const step = fields(frame.step_update);
      if (frame.event !== "step_update" || step.step_type !== "tool") return;
      if (step.state !== "ACTIVE" && step.state !== "ERROR" && step.state !== "DONE") return;
      const info = fields(step.tool_info);
      const index = step.step_index;
      const indexed = typeof index === "number" && Number.isInteger(index);
      const previous = indexed ? active.get(index) : undefined;
      if (indexed && step.state !== "ACTIVE") active.delete(index);
      const name = info.name || step.tool_name || (previous && "read_file");
      const reading = name === "read_file" || name === "view_file";
      if (!reading && name !== "list_dir" && name !== "grep_search" && name !== "find_by_name")
        return;
      const p = fields(info.parameters);
      const target = [p.TargetFile, p.AbsolutePath, p.Path, p.DirectoryPath, p.SearchPath].find(
        (v) => typeof v === "string" && v,
      );
      const key = typeof target === "string" ? suffix(target) : previous;
      if (!key) return;
      const shown =
        step.state === "DONE" &&
        !reported(info.error) &&
        typeof info.output === "string" &&
        !!info.output.trim();
      const folder = folders.has(posix.basename(key));
      const part = reads.byPath.get(key);
      if (!folder && (!reading || (!part && !key.startsWith("agy-input-")))) return;
      if (indexed && step.state === "ACTIVE") active.set(index, key);
      if (folder) {
        reads.folderFailed ||= step.state !== "ACTIVE" && !shown;
      } else if (part) {
        askedHere = part.asked = true;
        part.read ||= shown;
      } else if (step.state !== "ACTIVE" && !shown) {
        // A mistyped digest counts only against the answer. It cannot prove
        // that a refusal cut off access to the real directory.
        const file = files.find((f) => !f.read && basename(f.path) === posix.basename(key));
        if (file) file.asked = true;
      }
    };
  }

  // Native completion holds the answer until stderr has also been seen. Judge
  // a cut only on its own refusal, an answer on everything the call observed.
  async function* settle(stream: AsyncIterable<HarnessEvent>, confirmed: () => boolean) {
    let note: HarnessEvent | undefined;
    for await (const event of stream) {
      const refusal = confirmed() ? event.permission_denial : undefined;
      const refusedRead = refusal?.permission.split(",").some(isFileReadAction);
      if (refusedRead) reads.denial = refusal;
      // A vendor failure already ended this turn, so its refusal passes unjudged.
      const cut = result && result.status !== "SUCCESS" ? undefined : refusal;
      const answer = event.final || event.payload?.code === "agy_empty_success";
      if (answer || cut) {
        const absent = files.filter((file) => !file.read);
        const none = absent.length === files.length;
        const reject = cut
          ? refusedRead && askedHere && none
          : absent.some((file) => file.asked) || (reads.folderFailed && none) || reads.denial;
        if (absent.length && reject) {
          // A refused-actions note claims the model answered. Drop it with that final only.
          if (note && !event.final) yield note;
          note = undefined;
          if (event.final && result) yield* nonSuccessEvidence(result, event.session_id, event.ts);
          const names = absent.map((file) => basename(file.path));
          yield ownInputError(event, names);
          continue;
        }
      }
      if (note) yield note;
      note = event.payload?.code === "agy_permission_refused_actions" ? event : undefined;
      if (!note) yield event;
    }
    if (note) yield note;
  }
  function ownInputError(event: HarnessEvent, missing: string[]): HarnessEvent {
    const { denial } = reads;
    const total = files.length;
    const directory = dirname(files[0]!.path);
    const profile = options.profileId ? ` (profile ${options.profileId})` : "";
    const report = `agy reported ${denial ? "a" : "no"} file read refusal.`;
    const help = remedy(options, directory);
    const advice = denial
      ? `Shorten the input to under 128 KiB, use another account or ask the administrator to allow reads only in each run's own context directory (${dirname(directory)}).`
      : "Check the missing reads or shorten the input to under 128 KiB.";
    return {
      type: "error",
      session_id: event.session_id,
      ts: event.ts,
      error: [
        `agy${profile} confirmed reading ${total - missing.length} of ${total} files that hold this run's task. No answer accepted. Unread files include ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? "…" : ""}.`,
        report,
        "Before restarting, check which commands ran and what changed.",
        help,
        advice,
      ]
        .filter(Boolean)
        .join(" "),
      ...(denial ? { permission_denial: denial } : {}),
      payload: {
        code: "agy_own_input_unread",
        own_input_unread: true,
        denied_actions: denial?.permission.split(",") ?? [],
        unread_files: missing,
        input_files: total,
      },
    };
  }

  return {
    turn,
    settle,
    missingPaths,
    confirmConversation: (id) => {
      reads.conversation = id;
    },
  };
}

function remedy(options: Options, directory: string): string {
  if (options.access !== "readonly" && options.access !== "workspace_write") return "";
  if (process.platform === "win32") return "Claudexor omits the exact folder rule on Windows.";
  if (options.oldCli)
    return `For the workspace_write folder rule, update agy to ${AGY_FOLDER_RULE_BESIDE_SANDBOX_MIN_CLI_VERSION} or newer.`;
  if (options.settingsFailed)
    return "The session settings could not be written. Check the temporary directory.";
  if (!options.ruleWritten && !fitsRule(directory))
    return `The run path contains ${directory.includes("*") ? "a wildcard (*)" : "an unmatched parenthesis"}. Choose a directory without it for the exact read rule.`;
  return options.ruleWritten
    ? "The session included an exact read rule for this run's context directory."
    : "";
}
