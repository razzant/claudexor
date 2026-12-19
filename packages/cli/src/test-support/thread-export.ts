import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { expect } from "vitest";
import type { threadExportService } from "../thread-export-services.js";

/** Verify the digest against the received stream before using it in a retirement. */
export async function receiveThreadItem(
  service: ReturnType<typeof threadExportService>,
  threadId: string,
  exportId: string,
  itemId: string,
) {
  const chunks: Buffer[] = [];
  const headers: Record<string, unknown> = {};
  const res = Object.assign(new PassThrough(), {
    writeHead: (_status: number, values: Record<string, unknown>) => Object.assign(headers, values),
  });
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  await service.transferThreadExportItem(threadId, exportId, itemId, res as never);
  const bytes = Buffer.concat(chunks);
  const sha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  expect(headers["ETag"]).toBe(`"${sha256}"`);
  return { bytes, sha256 };
}
