import { mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { webm } from "../../harness-codex/src/test-support/audio.js";
import {
  attachmentTypeFor,
  openLocalAttachment,
  resolveLocalAttachment,
} from "./local-attachment.js";
import { rmSync as __rmSyncReap } from "node:fs";
import { afterAll as __afterAllReap } from "vitest";

// W-h: reap every temp dir this suite creates so the gate stops leaking tmpdirs.
const __reapDirs: string[] = [];
function reapMk(...args: Parameters<typeof mkdtempSync>): string {
  const dir = mkdtempSync(...args);
  __reapDirs.push(dir);
  return dir;
}
__afterAllReap(() => {
  for (const dir of __reapDirs.splice(0)) __rmSyncReap(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

describe("resolveLocalAttachment", () => {
  it.each([
    ["report.pdf", "application/pdf"],
    ["report.PDF", "application/pdf"],
    ["report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["report.DOCX", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["report.txt", "text/plain"],
    ["report.md", "text/markdown"],
    ["report.markdown", "text/markdown"],
    ["report.json", "application/json"],
    ["image.png", "image/png"],
    ["clip.mp4", "video/mp4"],
    ["clip.MOV", "video/quicktime"],
    ["clip.webm", "video/webm"],
    ["voice.weba", "audio/webm"],
    ["voice.ogg", "audio/ogg"],
    ["voice.oga", "audio/ogg"],
    ["voice.opus", "audio/ogg"],
    ["tone.wav", "audio/wav"],
    ["song.mp3", "audio/mpeg"],
    ["memo.m4a", "audio/mp4"],
    ["unknown.bin", "application/octet-stream"],
  ])("detects the MIME of %s before upload", (name, mime) => {
    const root = reapMk(join(tmpdir(), "claudexor-local-mime-"));
    const path = join(root, name);
    writeFileSync(path, "exact bytes");
    expect(resolveLocalAttachment(path, false)).toMatchObject({
      kind: mime.startsWith("image/") ? "image" : "file",
      mime,
      name,
      path,
      sizeBytes: 11,
    });
  });

  it("keeps WebM routing stable across local attachment selection and keyed import", () => {
    const root = reapMk(join(tmpdir(), "claudexor-local-webm-"));
    const audioOnly = webm(1, [2]);
    for (const [name, bytes, mime] of [
      ["voice.webm", audioOnly, "video/webm"],
      ["VOICE.WEBM", webm(2, [2, 2]), "video/webm"],
      ["call.webm", webm(3, [1, 2]), "video/webm"],
      ["screen.webm", webm(4, [1]), "video/webm"],
      ["subtitles.webm", webm(5, [17]), "video/webm"],
      ["cut.webm", webm(6, [2]).subarray(0, 40), "video/webm"],
      ["empty.webm", Buffer.alloc(0), "video/webm"],
      ["voice.weba", audioOnly, "audio/webm"],
    ] as const) {
      const path = join(root, name);
      expect(attachmentTypeFor(path).mime).toBe(mime); // valid without a source
      writeFileSync(path, bytes);
      expect([name, resolveLocalAttachment(path, false)]).toMatchObject([
        name,
        { kind: "file", mime, sizeBytes: bytes.length },
      ]);
    }
  });

  it("rejects symlinks and non-regular sources before upload", () => {
    const root = reapMk(join(tmpdir(), "claudexor-local-attachment-bad-"));
    const target = join(root, "target.txt");
    const link = join(root, "link.txt");
    const dir = join(root, "dir");
    writeFileSync(target, "sentinel");
    symlinkSync(target, link);
    mkdirSync(dir);
    expect(() => resolveLocalAttachment(link, false)).toThrow(/regular non-symlink/);
    expect(() => resolveLocalAttachment(dir, false)).toThrow(/regular non-symlink/);
  });

  it("refuses a same-sized pathname replacement after selection", () => {
    const root = reapMk(join(tmpdir(), "claudexor-local-attachment-swap-"));
    const path = join(root, "note.txt");
    const moved = join(root, "original.txt");
    writeFileSync(path, "original");
    const selected = resolveLocalAttachment(path, false);
    expect(selected).toMatchObject({ kind: "file", mime: "text/plain", sizeBytes: 8 });
    renameSync(path, moved);
    writeFileSync(path, "replaced");
    expect(() => openLocalAttachment(selected)).toThrow(/changed before upload/);
  });
});
