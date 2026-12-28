import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceManager } from "./manager.js";
import {
  isReleasedEnvelope,
  markEnvelopeReleased,
  removeReleasedEnvelope,
} from "./released-envelope.js";

vi.mock("./envelope-recovery.js", async (original) => ({
  ...(await original<typeof import("./envelope-recovery.js")>()),
  processStartTime: () => null,
}));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function released() {
  const root = mkdtempSync(join(tmpdir(), "claudexor-released-"));
  roots.push(root);
  const base = join(root, "workspaces", "task-a", "a01");
  mkdirSync(join(base, "tree"), { recursive: true });
  for (const name of ["tree/work.txt", "owner.json", "private-clone-v1", "zz.json"])
    writeFileSync(join(base, name), "{}");
  markEnvelopeReleased(base);
  return { base, runtimeRoot: root };
}

describe("a released envelope", () => {
  it("keeps its mark until every other entry is gone, wherever a stop lands", async () => {
    const { base } = released();
    // Four entries stand before the mark: the file, `tree`, and two markers.
    let left = 4;
    const stop = {
      throwIfAborted() {
        if (left-- === 0) throw new Error("stopping");
      },
    } as AbortSignal;
    expect(await removeReleasedEnvelope(base, stop)).toBe(false);
    expect(readdirSync(base)).toEqual(["released.json"]);
    expect(isReleasedEnvelope(base)).toBe(true);
    expect(await removeReleasedEnvelope(base)).toBe(true);
    expect(existsSync(join(base, ".."))).toBe(false);
  });

  it("leaves a later owner's files alone when delayed removal starts", async () => {
    const { base } = released();
    writeFileSync(join(base, "owner.json"), "{}");
    expect(isReleasedEnvelope(base)).toBe(false);
    expect(await removeReleasedEnvelope(base)).toBe(false);
    expect(readFileSync(join(base, "tree", "work.txt"), "utf8")).toBe("{}");
    expect(existsSync(join(base, "owner.json"))).toBe(true);
  });

  it("allows the same ids again only after the released base is gone", async () => {
    const { base, runtimeRoot } = released();
    const source = join(runtimeRoot, "source");
    mkdirSync(source);
    const manager = new WorkspaceManager(source, { runtimeRoot });
    const opts = {
      taskId: "task-a",
      attemptId: "a01",
      workspaceKind: "directory",
      accessProfile: "readonly",
      inPlace: true,
    } as const;
    await expect(manager.create(opts)).rejects.toThrow("workspace envelope already exists");
    expect(isReleasedEnvelope(base)).toBe(true);
    expect(readFileSync(join(base, "tree", "work.txt"), "utf8")).toBe("{}");

    // The last entry has gone, but the final recursive removal still owns the base.
    const empty = join(runtimeRoot, "workspaces", opts.taskId, "empty");
    mkdirSync(empty);
    await expect(manager.create({ ...opts, attemptId: "empty" })).rejects.toThrow(
      "workspace envelope already exists",
    );
    expect(readdirSync(empty)).toEqual([]);

    const sibling = await manager.create({ ...opts, attemptId: "a02" });
    expect(await removeReleasedEnvelope(base)).toBe(true);
    expect(existsSync(sibling.home_dir)).toBe(true);
    const next = await manager.create(opts);
    // Even a stale removal for these ids must leave the new owner alone.
    expect(await removeReleasedEnvelope(base)).toBe(false);
    expect(existsSync(next.home_dir)).toBe(true);
    expect(JSON.parse(readFileSync(join(base, "owner.json"), "utf8"))).toMatchObject({
      envelope_id: next.id,
    });
  });
});
