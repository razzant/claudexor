import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkProduct, WorkspaceFilesManifest, type WorkspaceFileChange } from "@claudexor/schema";
import { BulkExecutor } from "./bulk-executor.js";
import { projectBulkJob } from "./bulk-worker.js";
import { DaemonControlApiServer } from "./daemon-server.js";
import { buildFilesArtifactIndex, createFilesArtifactLookup } from "./files-artifact-index.js";
import { locateFilesArtifact, streamFilesArtifact } from "./files-artifact-stream.js";
import { readFilesWorkProduct } from "./files-work-product.js";
import { inRunProjection } from "./projection-context.js";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const authority = "final/work_product.yaml";
const manifestPath = "nested/manifest.json";
const relative = "résultats/β.bin";
const payload = Buffer.from([0, 0xff, 0x51, 0, 0x53]);
const sha256 = (input: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(input).digest("hex")}`;
const file = (artifactPath: string, data: Uint8Array = payload) => ({
  kind: "file" as const,
  sha256: sha256(data),
  sizeBytes: data.byteLength,
  mode: 0o644,
  artifactPath,
});
const first: WorkspaceFileChange = { path: "output.bin", before: null, after: file(relative) };

describe("artifact lookup across bulk projections", () => {
  let root: string;
  let seeded: string;
  const publish = async () => null;
  const timestamp = "2026-12-01T00:00:00.000Z";

  function manifest(entries: unknown[] = [first]) {
    return {
      version: 1,
      sourceRoot: "/fixture/source",
      executionRoot: "/fixture/execution",
      isolation: "live",
      scopePaths: ["."],
      complete: true,
      entries,
    };
  }

  function bind(text: string, path = manifestPath, artifactRoot = root) {
    writeFileSync(
      join(artifactRoot, authority),
      JSON.stringify({
        id: "wp",
        kind: "files",
        source_task_id: "task",
        producer_attempt_id: "attempt",
        files: { manifest: path },
        meta: { manifest_sha256: sha256(text) },
      }),
    );
  }

  function save(text: string, path = manifestPath) {
    const temp = join(root, "manifest.tmp");
    writeFileSync(temp, text);
    renameSync(temp, join(root, path));
    bind(text, path);
  }

  const fetchArtifact = (path = relative, artifactRoot = root) =>
    projectBulkJob(
      {
        kind: "artifact",
        input: { kind: "fetch", root: artifactRoot, relative: path, runArtifact: true },
      },
      publish,
    );
  const expected = (path = relative, bytes = payload) => ({
    kind: "files",
    transfer: {
      path: realpathSync(join(root, path)),
      expectedHash: sha256(bytes),
      expectedSize: bytes.length,
      contentType: "application/octet-stream",
    },
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cx-files-index-"));
    for (const dir of ["final", "nested", "résultats"]) mkdirSync(join(root, dir));
    writeFileSync(join(root, relative), payload);
    writeFileSync(join(root, "final/answer.md"), "An answer.\n");
    writeFileSync(join(root, "final/summary.md"), "A summary.\n");
    // Give each case its own digest without storing authority in the cache.
    seeded = JSON.stringify({ ...manifest(), sourceRoot: root });
    save(seeded);
    vi.mocked(readFileSync).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  }, 0);

  it("validates once across jobs and still reparses the WorkProduct and reads the manifest each time", async () => {
    const parser = vi.spyOn(WorkspaceFilesManifest, "parse");
    const product = vi.spyOn(WorkProduct, "parse");
    const parse = vi.spyOn(JSON, "parse");
    expect(await fetchArtifact()).toEqual(expected());
    expect(await fetchArtifact()).toEqual(expected());
    expect(parse.mock.calls.filter(([input]) => input === seeded)).toHaveLength(1);
    expect(parser).toHaveBeenCalledTimes(1);
    expect(product).toHaveBeenCalledTimes(2);
    for (const path of [manifestPath, authority]) {
      const resolved = realpathSync(join(root, path));
      expect(vi.mocked(readFileSync).mock.calls.filter(([name]) => name === resolved)).toHaveLength(
        2,
      );
    }
    const bytes = readFileSync(join(root, manifestPath));
    expect(() =>
      inRunProjection(() => readFilesWorkProduct({ runDir: root }, bytes.length - 1)),
    ).toThrow(expect.objectContaining({ code: "artifact_read_limit" }));
    expect(readFilesWorkProduct({ runDir: root })?.manifest.entries).toEqual([first]);
    expect(locateFilesArtifact(root, relative)).toEqual(expected().transfer);
    expect(parser).toHaveBeenCalledTimes(3);
  });

  it("validates a cold manifest download and uses its own hash even when a file names it", async () => {
    const text = JSON.stringify(
      manifest([first, { path: "alias", before: null, after: file(manifestPath) }]),
    );
    save(text);
    const parser = vi.spyOn(WorkspaceFilesManifest, "parse");
    expect(await fetchArtifact(manifestPath)).toEqual({
      kind: "files",
      transfer: {
        path: realpathSync(join(root, manifestPath)),
        expectedHash: sha256(text),
        expectedSize: Buffer.byteLength(text),
        contentType: "application/json",
      },
    });
    expect(parser).toHaveBeenCalledTimes(1);
    expect(await fetchArtifact()).toEqual(expected());
    expect(parser).toHaveBeenCalledTimes(1);
  });

  it("refuses same-size in-place tampering even after mtime is restored, including answer and summary", async () => {
    const path = join(root, manifestPath);
    const time = new Date(timestamp);
    utimesSync(path, time, time);
    expect(await fetchArtifact()).toEqual(expected());
    for (const path of ["final/answer.md", "final/summary.md"]) {
      expect(await fetchArtifact(path)).toMatchObject({ kind: "body" });
    }
    const stat = statSync(path);
    const text = readFileSync(path, "utf8");
    writeFileSync(path, text.replace('"complete":true', '"complete":null'));
    utimesSync(path, stat.atime, stat.mtime);
    expect(statSync(path).size).toBe(stat.size);
    expect(statSync(path).mtimeMs).toBe(stat.mtimeMs);
    for (const path of [relative, "final/answer.md", "final/summary.md"]) {
      await expect(fetchArtifact(path)).rejects.toThrow("Files manifest digest mismatch");
    }
  });

  it("uses atomic replacements and changed authority, including a changed manifest path", async () => {
    const parser = vi.spyOn(WorkspaceFilesManifest, "parse");
    expect(await fetchArtifact()).toEqual(expected());
    const oldText = readFileSync(join(root, manifestPath), "utf8");
    const different = Buffer.from("second");
    const newText = JSON.stringify(manifest([{ ...first, after: file(relative, different) }]));
    writeFileSync(join(root, relative), different);
    save(newText);
    expect(await fetchArtifact()).toEqual(expected(relative, different));
    bind(oldText);
    await expect(fetchArtifact()).rejects.toThrow("Files manifest digest mismatch");
    save(oldText, "new.json");
    expect(await fetchArtifact()).toEqual(expected());
    expect(parser).toHaveBeenCalledTimes(3);
  });

  it("reuses one parsed index for equal manifest text without reusing the run's paths", async () => {
    const otherRoot = mkdtempSync(join(tmpdir(), "cx-files-index-"));
    const otherManifest = "other/manifest.json";
    const transferOf = async (path: string, dir: string) => {
      const artifact = await fetchArtifact(path, dir);
      if (
        typeof artifact !== "object" ||
        !artifact ||
        !("kind" in artifact) ||
        artifact.kind !== "files"
      )
        throw new Error("Expected an immutable file transfer");
      return artifact.transfer;
    };
    try {
      for (const dir of ["final", "other", "résultats"]) mkdirSync(join(otherRoot, dir));
      writeFileSync(join(otherRoot, relative), payload);
      writeFileSync(join(otherRoot, otherManifest), seeded);
      bind(seeded, otherManifest, otherRoot);
      const parse = vi.spyOn(JSON, "parse");
      const validate = vi.spyOn(WorkspaceFilesManifest, "parse");

      expect(await transferOf(relative, root)).toEqual(expected().transfer);
      const warm = await transferOf(relative, otherRoot);
      expect(warm).toEqual({
        ...expected().transfer,
        path: realpathSync(join(otherRoot, relative)),
      });
      expect(await transferOf(otherManifest, otherRoot)).toEqual({
        path: realpathSync(join(otherRoot, otherManifest)),
        expectedHash: sha256(seeded),
        expectedSize: Buffer.byteLength(seeded),
        contentType: "application/json",
      });
      expect(await fetchArtifact(manifestPath, otherRoot)).toMatchObject({
        kind: "error",
        status: 404,
      });

      // Ordinary file contents changed in the second root only. The same
      // cached address must not skip the serving request's byte verification.
      writeFileSync(join(otherRoot, relative), Buffer.alloc(payload.length, 0x41));
      const writeHead = vi.fn();
      const write = vi.fn((_chunk: Buffer, _encoding: BufferEncoding, done: () => void) => done());
      const response = Object.assign(new Writable({ write }), { writeHead });
      try {
        const changed = await transferOf(relative, otherRoot);
        expect(changed).toEqual(warm);
        await expect(
          streamFilesArtifact(changed, response as unknown as ServerResponse),
        ).rejects.toThrow("Files artifact digest mismatch");
        expect(writeHead).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
      } finally {
        response.destroy();
      }
      expect(readFileSync(join(root, relative))).toEqual(payload);
      expect(parse.mock.calls.filter(([input]) => input === seeded)).toHaveLength(1);
      expect(validate).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(otherRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ["JSON", () => "{"],
    ["schema", () => JSON.stringify({ ...manifest(), version: 2 })],
    [
      "invalid last sibling",
      () => JSON.stringify(manifest([first, { ...first, path: "last", after: { kind: "file" } }])),
    ],
    ["duplicate entry path", () => JSON.stringify(manifest([first, first]))],
  ])("rejects digest-matched invalid %s before serving the first path", async (_name, invalid) => {
    expect(await fetchArtifact()).toEqual(expected());
    const text = readFileSync(join(root, manifestPath), "utf8");
    const corrupt = invalid();
    save(corrupt);
    const parse = vi.spyOn(JSON, "parse");
    for (let i = 0; i < 2; i++) await expect(fetchArtifact()).rejects.toThrow();
    expect(parse.mock.calls.filter(([input]) => input === corrupt)).toHaveLength(2);
    save(text);
    expect(await fetchArtifact()).toEqual(expected());
  });

  it("uses the decoded UTF-8 text digest even for replacement characters", async () => {
    const text = JSON.stringify({ ...manifest(), sourceRoot: "/fixture/�" });
    bind(text);
    const bytes = Buffer.from(text, "utf8");
    const offset = bytes.indexOf("�");
    writeFileSync(
      join(root, manifestPath),
      Buffer.concat([bytes.subarray(0, offset), Buffer.from([0xff]), bytes.subarray(offset + 3)]),
    );
    expect(await fetchArtifact()).toEqual(expected());
    expect(await fetchArtifact()).toEqual(expected());
  });

  it("keeps exact arbitrary paths, first preimage precedence and manifest precedence", async () => {
    const different = Buffer.from("different");
    const entries = [
      { ...first, before: file(relative), after: file(relative, different) },
      { path: "later", before: file(relative, different), after: null },
      { path: "unknown", before: "unknown", after: null },
      {
        path: "preimage-only",
        before: { kind: "file", sha256: sha256(payload), sizeBytes: payload.length, mode: 0o644 },
        after: null,
      },
      { path: "directory", before: null, after: { kind: "directory", mode: 0o755 } },
      ...["constructor", "__proto__", manifestPath].map((path, index) => ({
        path: `other-${index}`,
        before: null,
        after: file(path),
      })),
    ];
    const text = JSON.stringify(manifest(entries));
    save(text);
    for (const path of ["constructor", "__proto__"]) writeFileSync(join(root, path), payload);
    for (const path of [relative, "constructor", "__proto__"]) {
      expect(await fetchArtifact(path)).toEqual(expected(path));
      expect(await fetchArtifact(path)).toEqual(expected(path));
    }
    expect(inRunProjection(() => locateFilesArtifact(root, `./${relative}`))).toBeNull();
    expect(await fetchArtifact(manifestPath)).toMatchObject({
      transfer: {
        expectedHash: sha256(text),
        expectedSize: Buffer.byteLength(text),
        contentType: "application/json",
      },
    });
  });

  it("rechecks path confinement and loud read faults after a hit", async () => {
    expect(await fetchArtifact()).toEqual(expected());
    const filePath = join(root, relative);
    rmSync(filePath);
    await expect(fetchArtifact()).rejects.toThrow("Files artifact is unavailable");
    if (process.platform !== "win32") {
      symlinkSync(join(root, "final/answer.md"), filePath);
      await expect(fetchArtifact()).rejects.toThrow("Files artifact is unavailable");
      rmSync(filePath);
    }
    writeFileSync(filePath, payload);
    const path = realpathSync(join(root, manifestPath));
    const read = vi.mocked(readFileSync).getMockImplementation()!;
    vi.mocked(readFileSync).mockImplementation((...args) => {
      if (args[0] === path) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return read(...args);
    });
    try {
      await expect(fetchArtifact()).rejects.toMatchObject({
        status: 503,
        code: "artifact_read_failed",
      });
    } finally {
      vi.mocked(readFileSync).mockImplementation(read);
    }
    bind(seeded, "nested/../nested/manifest.json");
    await expect(fetchArtifact()).rejects.toThrow("Files work product manifest is unavailable");
    bind(seeded);
    rmSync(path);
    await expect(fetchArtifact()).rejects.toThrow("Files work product manifest is unavailable");
    bind("{}", "../manifest.json");
    await expect(fetchArtifact()).rejects.toThrow("Files work product manifest is unavailable");
  });

  it("bounds the compact index by unique paths and accounted bytes", () => {
    const parsed = WorkspaceFilesManifest.parse(
      manifest([
        { ...first, before: file(relative) },
        { path: "second", before: null, after: file("x") },
      ]),
    );
    const total = 2 * (relative.length + 1 + 2 * sha256(payload).length) + 2 * 96;
    expect(buildFilesArtifactIndex(parsed, 1, total)).toBeNull();
    expect(buildFilesArtifactIndex(parsed, 2, total - 1)).toBeNull();
    const lookup = buildFilesArtifactIndex(parsed, 2, total)!;
    expect(lookup(relative)).toEqual({ sha256: sha256(payload), sizeBytes: payload.length });
    lookup(relative)!.sizeBytes = 0;
    expect(lookup(relative)!.sizeBytes).toBe(payload.length);
    expect(lookup("x")).toEqual({ sha256: sha256(payload), sizeBytes: payload.length });
  });

  it("revalidates oversized manifests without rebuilding their index until eviction", () => {
    const secondPath = "other.bin";
    const large = JSON.stringify(
      manifest([first, { path: "second", before: null, after: file(secondPath) }]),
    );
    const small = JSON.stringify(manifest());
    const parser = vi.spyOn(WorkspaceFilesManifest, "parse");
    const build = vi.fn((manifest: WorkspaceFilesManifest) => buildFilesArtifactIndex(manifest, 1));
    const find = createFilesArtifactLookup(build);
    const lookup = (text: string, path: string) => find(text, sha256(text), path, false, true);
    const address = { sha256: sha256(payload), sizeBytes: payload.length };

    expect(lookup(large, relative)).toMatchObject(address);
    expect(lookup(large, secondPath)).toMatchObject(address);
    expect(lookup(large, "missing")).toBeUndefined();
    expect(parser).toHaveBeenCalledTimes(3);
    expect(build).toHaveBeenCalledTimes(1);

    expect(lookup(small, relative)).toMatchObject(address);
    expect(lookup(large, secondPath)).toMatchObject(address);
    expect(parser).toHaveBeenCalledTimes(5);
    expect(build).toHaveBeenCalledTimes(3);
  });

  it("returns identical transfers across real worker messages and rejects a modified manifest", async () => {
    const worker = new BulkExecutor();
    const get = () =>
      worker.execute({
        kind: "artifact",
        input: { kind: "fetch", root, relative, runArtifact: true },
      });
    try {
      expect(await get()).toEqual(expected());
      expect(await get()).toEqual(expected());
      writeFileSync(join(root, manifestPath), "{}");
      await expect(get()).rejects.toThrow("Files manifest digest mismatch");
    } finally {
      worker.stop();
    }
  });

  it("serves exact GETs on the real bulk worker and refuses warmed corruption before success", async () => {
    const record = { id: "job", runId: "run", state: "succeeded", runDir: root };
    const server = new DaemonControlApiServer({
      token: "synthetic-files-artifact",
      daemon: {
        enqueue: async () => record,
        status: async () => record,
        list: async () => [record],
        cancel: async () => null,
      },
    });
    try {
      const { host, port } = await server.start();
      const get = () =>
        fetch(`http://${host}:${port}/v2/runs/run/artifacts/${encodeURIComponent(relative)}`, {
          headers: {
            authorization: "Bearer synthetic-files-artifact",
            "X-Claudexor-Protocol-Major": "3",
          },
        });
      for (let i = 0; i < 2; i++) {
        const result = await get();
        expect(result.status).toBe(200);
        expect(result.headers.get("etag")).toBe(`"${sha256(payload)}"`);
        expect(Buffer.from(await result.arrayBuffer())).toEqual(payload);
      }
      writeFileSync(join(root, relative), Buffer.alloc(payload.length, 0x41));
      const corrupt = await get();
      expect(corrupt.status).toBe(500);
      expect(corrupt.headers.get("etag")).toBeNull();
      expect(await corrupt.json()).toMatchObject({
        message: expect.stringContaining("Files artifact digest mismatch"),
      });

      writeFileSync(
        join(root, "tombstone.yaml"),
        JSON.stringify({ run_id: "run", deleted_at: timestamp }),
      );
      const reclaimed = await get();
      expect(reclaimed.status).toBe(410);
      expect(await reclaimed.json()).toMatchObject({ code: "run_expired_by_retention" });
    } finally {
      await server.stop();
    }
  });
});
