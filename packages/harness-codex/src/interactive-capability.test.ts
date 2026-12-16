import { expect, it } from "vitest";
import { createCodexAdapter } from "./index.js";

it.each([true, false])(
  "declares interactive only for app-server transport: %s",
  async (appServer) => {
    const adapter = createCodexAdapter({
      detectVersion: async () => "fixture",
      hasApiKey: () => false,
      probeLogin: async () => ({ authed: true, method: "chatgpt", probeError: null }),
      probeEfforts: async () => null,
      ...(appServer ? {} : { runCliHarness: async function* () {} }),
    });
    const manifest = await adapter.discover();
    expect(manifest.capabilities.interactive).toBe(appServer);
    if (appServer)
      expect(manifest.capability_profile.access_control.auxiliary_writable_roots).toBe(true);
  },
);
