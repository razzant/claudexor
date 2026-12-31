import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { composeBaseEnv, WindowsJobHelperError, WindowsJobLost } from "@claudexor/core";
import { describe, expect, it } from "vitest";
import {
  GitCapabilityError,
  gitCapabilityProblem,
  probeGitCapability,
  resolveGitExecutable,
  requireGitCapability,
} from "./git-capability.js";

describe("Git capability", () => {
  it("recognizes a working executable", async () => {
    await expect(
      probeGitCapability({
        resolveGit: () => "/opt/homebrew/bin/git",
        runVersion: async () => ({
          code: 0,
          signal: null,
          stdout: "git version 2.50.1\n",
          stderr: "",
        }),
      }),
    ).resolves.toEqual({
      status: "available",
      version: "git version 2.50.1",
      detail: null,
      remediation: null,
    });
  });

  it("distinguishes the clean-macOS developer-tools launcher", async () => {
    let versionSpawned = false;
    const capability = await probeGitCapability({
      resolveGit: () => "/usr/bin/git",
      runXcodeSelect: async () => ({
        code: 1,
        signal: null,
        stdout: "",
        stderr: "xcode-select: error: unable to get active developer directory\n",
      }),
      runVersion: async () => {
        versionSpawned = true;
        throw new Error("must not execute the Apple Git launcher");
      },
    });
    expect(capability).toMatchObject({
      status: "developer_tools_stub",
      version: null,
      remediation: expect.stringContaining("xcode-select --install"),
    });
    expect(versionSpawned).toBe(false);
    expect(() => requireGitCapability(capability)).toThrow(GitCapabilityError);
  });

  it("distinguishes executable absence from an opaque failure", async () => {
    const missing = await probeGitCapability({
      resolveGit: () => null,
    });
    const failed = await probeGitCapability({
      resolveGit: () => "/custom/git",
      runVersion: async () => ({
        code: 128,
        signal: null,
        stdout: "",
        stderr: "fatal: unusable installation\n",
      }),
    });
    expect(missing.status).toBe("missing");
    expect(failed.status).toBe("failed");
  });

  it("runs system Git only after xcode-select proves developer tools exist", async () => {
    const calls: string[] = [];
    const capability = await probeGitCapability({
      resolveGit: () => "/usr/bin/git",
      runXcodeSelect: async () => {
        calls.push("xcode-select");
        return {
          code: 0,
          signal: null,
          stdout: "/Library/Developer/CommandLineTools\n",
          stderr: "",
        };
      },
      runVersion: async (path) => {
        calls.push(path);
        return { code: 0, signal: null, stdout: "git version 2.50.1\n", stderr: "" };
      },
    });
    expect(capability.status).toBe("available");
    expect(calls).toEqual(["xcode-select", "/usr/bin/git"]);
  });

  it("owns one safe problem projection for errors and applicability", () => {
    const capability = {
      status: "developer_tools_stub" as const,
      version: null,
      detail: "private probe detail",
      remediation: "Install Apple Command Line Tools, then retry.",
    };
    const problem = gitCapabilityProblem(capability);
    expect(problem).toEqual({
      code: "git_developer_tools_stub",
      reason: "Git is unavailable because Apple Command Line Tools are not installed.",
      remediation: "Install Apple Command Line Tools, then retry.",
    });
    const error = new GitCapabilityError(capability);
    expect(error.code).toBe(problem?.code);
    expect(error.message).toBe(`${problem?.reason} ${problem?.remediation}`);
    expect(error.message).not.toContain(capability.detail);
  });

  it("skips a directory named git and resolves the launchable file behind it", () => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-git-resolver-"));
    const invalid = join(root, "invalid");
    const valid = join(root, "valid");
    mkdirSync(join(invalid, "git"), { recursive: true });
    mkdirSync(valid);
    writeFileSync(join(valid, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    chmodSync(join(valid, "git"), 0o700);
    try {
      expect(resolveGitExecutable([invalid, valid].join(delimiter))).toBe(
        realpathSync(join(valid, "git")),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves only the platform-specific Git filename when each is offered alone", () => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-git-win32-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    // Real Windows PATH dirs hold git.exe, never an extensionless git. On a
    // Windows host the inspection also requires the PE shape (MZ, then PE\0\0).
    const image = Buffer.alloc(512);
    image.write("MZ", 0, "latin1");
    image.writeUInt32LE(0x80, 0x3c);
    image.write("PE\0\0", 0x80, "latin1");
    writeFileSync(join(bin, "git.exe"), image, { mode: 0o700 });
    chmodSync(join(bin, "git.exe"), 0o700);
    try {
      expect(resolveGitExecutable(bin, "win32")).toBe(realpathSync(join(bin, "git.exe")));
      // POSIX resolution must NOT pick up the Windows-only name.
      expect(resolveGitExecutable(bin, "linux")).toBeNull();

      const bare = join(root, "bare");
      mkdirSync(bare);
      writeFileSync(join(bare, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      chmodSync(join(bare, "git"), 0o700);
      expect(resolveGitExecutable(bare, "win32")).toBeNull();
      expect(resolveGitExecutable(bare, "linux")).toBe(realpathSync(join(bare, "git")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves from the same normalized mirror-native PATH used for execution", () => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-git-env-"));
    const managed = join(root, "managed");
    const inherited = join(root, "inherited");
    mkdirSync(managed);
    mkdirSync(inherited);
    // The managed-runner prepend is refused for a group/world-writable dir, so
    // pin the mode instead of inheriting the runner's umask (0002 -> 0o775).
    chmodSync(managed, 0o755);
    for (const dir of [managed, inherited]) {
      writeFileSync(join(dir, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      chmodSync(join(dir, "git"), 0o700);
    }
    writeFileSync(join(managed, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    chmodSync(join(managed, "node"), 0o700);
    const env = composeBaseEnv(
      "mirror_native",
      { PATH: inherited },
      join(managed, "node"),
      process.platform,
    );
    const originalPath = process.env.PATH;
    const originalExecPath = process.execPath;
    try {
      const expected = realpathSync(join(managed, "git"));
      expect(resolveGitExecutable(env.PATH)).toBe(expected);
      process.env.PATH = inherited;
      process.execPath = join(managed, "node");
      expect(resolveGitExecutable()).toBe(expected);
    } finally {
      process.execPath = originalExecPath;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports Windows Job helper failure separately from missing Git installation", async () => {
    for (const err of [
      new WindowsJobHelperError("Windows Job helper is unavailable at C:\\helper.exe"),
      new WindowsJobLost(new Error("control lost")),
    ]) {
      const capability = await probeGitCapability({
        resolveGit: () => "C:\\Program Files\\Git\\cmd\\git.exe",
        runVersion: async () => {
          throw err;
        },
      });
      expect(capability.status).toBe("failed");
      expect(capability.remediation).toContain("Windows Job helper");
      expect(capability.remediation).not.toMatch(/Install Git/i);

      for (const repairOnly of [false, true]) {
        const problem = gitCapabilityProblem(capability, repairOnly);
        expect(problem).toMatchObject({
          code: "git_failed",
          reason: expect.stringContaining("Windows Job helper"),
          remediation: expect.stringContaining("Windows Job helper"),
        });
        expect(problem?.remediation).not.toMatch(/Install Git/i);
        expect(problem?.reason).not.toContain("C:\\helper.exe");
      }
    }

    // Negative control: genuine ENOENT on git binary still reports missing Git.
    const missing = await probeGitCapability({
      resolveGit: () => "C:\\Program Files\\Git\\cmd\\git.exe",
      runVersion: async () => {
        throw Object.assign(new Error("spawn git.exe ENOENT"), { code: "ENOENT" });
      },
    });
    expect(missing.status).toBe("missing");
    expect(missing.remediation).toContain("Install Git");
    expect(gitCapabilityProblem(missing)?.code).toBe("git_missing");
  });
});
