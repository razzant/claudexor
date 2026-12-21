import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { fsyncDirectoryAsync } from "./index.js";

const flush = vi.hoisted(() => ({
  refuse: false,
  handles: [] as import("node:fs/promises").FileHandle[],
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      flush.handles.push(handle);
      const sync = vi.spyOn(handle, "sync");
      if (flush.refuse) sync.mockRejectedValue(new Error("fixture flush refused"));
      vi.spyOn(handle, "close");
      return handle;
    },
  };
});
const roots: string[] = [];
afterEach(() => {
  flush.refuse = false;
  flush.handles.length = 0;
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)
it.each(["linux", "darwin", "win32"] as const)(
  "uses the shared %s durability rule and closes both successful and refused handles",
  async (platform) => {
    const root = mkdtempSync(join(tmpdir(), "async-directory-flush-"));
    roots.push(root);
    await expect(fsyncDirectoryAsync(root, platform)).resolves.toBeUndefined();
    flush.refuse = true;
    if (platform === "win32")
      await expect(fsyncDirectoryAsync(root, platform)).resolves.toBeUndefined();
    else await expect(fsyncDirectoryAsync(root, platform)).rejects.toThrow("fixture flush refused");
    expect(flush.handles).toHaveLength(2);
    for (const handle of flush.handles) {
      expect(handle.sync).toHaveBeenCalledTimes(1);
      expect(handle.close).toHaveBeenCalledTimes(1);
      expect(handle.fd).toBe(-1);
    }
  },
);
