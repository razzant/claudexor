import { afterEach, describe, expect, it, vi } from "vitest";
import { ControlOperationCatalog } from "@claudexor/schema";
import { DaemonControlApiServer, type DaemonControlApiOptions } from "./daemon-server.js";
import { OPERATION_CATALOG } from "./operation-catalog.js";

const servers: DaemonControlApiServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
});
const storeId = "7f0c2f43-6a39-4b8e-8f39-1c2b9c7d1e55";
const content = { sizeBytes: 5, sha256: `sha256:${"1".repeat(64)}` };
const request = { expectedStoreId: storeId, kind: "file", mime: "text/plain", content };
const state = {
  storeId,
  state: "open",
  uploadId: "upl-1",
  content,
  receivedBytes: 0,
};
async function fixture(services: DaemonControlApiOptions["services"]) {
  const server = new DaemonControlApiServer({
    token: "import-route",
    daemon: { enqueue: vi.fn(), status: vi.fn(), list: vi.fn(async () => []), cancel: vi.fn() },
    services,
  });
  servers.push(server);
  const address = await server.start();
  return async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://${address.host}:${address.port}/v2${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: "Bearer import-route",
        "X-Claudexor-Protocol-Major": "3",
        "Content-Type": "application/json",
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
}

it("advertises keyed import and naturally idempotent release in both operation catalogs", async () => {
  const call = await fixture({});
  const live = await call("/operations");
  expect(live.status).toBe(200);
  for (const catalog of [OPERATION_CATALOG, ControlOperationCatalog.parse(live.body)]) {
    const post = (path: string) =>
      catalog.operations.find((op) => op.method === "POST" && op.path === path);
    expect(post("/v2/uploads/imports")).toMatchObject({
      id: "post:uploads.imports",
      requestSchema: "ControlUploadImportRequest",
      responseSchema: "ControlUploadImport",
      mutability: "mutating",
      idempotency: "key_required",
    });
    expect(post("/v2/resources/:id/release")).toMatchObject({
      requestSchema: "ControlResourceReleaseRequest",
      responseSchema: "ControlResourceRelease",
      mutability: "mutating",
      idempotency: "natural",
    });
  }
});

describe("POST /v2/uploads/imports", () => {
  it("passes the exact request and key to the upload owner and validates its answer", async () => {
    const importUpload = vi.fn(async () => state);
    const call = await fixture({ importUpload });
    expect(await call("/uploads/imports", request, { "Idempotency-Key": "k" })).toEqual({
      status: 200,
      body: state,
    });
    expect(importUpload).toHaveBeenCalledWith({ ...request, name: "" }, "k");
    importUpload.mockResolvedValueOnce({ ...state, state: "ready" });
    expect((await call("/uploads/imports", request, { "Idempotency-Key": "k" })).status).toBe(500);
  });

  it("refuses an unkeyed or store-less request before the owner runs", async () => {
    const importUpload = vi.fn(async () => state);
    const call = await fixture({ importUpload });
    expect(await call("/uploads/imports", request)).toMatchObject({
      status: 400,
      body: { code: "idempotency_key_required" },
    });
    const { expectedStoreId: _omitted, ...storeless } = request;
    expect((await call("/uploads/imports", storeless, { "Idempotency-Key": "k" })).status).toBe(
      400,
    );
    expect(
      (await call("/uploads/imports", { ...request, path: "/srv/x" }, { "Idempotency-Key": "k" }))
        .status,
    ).toBe(400);
    expect(importUpload).not.toHaveBeenCalled();
  });

  it("keeps typed owner refusals on the wire", async () => {
    const refusal = (code: string, status: number, context?: Record<string, unknown>) =>
      Object.assign(new Error(code), { code, status, ...(context ? { context } : {}) });
    const importUpload = vi
      .fn()
      .mockRejectedValueOnce(refusal("store_mismatch", 409))
      .mockRejectedValueOnce(
        refusal("upload_import_content_conflict", 409, { uploadId: "upl-1", content }),
      )
      .mockRejectedValueOnce(refusal("upload_import_not_found", 404));
    const call = await fixture({ importUpload });
    const headers = { "Idempotency-Key": "k" };
    expect(await call("/uploads/imports", request, headers)).toMatchObject({
      status: 409,
      body: { code: "store_mismatch" },
    });
    const changed = { ...request, content: { ...content, sha256: `sha256:${"3".repeat(64)}` } };
    expect(await call("/uploads/imports", changed, headers)).toMatchObject({
      status: 409,
      body: { code: "upload_import_content_conflict", context: { uploadId: "upl-1", content } },
    });
    const { content: _content, ...lookup } = request;
    expect(await call("/uploads/imports", lookup, headers)).toMatchObject({
      status: 404,
      body: { code: "upload_import_not_found" },
    });
    expect(importUpload.mock.calls).toEqual(
      [request, changed, lookup].map((input) => [{ ...input, name: "" }, "k"]),
    );
  });
});

describe("POST /v2/resources/:id/release (#249)", () => {
  const sha256 = `sha256:${"2".repeat(64)}`;
  const receipt = {
    storeId,
    resourceId: "res-1",
    sha256,
    state: "released",
    releasedAt: "2026-11-04T12:00:00.000Z",
  };
  it("passes the id and exact body to the owner, needs no key and validates the receipt", async () => {
    const releaseResource = vi.fn(async () => receipt);
    const call = await fixture({ releaseResource });
    const body = { expectedStoreId: storeId, sha256 };
    expect(await call("/resources/res-1/release", body)).toEqual({ status: 200, body: receipt });
    expect(releaseResource).toHaveBeenCalledExactlyOnceWith("res-1", body);
    // A receipt that violates its schema is never forwarded as success.
    releaseResource.mockResolvedValueOnce({ ...receipt, state: "ready" });
    expect(await call("/resources/res-1/release", body)).toMatchObject({
      status: 500,
      body: { code: "invalid_service_response" },
    });
    // Unknown fields and a missing store are refused before the owner runs.
    releaseResource.mockClear();
    expect((await call("/resources/res-1/release", { ...body, force: true })).status).toBe(400);
    expect((await call("/resources/res-1/release", { sha256 })).status).toBe(400);
    expect(releaseResource).not.toHaveBeenCalled();
  });

  it("keeps the owner's typed refusals on the wire", async () => {
    const refusal = (code: string, status: number) =>
      Object.assign(new Error(code), { code, status });
    const releaseResource = vi
      .fn()
      .mockRejectedValueOnce(refusal("resource_lifetime_indefinite", 409))
      .mockRejectedValueOnce(refusal("store_mismatch", 409));
    const call = await fixture({ releaseResource });
    const body = { expectedStoreId: storeId, sha256 };
    expect(await call("/resources/res-1/release", body)).toMatchObject({
      status: 409,
      body: { code: "resource_lifetime_indefinite" },
    });
    expect(await call("/resources/res-1/release", body)).toMatchObject({
      status: 409,
      body: { code: "store_mismatch" },
    });
  });
});
