import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { stringify } from "yaml";
import { RETAINED_OUTPUT_PATH } from "@claudexor/event-log";
import { readArtifact, type ArtifactReadResult } from "./artifact-read.js";
import { handleArtifactServeRoute, type ArtifactServeContext } from "./artifact-serve-routes.js";

function text(result: ArtifactReadResult): string {
  expect(result.kind).toBe("body");
  if (result.kind !== "body") throw new Error("Expected artifact body");
  return Buffer.from(result.body).toString("utf8");
}

function response() {
  return Object.assign(new EventEmitter(), {
    destroyed: false,
    writeHead: vi.fn(),
    end: vi.fn(),
  });
}

describe("finite artifact bulk reads", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cx-artifact-read-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }), 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

  it("keeps list ordering, MIME, hidden git exclusion and both response envelopes", () => {
    mkdirSync(join(root, "sub"));
    mkdirSync(join(root, ".git", "objects", "e5"), { recursive: true });
    writeFileSync(join(root, ".git", "objects", "e5", "tmp_obj_x"), "x");
    writeFileSync(join(root, ".git", "hidden"), "hidden");
    writeFileSync(join(root, "sub", "note.md"), "note");
    writeFileSync(join(root, "image.png"), new Uint8Array([0, 1, 2]));
    const artifacts = [
      { path: "image.png", kind: "file", bytes: 3, mime: "image/png" },
      { path: "sub", kind: "directory" },
      { path: "sub/note.md", kind: "file", bytes: 4, mime: "text/plain" },
    ];
    for (const owner of [
      { kind: "run", id: "r" },
      { kind: "project", id: "p" },
    ] as const) {
      const result = readArtifact({ kind: "list", root, owner });
      expect(JSON.parse(text(result))).toEqual({
        [owner.kind === "run" ? "runId" : "projectId"]: owner.id,
        artifacts,
      });
    }
    expect(
      JSON.parse(
        text(
          readArtifact({
            kind: "list",
            root: null,
            owner: { kind: "run", id: "none" },
          }),
        ),
      ),
    ).toEqual({ runId: "none", artifacts: [] });
  });

  it("serves credential-shaped text, patch, binary and `.env` artifacts exactly (INV-146)", () => {
    const secret = "sk-proj-" + "a".repeat(48);
    const source = `const token = '${secret}';\n`;
    writeFileSync(join(root, "note.ts"), source);
    expect(text(readArtifact({ kind: "fetch", root, relative: "note.ts" }))).toBe(source);
    for (const relative of ["patch.diff", ".env"]) {
      writeFileSync(join(root, relative), secret);
      expect(text(readArtifact({ kind: "fetch", root, relative }))).toBe(secret);
    }
    const bytes = new Uint8Array([0, ...Buffer.from(secret), 255]);
    writeFileSync(join(root, "binary.bin"), bytes);
    expect(readArtifact({ kind: "fetch", root, relative: "binary.bin" })).toMatchObject({
      kind: "body",
      contentType: "application/octet-stream",
      body: bytes,
    });
  });

  it("keeps existing preview caps but transfers the complete retained output", () => {
    const output = "x".repeat(4 * 1024 * 1024 + 1);
    mkdirSync(join(root, "final"));
    writeFileSync(join(root, "preview.txt"), output);
    writeFileSync(join(root, RETAINED_OUTPUT_PATH), output);
    expect(readArtifact({ kind: "fetch", root, relative: "preview.txt" })).toMatchObject({
      kind: "error",
      status: 413,
      body: { bytes: output.length },
    });
    const full = readArtifact({
      kind: "fetch",
      root,
      relative: RETAINED_OUTPUT_PATH,
      runArtifact: true,
    });
    expect(text(full)).toBe(output);
    for (const relative of ["../preview.txt", "final/../preview.txt"])
      expect(readArtifact({ kind: "fetch", root, relative })).toMatchObject({
        kind: "error",
        status: 404,
      });
  });

  it("lists a file saved through the Browser and transfers its text above the preview cap (#837)", () => {
    const output = "x".repeat(4 * 1024 * 1024 + 1);
    const saved = ".claudexor-artifacts/env_1/browser/report.csv";
    const fetch = (relative: string, runArtifact = true) =>
      readArtifact({ kind: "fetch", root, relative, runArtifact });
    for (const relative of [saved, `attempts/a01/produced/${saved}`]) {
      mkdirSync(dirname(join(root, relative)), { recursive: true });
      writeFileSync(join(root, relative), output);
      expect(text(fetch(relative))).toBe(output);
    }
    const owner = { kind: "run", id: "r" } as const;
    const { artifacts } = JSON.parse(text(readArtifact({ kind: "list", root, owner })));
    expect(artifacts).toContainEqual(
      expect.objectContaining({ path: saved, kind: "file", bytes: output.length }),
    );
    // Other text of the run keeps the preview cap, and so does this path outside a run.
    const others = ["attempts/a01/produced/notes.csv", ".claudexor-artifacts/env_1/notes.csv"];
    for (const other of others) writeFileSync(join(root, other), output);
    for (const refused of [...others.map((other) => fetch(other)), fetch(saved, false)])
      expect(refused).toMatchObject({ kind: "error", status: 413, body: { bytes: output.length } });
  });

  it("leaves out of a run's list only the output file an attempt is still copying (#837)", () => {
    const name = `.produced-${randomUUID()}.tmp`; // The engine's own, or a user's like it.
    const copying = `attempts/a01/${name}`;
    const others = [
      name,
      `.claudexor-artifacts/env_1/browser/${name}`,
      `attempts/a01/produced/${name}`,
      `attempts/a02/${name}/page.pdf`,
    ];
    for (const path of [copying, ...others]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "bytes");
    }
    const files = (kind: "run" | "project", runArtifact?: boolean): string[] => {
      const list = readArtifact({ kind: "list", root, owner: { kind, id: "x" }, runArtifact });
      const { artifacts } = JSON.parse(text(list)) as {
        artifacts: { path: string; kind: string }[];
      };
      return artifacts.filter((entry) => entry.kind === "file").map((entry) => entry.path);
    };
    expect(files("run", true).sort()).toEqual([...others].sort());
    // A run's `/produced` list and a project's files are the user's own.
    for (const kind of ["run", "project"] as const)
      expect(files(kind).sort()).toEqual([copying, ...others].sort());
    expect(text(readArtifact({ kind: "fetch", root, relative: copying }))).toBe("bytes");
  });

  it("checks the current tombstone when a queued run artifact job actually executes", () => {
    const request = {
      kind: "list" as const,
      root,
      owner: { kind: "run" as const, id: "r" },
      runArtifact: true,
    };
    expect(readArtifact(request).kind).toBe("body");
    writeFileSync(
      join(root, "tombstone.yaml"),
      stringify({
        run_id: "r",
        deleted_at: "2026-10-27T00:00:00.000Z",
        reason: "retention",
      }),
    );
    expect(readArtifact(request)).toMatchObject({
      kind: "error",
      status: 410,
      body: { code: "run_expired_by_retention" },
    });
  });

  it("returns exclusively owned body bytes transferable without a retained-output copy", () => {
    writeFileSync(join(root, "small.txt"), "small response");
    writeFileSync(join(root, "large.txt"), "x".repeat(128 * 1024));
    for (const relative of ["small.txt", "large.txt"]) {
      const result = readArtifact({ kind: "fetch", root, relative });
      if (result.kind !== "body") throw new Error("Expected artifact body");
      const expected = text(result);
      expect(result.body.byteOffset).toBe(0);
      expect(result.body.byteLength).toBe(result.body.buffer.byteLength);
      const received = structuredClone(result, { transfer: [result.body.buffer as ArrayBuffer] });
      expect(result.body.byteLength).toBe(0);
      expect(text(received)).toBe(expected);
    }
  });
});

describe("artifact routes delegate bulk work", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cx-artifact-route-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }), 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

  function context(read: ArtifactServeContext["readArtifact"]): ArtifactServeContext {
    return {
      findRun: async () => ({
        id: "r",
        state: "succeeded",
        runDir: root,
        params: { scope: { kind: "project", root } },
      }),
      resolveProjectRoot: async () => root,
      readArtifact: read,
      json: vi.fn(),
    };
  }

  it.each([
    ["/runs/r/artifacts", "list", true, "run"],
    ["/runs/r/artifacts/note.md", "fetch", true, "run"],
    ["/runs/r/produced", "list", false, "run"],
    ["/runs/r/produced/note.md", "fetch", false, "run"],
    ["/projects/p/outputs", "list", false, "project"],
    ["/projects/p/outputs/note.md", "fetch", false, "project"],
  ] as const)("%s submits one plain addressed job", async (path, kind, runArtifact, owner) => {
    const body = Buffer.from("{}");
    const read = vi.fn<ArtifactServeContext["readArtifact"]>(async () => ({
      kind: "body",
      contentType: "application/json",
      body,
    }));
    const res = response();
    expect(
      await handleArtifactServeRoute(context(read), "GET", path, res as unknown as ServerResponse),
    ).toBe(true);
    expect(read).toHaveBeenCalledOnce();
    const request = read.mock.calls[0]![0];
    expect(request).toMatchObject({ kind, root: runArtifact ? root : join(root, "artifacts") });
    expect(request.runArtifact ?? false).toBe(runArtifact);
    if (request.kind === "fetch") expect(request.relative).toBe("note.md");
    else expect(request.owner.kind).toBe(owner);
    expect(res.end).toHaveBeenCalledWith(body);
    expect(res.listenerCount("close")).toBe(0);
  });

  it.each([
    ["browser/page.html", "application/octet-stream", true],
    ["browser/chart.svg", "application/octet-stream", true],
    ["browser/report.pdf", "application/pdf", true],
    ["browser/report.csv", "application/octet-stream", true],
    ["browser/shot.png", "image/png", true],
    ["page.html", "text/html; charset=utf-8", false],
  ] as const)(
    "serves %s of a run's artifact folder as %s, whichever address opens it (download: %s, #837)",
    async (name, type, download) => {
      const [folder, respelled] = [".claudexor-artifacts", ".Claudexor-Artifacts"];
      const file = basename(name);
      for (const at of ["", "attempts/a01/produced/"]) {
        const saved = join(root, at, folder, "env_1", name);
        mkdirSync(dirname(saved), { recursive: true });
        writeFileSync(saved, "saved by the page");
        // A volume that ignores letter case opens the folder by itself, elsewhere a link does.
        if (!existsSync(join(root, at, respelled)))
          symlinkSync(join(root, at, folder), join(root, at, respelled), "junction");
        symlinkSync(dirname(saved), join(root, at, "shown"), "junction");
        for (const path of [
          `${folder}/env_1/${name}`,
          `${respelled}/env_1/${name}`,
          `shown/${file}`,
        ]) {
          const res = response();
          const ctx = context(async (request) => readArtifact(request));
          const url = `/runs/r/artifacts/${at}${path}`;
          await handleArtifactServeRoute(ctx, "GET", url, res as unknown as ServerResponse);
          expect(res.writeHead, url).toHaveBeenCalledExactlyOnceWith(200, {
            "content-type": type,
            "content-length": 17,
            ...(download && {
              "content-disposition": `attachment; filename="${file}"; filename*=UTF-8''${file}`,
            }),
          });
        }
      }
    },
  );

  it("cancels a queued read on disconnect and emits no late response", async () => {
    let entered!: () => void;
    const enqueued = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let aborted = false;
    const ctx = context(
      (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(new Error("cancelled"));
            },
            { once: true },
          );
          entered();
        }),
    );
    const res = response();
    const pending = handleArtifactServeRoute(
      ctx,
      "GET",
      "/runs/r/artifacts",
      res as unknown as ServerResponse,
    );
    await enqueued;
    res.destroyed = true;
    res.emit("close");
    expect(await pending).toBe(true);
    expect(aborted).toBe(true);
    expect(res.writeHead).not.toHaveBeenCalled();
    expect(ctx.json).not.toHaveBeenCalled();
    expect(res.listenerCount("close")).toBe(0);
  });

  it("preserves typed executor failures for the server's problem response", async () => {
    const failure = Object.assign(new Error("worker unavailable"), {
      status: 503,
      code: "bulk_worker_crashed",
    });
    const ctx = context(async () => {
      throw failure;
    });
    const res = response();
    await expect(
      handleArtifactServeRoute(ctx, "GET", "/runs/r/artifacts", res as unknown as ServerResponse),
    ).rejects.toBe(failure);
    expect(res.writeHead).not.toHaveBeenCalled();
    expect(res.listenerCount("close")).toBe(0);
  });

  it("never submits a job for a disconnected response at entry", async () => {
    const read = vi.fn<ArtifactServeContext["readArtifact"]>();
    const res = response();
    res.destroyed = true;
    expect(
      await handleArtifactServeRoute(
        context(read),
        "GET",
        "/runs/r/artifacts",
        res as unknown as ServerResponse,
      ),
    ).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });
});
