import type { ServerResponse } from "node:http";

export function inlineContentDisposition(fileName: string): string {
  return contentDisposition("inline", fileName);
}

/** RFC 6266/RFC 5987 filename projection with an ASCII compatibility fallback. */
export function contentDisposition(kind: "inline" | "attachment", fileName: string): string {
  const validUtf8 = Buffer.from(fileName, "utf8")
    .toString("utf8")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f]/g, "_");
  const bounded = [...validUtf8].slice(0, 180).join("") || "remote-file";
  const fallback =
    [...bounded]
      .map((character) => (/^[A-Za-z0-9._ -]$/.test(character) ? character : "_"))
      .join("")
      .slice(0, 180) || "remote-file";
  const encoded = encodeURIComponent(bounded).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export function writeBinaryResponse(
  response: ServerResponse,
  status: number,
  body: Buffer,
  contentType: string,
  fileName: string,
): void {
  if (
    !Buffer.isBuffer(body) ||
    typeof contentType !== "string" ||
    contentType.length === 0 ||
    typeof fileName !== "string" ||
    fileName.length === 0
  ) {
    throw new TypeError("binary response is invalid");
  }
  response.writeHead(status, {
    "content-type": contentType,
    "content-length": body.length,
    "content-disposition": inlineContentDisposition(fileName),
    "cache-control": "private, no-store",
  });
  response.end(body);
}
