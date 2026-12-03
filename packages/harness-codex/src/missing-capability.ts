import { redactSecrets } from "@claudexor/util";

export function codexAppServerVersion(userAgent: unknown): string | undefined {
  return typeof userAgent === "string" ? /^[^/\s]+\/([^\s]+)/.exec(userAgent)?.[1] : undefined;
}

/** An observed capability miss, not a minimum-version policy. */
export function missingCodexCapability(
  capability: string,
  binary: string | null,
  version: string | null | undefined,
  platform: NodeJS.Platform,
): string {
  const shell = platform === "win32" ? "PowerShell" : "a shell";
  const selected = binary
    ? `“${redactSecrets(binary).replace(/[\r\n\x1b]/g, "?")}”`
    : "path unknown";
  const installed = version ? redactSecrets(version).slice(0, 80) : "version unknown";
  return (
    `Selected Codex ${selected} (${installed}) does not support ${capability}. ` +
    `On the engine host, run \`claudexor harness inspect codex --latest\` in ${shell} under the engine account. ` +
    `Use the offered Update action or update that program through its installer. ` +
    `If CLAUDEXOR_CODEX_BIN is set, update its target or point the engine at the updated executable. ` +
    `Recheck the selected path before retrying.`
  );
}
