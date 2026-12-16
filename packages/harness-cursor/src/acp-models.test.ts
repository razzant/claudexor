import { describe, expect, it } from "vitest";
import type { spawnProcess } from "@claudexor/core";
import { HarnessModel } from "@claudexor/schema";
import {
  cursorAcpExchange,
  cursorModelContextOffers,
  parseCursorAcpModels,
  queryCursorAcpModels,
  type CursorAcpModel,
} from "./acp-models.js";

const reply = (id: number, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
const option = (id: string, values: string[], names: Record<string, string> = {}) => ({
  id,
  name: id,
  type: "select",
  currentValue: values[0],
  options: values.map((value) => ({ value, name: names[value] ?? value })),
});
const neon = (extra: object[] = [], contexts = ["200k", "1m"], efforts = ["high", "xhigh"]) => ({
  value: "gemini-4-neon",
  name: "Gemini 4 Neon",
  configOptions: [
    option("context", contexts, { "1m": "1M", "200k": "200K" }),
    option("reasoning_effort", efforts),
    ...extra,
  ],
});
const LISTED = { models: [neon()] };
const rows = (...ids: string[]) => ids.map((id) => HarnessModel.parse({ id }));
const models = (result: unknown) => parseCursorAcpModels(result) as CursorAcpModel[];

describe("cursorAcpExchange", () => {
  it("asks the list once after one valid initialize reply and takes only the first list reply", () => {
    const exchange = cursorAcpExchange();
    expect(JSON.parse(exchange.first)).toMatchObject({ id: 1, method: "initialize" });
    const listed = exchange.receive(reply(1, { protocolVersion: 1 }));
    expect(listed && "write" in listed && JSON.parse(listed.write)).toMatchObject({
      id: 2,
      method: "cursor/list_available_models",
    });
    // A repeated initialize reply never asks again; vendor requests change nothing.
    expect(exchange.receive(reply(1, { protocolVersion: 1 }))).toBeNull();
    expect(exchange.receive(JSON.stringify({ jsonrpc: "2.0", method: "x", id: 9 }))).toBeNull();
    expect(exchange.receive("not json")).toBeNull();
    const answer = exchange.receive(reply(2, LISTED));
    expect(answer && "answer" in answer && answer.answer?.[0]?.value).toBe("gemini-4-neon");
  });

  it("ends without an answer on a malformed initialize reply or a premature list reply", () => {
    const malformed = cursorAcpExchange();
    expect(
      malformed.receive(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 1 } })),
    ).toEqual({ answer: null });
    expect(malformed.receive(reply(2, LISTED))).toEqual({ answer: null });
    const premature = cursorAcpExchange();
    expect(premature.receive(reply(2, LISTED))).toEqual({ answer: null });
  });
});

type Event = Awaited<ReturnType<ReturnType<typeof spawnProcess>["next"]>>["value"];

/** A scripted ACP process: answers each written request, then ends as told. */
function fakeAcp(script: {
  initialize?: string[];
  list?: string[];
  exitOnEof?: boolean;
  unconfirmed?: boolean;
  drain?: "complete" | "truncated";
}) {
  const writes: string[] = [];
  const spawn = ((_bin: string, args: string[], opts: Parameters<typeof spawnProcess>[2]) =>
    (async function* () {
      expect(args.at(-1)).toBe("acp");
      const queue: string[] = [];
      let eof = false;
      let wake = () => {};
      opts?.onSpawn?.({
        write: (frame: string) => {
          writes.push(frame);
          const method = JSON.parse(frame).method;
          queue.push(...(method === "initialize" ? (script.initialize ?? [reply(1, {})]) : []));
          queue.push(...(method === "cursor/list_available_models" ? (script.list ?? []) : []));
          wake();
          return true;
        },
        end: () => {
          eof = true;
          wake();
        },
        closed: false,
      } as never);
      const stopped = () => opts?.abortSignal?.aborted === true;
      for (;;) {
        const line = queue.shift();
        if (line !== undefined) {
          yield { type: "stdout", line } as Event;
          continue;
        }
        if ((eof && script.exitOnEof !== false) || stopped()) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
          opts?.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      yield { type: "exit", code: 0, signal: null, drain: script.drain ?? "complete" } as Event;
      if (script.unconfirmed) yield { type: "termination_unconfirmed" } as Event;
    })()) as unknown as typeof spawnProcess;
  return { spawn, writes };
}

describe("queryCursorAcpModels", () => {
  const run = (script: Parameters<typeof fakeAcp>[0], signal?: AbortSignal) => {
    const acp = fakeAcp(script);
    return {
      acp,
      read: queryCursorAcpModels("cursor-agent", {}, undefined, signal, {
        spawn: acp.spawn,
        timeoutMs: 2_000,
        graceMs: 20,
      }),
    };
  };

  it("publishes the one answer after EOF and a natural exit, writing the list request once", async () => {
    const { acp, read } = run({
      initialize: [reply(1, {}), reply(1, {})],
      list: [reply(2, LISTED), reply(2, { models: [] })],
    });
    expect((await read)?.map((model) => model.value)).toEqual(["gemini-4-neon"]);
    expect(acp.writes.filter((frame) => frame.includes("list_available_models"))).toHaveLength(1);
  });

  it("publishes after a grace stop only when that stop is confirmed", async () => {
    expect(await run({ list: [reply(2, LISTED)], exitOnEof: false }).read).not.toBeNull();
    const unconfirmed = run({ list: [reply(2, LISTED)], exitOnEof: false, unconfirmed: true });
    expect(await unconfirmed.read).toBeNull();
  });

  it("publishes nothing on a truncated drain, a cancel, a missing answer or the deadline", async () => {
    expect(await run({ list: [reply(2, LISTED)], drain: "truncated" }).read).toBeNull();
    const aborted = new AbortController();
    aborted.abort();
    expect(await run({ list: [reply(2, LISTED)] }, aborted.signal).read).toBeNull();
    expect(await run({ list: [reply(2, { models: [] })] }).read).toBeNull();
    const silent = fakeAcp({ list: [] });
    const late = queryCursorAcpModels("cursor-agent", {}, undefined, undefined, {
      spawn: silent.spawn,
      timeoutMs: 30,
      graceMs: 20,
    });
    expect(await late).toBeNull();
  });
});

describe("cursorModelContextOffers", () => {
  const listed = rows("gemini-4-neon-high", "gemini-4-neon-xhigh");

  it("offers each context for each exactly listed level, in the vendor's order", () => {
    const offers = cursorModelContextOffers(models(LISTED), listed);
    expect(offers.map((offer) => offer.selector)).toEqual([
      "context/200k/gemini-4-neon-high",
      "context/1m/gemini-4-neon-high",
      "context/200k/gemini-4-neon-xhigh",
      "context/1m/gemini-4-neon-xhigh",
    ]);
    expect(offers[3]).toEqual({
      selector: "context/1m/gemini-4-neon-xhigh",
      modelId: "gemini-4-neon-xhigh",
      nativeId: "gemini-4-neon[context=1m,reasoning_effort=xhigh]",
      context: "1m",
      label: "1M",
      effort: "xhigh",
    });
  });

  it("offers nothing for another axis, a repeated value or model, or an unlisted or hint level", () => {
    const none = (result: unknown, ids = listed) =>
      expect(cursorModelContextOffers(models(result), ids)).toEqual([]);
    none({ models: [neon([option("fast", ["false", "true"])])] });
    none({ models: [neon([], ["1m", "1m"])] });
    none({ models: [neon([], ["1m"], ["xhigh", "xhigh"])] });
    none({ models: [neon(), neon()] });
    none(LISTED, rows("gemini-4-neon"));
    none(LISTED, [HarnessModel.parse({ id: "gemini-4-neon-xhigh", origin: "hint" })]);
    none({
      models: [{ ...neon(), configOptions: [neon().configOptions[1], neon().configOptions[0]] }],
    });
    none({ models: [{ ...neon(), value: "gemini-4-neon-high" }] });
  });

  it("rejects only the duplicated flat level and preserves the remaining vendor order", () => {
    const offers = cursorModelContextOffers(
      models({ models: [neon([], ["300k", "1m"], ["xhigh", "high"])] }),
      [...listed, HarnessModel.parse({ id: "gemini-4-neon-high" })],
    );
    expect(offers.map(({ selector }) => selector)).toEqual([
      "context/300k/gemini-4-neon-xhigh",
      "context/1m/gemini-4-neon-xhigh",
    ]);
  });

  it("never offers one selector twice", () => {
    const twice = { models: [neon(), { ...neon(), value: "gemini-4-neon " }] };
    const selectors = cursorModelContextOffers(models(twice), listed).map((o) => o.selector);
    expect(new Set(selectors).size).toBe(selectors.length);
  });
});
