import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ModelCallRequest } from "@claudexor/schema";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";
import { readModelPayload } from "../model-operation-execution.js";
import { resourceFixture, type ResourceFixture } from "./test-support/resource-fixture.js";

const hold = vi.hoisted(() => ({
  path: "",
  release: null as null | (() => void),
  entered: null as null | (() => void),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (hold.path && String(args[0]) === hold.path) {
        hold.entered?.();
        await new Promise<void>((resolve) => {
          hold.release = resolve;
        });
      }
      return actual.readFile(...args);
    },
  };
});

const roots: string[] = [];
const fixtures: ResourceFixture[] = [];
async function open(): Promise<ResourceFixture> {
  const path = mkdtempSync(join(tmpdir(), "cx-model-read-"));
  roots.push(path);
  const opened = await resourceFixture(path);
  fixtures.push(opened);
  return opened;
}
afterEachClosed(async () => {
  const ownedRoots = roots.splice(0);
  hold.release?.();
  hold.path = "";
  hold.release = null;
  hold.entered = null;
  for (const opened of fixtures.splice(0)) await opened.close();
  return () => {
    for (const path of ownedRoots) rmSync(path, { recursive: true, force: true });
  };
});

describe("model request bytes leave the request thread", () => {
  it("answers while readModelAsync is still in the pool, and still checks the bytes", async () => {
    const f = await open();
    const body = Buffer.from('{"source":"codex","model":"m","messages":[]}');
    const ref = await f.resources.publishModel(body);
    hold.path = f.blobs.filePath(ref.sha256.slice(7));
    let settled = false;
    const entered = new Promise<void>((resolve) => {
      hold.entered = resolve;
    });
    const reading = f.resources.readModelAsync(ref).finally(() => {
      settled = true;
    });
    const outcome = await Promise.race([
      entered.then(() => "entered" as const),
      reading.then(
        () => "done" as const,
        () => "failed" as const,
      ),
    ]);
    expect(outcome).toBe("entered");
    expect(settled).toBe(false);
    expect(f.resources.readModel(ref)).toEqual(body);
    hold.release?.();
    expect(await reading).toEqual(body);
    const path = hold.path;
    hold.path = "";
    for (const changed of [Buffer.from("tampered"), Buffer.alloc(body.length, 1)]) {
      writeFileSync(path, changed);
      await expect(f.resources.readModelAsync(ref)).rejects.toMatchObject({
        code: "resource_digest_mismatch",
      });
      expect(() => f.resources.readModel(ref)).toThrow(
        expect.objectContaining({ code: "resource_digest_mismatch" }),
      );
    }
    rmSync(path);
    await expect(f.resources.readModelAsync(ref)).rejects.toMatchObject({
      code: "resource_unavailable",
    });
  });

  it("keeps the synchronous payload parser on readModel", async () => {
    const f = await open();
    const body = {
      source: "codex",
      model: "test-model",
      account: { mode: "pin", profileId: "fixture" },
      messages: [{ role: "system", content: "own conversation" }],
    };
    const ref = await f.resources.publishModel(Buffer.from(JSON.stringify(body)));
    const asyncRead = vi.spyOn(f.resources, "readModelAsync");
    expect(readModelPayload(f.resources, ref, ModelCallRequest, "ModelCallRequest")).toEqual({
      ...body,
      tools: [],
      toolChoice: "auto",
      options: {},
    });
    expect(asyncRead).not.toHaveBeenCalled();
  });
});
