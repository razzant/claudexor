import { expect, it, vi } from "vitest";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { claudeContinuity, claudeProjectDirName } from "./continuity.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, copyFileSync: vi.fn(fs.copyFileSync) };
});

it.each(["size", "sidecar"])(
  "leaves public destinations absent after a %s verification/copy failure",
  async (failure) => {
    const config = process.env.CLAUDEXOR_CONFIG_DIR!;
    const a = join(config, "profiles", `a-${failure}`),
      b = join(config, "profiles", `b-${failure}`);
    const rel = join("projects", claudeProjectDirName("/w"));
    const sidecar = join(a, rel, "sid");
    mkdirSync(sidecar, { recursive: true });
    mkdirSync(b, { recursive: true });
    const source = join(a, rel, "sid.jsonl"),
      target = join(b, rel, "sid.jsonl");
    writeFileSync(source, "complete history");
    writeFileSync(join(sidecar, "result.txt"), "tool output");
    const copy = vi.mocked(copyFileSync);
    const copyNormally = copy.getMockImplementation()!;
    if (failure === "sidecar") copy.mockImplementationOnce(copyNormally);
    copy.mockImplementationOnce((from, dest) => {
      expect(realpathSync(from)).toBe(
        realpathSync(failure === "size" ? source : join(sidecar, "result.txt")),
      );
      writeFileSync(dest, "cut");
      if (failure === "sidecar") throw new Error("fixture sidecar failure");
    });
    const moved = await claudeContinuity.move(
      { file: source, sidecars: [sidecar], nativeSessionId: "sid" },
      { CLAUDEXOR_PROFILE_LOCATOR: a },
      { CLAUDEXOR_PROFILE_LOCATOR: b },
      "/w",
    );
    expect(moved).toMatchObject({
      ok: false,
      reason: expect.stringContaining(
        failure === "size" ? "Copy verification failed" : "fixture sidecar failure",
      ),
    });
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(b, rel, "sid"))).toBe(false);
    expect(readFileSync(source, "utf8")).toBe("complete history");
    expect(readFileSync(join(sidecar, "result.txt"), "utf8")).toBe("tool output");
  },
);
