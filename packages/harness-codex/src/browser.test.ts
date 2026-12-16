import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { codexBrowserArgs, codexConfigHasNodeRepl, codexExecArgs } from "./index.js";
import { rmSync as __rmSyncReap } from "node:fs";
import { afterAll as __afterAllReap } from "vitest";

// W-h: reap every temp dir this suite creates so the gate stops leaking tmpdirs.
const __reapDirs: string[] = [];
function reapMk(...args: Parameters<typeof mkdtempSync>): string {
  const dir = mkdtempSync(...args);
  __reapDirs.push(dir);
  return dir;
}
__afterAllReap(() => {
  for (const dir of __reapDirs.splice(0)) __rmSyncReap(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

describe("node_repl suppression — config-aware (must never break scoped homes)", () => {
  const spec = {
    access: "readonly" as const,
    model_hint: null,
    effort_hint: null,
    external_context_policy: "auto" as const,
    prompt: "go",
    attachments: [],
    browser: null,
  };

  it("does NOT touch node_repl by default (no opts) — the unconditional override created an invalid transport-less entry on scoped homes", () => {
    expect(codexExecArgs(spec).join(" ")).not.toContain("node_repl");
    expect(codexExecArgs({ ...spec, resume_session_id: "s" }).join(" ")).not.toContain("node_repl");
  });

  it("disables node_repl in BOTH exec branches when suppressNodeRepl is set", () => {
    for (const input of [spec, { ...spec, resume_session_id: "s" }]) {
      const args = codexExecArgs(input, { suppressNodeRepl: true });
      const index = args.indexOf("mcp_servers.node_repl.enabled=false");
      expect(index).toBeGreaterThan(0);
      expect(args[index - 1]).toBe("-c");
    }
  });

  it("codexConfigHasNodeRepl is true ONLY when the loaded config actually defines node_repl", () => {
    const withNR = reapMk(join(tmpdir(), "cdx-nr-"));
    writeFileSync(join(withNR, "config.toml"), '[mcp_servers.node_repl]\ncommand = "x"\n');
    expect(codexConfigHasNodeRepl(withNR)).toBe(true);
    const without = reapMk(join(tmpdir(), "cdx-empty-"));
    writeFileSync(join(without, "config.toml"), 'model = "x"\n');
    expect(codexConfigHasNodeRepl(without)).toBe(false); // scoped home with no node_repl => no injection => no "invalid transport"
    const missing = reapMk(join(tmpdir(), "cdx-none-"));
    expect(codexConfigHasNodeRepl(missing)).toBe(false); // no config.toml at all
  });
});

describe("codexBrowserArgs", () => {
  function overrides(args: string[]) {
    expect(args.length % 2).toBe(0);
    for (let i = 0; i < args.length; i += 2) expect(args[i]).toBe("-c");
    return args.filter((_, index) => index % 2 === 1);
  }

  it("injects no overrides when the browser is absent or web access is off", () => {
    expect(codexBrowserArgs(null)).toEqual([]);
    expect(codexBrowserArgs({ output_dir: null, headless: true }, "off")).toEqual([]);
  });

  it.each([
    { headless: false, output_dir: "/runs/r1/browser" },
    { headless: true, output_dir: null },
  ])("passes paired Browser MCP overrides (headless $headless)", (browser) => {
    const args = codexBrowserArgs({ ...browser });
    const flags = overrides(args);
    expect(flags).toContain(`mcp_servers.browser.command=${JSON.stringify(process.execPath)}`);
    expect(flags).toContain("mcp_servers.browser.startup_timeout_sec=90");
    const prefix = "mcp_servers.browser.args=";
    const values = flags.filter((flag) => flag.startsWith(prefix));
    expect(values).toHaveLength(1);
    const launch = JSON.parse(values[0]!.slice(prefix.length)) as string[];
    expect(launch[0]).toContain("browser-mcp-launcher");
    expect(launch.includes("--headless")).toBe(browser.headless);
    expect(launch.filter((arg) => arg.startsWith("--output-dir="))).toEqual(
      browser.output_dir ? [`--output-dir=${browser.output_dir}`] : [],
    );
    expect(args.join(" ")).not.toContain("@latest");
    expect(args.join(" ")).not.toContain("npx");
  });

  it.each([{ output_dir: "/runs/r1/browser", headless: false }, null])(
    "places browser overrides before the stdin operand only when selected (%j)",
    (browser) => {
      const args = codexExecArgs({
        access: "workspace_write",
        model_hint: null,
        effort_hint: null,
        external_context_policy: "auto",
        prompt: "do it",
        attachments: [],
        browser,
      });
      expect(args[args.length - 1]).toBe("-");
      expect(args).not.toContain("do it");
      if (browser) expect(args.join(" ")).toContain("mcp_servers.browser.args=");
      else expect(args.join(" ")).not.toContain("mcp_servers.browser");
    },
  );

  it("injects an env-bearing extra MCP server (the belt) with PER-KEY env overrides, never a single JSON-object env string", () => {
    const args = codexBrowserArgs(null, "auto", [
      {
        name: "claudexor",
        command: "/node",
        args: ["/cli.js", "mcp", "serve-belt"],
        env: {
          CLAUDEXOR_DELEGATION_DEPTH: "0",
          CLAUDEXOR_DELEGATION_MAX_SUBRUNS: "8",
        },
        required: true,
      },
    ]);
    const flags = overrides(args);
    const joined = args.join(" ");
    expect(flags).toContain('mcp_servers.claudexor.command="/node"');
    expect(flags).toContain('mcp_servers.claudexor.args=["/cli.js","mcp","serve-belt"]');
    expect(flags).toContain('mcp_servers.claudexor.env.CLAUDEXOR_DELEGATION_DEPTH="0"');
    expect(flags).toContain('mcp_servers.claudexor.env.CLAUDEXOR_DELEGATION_MAX_SUBRUNS="8"');
    // The crash form — a single `env=<JSON object string>` — must NEVER appear:
    // codex's `-c` parser rejects a string where it expects a map and dies at startup.
    expect(joined).not.toContain("mcp_servers.claudexor.env=");
    expect(joined).not.toContain("env={");
    // One `-c` flag per env key (no merged object), asserted structurally.
    const envFlags = args.filter((a) => a.startsWith("mcp_servers.claudexor.env."));
    expect(envFlags).toHaveLength(2);
    expect(flags).toContain("mcp_servers.claudexor.required=true");
  });

  it("omits env and required overrides for an optional extra MCP server", () => {
    const args = codexBrowserArgs(null, "auto", [
      {
        name: "browserless",
        command: "/node",
        args: ["/x.js"],
        env: {},
        required: false,
      },
    ]);
    const flags = overrides(args);
    expect(flags).toContain('mcp_servers.browserless.command="/node"');
    expect(flags).toContain('mcp_servers.browserless.args=["/x.js"]');
    expect(args.join(" ")).not.toContain(".env");
    expect(args.join(" ")).not.toContain("mcp_servers.browserless.required");
  });
});

describe("codexExecArgs image attachments", () => {
  const imagePath = join(reapMk(join(tmpdir(), "claudexor-codex-image-")), "f.png");
  writeFileSync(imagePath, "png");
  const imageSpec = (resume: boolean) => ({
    access: "readonly" as const,
    model_hint: null,
    effort_hint: null,
    external_context_policy: "auto" as const,
    prompt: "what do you see in the picture?",
    attachments: [
      {
        resource_id: "res-a1",
        kind: "image" as const,
        mime: "image/png",
        name: "f.png",
        path: imagePath,
        sha256: `sha256:${createHash("sha256").update("png").digest("hex")}`,
        size_bytes: 3,
      },
    ],
    browser: null,
    ...(resume ? { resume_session_id: "ses-x" } : {}),
  });

  // Regression: `codex exec -i/--image <FILE>...` is VARIADIC, so the `-` stdin
  // prompt operand placed directly after `-i <path>` would be swallowed as a
  // second image. A `--` terminator must separate them.
  for (const resume of [false, true]) {
    it(`terminates -i with -- so the prompt survives (${resume ? "resume" : "fresh"} path)`, () => {
      const args = codexExecArgs(imageSpec(resume));
      const iIdx = args.indexOf("-i");
      const dashIdx = args.indexOf("--");
      expect(iIdx).toBeGreaterThanOrEqual(0); // image is passed
      expect(args[iIdx + 1]).toBe(imagePath); // path follows -i
      expect(args[iIdx + 2]).toBe("--"); // `--` IMMEDIATELY after the path: no `-c` config wedged between -i and -- (would be eaten by variadic -i)
      expect(dashIdx).toBeGreaterThan(iIdx); // -- comes AFTER -i
      expect(args[args.length - 1]).toBe("-"); // documented stdin prompt operand, not eaten
      expect(args).not.toContain("what do you see in the picture?");
    });
  }

  it("refuses a changed resource before constructing vendor argv", () => {
    const spec = imageSpec(false);
    expect(() =>
      codexExecArgs({
        ...spec,
        attachments: [{ ...spec.attachments[0]!, sha256: `sha256:${"0".repeat(64)}` }],
      }),
    ).toThrow(/no longer match resource/);
  });

  it("adds no -- terminator when there are no image attachments", () => {
    const args = codexExecArgs({
      access: "readonly",
      model_hint: null,
      effort_hint: null,
      external_context_policy: "auto",
      prompt: "plain",
      attachments: [],
      browser: null,
    });
    expect(args).not.toContain("--");
    expect(args[args.length - 1]).toBe("-");
    expect(args).not.toContain("plain");
  });
});
