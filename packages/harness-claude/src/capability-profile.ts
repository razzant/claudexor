import type { HarnessCapabilityProfile } from "@claudexor/schema";
import { HarnessCapabilityProfile as HarnessCapabilityProfileSchema } from "@claudexor/schema";

/** One manifest-owned declaration of the managed login's stdin contract. */
export const CLAUDE_MANAGED_LOGIN = { stdin: "pipe" } as const;

/**
 * Manifest model hint list: the frozen floor every `models()` answer carries
 * (`origin: "hint"`), judged under the adapter's ADVISORY declaration — an
 * explicit model outside it is forwarded to the vendor with a note, never
 * refused (INV-104). Stable aliases plus current full ids; verified against the vendor
 * model-config docs and the INSTALLED CLI recorded in
 * `CLAUDE_KNOWN_MODELS_VERIFIED_AGAINST`.
 */
export const CLAUDE_KNOWN_MODELS: readonly string[] = [
  "sonnet",
  "opus",
  "haiku",
  "fable",
  "best",
  // Fable 5.1 requires Claude Code >= 2.1.251. Re-verified through the
  // then-pinned 2.1.261 CLI with observed_model claude-fable-5-1.
  "claude-fable-5-1",
  "claude-fable-5",
  "claude-sonnet-5",
  "claude-opus-5",
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-opus-4-6",
  "claude-opus-4-5",
  "claude-sonnet-4-6",
  "claude-sonnet-4-5",
  "claude-haiku-4-5",
];

/**
 * Installed vendor CLI the known-model list above was last ACTUALLY verified
 * against. A frozen literal on purpose, no longer an alias of the installer pin
 * (vendor-cli-version.ts): aliasing let a pin bump silently re-stamp this list
 * as "verified on the new CLI" when nobody re-checked it. The list is now a
 * hint seed behind the live `models()` producer (model-probe.ts), it never
 * grows again, and its stamp only moves when someone re-verifies the ids.
 */
export const CLAUDE_KNOWN_MODELS_VERIFIED_AGAINST: string = "2.1.261";

export const CLAUDE_PDF_INPUT = {
  kind: "file",
  mime_types: ["application/pdf"],
  max_bytes: 20 * 1024 * 1024,
  max_count: 10,
  max_turn_bytes: 20 * 1024 * 1024,
  transport: "base64_stream",
} as const;

const PDF_MINIMUM = [2, 1, 353] as const;
export const CLAUDE_PDF_MINIMUM_VERSION = PDF_MINIMUM.join(".");

/** Oldest verified native stream-json document carrier. */
export function claudeDocumentVersionSupported(version: string | null): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(version ?? "");
  if (!parts) return false;
  for (const [index, minimum] of PDF_MINIMUM.entries()) {
    const actual = Number(parts[index + 1]);
    if (actual !== minimum) return actual > minimum;
  }
  return true;
}

export const CLAUDE_CAPABILITY_PROFILE: HarnessCapabilityProfile =
  HarnessCapabilityProfileSchema.parse({
    auth: {
      supported_sources: ["native_session", "oauth_token_env", "api_key_env"],
      preferred_source: null,
      credential_transports: [
        { source: "native_session", kind: "config_file", relocatable_by: ["CONFIG_DIR"] },
        { source: "native_session", kind: "os_keychain", relocatable_by: ["HOME"] },
        { source: "oauth_token_env", kind: "oauth_token_env", relocatable_by: ["ENV"] },
        { source: "api_key_env", kind: "env_var", relocatable_by: ["ENV"] },
      ],
      managed_login: CLAUDE_MANAGED_LOGIN,
    },
    access_control: {
      readonly_mechanism: "tool_allowlist",
      write_mechanism: "tool_policy",
      auxiliary_writable_roots: false,
    },
    isolation: {
      supported_containment: ["scoped_home_keychain_bridge", "env_or_file_injection"],
    },
    mcp_injection: true,
    // Claude does not sandbox its MCP servers, so the belt reaches the daemon at
    // workspace_write — no full-access requirement (contrast codex).
    mcp_injection_requires_full_access: false,
    // Live input rides the native stdin queue (live-input.ts): a user frame
    // written while a tool runs is queued at once and consumed inside the same
    // turn right after the current tool batch; one that arrives during the
    // final text runs as the next native turn of the same process. Recorded on
    // Claude Code 2.1.283 (fixtures/stream-json/recorded-live-*-2.1.283.jsonl).
    live_input: "next_tool_boundary",
    // CLAUDE_CODE_PROMPT_CACHE_TTL + CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL
    // (Claude Code 2.1.242+), set together by prompt-cache.ts.
    prompt_cache_ttls: ["5m", "1h"],
    attachment_inputs: [
      {
        kind: "image",
        mime_types: ["image/png", "image/jpeg", "image/gif", "image/webp"],
        max_bytes: 5 * 1024 * 1024,
        max_count: 20,
        transport: "base64_stream",
      },
      {
        kind: "file",
        mime_types: ["text/plain", "text/markdown", "application/json"],
        max_bytes: 1 * 1024 * 1024,
        max_count: 10,
        transport: "text_inline",
      },
      CLAUDE_PDF_INPUT,
    ],
  });
