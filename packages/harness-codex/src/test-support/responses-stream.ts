import { ReadableStream } from "node:stream/web";

export const nativeItems = [
  {
    type: "reasoning",
    id: "rs_native",
    encrypted_content: "OPAQUE+/==",
    summary: [{ type: "summary_text", text: "думать" }],
    extra: { kept: true },
  },
  {
    type: "message",
    id: "msg_native",
    role: "assistant",
    phase: "commentary",
    content: [{ type: "output_text", text: "готово 🐍" }],
  },
  {
    type: "function_call",
    id: "fc_native",
    call_id: "call_original",
    name: "inspect",
    arguments: '{ "path": "a" }',
    encrypted_function_args: ["opaque-args"],
  },
];
export const frame = (value: unknown, newline = "\n") =>
  `data: ${JSON.stringify(value)}${newline}${newline}`;
export function stream(value: string, chunkSize = 5): Response {
  const bytes = new TextEncoder().encode(value);
  let offset = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
        offset += chunkSize;
      },
    }),
  );
}
