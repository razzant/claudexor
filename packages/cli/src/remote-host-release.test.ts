import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { CliError } from "./cli-error.js";
import { notActivated } from "./remote-host-install.js";
import { downloadVerifiedArchive, readSignedRelease } from "./remote-host-release.js";
import { signedRuntime } from "./test-support/remote-runtime.js";

// Only the archive's chunk write fails, and only while a test asks; open and close stay real.
const fault = vi.hoisted(() => ({ write: null as Error | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const error = fault.write;
      if (!error) return handle;
      return {
        writeFile: async () => {
          throw error;
        },
        close: () => handle.close(),
      } as unknown as Awaited<ReturnType<typeof actual.open>>;
    },
  };
});

const VERSION = "9.0.1";

function signedManifest() {
  const { manifest, authority } = signedRuntime({
    version: VERSION,
    buildSha: "ab".repeat(20),
    sha256: "c".repeat(64),
  });
  const read = (response: Response) =>
    readSignedRelease("linux-x64", {
      version: VERSION,
      authority,
      fetchImpl: (async () => response) as typeof fetch,
    });
  return { text: JSON.stringify(manifest), read };
}

/** Failing in start() would discard a queued prefix before the first read. */
function brokenBody(head?: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (head === undefined) {
          controller.error(new Error("the connection was reset"));
          return;
        }
        controller.enqueue(new TextEncoder().encode(head));
        head = undefined;
      },
    },
    { highWaterMark: 0 },
  );
}

describe("reading the signed release manifest", () => {
  it("accepts the whole signed manifest", async () => {
    const { text, read } = signedManifest();
    expect(await read(new Response(text))).toMatchObject({
      ok: true,
      release: { asset: { target: "linux-x64" } },
    });
  });

  it("calls a manifest that never arrived whole unavailable, never unverified", async () => {
    const { text, read } = signedManifest();
    for (const response of [
      new Response(brokenBody()),
      new Response(brokenBody(text.slice(0, 40))),
      new Response("not found", { status: 404 }),
      new Response("busy", { status: 503 }),
    ]) {
      expect(await read(response)).toMatchObject({ ok: false, code: "release_unavailable" });
    }
  });

  it("calls a document it received and cannot accept unverified", async () => {
    const { text, read } = signedManifest();
    for (const content of ["not a manifest", JSON.stringify({ kind: "something else" })]) {
      expect(await read(new Response(content))).toMatchObject({
        ok: false,
        code: "release_unverified",
      });
    }
    // JSON whitespace changes the byte length without invalidating the signature.
    const limit = 1024 * 1024;
    const full = text + " ".repeat(limit - Buffer.byteLength(text));
    expect(await read(new Response(full))).toMatchObject({ ok: true });
    expect(await read(new Response(full + " "))).toMatchObject({
      ok: false,
      code: "release_unverified",
      message: expect.stringContaining(`larger than ${limit} bytes`),
    });
  });
});

describe("downloading the signed archive", () => {
  async function signedAsset() {
    const { text, read } = signedManifest();
    const result = await read(new Response(text));
    if (!result.ok) throw new Error(result.message);
    return result.release.asset;
  }

  it("keeps a local write fault this computer's own typed cause, never a network break", async () => {
    const asset = await signedAsset();
    const diskFull = Object.assign(
      new Error(`ENOSPC: no space left on device, write '${tmpdir()}/runtime.part'`),
      {
        code: "ENOSPC",
        syscall: "write",
      },
    );
    const fetchImpl = (async () => new Response("runtime archive bytes")) as typeof fetch;
    fault.write = diskFull;
    try {
      await expect(downloadVerifiedArchive(asset, { fetchImpl })).rejects.toBe(diskFull);
    } finally {
      fault.write = null;
    }
    const reported = notActivated(diskFull) as CliError;
    expect(reported).toMatchObject({
      code: "ENOSPC",
      details: { syscall: "write" },
      context: { activated: false },
    });
    expect(reported.message).not.toContain(tmpdir());
  });

  it("still calls a stream that broke off unavailable and accepts no unconfirmed digest", async () => {
    const asset = await signedAsset();
    for (const prefix of [undefined, "partial"]) {
      const fetchImpl = (async () => new Response(brokenBody(prefix))) as typeof fetch;
      await expect(downloadVerifiedArchive(asset, { fetchImpl })).rejects.toMatchObject({
        code: "release_unavailable",
        retryable: true,
      });
    }
    const whole = (async () => new Response("bytes the signature does not name")) as typeof fetch;
    await expect(downloadVerifiedArchive(asset, { fetchImpl: whole })).rejects.toMatchObject({
      code: "release_unverified",
    });
  });
});
