import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isReleasedEnvelope,
  markEnvelopeReleased,
  removeReleasedEnvelope,
} from "./released-envelope.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function released(): string {
  const root = mkdtempSync(join(tmpdir(), "claudexor-released-"));
  roots.push(root);
  const base = join(root, "workspaces", "task-a", "a01");
  mkdirSync(join(base, "tree"), { recursive: true });
  for (const name of ["tree/work.txt", "owner.json", "private-clone-v1", "zz.json"])
    writeFileSync(join(base, name), "{}");
  markEnvelopeReleased(base);
  return base;
}

describe("a released envelope", () => {
  it("keeps its mark until every other entry is gone, wherever a stop lands", async () => {
    const base = released();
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

  it("is not one any more once somebody owns it again", () => {
    const base = released();
    writeFileSync(join(base, "owner.json"), "{}");
    expect(isReleasedEnvelope(base)).toBe(false);
  });
});
