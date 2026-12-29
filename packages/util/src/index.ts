export * from "./process-timing.js";
export { CLAUDEXOR_VERSION } from "./version.js";
export type { VendorCliVersionStamp } from "./vendor-version.js";
export * from "./secret-names.js";
export * from "./sensitive-resource.js";
export * from "./delegation-env.js";
export * from "./runtime-manifest.js";
export * from "./retry-delay.js";
export * from "./problem-safety.js";
export * from "./patch-objects.js";
export * from "./stream-echo.js";
export * from "./text-preview.js";
export * from "./libuv-pool.js";
export * from "./ordered-append.js";
export * from "./worker-entry.js";
import { sensitiveResourcePolicy } from "./sensitive-resource.js";
import { type FsyncSite, measureSync, measureWork } from "./process-timing.js";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CLAUDEXOR_VERSION } from "./version.js";

/** Generate a short unique id, optionally prefixed (e.g. "run-3f2a...."). */
export const SHORT_ID_LENGTH = 12;
export function newId(prefix = ""): string {
  const id = randomUUID().replace(/-/g, "").slice(0, SHORT_ID_LENGTH);
  return prefix ? `${prefix}-${id}` : id;
}

/** Current time as an ISO-8601 string. */
export function nowIso(): string {
  return new Date().toISOString();
}

/** sha256 of a string, returned as "sha256:<hex>". */
export function sha256(data: string): string {
  return "sha256:" + createHash("sha256").update(data).digest("hex");
}

/** Deterministic hash of a JSON-serializable value (stable key ordering). */
export function hashJson(value: unknown): string {
  return sha256(stableStringify(value));
}

/** JSON.stringify with sorted object keys for stable hashing. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function ensureDir(path: string): void {
  // DECIDED TRADEOFF: `mode` applies only at creation (POSIX). These helpers
  // also write into USER-CHOSEN locations (benchmark outputs, project dirs),
  // so re-chmodding a PRE-EXISTING directory here would silently lock down
  // directories Claudexor does not own. Claudexor-owned SENSITIVE stores
  // (secrets, daemon token) assert their own permissions at their writers.
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

/**
 * Establish a private daemon-owned directory without following any symlink in
 * the supplied spelling. The direct parent must already exist canonically;
 * callers create nested owned roots one level at a time. No chmod occurs until
 * pathname identity has been proven.
 */
export function ensureCanonicalPrivateDirectory(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const absolute = resolve(path);
  if (!existsSync(absolute)) {
    const parent = dirname(absolute);
    const parentStat = lstatSync(parent);
    if (
      parentStat.isSymbolicLink() ||
      !parentStat.isDirectory() ||
      realpathSync.native(parent) !== parent
    ) {
      throw new Error(`owned directory parent is not canonical: ${parent}`);
    }
    mkdirSync(absolute, { recursive: false, mode: 0o700 });
    fsyncDirectory(parent, platform);
  }
  const preliminary = lstatSync(absolute);
  if (preliminary.isSymbolicLink() || !preliminary.isDirectory()) {
    throw new Error(`owned directory path is not canonical: ${absolute}`);
  }
  let fd: number;
  try {
    fd = openSync(absolute, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch {
    throw new Error(`owned directory path is not canonical: ${absolute}`);
  }
  try {
    const opened = fstatSync(fd);
    const named = lstatSync(absolute);
    if (
      !opened.isDirectory() ||
      named.isSymbolicLink() ||
      !named.isDirectory() ||
      opened.dev !== named.dev ||
      opened.ino !== named.ino ||
      realpathSync.native(absolute) !== absolute ||
      (typeof process.getuid === "function" && opened.uid !== process.getuid())
    ) {
      throw new Error(`owned directory path is not canonical: ${absolute}`);
    }
    // Mutate permissions only through the descriptor whose inode and pathname
    // identity were proven above; never follow a replacement path with chmod.
    fchmodPrivateDirectoryHandle(fd, platform);
    fsyncDirectoryHandle(fd, platform);
  } finally {
    closeSync(fd);
  }
  return absolute;
}

/** Count just the synchronous flush, including failed attempts. */
export function syncFileDescriptor(fd: number, site: FsyncSite): void {
  measureWork({ operation: "file.fsync", site }, () => fsyncSync(fd));
}

/**
 * Flush the directory entry so a create/rename/unlink inside it survives a
 * crash. Every atomic-replace writer in the monorepo lands here: the win32
 * tolerance below is the whole reason this is one function and not seven.
 */
export function fsyncDirectory(path: string, platform: NodeJS.Platform = process.platform): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncDirectoryHandle(fd, platform);
  } finally {
    closeSync(fd);
  }
}

/** The same directory durability policy for maintenance I/O that must yield. */
export async function fsyncDirectoryAsync(
  path: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    try {
      await handle.sync();
    } catch (error) {
      if (platform !== "win32") throw error;
    }
  } finally {
    await handle.close();
  }
}

/**
 * Directory-handle flush is a POSIX durability mechanism; win32 refuses
 * FlushFileBuffers on a read handle, which would otherwise turn every owned-
 * root establishment and every atomic replace into a hard failure there. File
 * contents keep their own descriptor-level fsync everywhere. `platform` is
 * injectable so the tolerance is provable without a Windows host.
 */
function fsyncDirectoryHandle(fd: number, platform: NodeJS.Platform = process.platform): void {
  try {
    syncFileDescriptor(fd, "directory");
  } catch (error) {
    if (platform !== "win32") throw error;
  }
}

/**
 * Tightening a directory to 0o700 is a POSIX permission mechanism; win32 has
 * no POSIX mode bits on directories (access there is governed by ACLs, and
 * the READONLY attribute that fchmod maps onto is not honored on
 * directories), so the kernel refuses the descriptor-level chmod with EPERM —
 * which would otherwise turn every owned-root establishment into a hard
 * daemon-boot failure there. The inode and pathname identity proofs in the
 * caller stay in force on every platform; only the mode mutation is
 * platform-scoped. `platform` is injectable so the tolerance is provable
 * without a Windows host.
 */
function fchmodPrivateDirectoryHandle(
  fd: number,
  platform: NodeJS.Platform = process.platform,
): void {
  try {
    fchmodSync(fd, 0o700);
  } catch (error) {
    if (platform !== "win32") throw error;
  }
}

/**
 * Write a whole text file synchronously; a caller that is already async uses
 * `writeTextAsync`. As in `appendLine`, the parent directory is created only
 * when the write proves it missing, so a steady-state write makes no mkdir.
 * Labeled in `worstSync`: it is main-thread work that deliberately stays (#688).
 */
export function writeText(path: string, text: string): void {
  measureSync("file.write_text", () => {
    const options = { encoding: "utf8", mode: 0o600 } as const;
    try {
      writeFileSync(path, text, options);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      ensureDir(dirname(path));
      writeFileSync(path, text, options);
    }
  });
}

export function writeJson(path: string, value: unknown): void {
  writeText(path, JSON.stringify(value, null, 2) + "\n");
}

/**
 * Append one line (newline added when missing), synchronously and in call
 * order. `encoding: "utf8"` selects Node's single-call UTF-8 write; options
 * without it take the open/Buffer/write/close path. The parent directory is
 * created only when the append proves it missing, so steady-state appends
 * make one write and no mkdir.
 */
export function appendLine(path: string, line: string): void {
  const text = line.endsWith("\n") ? line : line + "\n";
  const options = { flag: "a", mode: 0o600, encoding: "utf8" } as const;
  try {
    writeFileSync(path, text, options);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    ensureDir(dirname(path));
    writeFileSync(path, text, options);
  }
}

/** Read a text file; null on ANY error. BY DESIGN missing and unreadable/
 * corrupt are indistinguishable — callers that must tell them apart (e.g.
 * daemon load salvage) check existence first. */
export function readTextSafe(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Read+parse JSON; null on ANY error (same by-design contract as readTextSafe). */
export function readJsonSafe<T = unknown>(path: string): T | null {
  const text = readTextSafe(path);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function pathExists(path: string): boolean {
  return existsSync(path);
}

export function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function usableAbsoluteDir(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value || value === "/" || value === "." || value === "~" || !isAbsolute(value)) return null;
  return value.replace(/\/+$/, "");
}

/**
 * Best-effort per-user home for GUI-launched daemons. macOS launch contexts can
 * have a sparse environment; never let a missing/invalid home collapse storage
 * to `/.claudexor`.
 */
export function userHomeDir(): string {
  const home =
    usableAbsoluteDir(process.env.HOME) ??
    usableAbsoluteDir(process.env.USERPROFILE) ??
    usableAbsoluteDir(homedir());
  if (!home) {
    throw new Error(
      "Unable to resolve a safe user home directory; set HOME or CLAUDEXOR_CONFIG_DIR",
    );
  }
  return home;
}

export function userConfigDir(): string {
  const override = process.env.CLAUDEXOR_CONFIG_DIR?.trim();
  if (override) {
    const safe = usableAbsoluteDir(override);
    if (!safe) throw new Error("CLAUDEXOR_CONFIG_DIR must be a safe absolute path");
    return safe;
  }
  return defaultUserConfigDir();
}

/**
 * This build's generation-versioned default root, INDEPENDENT of the
 * CLAUDEXOR_CONFIG_DIR override. v3 is an intentionally empty, non-migrating
 * namespace: the untouched v2 generation is the archive, while v1-era data
 * remains unversioned directly under `~/.claudexor` (owner decision, v3.0.0
 * plan). Keeping the version boundary in the default root
 * prevents the daemon from even probing older config, trust, secret, token,
 * or journal bytes whose contracts this generation deleted. An explicit
 * CLAUDEXOR_CONFIG_DIR remains the hermetic test/operator override and is
 * treated as the complete root. Comparing the ACTIVE root against this
 * default is how root-scoped behaviors (the global retired-key sweep) tell
 * "this generation's own root" from a foreign/overridden one — comparing
 * against userConfigDir() would be tautological.
 */
export function defaultUserConfigDir(): string {
  return join(userHomeDir(), ".claudexor", "v3");
}

/**
 * The ONE Claudexor-owned state root (round-22 DRY): under an explicit
 * CLAUDEXOR_CONFIG_DIR override, that override IS the complete relocatable
 * root; without it the owned tree is ~/.claudexor. Credential-profile
 * locators and isolation-locator authority both derive from here —
 * never re-derive this ternary inline.
 */
export function claudexorOwnedRoot(): string {
  return process.env.CLAUDEXOR_CONFIG_DIR?.trim()
    ? userConfigDir()
    : join(userHomeDir(), ".claudexor");
}

/**
 * Root of the Claudexor-owned NATIVE vendor state (`<config>/native/<vendor>/…`).
 *
 * Each adapter owns the layout below its own vendor directory, but the root is
 * shared: it is where a subscription lane's credential actually lives, which
 * makes it the one part of the runtime tree each selected native profile must
 * be able to open. Spelled once so adapters cannot drift apart.
 */
export function nativeHarnessStateRoot(): string {
  return join(userConfigDir(), "native");
}

/**
 * Stable external runtime namespace for a project.
 *
 * A repository's `.claudexor/` directory is user-owned, versionable project
 * configuration. Runtime state (runs, worktrees, scoped homes, review packets)
 * therefore must never be placed below the repository or require Claudexor to
 * edit either of the user's `.gitignore` files. Existing roots are resolved
 * through symlinks before hashing so two spellings of the same project share a
 * single namespace; a not-yet-existing root still gets a deterministic absolute
 * identity and is re-keyed only after it exists and is registered.
 */
export function canonicalProjectRoot(repoRoot: string): string {
  const absolute = resolve(repoRoot);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

export function projectRuntimeDir(repoRoot: string): string {
  const digest = sha256(canonicalProjectRoot(repoRoot)).slice("sha256:".length);
  return join(userConfigDir(), "projects", digest);
}

/**
 * `projectRuntimeDir(repoRoot)/<segments>` for a lifecycle owner that deletes
 * entries inside it. The config root is canonicalized once (it may itself be a
 * link, or sit under one such as macOS `/var`); below it no component may be a
 * link. One is refused rather than followed: removal resolves each of these
 * components, and a link leading out of the runtime tree would aim it at user
 * files. The entry the caller then names inside is its own to remove, and `rm`
 * unlinks a link there without following it. Nothing exists below an absent
 * component or a file, so the walk stops there.
 */
export function ownedProjectRuntimeDir(repoRoot: string, ...segments: string[]): string {
  return ownedRuntimeNamespaceDir(projectRuntimeDir(repoRoot), ...segments);
}

/** The same lifecycle boundary for an inventoried namespace with no remaining root record. */
export function ownedRuntimeNamespaceDir(runtime: string, ...segments: string[]): string {
  const namespace = relative(join(userConfigDir(), "projects"), runtime);
  if (!/^[0-9a-f]{64}$/.test(namespace))
    throw new Error(`not an owned runtime namespace: ${runtime}`);
  const root = canonicalProjectRoot(userConfigDir());
  const parts = ["projects", namespace, ...segments];
  for (let depth = 1; depth <= parts.length; depth++) {
    const component = join(root, ...parts.slice(0, depth));
    const stat = lstatSync(component, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      throw new Error(`daemon-owned runtime path is a link; refusing to follow it: ${component}`);
    }
    if (!stat?.isDirectory()) break;
  }
  return join(root, ...parts);
}

export function noProjectRepoRoot(): string {
  return join(userHomeDir(), ".cache", "claudexor", "no-project");
}

/**
 * Whether `candidate` is the Claudexor-owned runtime tree or lives inside it
 * (F2 ghost-project guard): `~/.claudexor` (or the CLAUDEXOR_CONFIG_DIR
 * override) and everything under it — most importantly the per-project envelope
 * worktrees under `projects/<digest>/workspaces/`. Such a path is DAEMON runtime state,
 * never a legitimate user project root: registering one produces a "ghost"
 * project whose root vanishes when the workspace is swept. Symlinks are resolved
 * through the deepest existing ancestor so a not-yet-created (or already-swept)
 * envelope path is still recognized. `noProjectRepoRoot()` (~/.cache/claudexor)
 * is deliberately OUTSIDE this tree and is never flagged.
 */
export function isClaudexorOwnedRuntimePath(candidate: string): boolean {
  const owned = canonicalProjectRoot(claudexorOwnedRoot());
  const resolved = canonicalProjectRoot(candidate);
  const rel = relative(owned, resolved);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Best-effort masking of credential-shaped tokens in ENGINE-OWNED diagnostics
 * (errors, stderr tails, auth/probe output). Never applied to authorized
 * working content (prompts, attachments, answers, events, patches, review
 * evidence), which consumers receive exactly.
 */
export function redactSecrets(text: string): string {
  return sensitiveResourcePolicy.redact(text);
}

/** The machine-readable `code` a typed error carries, if any. */
export function errorCode(err: unknown): string | undefined {
  if (
    err &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as { code: unknown }).code === "string"
  ) {
    return (err as { code: string }).code;
  }
  return undefined;
}

/**
 * Invoke an optional observer callback without letting its errors affect the
 * caller. Observers (GUI/service event sinks, run-start hooks) are untrusted:
 * a throwing observer must never change canonical run state or terminal status.
 */
export function safeInvoke<T>(fn: ((arg: T) => void) | undefined, arg: T): void {
  if (!fn) return;
  try {
    fn(arg);
  } catch {
    /* observer errors are isolated from control-plane state */
  }
}

/* ---- Engine build identity (D20) ---- */

export interface EngineBuildIdentity {
  /** Lockstep workspace version (generated CLAUDEXOR_VERSION). */
  version: string;
  /** Git commit SHA of the build: CLAUDEXOR_BUILD_SHA (stamped by packaging),
   * else `git rev-parse HEAD` of the module checkout, else "unknown". */
  sha: string;
  /** Resolved entry path of the running process — an unforgeable origin hint
   * (bundled app vs npm global vs dev checkout) without guessing an enum. */
  entry: string;
}

let cachedBuildIdentity: EngineBuildIdentity | null = null;

/** The serving engine's build identity: version + SHA + entry path. Cached.
 * Stale-daemon skew becomes visible in the handshake instead of guessed. */
export function engineBuildIdentity(): EngineBuildIdentity {
  if (cachedBuildIdentity) return cachedBuildIdentity;
  let sha = process.env.CLAUDEXOR_BUILD_SHA?.trim() ?? "";
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  // Only trust `git rev-parse` when this module lives in Claudexor's OWN source
  // checkout. An installed copy (npm into node_modules, or the extracted engine
  // runtime bundle) sits inside an UNRELATED repo, where git walks up and
  // reports that project's HEAD as ours — a wrong sha is worse than an honest
  // "unknown". Release builds inject CLAUDEXOR_BUILD_SHA and skip git entirely.
  const isInstalledCopy = moduleDir.split(sep).includes("node_modules");
  if (!/^[0-9a-f]{40}$/.test(sha) && !isInstalledCopy) {
    try {
      const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: moduleDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      // The toplevel must actually be an ancestor of this module (it always is
      // when git succeeds from here) AND not itself a node_modules install.
      if (top && !top.split(sep).includes("node_modules") && moduleDir.startsWith(top)) {
        sha = execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: moduleDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      }
    } catch {
      sha = "";
    }
  }
  if (!/^[0-9a-f]{40}$/.test(sha)) sha = "unknown";
  let entry = process.execPath;
  try {
    entry = resolve(process.argv[1] ?? process.execPath);
  } catch {
    /* keep execPath */
  }
  cachedBuildIdentity = { version: CLAUDEXOR_VERSION, sha, entry };
  return cachedBuildIdentity;
}
export * from "./node-heap-args.js";
export * from "./daemon-heap.js";
export { readFileUtf8BoundedSync } from "./bounded-file-read.js";
export * from "./run-stores.js";
export * from "./remove-tree.js";
export * from "./write-async.js";
export * from "./model-preparation-timing.js";
