import { afterEach, describe, expect, it, vi } from "vitest";
import { assertNoPluginArtifactSkew } from "./plugin-skew.js";

afterEach(() => vi.unstubAllEnvs());

describe("host-resolved plugin binding format", () => {
  it("accepts a supported dynamic runtime change without forging its generator version", () => {
    vi.stubEnv("CLAUDEXOR_HOST_BINDING_VERSION", "1");
    vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "external");
    vi.stubEnv("CLAUDEXOR_ROOT_MODE", "explicit");
    vi.stubEnv("CLAUDEXOR_PLUGIN_VERSION", "0.1.0");
    expect(() => assertNoPluginArtifactSkew("4.0.0")).not.toThrow();
    expect(process.env.CLAUDEXOR_PLUGIN_VERSION).toBe("0.1.0");
  });

  it("refuses unsupported formats with a typed error", () => {
    vi.stubEnv("CLAUDEXOR_HOST_BINDING_VERSION", "2");
    expect(() => assertNoPluginArtifactSkew("4.0.0")).toThrow(
      expect.objectContaining({ code: "host_binding_unsupported" }),
    );
  });

  it.each([
    ["CLAUDEXOR_DAEMON_OWNER", "standalone"],
    ["CLAUDEXOR_ROOT_MODE", ""],
    ["CLAUDEXOR_CONFIG_DIR", "relative"],
  ])("rejects a dynamic binding with an invalid %s", (key, value) => {
    vi.stubEnv("CLAUDEXOR_HOST_BINDING_VERSION", "1");
    vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "external");
    vi.stubEnv("CLAUDEXOR_ROOT_MODE", "explicit");
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", process.cwd());
    vi.stubEnv(key, value);
    expect(() => assertNoPluginArtifactSkew("4.0.0")).toThrow(
      expect.objectContaining({ code: "host_binding_invalid" }),
    );
  });
});
