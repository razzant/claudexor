import { basename, isAbsolute } from "node:path";
import { describe, expect, it } from "vitest";
import {
  browserMcpCommand,
  claudexorArtifactRunDirectory,
  isBrowserServiceFile,
  scrubBrowserEnvironment,
} from "./browser-mcp.js";

describe("pinned Browser MCP command", () => {
  it("derives one safe envelope-owned artifact subtree", () => {
    expect(claudexorArtifactRunDirectory("env_abc-123")).toBe(".claudexor-artifacts/env_abc-123");
    expect(() => claudexorArtifactRunDirectory("../shared")).toThrow(/safe path segment/);
  });

  it("tells the server's own page snapshots and console logs from saved files (#837)", () => {
    const time = "2026-12-20T10-20-30-400Z";
    for (const name of [`page-${time}.yml`, `console-${time}.log`])
      expect(isBrowserServiceFile(name), name).toBe(true);
    for (const name of [
      `page-${time}.pdf`,
      `page-${time}.png`,
      `page-${time}.log`,
      `console-${time}.yml`,
      `Page-${time}.yml`,
      "data.yml",
      "app.log",
      "page-1.yml",
      "report.pdf.crdownload",
    ])
      expect(isBrowserServiceFile(name), name).toBe(false);
  });

  it("uses the local launcher and never a package-manager alias", () => {
    const command = browserMcpCommand({ output_dir: "/tmp/browser-output", headless: true });
    expect(command.command).toBe(process.execPath);
    expect(isAbsolute(command.args[0]!)).toBe(true);
    expect(basename(command.args[0]!)).toBe("browser-mcp-launcher.js");
    expect(command.args.join(" ")).not.toContain("@latest");
    expect(command.args.join(" ")).not.toContain("npx");
    expect(command.args).toContain("--headless");
    expect(command.args).toContain("--output-dir=/tmp/browser-output");
  });

  it("scrubs provider credentials from the browser child only", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      OPENAI_API_KEY: "sentinel-openai",
      ANTHROPIC_API_KEY: "sentinel-anthropic",
      CLAUDEXOR_CONTROL_API: "http://127.0.0.1:1",
    };
    scrubBrowserEnvironment(env);
    expect(env).toEqual({
      PATH: "/usr/bin",
      CLAUDEXOR_CONTROL_API: "http://127.0.0.1:1",
    });
  });
});
