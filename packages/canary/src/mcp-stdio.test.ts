import type { TestContext } from "vitest";
import { describe, expect, it, vi } from "vitest";
import { closeThenDispose, type McpStdioClient } from "./mcp-stdio.js";
import type { Sandbox } from "./support.js";

const sandbox = () => ({ dispose: vi.fn() }) as unknown as Sandbox;
const client = (close: () => Promise<void>) => ({ close }) as unknown as McpStdioClient;
const context = (signal = new AbortController().signal) => ({ signal }) as TestContext;

describe("closeThenDispose", () => {
  it("leaves stopping and removal to the tail after every client closed", async () => {
    const sb = sandbox();
    const order: string[] = [];
    const clients = ["a", "b"].map((name) =>
      client(async () => {
        order.push(name);
      }),
    );
    const tail = await closeThenDispose(context(), sb, clients);
    expect(order).toEqual(["a", "b"]);
    expect(sb.dispose).not.toHaveBeenCalled();
    tail();
    expect(sb.dispose).toHaveBeenCalledExactlyOnceWith();
  });

  it("stops the daemon, keeps the files and keeps the error when a client close rejects", async () => {
    const sb = sandbox();
    const failure = new Error("client close failed");
    await expect(
      closeThenDispose(context(), sb, [client(() => Promise.reject(failure))]),
    ).rejects.toBe(failure);
    expect(sb.dispose).toHaveBeenCalledExactlyOnceWith({ keepFiles: true });
  });

  it.each(["before", "during"])(
    "stops the daemon and keeps the files when aborted %s close",
    async (when) => {
      const controller = new AbortController();
      if (when === "before") controller.abort();
      const sb = sandbox();
      await closeThenDispose(context(controller.signal), sb, [
        client(async () => {
          await Promise.resolve();
          if (when === "during") controller.abort();
        }),
      ]);
      expect(sb.dispose).toHaveBeenCalledExactlyOnceWith({ keepFiles: true });
    },
  );

  it("runs the disposal tail only after the pending close settles", async () => {
    const sb = sandbox();
    let settle = () => {};
    const closing = closeThenDispose(context(), sb, [
      client(() => new Promise<void>((resolve) => (settle = resolve))),
    ]).then((tail) => tail());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sb.dispose).not.toHaveBeenCalled();
    settle();
    await closing;
    expect(sb.dispose).toHaveBeenCalledExactlyOnceWith();
  });
});
