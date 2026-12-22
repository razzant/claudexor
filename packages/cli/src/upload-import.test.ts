/** One-call import over the real control API and SQL owner, with fake discovery
 * and owned fixture mounts independent of the test storage's ancestry. */
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DaemonControlApiServer } from "@claudexor/control-api";
import { parseArgs } from "./args.js";
import { findCommand } from "./command-help.js";
import { commandFlagScopeError, commandPositionalError } from "./command-scope.js";
import { uploadCommand } from "./upload-command.js";
import { captureText } from "./test-support/command-output.js";
import * as uploads from "./upload-query.js";
import { uploadServices } from "./upload-services.js";
import {
  resourceFixture,
  type ResourceFixture,
} from "../../daemon/src/store/test-support/resource-fixture.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";

const { uploadQuery } = uploads;

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  opened: [] as string[],
  roots: [] as string[],
}));
vi.mock("@claudexor/util", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@claudexor/util")>();
  const { fixtureResourcePolicy } = await import("./test-support/fixture-resource-policy.js");
  return {
    ...actual,
    sensitiveResourcePolicy: fixtureResourcePolicy(actual.SensitiveResourcePolicy, mocks.roots),
  };
});
vi.mock("./daemon-run.js", () => ({ connectDaemonIfRunning: mocks.connect }));
vi.mock("./local-document-source.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./local-document-source.js")>();
  return {
    ...actual,
    // Every source read is observable: replays must not appear here.
    openDocumentSource: (path: string, size?: number) => {
      mocks.opened.push(path);
      return actual.openDocumentSource(path, size);
    },
  };
});

const cleanup: Array<() => Promise<void> | void> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  for (const step of cleanup.splice(0).reverse()) await step();
  return () => {
    for (const remove of ownedRemovals) remove();
    vi.restoreAllMocks();
    mocks.opened.length = 0;
    mocks.roots.length = 0;
  };
});

interface Daemon {
  f: ResourceFixture;
  base: string;
  storeId: string;
  stop(): Promise<void>;
}
async function daemon(root: string): Promise<Daemon> {
  const f = await resourceFixture(root);
  const server = new DaemonControlApiServer({
    token: "import-test",
    daemon: { enqueue: vi.fn(), status: vi.fn(), list: vi.fn(async () => []), cancel: vi.fn() },
    storeId: () => f.store.storeId,
    // The production service wiring over the real SQL resource store.
    services: uploadServices(() => f.resources),
  });
  const address = await server.start();
  const base = `http://${address.host}:${address.port}`;
  mocks.connect.mockResolvedValue({ addr: { baseUrl: base, token: "import-test" } });
  let stopping: Promise<void> | undefined;
  /** One close: a later caller gets its outcome, not a success it never saw (#376). */
  const stop = () =>
    (stopping ??= (async () => {
      await server.stop();
      await f.close();
    })());
  cleanup.push(stop);
  return { f, base, storeId: f.store.storeId!, stop };
}
function workspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cx-upload-import-")));
  mocks.roots.push(root);
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const digest = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
async function http(d: Daemon, path: string, init: RequestInit & { key?: string } = {}) {
  const response = await fetch(`${d.base}/v2${path}`, {
    ...init,
    headers: {
      authorization: "Bearer import-test",
      "x-claudexor-protocol-major": "3",
      ...(init.key ? { "idempotency-key": init.key } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}
async function failure(work: Promise<unknown>) {
  const error = await work.then(
    () => {
      throw new Error("expected a typed failure");
    },
    (caught: unknown) => caught as { code?: string; retryable?: boolean; context?: any },
  );
  return error;
}
const resources = (d: Daemon) =>
  Number((d.f.store.prepare("SELECT count(*) AS n FROM resource").get() as { n: number }).n);

describe("one-call keyed local import", () => {
  it("recovers a .weba keyed import from before automatic audio MIME labeling", async () => {
    const dir = workspace();
    const d = await daemon(join(dir, "store"));
    const path = join(dir, "voice.WEBA");
    const bytes = Buffer.from("synthetic audio bytes");
    writeFileSync(path, bytes);
    const args = { expectedStoreId: d.storeId, path, idempotencyKey: "historic" };
    // The original CLI's extension default was octet-stream; the binding has
    // no record of whether that default was originally spelled explicitly.
    const legacy = await uploadQuery("import", { ...args, mime: "application/octet-stream" });
    expect(legacy).toMatchObject({
      state: "ready",
      resource: { mime: "application/octet-stream" },
    });
    const fresh = await uploadQuery("import", { ...args, idempotencyKey: "fresh" });
    expect(fresh).toMatchObject({ state: "ready", resource: { mime: "audio/webm" } });
    expect(resources(d)).toBe(2);
    rmSync(path);
    mocks.opened.length = 0;
    expect(await uploadQuery("import", args)).toEqual(legacy);
    expect(await uploadQuery("import", { ...args, idempotencyKey: "fresh" })).toEqual(fresh);
    for (const changed of [{ mime: "audio/webm" }, { kind: "image" }, { name: "other.weba" }]) {
      expect(await failure(uploadQuery("import", { ...args, ...changed }))).toMatchObject({
        code: "idempotency_conflict",
      });
    }
    expect(mocks.opened).toEqual([]);
    expect(resources(d)).toBe(2);
  });

  it("finishes an already bound .weba upload under its legacy MIME and digest", async () => {
    const dir = workspace();
    const d = await daemon(join(dir, "store"));
    const path = join(dir, "interrupted.weba");
    const bytes = Buffer.from("test bytes");
    writeFileSync(path, bytes);
    const begun = await http(d, "/uploads/imports", {
      method: "POST",
      key: "open",
      body: JSON.stringify({
        expectedStoreId: d.storeId,
        kind: "file",
        mime: "application/octet-stream",
        name: "interrupted.weba",
        source: path,
        content: { sizeBytes: bytes.length, sha256: digest(bytes) },
      }),
    });
    expect(begun).toMatchObject({ status: 200, body: { state: "open" } });
    const completed = await uploadQuery("import", {
      expectedStoreId: d.storeId,
      path,
      idempotencyKey: "open",
    });
    expect(completed).toMatchObject({
      uploadId: begun.body.uploadId,
      state: "ready",
      resource: { mime: "application/octet-stream", sha256: digest(bytes) },
    });
    expect(resources(d)).toBe(1);
  });

  it("returns the original resource after the source changed or vanished, before any source read", async () => {
    const dir = workspace();
    const d = await daemon(join(dir, "store"));
    const path = join(dir, "brief.txt");
    const bytes = Buffer.from("first edition\n");
    writeFileSync(path, bytes);
    const identity = await uploadQuery("store_identity", {});
    expect(identity).toMatchObject({ protocolMajor: 3, storeId: d.storeId });
    const args = { expectedStoreId: d.storeId, path, idempotencyKey: "brief-1" };
    const ready = await uploadQuery("import", args);
    expect(ready).toMatchObject({
      storeId: d.storeId,
      state: "ready",
      content: { sizeBytes: bytes.length, sha256: digest(bytes) },
      resource: { kind: "file", mime: "text/plain", name: "brief.txt", sha256: digest(bytes) },
    });
    expect(mocks.opened).toEqual([path, path]);
    mocks.opened.length = 0;
    writeFileSync(path, "second edition, other length\n");
    expect(await uploadQuery("import", args)).toEqual(ready);
    rmSync(path);
    expect(await uploadQuery("import", args)).toEqual(ready);
    expect(mocks.opened).toEqual([]);
    // Other arguments under the used key: typed conflict and no new effect.
    for (const changed of [{ name: "renamed.txt" }, { path: join(dir, "other.txt") }]) {
      expect(await failure(uploadQuery("import", { ...args, ...changed }))).toMatchObject({
        code: "idempotency_conflict",
      });
    }
    expect(resources(d)).toBe(1);
    expect(mocks.opened).toEqual([]);
    // A new edition is an explicit new key.
    writeFileSync(path, "second edition\n");
    const edition = await uploadQuery("import", { ...args, idempotencyKey: "brief-2" });
    const id = (value: Record<string, unknown>) =>
      (value.resource as { resourceId: string }).resourceId;
    expect(id(edition)).not.toBe(id(ready));
  });

  it("refuses another store before touching the file", async () => {
    const dir = workspace();
    const d = await daemon(join(dir, "store"));
    const path = join(dir, "brief.txt");
    writeFileSync(path, "bytes\n");
    const wrong = "00000000-0000-4000-8000-000000000000";
    expect(
      await failure(uploadQuery("import", { expectedStoreId: wrong, path, idempotencyKey: "k" })),
    ).toMatchObject({ code: "store_mismatch" });
    expect(mocks.opened).toEqual([]);
    expect(
      await failure(
        uploadQuery("import", {
          expectedStoreId: wrong,
          path: join(dir, "missing.txt"),
          idempotencyKey: "other",
        }),
      ),
    ).toMatchObject({ code: "store_mismatch" });
    expect(resources(d)).toBe(0);
    const missing = await failure(uploadQuery("import", { path, idempotencyKey: "k" }));
    expect(missing).toBeInstanceOf(Error);
    expect(missing).toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: ["expectedStoreId"] })]),
    });
    expect(mocks.opened).toEqual([]);
  });

  it("completes accepted bytes after a lost response without the source", async () => {
    const dir = workspace();
    const d = await daemon(join(dir, "store"));
    const path = join(dir, "notes.md");
    const bytes = Buffer.from("# accepted\n");
    writeFileSync(path, bytes);
    const args = { expectedStoreId: d.storeId, path, idempotencyKey: "lost" };
    // The last replay never answers: the transfer was accepted, the response is lost.
    const realFetch = globalThis.fetch;
    let posts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/v2/uploads/imports") && ++posts === 3)
        throw new TypeError("fetch failed");
      return realFetch(input, init);
    });
    expect(await failure(uploadQuery("import", args))).toMatchObject({
      code: "upload_import_uncertain",
      retryable: true,
      context: { state: "open", content: { sha256: digest(bytes) } },
    });
    vi.mocked(globalThis.fetch).mockRestore();
    rmSync(path);
    mocks.opened.length = 0;
    const ready = await uploadQuery("import", args);
    expect(ready).toMatchObject({ state: "ready", resource: { sha256: digest(bytes) } });
    expect(mocks.opened).toEqual([]);
  });

  it("keeps an unfinished import honest when its source changed or vanished", async () => {
    const dir = workspace();
    const d = await daemon(join(dir, "store"));
    const path = join(dir, "draft.txt");
    const bytes = Buffer.from("declared bytes\n");
    writeFileSync(path, bytes);
    const body = {
      expectedStoreId: d.storeId,
      kind: "file",
      mime: "text/plain",
      name: "draft.txt",
      source: path,
      content: { sizeBytes: bytes.length, sha256: digest(bytes) },
    };
    // Another client bound the key and declared the content, then lost its bytes.
    const begun = await http(d, "/uploads/imports", {
      method: "POST",
      key: "draft",
      body: JSON.stringify(body),
    });
    expect(begun).toMatchObject({ status: 200, body: { state: "open" } });
    const args = { expectedStoreId: d.storeId, path, idempotencyKey: "draft" };
    for (const text of ["changed bytes!!\n", "replaced bytes\n"]) {
      writeFileSync(path, text);
      expect(await failure(uploadQuery("import", args))).toMatchObject({
        code: "upload_import_source_changed",
        context: { uploadId: begun.body.uploadId, state: "open", content: body.content },
      });
    }
    rmSync(path);
    expect(await failure(uploadQuery("import", args))).toMatchObject({
      code: "upload_import_source_unavailable",
      context: { uploadId: begun.body.uploadId, state: "open" },
    });
    expect(resources(d)).toBe(0);
    writeFileSync(path, bytes);
    expect(await uploadQuery("import", args)).toMatchObject({ state: "ready" });
  });

  it("replays across a daemon restart and completes a byte receipt left before the restart", async () => {
    const dir = workspace();
    const store = join(dir, "store");
    let d = await daemon(store);
    const path = join(dir, "kept.txt");
    const bytes = Buffer.from("kept across restart\n");
    writeFileSync(path, bytes);
    const done = { expectedStoreId: d.storeId, path, idempotencyKey: "done" };
    const ready = await uploadQuery("import", done);
    // An HTTP client got its PUT receipt, then the daemon stopped before its replay.
    const pendingBody = {
      expectedStoreId: d.storeId,
      kind: "file",
      mime: "text/plain",
      name: "kept.txt",
      content: { sizeBytes: bytes.length, sha256: digest(bytes) },
    };
    const begun = await http(d, "/uploads/imports", {
      method: "POST",
      key: "receipt",
      body: JSON.stringify(pendingBody),
    });
    const put = await http(d, `/uploads/${begun.body.uploadId}/bytes`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: bytes,
    });
    expect(put).toMatchObject({ status: 200, body: { state: "uploaded" } });
    await d.stop();
    rmSync(path);
    d = await daemon(store);
    mocks.opened.length = 0;
    expect(await uploadQuery("import", done)).toEqual(ready);
    const recovered = await http(d, "/uploads/imports", {
      method: "POST",
      key: "receipt",
      body: JSON.stringify(pendingBody),
    });
    expect(recovered).toMatchObject({
      status: 200,
      body: { state: "ready", storeId: d.storeId, resource: { sha256: digest(bytes) } },
    });
    expect(mocks.opened).toEqual([]);
  });
});

describe("upload CLI controls", () => {
  async function cli(command: string, ...tokens: string[]) {
    const args = parseArgs([command, ...tokens, "--json"]);
    expect(findCommand(command)?.id).toBe(command);
    expect(commandFlagScopeError(command, Object.keys(args.flags))).toBeNull();
    expect(commandPositionalError(command, args._.slice(1))).toBeNull();
    const { code, text } = await captureText(() => uploadCommand(args, true));
    expect(code, text).toBe(0);
    return JSON.parse(text) as Record<string, unknown>;
  }

  it("creates, uploads, reads, finalizes and cancels through the registered CLI verbs", async () => {
    const dir = workspace();
    const d = await daemon(join(dir, "store"));
    const path = join(dir, "note.txt");
    const bytes = Buffer.from("document");
    writeFileSync(path, bytes);
    const metadata = { kind: "file", mime: "text/plain", name: "note.txt", sizeBytes: 8 };
    const sent = vi.spyOn(globalThis, "fetch");
    const create = (key: string) =>
      cli("upload-create", "--request-json", JSON.stringify(metadata), "--idempotency-key", key);
    const started = await create("create-key");
    expect(started).toEqual({
      uploadId: expect.any(String),
      state: "open",
      receivedBytes: 0,
      expectedBytes: 8,
    });
    const id = String(started.uploadId);
    const expectedSha256 = digest(bytes);
    const status = { uploadId: id, state: "uploaded", receivedBytes: 8, expectedBytes: 8 };
    expect(await cli("upload-import-local", id, path)).toEqual({ ...status, expectedSha256 });
    expect(mocks.opened).toEqual([path]);
    expect(await cli("upload-status", id)).toEqual(status);
    const result = await cli(
      "upload-finalize",
      id,
      "--request-json",
      JSON.stringify({ expectedSha256 }),
      "--idempotency-key",
      "final-key",
    );
    expect(result).toMatchObject({
      ...metadata,
      resourceId: expect.any(String),
      sha256: expectedSha256,
    });
    const unfinished = await create("other-key");
    expect(await cli("upload-cancel", String(unfinished.uploadId))).toEqual({
      ...unfinished,
      state: "cancelled",
    });
    const url = `${d.base}/v2/uploads`;
    expect(
      sent.mock.calls.map(([url, init]) => [
        url,
        init?.method ?? "GET",
        new Headers(init?.headers).get("Idempotency-Key"),
      ]),
    ).toEqual([
      [url, "POST", "create-key"],
      [`${url}/${id}`, "GET", null],
      [`${url}/${id}/bytes`, "PUT", null],
      [`${url}/${id}`, "GET", null],
      [`${url}/${id}/finalize`, "POST", "final-key"],
      [url, "POST", "other-key"],
      [`${url}/${unfinished.uploadId}`, "DELETE", null],
    ]);
    expect(JSON.parse(String(sent.mock.calls[0]![1]?.body))).toEqual(metadata);
    expect(JSON.parse(String(sent.mock.calls[4]![1]?.body))).toEqual({ expectedSha256 });
  });

  it("uses the store identity and imports with explicit or inferred metadata", async () => {
    const dir = workspace();
    const d = await daemon(join(dir, "store"));
    const file = join(dir, "note.txt");
    const query = vi.spyOn(uploads, "uploadQuery");
    writeFileSync(file, "document");
    const sent = vi.spyOn(globalThis, "fetch");
    expect(await cli("store-identity")).toMatchObject({ storeId: d.storeId, protocolMajor: 3 });
    expect(query).toHaveBeenCalledExactlyOnceWith("store_identity", {});
    expect(sent.mock.calls).toHaveLength(1);
    expect(sent.mock.calls[0]).toMatchObject([`${d.base}/v2/handshake`, { method: "POST" }]);
    const metadata = { kind: "file", mime: "text/markdown", name: "Brief.md" };
    for (const [key, flags, expected] of [
      ["import-key", ["--request-json", JSON.stringify(metadata)], metadata],
      ["plain", [], { kind: "file", mime: "text/plain", name: "note.txt" }],
    ] as const) {
      sent.mockClear();
      const result = await cli(
        "upload-import",
        file,
        "--expected-store-id",
        d.storeId,
        "--idempotency-key",
        key,
        ...flags,
      );
      // Inferred metadata belongs to the query. The CLI must leave it unspecified.
      expect(query).toHaveBeenLastCalledWith("import", {
        expectedStoreId: d.storeId,
        idempotencyKey: key,
        path: file,
        ...(flags.length ? metadata : {}),
      });
      expect(result).toMatchObject({
        storeId: d.storeId,
        state: "ready",
        resource: { ...expected, sha256: digest(Buffer.from("document")) },
      });
      const [url, init] = sent.mock.calls[0]!;
      expect([url, init?.method, new Headers(init?.headers).get("Idempotency-Key")]).toEqual([
        `${d.base}/v2/uploads/imports`,
        "POST",
        key,
      ]);
      expect(JSON.parse(String(init?.body))).toEqual({
        ...expected,
        expectedStoreId: d.storeId,
        source: file,
      });
    }
  });

  it("keeps stage flags off unrelated commands", () => {
    expect(commandFlagScopeError("ask", ["request-json"])).toContain("--request-json");
    expect(commandFlagScopeError("upload-status", ["idempotency-key"])).toContain(
      "--idempotency-key",
    );
    expect(commandPositionalError("upload-import-local", ["u"])).toBeTruthy();
  });

  const storeId = "11111111-1111-4111-8111-111111111111";
  it.each([
    ["path", { path: "/host/other.txt" }, true],
    ["expectedStoreId", { expectedStoreId: "22222222-2222-4222-8222-222222222222" }, true],
    ["idempotencyKey", { idempotencyKey: "other-key" }, true],
    ["expectedStoreId", { expectedStoreId: storeId, idempotencyKey: "import-key" }, false],
  ] as const)("refuses %s inside upload-import metadata %#", async (field, smuggled, explicit) => {
    const query = vi.spyOn(uploads, "uploadQuery");
    mocks.connect.mockResolvedValue(null);
    const flags = explicit
      ? ["--expected-store-id", storeId, "--idempotency-key", "import-key"]
      : [];
    const args = parseArgs([
      "upload-import",
      "/host/note.txt",
      ...flags,
      "--request-json",
      JSON.stringify({ name: "note.txt", ...smuggled }),
      "--json",
    ]);
    const { code, text } = await captureText(() => uploadCommand(args, true));
    expect(query).not.toHaveBeenCalled();
    expect(code).toBe(2);
    const failure = JSON.parse(text);
    expect(failure).toMatchObject({
      ok: false,
      code: "invalid_argument",
      message: expect.stringContaining(`'${field}'`),
    });
    if (!explicit) expect(failure.message).toContain("'idempotencyKey'");
  });
});
