import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveSecret: vi.fn(),
  resolveSelectedProgramAsync: vi.fn(),
}));

vi.mock("@claudexor/secrets", () => ({ resolveSecret: mocks.resolveSecret }));
vi.mock("@claudexor/core", async (original) => ({
  ...(await original<object>()),
  resolveSelectedProgramAsync: mocks.resolveSelectedProgramAsync,
}));

import { createOpenCodeAdapter } from "./index.js";

const KEY_ENV = ["OPENCODE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"] as const;

describe("opencode doctor exact auth-source readiness", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    for (const name of KEY_ENV) delete process.env[name];
    mocks.resolveSecret.mockReset().mockReturnValue(null);
    mocks.resolveSelectedProgramAsync
      .mockReset()
      .mockResolvedValue({ versionOutput: "opencode 1.2.3" });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("reports a present exact api_key_env source as available but unverified without a paid smoke", async () => {
    const secret = `sk-${"o".repeat(48)}`;
    const report = await createOpenCodeAdapter().doctor({
      cwd: "/repo",
      authSource: "api_key_env",
      env: { OPENCODE_API_KEY: secret },
    });

    expect(report.status).toBe("degraded");
    expect(report.auth_sources).toEqual([
      {
        source: "api_key_env",
        availability: "available",
        verification: "not_run",
        detail: "credential source is present; verification requires an isolated capability smoke",
      },
    ]);
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it("reports a missing exact api_key_env source as unavailable but unverified", async () => {
    const report = await createOpenCodeAdapter().doctor({
      cwd: "/repo",
      authSource: "api_key_env",
    });

    expect(report.status).toBe("unavailable");
    expect(report.auth_sources).toEqual([
      {
        source: "api_key_env",
        availability: "unavailable",
        verification: "not_run",
        detail: "no provider API key is configured",
      },
    ]);
  });

  it.each([true, false])(
    "returns unsupported-source evidence without consulting keys (ambient key: %s)",
    async (present) => {
      if (present) process.env.OPENCODE_API_KEY = `sk-${"x".repeat(48)}`;
      const read = vi.fn(() => (present ? "fixture-key" : undefined));
      const report = await createOpenCodeAdapter().doctor({
        cwd: "/repo",
        authSource: "native_session",
        env: {
          get OPENCODE_API_KEY() {
            return read();
          },
        },
      });
      expect(read).not.toHaveBeenCalled();

      expect(report.enabled_intents).toEqual([]);
      expect(report.auth_sources).toEqual([
        {
          source: "native_session",
          availability: "unavailable",
          verification: "not_run",
          detail: "opencode does not support native_session",
        },
      ]);
      expect(mocks.resolveSecret).not.toHaveBeenCalled();
      expect(JSON.stringify(report)).not.toContain("api_key_env");
    },
  );

  it("preserves exact key availability evidence when the CLI itself is missing", async () => {
    process.env.OPENAI_API_KEY = `sk-${"m".repeat(48)}`;
    mocks.resolveSelectedProgramAsync.mockResolvedValueOnce({ versionOutput: null });

    const report = await createOpenCodeAdapter().doctor({
      cwd: "/repo",
      authSource: "api_key_env",
    });

    expect(report.status).toBe("unavailable");
    expect(report.auth_sources).toEqual([
      {
        source: "api_key_env",
        availability: "available",
        verification: "not_run",
        detail: "credential source is present; verification requires an isolated capability smoke",
      },
    ]);
    expect(report.reasons).toContain(
      "opencode not found (install OpenCode or set CLAUDEXOR_OPENCODE_BIN)",
    );
  });

  it("redacts secret-like vendor output before it enters doctor evidence", async () => {
    const leakedSecret = `ghp_${"z".repeat(36)}`;
    process.env.OPENCODE_API_KEY = `sk-${"r".repeat(48)}`;
    mocks.resolveSelectedProgramAsync.mockResolvedValueOnce({
      versionOutput: `opencode 1.2.3 ${leakedSecret}`,
    });

    const report = await createOpenCodeAdapter().doctor({
      cwd: "/repo",
      authSource: "api_key_env",
    });

    expect(JSON.stringify(report)).not.toContain(leakedSecret);
    expect(report.checks.find((check) => check.id === "installed")?.detail).toContain("[redacted]");
  });
});

describe("opencode manifest access profiles", () => {
  beforeEach(() => {
    mocks.resolveSecret.mockReset().mockReturnValue(null);
    mocks.resolveSelectedProgramAsync
      .mockReset()
      .mockResolvedValue({ versionOutput: "opencode 1.2.3" });
  });

  it("declares only trusted full and inherit-native", async () => {
    const manifest = await createOpenCodeAdapter().discover();
    expect(manifest.access_profiles_supported).toEqual(["full", "inherit_native"]);
  });
});
