import { browserMcpCommand } from "@claudexor/core";
import type { HarnessRunSpec } from "@claudexor/schema";

/**
 * Inject the Playwright browser MCP as stateless `-c mcp_servers.browser.*`
 * config overrides (live-verified: codex accepts array-valued `-c` overrides and
 * surfaces the tools as `mcp_tool_call` events the parser already maps). Stateless
 * means NO scoped config.toml write — the user's `~/.codex/config.toml` is never
 * touched. Empty when no browser this run, and ALWAYS empty under
 * `external_context_policy: off` (adapter-level defense-in-depth mirroring the
 * claude adapter; the orchestrator already nulls the browser under off).
 */
export function codexBrowserArgs(
  browser: HarnessRunSpec["browser"],
  externalContextPolicy?: HarnessRunSpec["external_context_policy"],
  extraMcpServers: HarnessRunSpec["extra_mcp_servers"] = [],
): string[] {
  const args: string[] = [];
  // The browser is live egress and rides `external_context_policy` (dropped
  // under `off`); it is stateless `-c` overrides — the user's config.toml is
  // never touched.
  if (browser && externalContextPolicy !== "off") {
    const mcp = browserMcpCommand(browser);
    args.push(
      "-c",
      `mcp_servers.browser.command=${JSON.stringify(mcp.command)}`,
      "-c",
      `mcp_servers.browser.args=${JSON.stringify(mcp.args)}`,
      "-c",
      "mcp_servers.browser.startup_timeout_sec=90",
      "-c",
      "mcp_servers.browser.tool_timeout_sec=120",
    );
  }
  // Extra engine-owned MCP servers (the delegation belt, etc.) are local
  // processes, not web egress, so they inject regardless of web policy. Same
  // stateless `-c` override transport as the browser.
  for (const server of extraMcpServers) {
    args.push(
      "-c",
      `mcp_servers.${server.name}.command=${JSON.stringify(server.command)}`,
      "-c",
      `mcp_servers.${server.name}.args=${JSON.stringify(server.args)}`,
      "-c",
      `mcp_servers.${server.name}.startup_timeout_sec=90`,
      "-c",
      `mcp_servers.${server.name}.tool_timeout_sec=120`,
    );
    if (server.required) {
      args.push("-c", `mcp_servers.${server.name}.required=true`);
    }
    // Env rides as PER-KEY dotted `-c` overrides, one flag per entry. codex's
    // `-c` parser wants a TOML value; a single `env=${JSON.stringify(map)}`
    // hands it a whole JSON-object STRING, which it rejects ("invalid type:
    // string ... expected a map in mcp_servers.<name>.env") and the codex
    // process dies at startup. Per-key `env.<KEY>=<toml-string-value>` sets each
    // entry into the map the parser expects. JSON.stringify on the value yields
    // a double-quoted, TOML-valid string literal.
    for (const [envKey, envValue] of Object.entries(server.env)) {
      args.push("-c", `mcp_servers.${server.name}.env.${envKey}=${JSON.stringify(envValue)}`);
    }
  }
  return args;
}
