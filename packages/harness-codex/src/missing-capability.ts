import { redactSecrets } from "@claudexor/util";

export const CODEX_INVALID_REQUEST = -32600;

export function codexAppServerVersion(userAgent: unknown): string | undefined {
  return typeof userAgent === "string" ? /^[^/\s]+\/([^\s]+)/.exec(userAgent)?.[1] : undefined;
}

function selectedCodex(binary: string | null, version: string | null | undefined): string {
  const selected = binary
    ? `“${redactSecrets(binary).replace(/[\r\n\x1b]/g, "?")}”`
    : "path unknown";
  const installed = version ? redactSecrets(version).slice(0, 80) : "version unknown";
  return `Selected Codex ${selected} (${installed})`;
}

function inspectAndUpdate(platform: NodeJS.Platform, missProven = true): string {
  const shell = platform === "win32" ? "PowerShell" : "a shell";
  const inspect = `On the engine host, run \`claudexor harness inspect codex --latest\` in ${shell} under the engine account. `;
  return missProven
    ? `${inspect}Use the offered Update action or update that program through its installer.`
    : `${inspect}If it offers a newer version, use its Update action or update that program through its installer. ` +
        `Invalid Request alone does not prove a missing method.`;
}

/** An observed capability miss, not a minimum-version policy. */
export function missingCodexCapability(
  capability: string,
  binary: string | null,
  version: string | null | undefined,
  platform: NodeJS.Platform,
): string {
  return (
    `${selectedCodex(binary, version)} does not support ${capability}. ${inspectAndUpdate(platform)} ` +
    `If CLAUDEXOR_CODEX_BIN is set, update its target or point the engine at the updated executable. ` +
    `Recheck the selected path before retrying.`
  );
}

/** Older peers can use Invalid Request for either an unknown method or undecodable parameters. */
export function codexInvalidRequestDiagnostic(
  method: string,
  reason: string,
  binary: string | null,
  version: string | null | undefined,
  platform: NodeJS.Platform,
): string {
  const message = redactSecrets(reason);
  const detail = message.length > 200 ? `${message.slice(0, 200)}…` : message;
  return (
    `${selectedCodex(binary, version)} rejected ${method} (JSON-RPC ${CODEX_INVALID_REQUEST}): ${detail}. ` +
    inspectAndUpdate(platform, false)
  );
}
