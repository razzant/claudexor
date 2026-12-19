import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listTrustConfigs, repoHash } from "./index.js";

const hold = vi.hoisted(() => ({
  arm: false,
  release: null as null | (() => void),
  entered: null as null | (() => void),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      if (hold.arm) {
        hold.entered?.();
        await new Promise<void>((resolve) => {
          hold.release = resolve;
        });
      }
      return actual.readdir(...args);
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  hold.release?.();
  hold.arm = false;
  hold.release = null;
  hold.entered = null;
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0);

describe("trust enumeration leaves the request thread", () => {
  it("stays pending while the directory read is in the pool", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cx-trust-list-"));
    dirs.push(dir);
    mkdirSync(join(dir, "trust"));
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", dir);
    await expect(listTrustConfigs()).resolves.toEqual([]);
    hold.arm = true;
    const entered = new Promise<void>((resolve) => {
      hold.entered = resolve;
    });
    let settled = false;
    const listing = listTrustConfigs().finally(() => {
      settled = true;
    });
    const path = join(dir, "trust", `${repoHash(dir)}.yaml`);
    try {
      expect(
        await Promise.race([entered.then(() => "entered"), listing.then(() => "finished")]),
      ).toBe("entered");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      writeFileSync(path, "version: 1\nallow_full_access: true\n");
    } finally {
      hold.release?.();
      await listing;
    }
    await expect(listing).resolves.toMatchObject([{ path, config: { allow_full_access: true } }]);
  });
});
