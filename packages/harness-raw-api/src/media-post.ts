/** Keep the ordinary fetch proxy/TLS, but do not let fetch replay an upload.
 * Manual redirect returns the first 3xx. A one-use stream has no replayable
 * source in Node's fetch, including its automatic 421 retry path. */
export function nativeMediaPost(body: string): RequestInit & { duplex: "half" } {
  const bytes = new TextEncoder().encode(body);
  return {
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    duplex: "half",
    redirect: "manual",
    headers: { "content-length": String(bytes.byteLength) },
  };
}
