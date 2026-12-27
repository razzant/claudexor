import { join } from "node:path";
import { childSearchPath, composeSpawnEnv, harnessBinaryIdentityOnPath } from "@claudexor/core";
import type { CodexAppServerRunInput } from "./app-server-protocol.js";
import { openCodexCatalogWindows, type CodexCatalogWindows } from "./catalog-windows.js";
import { codexFileVersion } from "./profile-login-identity.js";
import { readingDeadline } from "./reading-deadline.js";

/** Readable time for one look at the login file. It is a local `stat`, but a home on a
 * lost network volume never answers. */
const LOGIN_READ_MS = 1_000;

/**
 * Whose model list a run may keep, or replace by an earlier one: the login and the
 * program its app-server was launched with. The app-server and the list are separate
 * processes that each read the login, so one that changed since the launch leaves
 * unknown whose settings and sizes these are. Sizes have no age limit, hence file
 * versions (`stat` only, never content) rather than paths. Any unknown part means no
 * key, and such a list is still read and used as usual.
 */
export class CodexCatalogLaunch {
  private readonly sizes = openCodexCatalogWindows();
  private readonly program: string | null;
  private login: string | null = null;
  private version: string | undefined;
  private closed = false;

  constructor(
    private readonly input: Pick<CodexAppServerRunInput, "bin" | "env" | "spec">,
    private readonly home: string,
  ) {
    this.program = this.readProgram();
    // Not awaited: the launch waits for nothing optional.
    void this.readLogin().then((login) => {
      if (!this.closed) this.login = login;
    });
  }

  /** Call when `initialize` is answered, before the next request. A login file still
   * unread may be a later login's by the time it is, so it no longer counts. */
  async initialized(version: string | undefined): Promise<void> {
    // After a blocked stretch both answers are here; this turn delivers the second.
    await new Promise((resolve) => setImmediate(resolve));
    this.closed = true;
    this.version = version;
  }

  /** The key of this launch while it still holds on disk. Never rejects, and ends early
   * once `released` aborts. Another service address can serve the same login another list. */
  async key(addresses: unknown[], released: AbortSignal): Promise<string | null> {
    const { program, login, version } = this;
    const known = addresses.every((value) => value == null || typeof value === "string");
    if (!program || !login || !version || !known) return null;
    if ((await this.loginInTime(released)) !== login || this.readProgram() !== program) return null;
    return JSON.stringify([program, version, login, addresses]);
  }

  /** Only a longer window is worth ending a read for (catalog-windows.ts). */
  longer(key: string, model: string): number | undefined {
    return this.sizes.longer(key, model);
  }

  remember(key: string, windows: CodexCatalogWindows): void {
    this.sizes.remember(key, windows);
  }

  private async loginInTime(released: AbortSignal): Promise<string | null> {
    if (released.aborted) return null;
    let release!: () => void;
    const ended = new Promise<null>((resolve) => (release = () => resolve(null)));
    released.addEventListener("abort", release, { once: true });
    const disarm = readingDeadline(LOGIN_READ_MS, release);
    try {
      return await Promise.race([this.readLogin(), ended]);
    } finally {
      disarm();
      released.removeEventListener("abort", release);
    }
  }

  private async readLogin(): Promise<string | null> {
    try {
      const version = await codexFileVersion(join(this.home, "auth.json"));
      return version && JSON.stringify(version);
    } catch {
      return null;
    }
  }

  /** The files the launch resolves to in the run's own environment and working
   * directory, where a relative program name is looked up. Synchronous. */
  private readProgram(): string | null {
    try {
      const { bin, spec } = this.input;
      const env = composeSpawnEnv(spec.env_inheritance, this.input.env);
      const path = childSearchPath(env);
      const files = harnessBinaryIdentityOnPath(bin, path, process.platform, env, spec.cwd);
      return files && JSON.stringify(files);
    } catch {
      return null;
    }
  }
}
