import {
  AUDIO_MIME_TYPES,
  HarnessCapabilityProfile as HarnessCapabilityProfileSchema,
  type HarnessCapabilityProfile,
  type HarnessInputLimit,
} from "@claudexor/schema";

/** Recorded native RPC boundary; move this provenance only with a matching probe. */
export const CODEX_TURN_INPUT_LIMIT: HarnessInputLimit = {
  scope: "turn_text",
  unit: "unicode_scalars",
  limit: 1_048_576,
  source: "codex.app-server.turn/start",
  verified_against: "codex-cli 0.162.1",
};

/** One manifest-owned declaration of the managed login's stdin contract. */
export const CODEX_MANAGED_LOGIN = { stdin: "none" } as const;

/** Claudexor bounds on materializing native audio into one stdio turn: every
 * spelling the app-server canonicalizes (audio-media.ts), sent as its canonical type. */
export const CODEX_TURN_AUDIO_INPUT = {
  kind: "file" as const,
  mime_types: [...AUDIO_MIME_TYPES],
  max_bytes: 20 * 1024 * 1024,
  max_count: 20,
  max_total_bytes: 20 * 1024 * 1024,
  transport: "base64_inline" as const,
};

function codexMinorAtLeast(version: string | undefined, minor: number): boolean {
  const release = /^(?:codex-cli )?(\d+)\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/.exec(version ?? "");
  return release !== null && (Number(release[1]) > 0 || Number(release[2]) >= minor);
}

/** The first release whose app-server v2 UserInput includes `audio.url`. */
export function codexAudioWireAvailable(version: string | undefined): boolean {
  return codexMinorAtLeast(version, 145);
}

/** rust-v0.155.0 is the first release whose core lowers `detail: "original"` to its
 * default for a model without original-detail support (codex-rs/core/src/client_common.rs
 * `normalize_image_detail`; 0.154.0 forwards it unchanged). Older servers keep the
 * omitted detail and their own resize. */
export function codexOriginalImageDetailAvailable(version: string | undefined): boolean {
  return codexMinorAtLeast(version, 155);
}

export function codexAttachmentInputs(version: string) {
  const inputs = CODEX_CAPABILITY_PROFILE.attachment_inputs;
  return codexAudioWireAvailable(version)
    ? inputs
    : inputs.filter(({ mime_types }) => !mime_types.includes("audio/wav"));
}

export const CODEX_CAPABILITY_PROFILE: HarnessCapabilityProfile =
  HarnessCapabilityProfileSchema.parse({
    auth: {
      supported_sources: ["native_session", "provider_auth_file"],
      preferred_source: null,
      credential_transports: [
        { source: "native_session", kind: "config_file", relocatable_by: ["CONFIG_DIR"] },
        { source: "provider_auth_file", kind: "config_file", relocatable_by: ["CONFIG_DIR"] },
      ],
      managed_login: CODEX_MANAGED_LOGIN,
    },
    // workspace_write: the seatbelt is the BASE sandbox. Native auto_review
    // (on-request) may admit single actions outside it; see INTEGRATIONS.md.
    // Auxiliary writable roots ride a per-turn sandboxPolicy that a later run
    // never inherits (LIVE-VERIFIED 0.162.1, see app-server-session.ts).
    access_control: {
      readonly_mechanism: "fs_sandbox",
      write_mechanism: "fs_sandbox",
      auxiliary_writable_roots: true,
    },
    isolation: { supported_containment: ["host_user_context", "env_or_file_injection"] },
    mcp_injection: true,
    // Codex's workspace-write seatbelt cancels the belt's daemon-crossing MCP
    // call; only full access lets it through.
    mcp_injection_requires_full_access: true,
    // LIVE-VERIFIED (codex-cli 0.156.1): `turn/steer` injects a user message
    // into the ACTIVE turn and the app-server echoes it as a userMessage item
    // carrying our clientId (fixtures/app-server/recorded-steer-0.156.1.jsonl).
    live_input: "mid_turn",
    attachment_inputs: [
      {
        kind: "image",
        mime_types: ["image/png", "image/jpeg", "image/gif", "image/webp"],
        max_bytes: 20 * 1024 * 1024,
        max_count: 20,
        transport: "file_path",
      },
      {
        kind: "file",
        mime_types: [
          "text/plain",
          "text/markdown",
          "application/json",
          "application/pdf",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ],
        // Engine admission limits; native document extraction is not promised.
        max_bytes: 20 * 1024 * 1024,
        max_count: 20,
        transport: "file_path",
      },
      CODEX_TURN_AUDIO_INPUT,
    ],
    // Requested exactly on the app-server transport, and admitted only after the
    // serving app-server lists the model with it and the thread echoes it
    // (reasoning-mode.ts); never ranked onto another level.
    reasoning_modes: ["persistent"],
  });
