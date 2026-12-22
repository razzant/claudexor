import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { afterAll, expect, it } from "vitest";
import { parseArgs } from "./args.js";
import { cliRunAttachments, materializeCliRunAttachments } from "./run-attachments.js";

const root = mkdtempSync(join(tmpdir(), "claudexor-cli-attachment-order-"));
afterAll(() => rmSync(root, { recursive: true, force: true }), 0);

it("preserves interwoven paths and ready IDs through MIME resolution and out-of-order uploads", async () => {
  const first = join(root, "first image.png");
  const mimeByContent = join(root, "sighting.noext");
  const sound = join(root, "sound.wav");
  for (const file of [first, mimeByContent, sound]) writeFileSync(file, "offline fixture");
  const parsed = parseArgs([
    "agent",
    "synthetic prompt",
    "--attach-resource",
    "previous",
    "--image",
    first,
    `--attach=${sound}`,
    "--attach-resource=earlier, later",
    "--image",
    mimeByContent,
  ]);
  const ordered = cliRunAttachments(parsed);
  expect(
    ordered.map((input) =>
      "resourceId" in input ? input.resourceId : [input.name, input.kind, input.mime],
    ),
  ).toEqual([
    "previous",
    ["first image.png", "image", "image/png"],
    ["sound.wav", "file", "audio/wav"],
    "earlier",
    "later",
    ["sighting.noext", "image", "application/octet-stream"],
  ]);
  const complete = new Map<string, () => void>();
  const result = materializeCliRunAttachments(
    ordered,
    (file) =>
      new Promise((resolve) => {
        complete.set(file.path, () => resolve({ resourceId: `uploaded:${file.name}` }));
      }),
  );
  expect([...complete.keys()]).toEqual([first, sound, mimeByContent]);
  for (const file of [mimeByContent, sound, first]) complete.get(file)!();
  expect((await result).map(({ resourceId }) => resourceId)).toEqual([
    "previous",
    "uploaded:first image.png",
    "uploaded:sound.wav",
    "earlier",
    "later",
    "uploaded:sighting.noext",
  ]);
});

it("retains the per-flag comma grammar and does not stat a resource ID", async () => {
  expect(() => cliRunAttachments(parseArgs(["ask", "q", "--image=,"]))).toThrow(
    /invalid --image value/,
  );
  const ordered = cliRunAttachments(parseArgs(["ask", "q", "--attach-resource", "not/a/path"]));
  await expect(
    materializeCliRunAttachments(ordered, async () => {
      throw Error("unexpected upload");
    }),
  ).resolves.toEqual([{ resourceId: "not/a/path" }]);
});

it("takes an absolute comma path as one file and preserves list and repeated-flag order", () => {
  const dir = join(root, "room,take");
  mkdirSync(dir);
  const clip = join(dir, "clip.mp4");
  const image = join(root, "frame,close.png");
  const text = join(root, "brief.txt");
  const audio = join(root, "take.wav");
  for (const path of [clip, image, text, audio]) writeFileSync(path, "offline fixture");

  expect(
    cliRunAttachments(
      parseArgs([
        "ask",
        "q",
        "--attach",
        ` ${clip} `,
        "--image",
        image,
        `--attach=${text}, ${audio}`,
        `--attach-resource=${image}`,
      ]),
    ).map((item) => ("resourceId" in item ? item.resourceId : [item.path, item.mime])),
  ).toEqual([
    [clip, "video/mp4"],
    [image, "image/png"],
    [text, "text/plain"],
    [audio, "audio/wav"],
    ...image.split(","),
  ]);
});

it.skipIf(isAbsolute(relative(process.cwd(), root)))(
  "resolves a relative comma path from the invoking folder",
  () => {
    const clip = join(root, "relative,clip.mp4");
    writeFileSync(clip, "offline fixture");
    expect(
      cliRunAttachments(parseArgs(["ask", "q", `--attach=${relative(process.cwd(), clip)}`])),
    ).toEqual([expect.objectContaining({ path: clip, mime: "video/mp4" })]);
  },
);
