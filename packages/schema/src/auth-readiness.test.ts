import { describe, expect, it } from "vitest";
import {
  ControlAuthReadinessRefreshRequest,
  ControlAuthReadinessRefreshResponse,
  ControlSetupJobCreateRequest,
} from "./index.js";

describe("exact auth readiness contracts", () => {
  it("accepts only a typed exact auth request and source", () => {
    const request = { authRequest: "subscription", source: "native_session" };
    expect(ControlAuthReadinessRefreshRequest.parse(request)).toEqual(request);
    for (const change of [{ fresh: true }, { authRequest: "invalid" }, { source: "invalid" }]) {
      expect(() => ControlAuthReadinessRefreshRequest.parse({ ...request, ...change })).toThrow();
    }
  });

  it("requires the returned readiness evidence to match the requested source", () => {
    const base = {
      harnessId: "claude",
      authRequest: "subscription" as const,
      requestedSource: "native_session" as const,
      observedAt: "2026-07-14T00:00:00.000Z",
    };
    expect(
      ControlAuthReadinessRefreshResponse.parse({
        ...base,
        readiness: {
          source: "native_session",
          availability: "available",
          verification: "passed",
        },
      }).readiness.verification,
    ).toBe("passed");
    expect(() =>
      ControlAuthReadinessRefreshResponse.parse({
        ...base,
        readiness: {
          source: "api_key_env",
          availability: "available",
          verification: "passed",
        },
      }),
    ).toThrow(/must match the exact requested source/);
  });
});

describe("native-login setup boundary", () => {
  it("admits only exact-subscription login for managed native harnesses", () => {
    for (const harness of ["codex", "claude"] as const) {
      expect(
        ControlSetupJobCreateRequest.parse({
          harness,
          action: "login",
          authRequest: "subscription",
        }),
      ).toEqual({
        harness,
        action: "login",
        authRequest: "subscription",
        transport: "daemon",
      });
    }

    expect(
      ControlSetupJobCreateRequest.parse({
        harness: "codex",
        action: "login",
        authRequest: "subscription",
        loginFlow: "browser_redirect",
        transport: "client_pty",
      }).transport,
    ).toBe("client_pty");
    for (const loginFlow of [undefined, "device_auth", "browser_callback"] as const) {
      expect(() =>
        ControlSetupJobCreateRequest.parse({
          harness: "codex",
          action: "login",
          authRequest: "subscription",
          ...(loginFlow ? { loginFlow } : {}),
          transport: "client_pty",
        }),
      ).toThrow(/client_pty requires loginFlow browser_redirect/);
    }

    for (const request of [
      { harness: "codex", action: "login", authRequest: "auto" },
      { harness: "codex", action: "login", authRequest: "api_key" },
      { harness: "opencode", action: "login", authRequest: "subscription" },
      { harness: "codex", action: "doctor", authRequest: "subscription" },
      { harness: "codex", action: "store_key", authRequest: "subscription" },
    ]) {
      expect(() => ControlSetupJobCreateRequest.parse(request)).toThrow();
    }
  });
});
