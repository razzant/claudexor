import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  modelCatalogFailureText,
  readModelCatalog,
  withDispatchModelCatalog,
} from "@claudexor/core";
import { CredentialProfile, HarnessModel, HarnessRunSpec } from "@claudexor/schema";

// Hermetic secrets: only refs a test stores resolve; nothing reads this machine.
const secrets = vi.hoisted(() => new Map<string, string>());
vi.mock("@claudexor/secrets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@claudexor/secrets")>()),
  resolveSecret: vi.fn((ref: string) => secrets.get(ref) ?? null),
}));

import { resolveSecret } from "@claudexor/secrets";
import { apiKeyFingerprint } from "./catalog.js";
import { createRawApiAdapter } from "./index.js";

const ORIGINAL_ENV = { ...process.env };
const ROUTER = { id: "openrouter", baseUrl: "https://router.test/api/v1", keyEnv: "ROUTER_KEY" };
/** What every read made with `key` names: that key's fingerprint at this endpoint. */
const sentWith = (key: string) => ({
  credential: { fingerprint: apiKeyFingerprint(ROUTER.baseUrl, key) },
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function catalogOrChat(_url: string, init?: RequestInit) {
  return init?.method === "POST"
    ? json({ model: "vendor/a", choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })
    : json({ data: [{ id: "vendor/a" }] });
}

function stubFetch(answer: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => answer(url, init));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function authorizationOf(fetchMock: ReturnType<typeof stubFetch>, call = 0): string {
  const init = fetchMock.mock.calls[call]?.[1];
  return (init?.headers as Record<string, string>).authorization;
}

const profile = CredentialProfile.parse({
  profile_id: "router-work",
  harness_id: "openrouter",
  display_name: "Work key",
  credential_kind: "api_key",
  secret_ref: "openrouter:work",
});

beforeEach(() => {
  delete process.env.ROUTER_KEY;
  secrets.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...ORIGINAL_ENV };
});

describe("raw-api typed catalog read (#393)", () => {
  it("lists a successful catalog with its metadata, and an empty one as an empty catalog", async () => {
    process.env.ROUTER_KEY = "sk-env";
    stubFetch(() =>
      json({
        data: [
          {
            id: "vendor/vision",
            name: "Vision",
            context_length: 200000,
            architecture: { input_modalities: ["text", "image"] },
            top_provider: { max_completion_tokens: 32000 },
          },
          { id: "vendor/plain" },
          {
            id: "openai/gpt-4o",
            name: "GPT-4o",
            context_length: 128000,
            architecture: { input_modalities: ["text", "image", "file"] },
            top_provider: { context_length: 64000, max_completion_tokens: 16384 },
          },
        ],
      }),
    );
    const adapter = createRawApiAdapter(ROUTER);
    const read = await adapter.modelCatalog!({ cwd: "/repo" });
    expect(read).toEqual({
      status: "listed",
      models: [
        {
          id: "vendor/vision",
          label: "Vision",
          context_window: 200000,
          routes: null,
          input_modalities: ["text", "image"],
          max_output_tokens: 32000,
        },
        // Unknown metadata is absent, never an empty or invented claim.
        { id: "vendor/plain", label: null, context_window: null, routes: null },
        {
          id: "openai/gpt-4o",
          label: "GPT-4o",
          context_window: 128000,
          routes: null,
          input_modalities: ["text", "image", "file"],
          max_output_tokens: 16384,
        },
      ],
      ...sentWith("sk-env"),
    });
    if (read.status === "listed") for (const row of read.models) HarnessModel.parse(row);

    stubFetch(() => json({ data: [] }));
    expect(await adapter.modelCatalog!({ cwd: "/repo" })).toEqual({
      status: "listed",
      models: [],
      ...sentWith("sk-env"),
    });
    expect(await readModelCatalog(adapter, { cwd: "/repo" })).toEqual({
      status: "listed",
      models: [],
      failSoft: false,
      sourceProgram: null,
      ...sentWith("sk-env"),
    });
    stubFetch(() => json({ data: [], total_count: 0, links: { next: null } }));
    expect(await adapter.modelCatalog!()).toMatchObject({ status: "listed", models: [] });
    stubFetch(() => json({ data: [{ id: "vendor/a" }], total_count: 1, links: { next: null } }));
    expect(await adapter.modelCatalog!()).toMatchObject({
      status: "listed",
      models: [{ id: "vendor/a" }],
    });
  });

  it.each([
    [401, "auth_rejected"],
    [403, "auth_rejected"],
    [500, "http_status"],
    [503, "http_status"],
  ] as const)("types HTTP %s as %s with its status", async (status, cause) => {
    process.env.ROUTER_KEY = "sk-env";
    stubFetch(() => new Response(`{"error":"status ${status}"}`, { status }));
    const adapter = createRawApiAdapter(ROUTER);
    expect(await adapter.modelCatalog!()).toEqual({
      status: "unavailable",
      failure: { cause, httpStatus: status, detail: `{"error":"status ${status}"}` },
      ...sentWith("sk-env"),
    });
    // The display projection still fails soft for a picker.
    expect(await adapter.models!()).toEqual([]);
  });

  // #172: the whole detail is masked, then cut to its 200 UTF-16 units without
  // separating the halves of an astral character.
  const token = `ghp_${"a".repeat(36)}`;
  const x = (count: number) => "x".repeat(count);
  it.each([
    {
      name: "a token straddling the cut",
      body: `${x(179)} ${token} after`,
      detail: `${x(179)} [redacted] after`,
    },
    { name: "an astral character across the cut", body: `${x(199)}😀tail`, detail: x(199) },
    {
      name: "an astral character ending at the cut",
      body: `${x(198)}😀tail`,
      detail: `${x(198)}😀`,
    },
    { name: "ASCII at the bound", body: x(200), detail: x(200) },
    { name: "ASCII above the bound", body: x(201), detail: x(200) },
  ])("masks and bounds a failed read's detail: $name", async ({ body, detail }) => {
    process.env.ROUTER_KEY = "sk-env";
    stubFetch(() => new Response(body, { status: 503 }));
    const read = await readModelCatalog(createRawApiAdapter(ROUTER), { cwd: "/repo" });
    if (read.status !== "unavailable") throw new Error("expected a failed read");
    expect(read.failure).toEqual({ cause: "http_status", httpStatus: 503, detail });
    // Every disclosure and refusal quotes the detail through this one phrase.
    expect(modelCatalogFailureText(read.failure)).toContain(`HTTP 503: ${detail})`);
  });

  it("types a timeout and a network failure without inventing a status", async () => {
    process.env.ROUTER_KEY = "sk-env";
    const adapter = createRawApiAdapter(ROUTER);
    stubFetch(() => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    expect(await adapter.modelCatalog!()).toMatchObject({
      status: "unavailable",
      failure: { cause: "timeout", httpStatus: null },
    });
    stubFetch(() => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    });
    expect(await adapter.modelCatalog!()).toEqual({
      status: "unavailable",
      failure: { cause: "network", httpStatus: null, detail: "fetch failed: ECONNREFUSED" },
      ...sentWith("sk-env"),
    });
    // undici's "fetch failed" keeps the socket error in `cause`: name its code.
    stubFetch(() => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
          code: "ECONNREFUSED",
        }),
      });
    });
    expect(await adapter.modelCatalog!()).toEqual({
      status: "unavailable",
      failure: { cause: "network", httpStatus: null, detail: "fetch failed (ECONNREFUSED)" },
      ...sentWith("sk-env"),
    });
    // A refusal before any socket (a fetch-blocked port) has a message only.
    stubFetch(() => {
      throw Object.assign(new TypeError("fetch failed"), { cause: new Error("bad port") });
    });
    expect(await adapter.modelCatalog!()).toEqual({
      status: "unavailable",
      failure: { cause: "network", httpStatus: null, detail: "fetch failed (bad port)" },
      ...sentWith("sk-env"),
    });
  });

  it.each([
    ["invalid JSON", "<html>gateway</html>", "malformed", "the answer is not JSON"],
    ["missing data", {}, "malformed", "the answer has no data array"],
    ["null response", null, "malformed", "the answer has no data array"],
    [
      "first row missing id",
      { data: [{ object: "model" }, { id: "ok" }] },
      "malformed",
      "row 0 has no string id",
    ],
    [
      "second row missing id",
      { data: [{ id: "vendor/a" }, { name: "no id" }] },
      "malformed",
      "row 1 has no string id",
    ],
    ["numeric id", { data: [{ id: "ok" }, { id: 42 }] }, "malformed", "row 1 has no string id"],
    ["null row", { data: [{ id: "ok" }, null] }, "malformed", "row 1 has no string id"],
    [
      "absolute next",
      { data: [{ id: "vendor/a" }], links: { next: "https://x/p2" } },
      "incomplete",
      "the answer is one page of a longer list (1 rows of more)",
    ],
    [
      "relative next",
      { data: [{ id: "a" }], links: { next: "/api/v1/models?offset=1" } },
      "incomplete",
      "the answer is one page of a longer list (1 rows of more)",
    ],
    [
      "count exceeds rows",
      { data: [{ id: "a" }], total_count: 2 },
      "incomplete",
      "the answer is one page of a longer list (1 rows of 2)",
    ],
    [
      "count exceeds rows despite null next",
      { data: [{ id: "vendor/a" }], total_count: 2, links: { next: null } },
      "incomplete",
      "the answer is one page of a longer list (1 rows of 2)",
    ],
    [
      "count below rows",
      { data: [{ id: "vendor/a" }, { id: "vendor/b" }], total_count: 1 },
      "malformed",
      "the answer declares 1 rows but carries 2",
    ],
    ...["1", -1, 1.5, null].map(
      (total_count) =>
        [
          `count ${JSON.stringify(total_count)}`,
          { data: [{ id: "a" }], total_count },
          "malformed",
          "total_count is not a non-negative integer",
        ] as const,
    ),
  ] as const)(
    "rejects an invalid catalog without publishing a partial list (%s)",
    async (_, body, cause, detail) => {
      process.env.ROUTER_KEY = "sk-env";
      const adapter = createRawApiAdapter(ROUTER);
      stubFetch(() => (typeof body === "string" ? new Response(body) : json(body)));
      expect(await adapter.modelCatalog!()).toEqual({
        status: "unavailable",
        failure: { cause, httpStatus: 200, detail },
        ...sentWith("sk-env"),
      });
      expect(await adapter.models!()).toEqual([]);
    },
  );

  it("types a missing credential without touching the network", async () => {
    const fetchMock = stubFetch(() => json({ data: [] }));
    expect(await createRawApiAdapter(ROUTER).modelCatalog!()).toEqual({
      status: "unavailable",
      failure: {
        cause: "no_credential",
        httpStatus: null,
        detail: "openrouter: ROUTER_KEY not set",
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads the catalog with the SELECTED profile's key, the same one run() sends", async () => {
    process.env.ROUTER_KEY = "sk-ambient";
    secrets.set("openrouter:work", "sk-profile");
    const fetchMock = stubFetch(catalogOrChat);
    const adapter = createRawApiAdapter(ROUTER);
    await adapter.models!({ cwd: "/repo", credentialProfile: profile });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://router.test/api/v1/models");
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("GET");
    expect(authorizationOf(fetchMock, 0)).toBe("Bearer sk-profile");
    for await (const _event of adapter.run(
      HarnessRunSpec.parse({
        session_id: "profile-run",
        intent: "explain",
        prompt: "hi",
        cwd: "/repo",
        credential_profile: profile,
        model_hint: "vendor/a",
      }),
    )) {
      /* consume */
    }
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://router.test/api/v1/chat/completions");
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("POST");
    expect(authorizationOf(fetchMock, 1)).toBe("Bearer sk-profile");
    // Without a profile both use the instance's own default credential.
    await adapter.models!({ cwd: "/repo" });
    expect(authorizationOf(fetchMock, 2)).toBe("Bearer sk-ambient");
    // Each read names the key it sent, so one profile id is never one key.
    const named = await adapter.modelCatalog!({ cwd: "/repo", credentialProfile: profile });
    expect(named).toMatchObject(sentWith("sk-profile"));
    secrets.set("openrouter:work", "sk-profile-replaced");
    const replaced = await adapter.modelCatalog!({ cwd: "/repo", credentialProfile: profile });
    expect(replaced).toMatchObject(sentWith("sk-profile-replaced"));
    expect(authorizationOf(fetchMock, 4)).toBe("Bearer sk-profile-replaced");
    expect(replaced.credential?.fingerprint).not.toBe(named.credential?.fingerprint);
    expect(await adapter.modelCatalog!({ cwd: "/repo" })).toMatchObject(sentWith("sk-ambient"));
  });

  it("run() sends the key its spawn's dispatch read checked, for that instance and profile only", async () => {
    secrets.set("openrouter:work", "sk-checked");
    const fetchMock = stubFetch(catalogOrChat);
    const adapter = createRawApiAdapter(ROUTER);
    const spec = (credentialProfile?: CredentialProfile) =>
      HarnessRunSpec.parse({
        session_id: "checked-key",
        intent: "explain",
        prompt: "hi",
        cwd: "/repo",
        model_hint: "vendor/a",
        ...(credentialProfile ? { credential_profile: credentialProfile } : {}),
      });
    const sentBy = async (runner: typeof adapter, run: HarnessRunSpec) => {
      const before = fetchMock.mock.calls.length;
      for await (const _event of runner.run(run)) {
        /* consume */
      }
      expect(fetchMock.mock.calls.slice(before)).toEqual([
        [
          "https://router.test/api/v1/chat/completions",
          expect.objectContaining({ method: "POST" }),
        ],
      ]);
      return authorizationOf(fetchMock, before);
    };
    const read = await adapter.modelCatalog!({ cwd: "/repo", credentialProfile: profile });
    secrets.set("openrouter:work", "sk-replaced"); // after the check, before the request
    expect(await sentBy(adapter, withDispatchModelCatalog(spec(profile), read))).toBe(
      "Bearer sk-checked",
    );
    // Without that read the key resolves now; another profile's read binds nothing.
    expect(await sentBy(adapter, spec(profile))).toBe("Bearer sk-replaced");
    secrets.set("openrouter:other", "sk-other");
    const other = CredentialProfile.parse({
      ...profile,
      profile_id: "router-other",
      secret_ref: "openrouter:other",
    });
    expect(await sentBy(adapter, withDispatchModelCatalog(spec(other), read))).toBe(
      "Bearer sk-other",
    );
    // Nor does another instance's read of its default key.
    process.env.ROUTER_KEY = "sk-ambient";
    process.env.ROUTER_B_KEY = "sk-b";
    const ambient = await adapter.modelCatalog!({ cwd: "/repo" });
    const b = createRawApiAdapter({ ...ROUTER, id: "router-b", keyEnv: "ROUTER_B_KEY" });
    expect(await sentBy(b, withDispatchModelCatalog(spec(), ambient))).toBe("Bearer sk-b");
    // The checked key itself is not on the read, nor on any copy of it.
    for (const view of [
      JSON.stringify(read),
      inspect(read, { depth: 9, showHidden: true }),
      JSON.stringify(structuredClone(read)),
      JSON.stringify({ ...read }),
    ])
      expect(view).not.toContain("sk-checked");
  });

  it("skips a fenced slot and checks a missing profile secret without fetching", async () => {
    process.env.ROUTER_KEY = "sk-ambient";
    secrets.set("raw:work", "fixture-other");
    const fetchMock = stubFetch(() => json({ data: [] }));
    const adapter = createRawApiAdapter(ROUTER);
    const fenced = CredentialProfile.parse({ ...profile, secret_ref: "raw:work" });
    expect(await adapter.modelCatalog!({ cwd: "/repo", credentialProfile: fenced })).toMatchObject({
      status: "unavailable",
      failure: { cause: "no_credential", detail: expect.stringContaining("instance fence") },
    });
    expect(resolveSecret).not.toHaveBeenCalled();
    expect(await adapter.modelCatalog!({ cwd: "/repo", credentialProfile: profile })).toMatchObject(
      {
        status: "unavailable",
        failure: { cause: "no_credential", detail: expect.stringContaining("is not stored") },
      },
    );
    expect(resolveSecret).toHaveBeenCalledExactlyOnceWith("openrouter:work");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
