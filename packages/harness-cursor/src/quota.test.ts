import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialProfile } from "@claudexor/schema";
import { readCursorDashboard, CursorDashboardError } from "./quota.js";
const roots: string[] = [];
afterEach(
  () => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })),
  0,
); // synchronous removal: no deadline (#376, see vitest.setup.ts)
function store(sub = "fixture", cachedSub = sub, platform: NodeJS.Platform = process.platform) {
  const root = mkdtempSync(join(process.env.CLAUDEXOR_CONFIG_DIR!, "cursor-dashboard-"));
  roots.push(root);
  mkdirSync(join(root, ".cursor"));
  const authDir =
    platform === "win32"
      ? join(root, "AppData", "Roaming", "Cursor")
      : platform === "darwin"
        ? join(root, ".cursor")
        : join(root, ".config", "cursor");
  mkdirSync(authDir, { recursive: true });
  const token = `fixture.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.fixture`;
  writeFileSync(join(authDir, "auth.json"), JSON.stringify({ accessToken: token }));
  writeFileSync(
    join(root, ".cursor", "cli-config.json"),
    JSON.stringify({ authInfo: { authId: cachedSub } }),
  );
  const profile = CredentialProfile.parse({
    profile_id: "fixture",
    display_name: "fixture",
    harness_id: "cursor",
    credential_kind: "config_dir_login",
    isolation_locator: root,
  });
  return { root, profile, token, authPath: join(authDir, "auth.json") };
}
describe("Cursor scoped dashboard transport (synthetic auth only)", () => {
  it.each(["darwin", "linux", "win32", undefined] as const)(
    "binds one request to the named vendor store (%s layout, synthetic)",
    async (platform) => {
      const { profile, token, authPath } = store("vendor-subject", "vendor-subject", platform);
      const before = readFileSync(authPath);
      const body = platform === undefined ? { individualUsage: {} } : {};
      const request = vi.fn<typeof fetch>(
        async () =>
          new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }),
      );
      const data =
        platform === undefined
          ? await readCursorDashboard(profile, request)
          : await readCursorDashboard(profile, request, platform);
      expect(request).toHaveBeenCalledOnce();
      const [url, options] = request.mock.calls[0]!;
      expect(url).toBe("https://cursor.com/api/usage-summary");
      expect(options).toMatchObject({
        redirect: "error",
        headers: {
          Cookie: `WorkosCursorSessionToken=${encodeURIComponent("vendor-subject::" + token)}`,
        },
      });
      expect(readFileSync(authPath)).toEqual(before);
      expect(data).toEqual(body);
    },
  );
  it("a mismatch between token subject and stored authId makes no request", async () => {
    const { profile } = store("one", "two");
    const request = vi.fn<typeof fetch>();
    await expect(readCursorDashboard(profile, request)).rejects.toThrow(
      "credential_binding_unavailable",
    );
    expect(request).not.toHaveBeenCalled();
  });
  it.each([
    {
      kind: "unauthorized",
      reason: "http_refused",
      status: 401,
      message: "cursor_dashboard_http_refused_401",
    },
    {
      kind: "redirect",
      reason: "http_refused",
      status: 302,
      message: "cursor_dashboard_http_refused_302",
    },
    {
      kind: "html",
      reason: "invalid_content_type",
      status: null,
      message: "cursor_dashboard_invalid_content_type",
    },
    {
      kind: "network",
      reason: "transport_failed",
      status: null,
      message: "cursor_dashboard_transport_failed",
    },
  ])(
    "reports $kind without copying provider data into diagnostics",
    async ({ kind, reason, status, message }) => {
      const { profile, token } = store();
      const request = vi.fn<typeof fetch>(async () => {
        if (kind === "network") throw new Error(token);
        if (kind === "html")
          return new Response(token, { headers: { "content-type": "text/html" } });
        return new Response(token, { status: status! });
      });
      const read = readCursorDashboard(profile, request);
      await expect(read).rejects.toBeInstanceOf(CursorDashboardError);
      await expect(read).rejects.toMatchObject({ reason, status, message });
      expect(request).toHaveBeenCalledOnce();
    },
  );
});
