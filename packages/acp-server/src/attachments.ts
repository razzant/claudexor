import { RequestError, type ContentBlock, type PromptCapabilities } from "@agentclientprotocol/sdk";
import type { AttachmentKind } from "@claudexor/schema";

// The server accepts these ACP block forms. The daemon owns route admission
// (adapters' MIME, size, count and transport limits) for each submitted turn.
export const promptCapabilities = {
  image: true,
  audio: true,
  embeddedContext: true,
} satisfies PromptCapabilities;

type AttachmentInput = { kind: AttachmentKind; mime: string; name: string; data: string };

/** One ordered projection to the engine's text + resource-reference turn.
 * Text markers bind each binary position to its attachment, without putting
 * its bytes or URI in text history or promising a provider-interleaved turn. */
export function projectPrompt(blocks: readonly ContentBlock[]): {
  prompt: string;
  attachments: AttachmentInput[];
} {
  const text: string[] = [];
  const attachments: AttachmentInput[] = [];
  for (const [index, block] of blocks.entries()) {
    const attach = (kind: AttachmentKind, mime: string, data: string) => {
      const name = `acp-${block.type}-${index + 1}`;
      // Node's decoder is forgiving. Check the alphabet and the last quartet
      // before upload so malformed data cannot become a different attachment.
      if (!validBase64(data) || (!data && block.type !== "resource")) {
        throw RequestError.invalidParams(
          { blockIndex: index, blockType: block.type },
          `Prompt block ${index + 1} must carry valid base64 attachment data`,
        );
      }
      attachments.push({ kind, mime, name, data });
      return `Attachment: ${name} (${mime})`;
    };

    switch (block.type) {
      case "text":
        text.push(block.text);
        break;
      case "image":
        text.push(attach("image", block.mimeType, block.data));
        break;
      case "audio":
        text.push(attach("file", block.mimeType, block.data));
        break;
      case "resource": {
        const resource = block.resource;
        if ("blob" in resource) {
          const mime = resource.mimeType ?? "application/octet-stream";
          text.push(attach(mime.startsWith("image/") ? "image" : "file", mime, resource.blob));
        } else {
          // Retain the ACP embedded resource's mandatory file as well as its
          // text preview. A plain ACP text block has no file requirement.
          const marker = attach(
            "file",
            resource.mimeType ?? "text/plain",
            Buffer.from(resource.text, "utf8").toString("base64"),
          );
          // Put the preview at the file's position rather than adding another
          // block. A resource containing Markdown fences is still one preview.
          const fence = resourceFence(resource.text);
          text.push(
            `${marker}\nContext from ${resource.uri}:\n${fence}\n${resource.text}\n${fence}`,
          );
        }
        break;
      }
      case "resource_link":
        text.push(`Referenced resource: ${block.uri} (${block.name})`);
        break;
    }
  }
  return { prompt: text.join("\n\n"), attachments };
}

function resourceFence(text: string): string {
  let width = 3;
  for (const [run] of text.matchAll(/`{3,}/g)) width = Math.max(width, run.length + 1);
  return "`".repeat(width);
}

function validBase64(data: string): boolean {
  const end = data.length - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
  const tailStart = end - (end % 4 || Math.min(end, 4));
  if (/[^a-zA-Z0-9+/]/.test(data.slice(0, end))) return false;
  const tail = data.slice(tailStart);
  const canonical = Buffer.from(tail, "base64").toString("base64");
  return tail === canonical || tail === canonical.replace(/=+$/, "");
}
