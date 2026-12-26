import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import AjvModule from "ajv";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DaemonControlApiServer,
  OPERATION_CATALOG,
  type DaemonFacadeClient,
} from "@claudexor/control-api";
import { defaultClaudexorTools } from "@claudexor/mcp-server";
import {
  ControlCredentialProfilesResponse,
  ControlCredentialProfilesSnapshotResponse,
} from "@claudexor/schema";

// Real loopback consumers of the additive Accounts read: the control route, the
// CLI commands over their real daemonGet/controlApiFetch HTTP path, and the MCP
// accounts query, against a current daemon, an older daemon that predates the
// route (404) and a daemon whose auxiliary read fails (500). Only daemon
// discovery is pointed at the loopback server.

const target = vi.hoisted(() => ({ addr: { baseUrl: "", token: "fixture" } }));
vi.mock("./daemon-run.js", async (original) => ({
  ...(await original<typeof import("./daemon-run.js")>()),
  ensureDaemon: async () => ({ addr: target.addr }),
  connectDaemonIfRunning: async () => ({ addr: target.addr }),
}));
const { accountsCommandWithDeps, profilesCommandWithDeps } =
  await import("./credential-commands.js");
const { catalogQuery } = await import("./mcp-catalog-query.js");
const { parseArgs } = await import("./args.js");

const Ajv = AjvModule.default ?? (AjvModule as unknown as typeof AjvModule.default);

const profile = {
  profile_id: "work",
  harness_id: "claude",
  display_name: "Work",
  credential_kind: "config_dir_login",
  isolation_locator: "/tmp/claudexor-routing-read/claude-work",
  secret_ref: null,
  enabled: true,
  created_at: null,
};
const status = {
  profile_id: "work",
  harness_id: "claude",
  availability: "available",
  verification: "passed",
};
const pools = [
  {
    harness_id: "claude",
    next_up: { kind: "none", reason: "no enabled account is ready (work: probe unanswered)" },
  },
  { harness_id: "codex", next_up: { kind: "api_key_route" } },
];
const listing = ControlCredentialProfilesResponse.parse({
  profiles: [{ profile, status, identity: null }],
  harnessAccounts: [],
  accountPools: pools,
});
const snapshot = ControlCredentialProfilesSnapshotResponse.parse({
  ...listing,
  harnesses: [{ id: "claude", status: "ok" }],
  git: { status: "available", version: null, detail: null, remediation: null },
  quota: { snapshots: [], refreshed_at: null },
  quotaEventCursor: "q-1",
});
const evidence = {
  capabilities: [
    {
      harness_id: "claude",
      profile_id: "work",
      requested_model: "unsupported-model",
      account_fingerprint: "work-identity",
      provider_reason: "Model unavailable for this account. " + "More detail. ".repeat(20),
      observed_at: "2026-10-13T08:00:00.000Z",
      expires_at: "2026-10-13T12:00:00.000Z",
      state: "probe_due",
    },
    {
      harness_id: "claude",
      profile_id: "another-account",
      requested_model: "other-account-model",
      account_fingerprint: null,
      provider_reason: "Not supported",
      observed_at: "2026-10-13T08:00:00.000Z",
      expires_at: "2099-01-01T00:00:00.000Z",
      state: "confirmed",
    },
  ],
  refusals: [
    {
      harness_id: "claude",
      profile_id: "work",
      requested_model: "claude-opus-5-5",
      observed_at: "2026-10-13T08:00:00.000Z",
      expires_at: "2099-01-01T00:00:00.000Z",
    },
    {
      harness_id: "claude",
      profile_id: "work",
      requested_model: "expired-model",
      observed_at: "2020-01-01T00:00:00.000Z",
      expires_at: "2020-01-01T01:00:00.000Z",
    },
  ],
  lastService: [
    {
      harness_id: "claude",
      profile_id: "work",
      requested_model: null,
      observed_at: "2026-10-13T07:00:00.000Z",
    },
  ],
};

/** Model-scoped credential refusals, served only to a client that asks (#200). */
const credentialUnusable = [
  {
    harness_id: "claude",
    profile_id: "work",
    model: "claude-fable-5-1",
    code: "capability_refused",
    detail: "model_not_found",
    observed_at: "2026-10-13T08:30:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
  },
  {
    harness_id: "claude",
    profile_id: "another-account",
    model: "other-account-refused-model",
    code: "capability_refused",
    detail: "model_not_found",
    observed_at: "2026-10-13T08:30:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
  },
  {
    harness_id: "claude",
    profile_id: "work",
    model: "expired-refused-model",
    code: "capability_refused",
    detail: "model_not_found",
    observed_at: "2020-01-01T00:00:00.000Z",
    expires_at: "2020-01-01T01:00:00.000Z",
  },
];
/** Soft overload observations and duplicate identities, served only to a client that asks. */
const overloads = [
  {
    harness_id: "claude",
    profile_id: "work",
    requested_model: "claude-opus-5-5",
    account_fingerprint: "fp-work",
    cause: "overload" as const,
    observed_at: "2026-10-13T08:40:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
  },
];
const duplicateIdentities = [
  {
    harness_id: "claude",
    account_fingerprint: "fp-work",
    profile_ids: ["work", "work-alias"],
  },
];
/** The current service: every opt-in field only when its query asked for it. */
async function optInRead(include?: {
  capabilities?: boolean;
  credentialUnusable?: boolean;
  observations?: boolean;
}) {
  const { capabilities, ...legacy } = evidence;
  return {
    ...legacy,
    ...(include?.capabilities ? { capabilities } : {}),
    ...(include?.credentialUnusable ? { credentialUnusable } : {}),
    ...(include?.observations ? { overloads, duplicateIdentities } : {}),
  };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  vi.restoreAllMocks();
});

/** A current daemon: the legacy listing plus the additive read (or its failure). */
async function currentDaemon(
  read: () => Promise<unknown> = async () => evidence,
  { accountPools, settings }: { accountPools?: unknown; settings?: () => Promise<unknown> } = {},
) {
  const credentialProfiles = vi.fn(async (input?: { snapshot?: boolean }) => {
    const answer = input?.snapshot ? snapshot : listing;
    return accountPools ? { ...answer, accountPools } : answer;
  });
  const server = new DaemonControlApiServer({
    token: "fixture",
    daemon: {} as DaemonFacadeClient,
    services: { credentialProfiles, accountRoutingEvidence: vi.fn(read), settings },
  });
  const { host, port } = await server.start();
  closers.push(() => server.stop());
  target.addr = { baseUrl: `http://${host}:${port}`, token: "fixture" };
  return target.addr.baseUrl;
}

/** A 5.0.1 engine: the read accepts only its capability query and rejects any
 * other query parameter with 400, as its strict route did. */
async function capabilityOnlyDaemon() {
  const requested: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    requested.push(`${url.pathname}${url.search}`);
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/v2/credential-profiles")
      return send(200, url.searchParams.get("snapshot") === "true" ? snapshot : listing);
    if (url.pathname === "/v2/accounts/routing-evidence")
      return [...url.searchParams.keys()].every((name) => name === "includeCapabilities")
        ? send(200, evidence)
        : send(400, { code: "invalid_request", message: "unsupported query", retryable: false });
    send(404, { code: "not_found", message: `no route for ${url.pathname}`, retryable: false });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  closers.push(() => new Promise<void>((done) => server.close(() => done())));
  const { port } = server.address() as AddressInfo;
  target.addr = { baseUrl: `http://127.0.0.1:${port}`, token: "fixture" };
  return { requested };
}

/** An engine that predates the read: same listing, 404 for the new path. */
async function olderDaemon() {
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/v2/credential-profiles")
      return send(200, url.searchParams.get("snapshot") === "true" ? snapshot : listing);
    send(404, { code: "not_found", message: `no route for ${url.pathname}`, retryable: false });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  closers.push(() => new Promise<void>((done) => server.close(() => done())));
  const { port } = server.address() as AddressInfo;
  target.addr = { baseUrl: `http://127.0.0.1:${port}`, token: "fixture" };
}

/** A 4.4.0 engine: the read exists, strict and query-free, without capability rows. */
async function queryFreeDaemon() {
  const { capabilities: _rows, ...legacy } = evidence;
  const requested: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    requested.push(`${url.pathname}${url.search}`);
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/v2/credential-profiles")
      return send(200, url.searchParams.get("snapshot") === "true" ? snapshot : listing);
    if (url.pathname === "/v2/accounts/routing-evidence")
      return url.search
        ? send(400, { code: "invalid_request", message: "unsupported query", retryable: false })
        : send(200, legacy);
    send(404, { code: "not_found", message: `no route for ${url.pathname}`, retryable: false });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  closers.push(() => new Promise<void>((done) => server.close(() => done())));
  const { port } = server.address() as AddressInfo;
  target.addr = { baseUrl: `http://127.0.0.1:${port}`, token: "fixture" };
  return { legacy, requested };
}

function capture() {
  let stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as never);
  return () => stdout;
}
const headers = { authorization: "Bearer fixture", "X-Claudexor-Protocol-Major": "3" };
const accountsOutput = () =>
  defaultClaudexorTools(async () => ({})).find((tool) => tool.name === "claudexor_accounts")!
    .outputSchema!;

describe("GET /v2/accounts/routing-evidence on a real loopback server", () => {
  it("is advertised read-only and served strict, while the legacy listing keeps its exact shape", async () => {
    const operation = OPERATION_CATALOG.operations.find(
      (op) => op.id === "get:accounts.routing-evidence",
    );
    expect(operation).toMatchObject({
      method: "GET",
      path: "/v2/accounts/routing-evidence",
      mutability: "read_only",
      responseSchema: "ControlAccountRoutingEvidenceResponse",
    });
    const base = await currentDaemon();
    const read = await fetch(`${base}/v2/accounts/routing-evidence`, { headers });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(evidence);
    expect((await fetch(`${base}/v2/accounts/routing-evidence?model=x`, { headers })).status).toBe(
      400,
    );
    const catalog = (await (await fetch(`${base}/v2/operations`, { headers })).json()) as {
      operations: Array<{ id: string }>;
    };
    expect(catalog.operations.map((op) => op.id)).toContain("get:accounts.routing-evidence");
    for (const [path, body] of [
      ["/v2/credential-profiles", listing],
      ["/v2/credential-profiles?snapshot=true", snapshot],
    ] as const) {
      const legacy = (await (await fetch(`${base}${path}`, { headers })).json()) as object;
      expect(legacy).toEqual(body);
      expect(Object.keys(legacy)).not.toContain("routingEvidence");
    }
  });

  it("advertises the credential-refusal opt-in and serves it only to a client that asks", async () => {
    const operation = OPERATION_CATALOG.operations.find(
      (op) => op.id === "get:accounts.routing-evidence",
    );
    expect(operation?.parameters).toContainEqual(
      expect.objectContaining({
        name: "includeCredentialUnusable",
        location: "query",
        enum: ["true", "false"],
      }),
    );
    const read = vi.fn(optInRead);
    const credentialProfiles = vi.fn(async () => listing);
    const server = new DaemonControlApiServer({
      token: "fixture",
      daemon: {} as DaemonFacadeClient,
      services: { credentialProfiles, accountRoutingEvidence: read },
    });
    const { host, port } = await server.start();
    closers.push(() => server.stop());
    const base = `http://${host}:${port}/v2/accounts/routing-evidence`;
    const legacy = await fetch(base, { headers });
    expect(legacy.status).toBe(200);
    expect(Object.keys((await legacy.json()) as object).sort()).toEqual([
      "lastService",
      "refusals",
    ]);
    const asked = await fetch(`${base}?includeCredentialUnusable=true`, { headers });
    expect(asked.status).toBe(200);
    expect(((await asked.json()) as { credentialUnusable?: unknown }).credentialUnusable).toEqual(
      credentialUnusable,
    );
    const both = await fetch(`${base}?includeCapabilities=true&includeCredentialUnusable=true`, {
      headers,
    });
    expect(Object.keys((await both.json()) as object).sort()).toEqual([
      "capabilities",
      "credentialUnusable",
      "lastService",
      "refusals",
    ]);
    expect(read.mock.calls.map(([include]) => include)).toEqual([
      { capabilities: false, credentialUnusable: false, observations: false },
      { capabilities: false, credentialUnusable: true, observations: false },
      { capabilities: true, credentialUnusable: true, observations: false },
    ]);
    const obsAsked = await fetch(`${base}?includeObservations=true`, { headers });
    expect(obsAsked.status).toBe(200);
    expect(await obsAsked.json()).toMatchObject({ overloads, duplicateIdentities });
    expect((await fetch(`${base}?includeObservations=yes`, { headers })).status).toBe(400);
    expect((await fetch(`${base}?includeCredentialUnusable=yes`, { headers })).status).toBe(400);
  });
});

describe("CLI and MCP consumers of the additive read", () => {
  it("a current daemon: model-scoped refusal and last-served lines, next-up labelled as the default model's", async () => {
    await currentDaemon();
    let out = capture();
    expect(await profilesCommandWithDeps(parseArgs(["profiles"]), false)).toBe(0);
    expect(out()).toContain(
      "    recent refusal · claude-opus-5-5 · observed 2026-10-13T08:00:00.000Z",
    );
    expect(out()).toContain("    last served · default model · 2026-10-13T07:00:00.000Z");
    expect(out()).toContain(
      "    model capability · unsupported-model · probe_due · since 2026-10-13T08:00:00.000Z, next probe 2026-10-13T12:00:00.000Z · " +
        evidence.capabilities[0]!.provider_reason.slice(0, 159) +
        "…",
    );
    expect(out()).not.toContain(evidence.capabilities[0]!.provider_reason);
    expect(out()).not.toContain("other-account-model");
    expect(out()).not.toContain("expired-model");
    // The none reason and the paid route disclosure are retained, qualified.
    expect(out()).toContain(
      "pool order (default model): nothing routable (no enabled account is ready (work: probe unanswered))",
    );
    expect(out()).toContain("pool order (default model): API key (paid route)");
    vi.restoreAllMocks();
    out = capture();
    expect(await accountsCommandWithDeps(parseArgs(["accounts"]), false)).toBe(0);
    expect(out()).toContain("recent refusal · claude-opus-5-5");
    expect(out()).toContain("model capability · unsupported-model · probe_due");
    expect(out()).toContain("pool order (default model) codex: API key route");
    vi.restoreAllMocks();
    out = capture();
    expect(await accountsCommandWithDeps(parseArgs(["accounts", "--json"]), true)).toBe(0);
    expect(JSON.parse(out())).toEqual({ ...snapshot, routingEvidence: evidence });
    // MCP: the joined structured output validates against the declared output schema.
    const joined = await catalogQuery("__accounts");
    expect(joined).toEqual({ ...listing, routingEvidence: evidence });
    const validate = new Ajv({ strict: false, allErrors: true }).compile(accountsOutput());
    expect(validate(joined), JSON.stringify(validate.errors)).toBe(true);
    expect(validate(await catalogQuery("__accounts", false, { fresh: true }))).toBe(true);
    // Still strict: an invented key is not part of the contract.
    expect(validate({ ...joined, invented: true })).toBe(false);
  });

  it("names the order each next account was picked by, not what Settings says since (INV-135)", async () => {
    const accountPools = [
      { ...pools[0], order: "weekly_reset_first" },
      { ...pools[1], order: "default" },
    ];
    // Another client has turned both orders around since the listing was computed.
    const settings = vi.fn(async () => ({
      harnesses: {
        claude: { profileOrder: "default" },
        codex: { profileOrder: "weekly_reset_first" },
      },
      profileOrders: { claude: ["weekly_reset_first"], codex: ["weekly_reset_first"] },
    }));
    await currentDaemon(async () => evidence, { accountPools, settings });
    let out = capture();
    expect(await profilesCommandWithDeps(parseArgs(["profiles"]), false)).toBe(0);
    expect(out()).toContain("  pool order (default model, weekly_reset_first): nothing routable (");
    expect(out()).toContain("  pool order (default model): API key (paid route)");
    vi.restoreAllMocks();
    out = capture();
    expect(await accountsCommandWithDeps(parseArgs(["accounts"]), false)).toBe(0);
    expect(out()).toContain("  pool order (default model, weekly_reset_first) claude: none (");
    expect(out()).toContain("  pool order (default model) codex: API key route");
    expect(settings).not.toHaveBeenCalled();
    // The structured outputs carry it too, and stay valid by the MCP tool's own schema.
    const joined = await catalogQuery("__accounts");
    expect(joined["accountPools"]).toEqual(accountPools);
    const validate = new Ajv({ strict: false, allErrors: true }).compile(accountsOutput());
    expect(validate(joined), JSON.stringify(validate.errors)).toBe(true);
  });

  it("a current daemon: a model-scoped credential refusal is one dated recent-refusal line", async () => {
    await currentDaemon(optInRead);
    let out = capture();
    expect(await profilesCommandWithDeps(parseArgs(["profiles"]), false)).toBe(0);
    const refusal =
      "recent refusal · claude-fable-5-1 · capability_refused (model_not_found) · observed 2026-10-13T08:30:00.000Z, expires 2099-01-01T00:00:00.000Z";
    expect(out()).toContain(`    ${refusal}`);
    expect(out().match(/recent refusal · claude-fable-5-1/g)).toHaveLength(1);
    // The soft pre-progress mark, capability mark, overload mark and duplicate identity keep their own lines.
    expect(out()).toContain("    recent refusal · claude-opus-5-5 · observed");
    expect(out()).toContain(
      "    recent overload · claude-opus-5-5 · observed 2026-10-13T08:40:00.000Z, expires 2099-01-01T00:00:00.000Z",
    );
    expect(out()).toContain("    shared account identity · work-alias");
    expect(out()).toContain("    model capability · unsupported-model · probe_due");
    expect(out()).not.toContain("other-account-refused-model");
    expect(out()).not.toContain("expired-refused-model");
    // A model-scoped refusal never turns the whole account unavailable.
    expect(out()).toContain("work [config_dir_login] available");
    vi.restoreAllMocks();
    out = capture();
    expect(await accountsCommandWithDeps(parseArgs(["accounts"]), false)).toBe(0);
    expect(out()).toContain(refusal);
    expect(out().match(/recent refusal · claude-fable-5-1/g)).toHaveLength(1);
    vi.restoreAllMocks();
    out = capture();
    expect(await accountsCommandWithDeps(parseArgs(["accounts", "--json"]), true)).toBe(0);
    const json = JSON.parse(out()) as { routingEvidence?: { credentialUnusable?: unknown } };
    expect(json.routingEvidence?.credentialUnusable).toEqual(credentialUnusable);
    // MCP: the joined output carries the field and still validates strictly.
    const joined = await catalogQuery("__accounts");
    expect(joined).toEqual({
      ...listing,
      routingEvidence: await optInRead({
        capabilities: true,
        credentialUnusable: true,
        observations: true,
      }),
    });
    const validate = new Ajv({ strict: false, allErrors: true }).compile(accountsOutput());
    expect(validate(joined), JSON.stringify(validate.errors)).toBe(true);
  });

  it("an older daemon (404): the listing is unchanged, no new lines, no diagnostic", async () => {
    await olderDaemon();
    let out = capture();
    expect(await profilesCommandWithDeps(parseArgs(["profiles"]), false)).toBe(0);
    expect(out()).toContain("work [config_dir_login] available");
    expect(out()).not.toContain("recent refusal");
    expect(out()).not.toContain("model capability");
    expect(out()).not.toContain("routing evidence unavailable");
    vi.restoreAllMocks();
    out = capture();
    expect(await profilesCommandWithDeps(parseArgs(["profiles", "--json"]), true)).toBe(0);
    expect(JSON.parse(out())).toEqual(listing);
    const legacy = await catalogQuery("__accounts");
    expect(legacy).toEqual(listing);
    const validate = new Ajv({ strict: false }).compile(accountsOutput());
    expect(validate(legacy)).toBe(true);
  });

  it("a 4.4.0 daemon (400 to the capability query): reads again without it, no diagnostic", async () => {
    const { legacy, requested } = await queryFreeDaemon();
    const out = capture();
    expect(await profilesCommandWithDeps(parseArgs(["profiles"]), false)).toBe(0);
    expect(out()).toContain("recent refusal · claude-opus-5-5");
    expect(out()).not.toContain("model capability");
    expect(out()).not.toContain("routing evidence unavailable");
    expect(requested.filter((path) => path.startsWith("/v2/accounts/"))).toEqual([
      "/v2/accounts/routing-evidence?includeCapabilities=true&includeCredentialUnusable=true&includeObservations=true",
      "/v2/accounts/routing-evidence?includeCapabilities=true&includeCredentialUnusable=true",
      "/v2/accounts/routing-evidence?includeCapabilities=true",
      "/v2/accounts/routing-evidence",
    ]);
    expect(await catalogQuery("__accounts")).toEqual({ ...listing, routingEvidence: legacy });
  });

  it("a 5.0.1 daemon (400 to the credential-refusal query): reads again with the capability query, no diagnostic", async () => {
    const { requested } = await capabilityOnlyDaemon();
    const out = capture();
    expect(await profilesCommandWithDeps(parseArgs(["profiles"]), false)).toBe(0);
    expect(out()).toContain("recent refusal · claude-opus-5-5");
    expect(out()).toContain("model capability · unsupported-model · probe_due");
    expect(out()).not.toContain("routing evidence unavailable");
    expect(requested.filter((path) => path.startsWith("/v2/accounts/"))).toEqual([
      "/v2/accounts/routing-evidence?includeCapabilities=true&includeCredentialUnusable=true&includeObservations=true",
      "/v2/accounts/routing-evidence?includeCapabilities=true&includeCredentialUnusable=true",
      "/v2/accounts/routing-evidence?includeCapabilities=true",
    ]);
    expect(await catalogQuery("__accounts")).toEqual({ ...listing, routingEvidence: evidence });
  });

  it("an auxiliary failure (500) keeps the listing authoritative and adds one diagnostic", async () => {
    let reads = 0;
    await currentDaemon(async () => {
      reads += 1;
      throw Object.assign(new Error("account evidence store unavailable"), { status: 500 });
    });
    let out = capture();
    expect(await profilesCommandWithDeps(parseArgs(["profiles"]), false)).toBe(0);
    // A 500 is not an older engine: it is never read again without the queries.
    expect(reads).toBe(1);
    expect(out()).toContain("work [config_dir_login] available");
    expect(out().match(/routing evidence unavailable/g)).toHaveLength(1);
    vi.restoreAllMocks();
    out = capture();
    expect(await accountsCommandWithDeps(parseArgs(["accounts", "--json"]), true)).toBe(0);
    const json = JSON.parse(out()) as Record<string, unknown>;
    expect(json["profiles"]).toEqual(snapshot.profiles);
    expect(json["routingEvidence"]).toBeUndefined();
    expect(String(json["routingEvidenceProblem"])).toContain("routing evidence unavailable");
    const degraded = await catalogQuery("__accounts");
    expect(degraded["profiles"]).toEqual(listing.profiles);
    expect(String(degraded["routingEvidenceProblem"])).toContain("routing evidence unavailable");
    const validate = new Ajv({ strict: false }).compile(accountsOutput());
    expect(validate(degraded)).toBe(true);
  });
});

describe("a typed vendor refusal over the real HTTP path (#793)", () => {
  it("reaches the CLI and MCP through their opt-in header; a reader without it keeps the earlier shape", async () => {
    const agy = {
      ...profile,
      harness_id: "agy",
      isolation_locator: "/tmp/claudexor-routing-read/agy",
    };
    const refused = {
      ...status,
      harness_id: "agy",
      verification: "failed",
      verification_source: "vendor",
      verification_reason: "unsupported_location",
      detail: "Fixture vendor sentence.",
    };
    const profiles = [{ profile: agy, status: refused, identity: null }];
    const refusedListing = ControlCredentialProfilesResponse.parse({ ...listing, profiles });
    const refusedSnapshot = ControlCredentialProfilesSnapshotResponse.parse({
      ...snapshot,
      profiles,
    });
    const { verification_reason, ...legacyStatus } = refusedListing.profiles[0]!.status;
    expect(verification_reason).toBe("unsupported_location");
    const server = new DaemonControlApiServer({
      token: "fixture",
      daemon: {} as DaemonFacadeClient,
      services: {
        credentialProfiles: vi.fn(async (input?: { snapshot?: boolean }) =>
          input?.snapshot ? refusedSnapshot : refusedListing,
        ),
        accountRoutingEvidence: vi.fn(async () => evidence),
      },
    });
    const { host, port } = await server.start();
    closers.push(() => server.stop());
    target.addr = { baseUrl: `http://${host}:${port}`, token: "fixture" };
    for (const path of ["/v2/credential-profiles", "/v2/credential-profiles?snapshot=true"]) {
      const plain = await fetch(`${target.addr.baseUrl}${path}`, { headers });
      expect(((await plain.json()) as typeof listing).profiles[0]!.status).toEqual(legacyStatus);
    }
    let out = capture();
    expect(await accountsCommandWithDeps(parseArgs(["accounts"]), false)).toBe(0);
    expect(out()).toContain(
      "  agy/work: available (unsupported_location)\n    Fixture vendor sentence.",
    );
    vi.restoreAllMocks();
    out = capture();
    expect(await profilesCommandWithDeps(parseArgs(["profiles"]), false)).toBe(0);
    expect(out()).toContain(
      "  work [config_dir_login] available (unsupported_location) — Fixture vendor sentence.",
    );
    const joined = await catalogQuery("__accounts");
    expect(joined["profiles"]).toEqual(refusedListing.profiles);
    const validate = new Ajv({ strict: false, allErrors: true }).compile(accountsOutput());
    expect(validate(joined), JSON.stringify(validate.errors)).toBe(true);
  });
});
