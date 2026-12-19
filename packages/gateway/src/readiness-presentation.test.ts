import { describe, expect, it } from "vitest";
import { normalizeReadiness } from "./readiness-presentation.js";

describe("normalizeReadiness (W4.7)", () => {
  it("presents the known check kinds and titles in report order", () => {
    const rows = normalizeReadiness({
      checks: ["installed", "api_key", "provider_auth", "isolated_smoke", "structured_output"].map(
        (id) => ({ id, status: "pass" as const }),
      ),
      authSources: [],
      configuredModel: null,
      configuredModelCheck: null,
    });
    expect(rows.map((row) => [row.id, row.kind, row.title])).toEqual([
      ["installed", "binary", "Installed"],
      ["api_key", "auth", "API key"],
      ["provider_auth", "auth", "Provider login"],
      ["isolated_smoke", "smoke", "Isolated API-key smoke"],
      ["structured_output", "probe", "Structured output"],
    ]);
  });

  it("degrades an UNKNOWN probe id honestly: generic probe, humanized name", () => {
    const rows = normalizeReadiness({
      checks: [{ id: "future_native_probe", status: "fail", detail: "boom" }],
      authSources: [],
      configuredModel: null,
      configuredModelCheck: null,
    });
    expect(rows).toEqual([
      {
        id: "future_native_probe",
        kind: "probe",
        title: "Future native probe",
        status: "fail",
        detail: "boom",
      },
    ]);
  });

  it("maps auth sources: verified passes, failed fails, everything else skips with honest detail", () => {
    const rows = normalizeReadiness({
      checks: [],
      authSources: [
        { source: "native_session", availability: "available", verification: "passed" },
        { source: "oauth_token_env", availability: "available", verification: "not_run" },
        { source: "api_key_env", availability: "unavailable", verification: "not_run" },
      ],
      configuredModel: null,
      configuredModelCheck: null,
    });
    expect(rows.map((r) => [r.id, r.kind, r.status, r.detail])).toEqual([
      ["auth_source:native_session", "auth", "pass", null],
      ["auth_source:oauth_token_env", "auth", "skip", "present, not verified"],
      ["auth_source:api_key_env", "auth", "skip", "not configured"],
    ]);
    expect(rows.map((r) => r.title)).toEqual(["Native session", "Setup token", "API key"]);
    const failed = normalizeReadiness({
      checks: [],
      authSources: [
        {
          source: "native_session",
          availability: "available",
          verification: "failed",
          detail: "session expired",
        },
        { source: "api_key_env", availability: "unknown", verification: "not_run" },
      ],
      configuredModel: null,
      configuredModelCheck: null,
    });
    expect(failed).toMatchObject([
      { id: "auth_source:native_session", status: "fail", detail: "session expired" },
      { id: "auth_source:api_key_env", status: "skip", detail: "availability unknown" },
    ]);
  });

  it("renders the configured-model verdict as a row only when a model is configured", () => {
    expect(
      normalizeReadiness({
        checks: [],
        authSources: [],
        configuredModel: null,
        configuredModelCheck: null,
      }),
    ).toEqual([]);
    const rejected = normalizeReadiness({
      checks: [],
      authSources: [],
      configuredModel: "model-x",
      configuredModelCheck: { status: "rejected", message: "model-x is not in the truth source" },
    });
    expect(rejected).toEqual([
      {
        id: "configured_model",
        kind: "model",
        title: "Configured model",
        status: "fail",
        detail: "model-x is not in the truth source",
      },
    ]);
    const ok = normalizeReadiness({
      checks: [],
      authSources: [],
      configuredModel: "model-x",
      configuredModelCheck: { status: "ok" },
    });
    expect(ok[0]).toMatchObject({ status: "pass", detail: "model-x" });
    // An advisory harness admitted a model its list lacks: pass, note beside it.
    const unverified = normalizeReadiness({
      checks: [],
      authSources: [],
      configuredModel: "model-x",
      configuredModelCheck: {
        status: "ok",
        message: 'model "model-x" is not in this harness\'s manifest known-model list; forwarded',
      },
    });
    expect(unverified[0]).toMatchObject({
      status: "pass",
      detail:
        'model-x: model "model-x" is not in this harness\'s manifest known-model list; forwarded',
    });
  });
});
