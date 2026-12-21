import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { THREAD, TURN, vendor, wire } from "./test-support/usage-refusal-wire.js";
import { withCodexVendorFailure } from "./vendor-failure.js";

/**
 * #558: Codex's own TYPED usage refusal (`usage_limit_exceeded` in the
 * rollout, `usageLimitExceeded` on the app-server wire) is one code for a spent
 * plan window and a workspace out of credits alike, with no reopening time of
 * its own. The adapter translates that code, never the words, into one typed
 * limit per try whose reopening is unknown. Neither diagnostic below can
 * produce a limit on its own.
 */
const CREDITS =
  "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.";
const WINDOW_WORDS =
  "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 4th, 2026 9:38 AM.";
const USAGE_REFUSAL: NonNullable<HarnessEvent["rate_limit"]> = {
  applies_to_request_kinds: ["text"],
  resets_at: null,
  retry_delay_ms: null,
  reopening: "unknown",
};

type Frame = Record<string, unknown>;
const turnError = (message: string, codexErrorInfo?: unknown): Frame => ({
  message,
  ...(codexErrorInfo === undefined ? {} : { codexErrorInfo }),
  additionalDetails: null,
});
const nextTurn: Frame = {
  method: "turn/started",
  params: { threadId: THREAD, turn: { id: "turn-next" } },
};
const failedTurn = (error: Frame, id = TURN): Frame => ({
  method: "turn/completed",
  params: { threadId: THREAD, turn: { id, status: "failed", error, items: [] } },
});
const errorFrame = (error: Frame, turnId: string | null = TURN): Frame => ({
  method: "error",
  params: { error, willRetry: false, threadId: THREAD, turnId },
});
const systemError: Frame = {
  method: "thread/status/changed",
  params: { threadId: THREAD, status: { type: "systemError" } },
};
const commandStarted: Frame = {
  method: "item/started",
  params: {
    threadId: THREAD,
    turnId: TURN,
    item: { type: "commandExecution", id: "cmd-bg", command: "sleep 30", status: "inProgress" },
  },
};

const errors = (events: HarnessEvent[]) => events.filter((event) => event.type === "error");
const limits = (events: HarnessEvent[]) => events.filter((event) => event.rate_limit);

describe("Codex usage refusal on the app-server wire (#558)", () => {
  it("translates a failed turn's typed usageLimitExceeded, whatever its words, into one unknown-reopening limit", async () => {
    const events = await wire(
      vendor({ afterTurn: [failedTurn(turnError(CREDITS, "usageLimitExceeded"))], status: "idle" }),
    );
    expect(errors(events)).toHaveLength(1);
    expect(errors(events)[0]).toMatchObject({ error: CREDITS, rate_limit: USAGE_REFUSAL });
    expect(limits(events)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      type: "completed",
      payload: { harness_reported_error: true },
    });
  });

  it.each<[string, unknown]>([
    [WINDOW_WORDS, undefined],
    [
      "network failure reading account/rateLimits/read",
      { httpConnectionFailed: { httpStatusCode: null } },
    ],
  ])("keeps failed-turn diagnostics without a typed quota refusal: %s", async (words, code) => {
    const events = await wire(
      vendor({ afterTurn: [failedTurn(turnError(words, code))], status: "idle" }),
    );
    expect(errors(events)).toEqual([expect.objectContaining({ error: words })]);
    expect(limits(events)).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      type: "completed",
      payload: { harness_reported_error: true },
    });
  });

  it("reads the typed reason a systemError raced ahead of (recorded order: systemError, error, failed turn)", async () => {
    const error = turnError(CREDITS, "usageLimitExceeded");
    const events = await wire(
      vendor({
        afterTurn: [systemError, errorFrame(error), failedTurn(error)],
        status: "systemError",
      }),
    );
    expect(errors(events)).toHaveLength(1);
    expect(errors(events)[0]).toMatchObject({
      error: "Codex app-server thread settled in systemError",
      rate_limit: USAGE_REFUSAL,
    });
    expect(events.at(-1)).toMatchObject({
      type: "completed",
      payload: { harness_reported_error: true },
    });
  });

  it("takes a typed reason the process wrote only while it shut down, without waiting for one", async () => {
    const events = await wire(
      vendor({
        afterTurn: [systemError],
        status: "systemError",
        closing: [errorFrame(turnError(CREDITS, "usageLimitExceeded"))],
      }),
    );
    expect(errors(events)).toHaveLength(1);
    expect(errors(events)[0]?.rate_limit).toEqual(USAGE_REFUSAL);
  });

  it.each([false, true])(
    "C4 wire: lifecycle-only systemError binds the refusal only to the observed turn (superseded: %s)",
    async (superseded) => {
      const next = "turn-next";
      const refusal = turnError(CREDITS, "usageLimitExceeded");
      const closing = [errorFrame(refusal)];
      if (superseded)
        closing.push(
          { method: "turn/started", params: { threadId: THREAD, turn: { id: next } } },
          errorFrame(refusal, next),
        );
      const events = await wire(
        vendor({
          afterTurn: [
            {
              method: "turn/completed",
              params: { threadId: THREAD, turn: { id: TURN, status: "completed", items: [] } },
            },
          ],
          status: "systemError",
          closing,
        }),
      );
      expect(errors(events)).toHaveLength(1);
      expect(errors(events)[0]?.error).toBe("Codex app-server thread settled in systemError");
      const payload = events.at(-1)?.payload;
      expect(payload?.["native_turn_id"]).toBe(superseded ? null : TURN);
      expect(limits(events)).toHaveLength(superseded ? 0 : 1);
      if (superseded) expect(payload).not.toHaveProperty("vendor_failure");
      else {
        expect(errors(events)[0]?.rate_limit).toEqual(USAGE_REFUSAL);
        expect(payload?.["vendor_failure"]).toEqual({
          code: "usageLimitExceeded",
          message: CREDITS,
          source: "codex_app_server",
        });
      }
    },
  );

  it("keeps a root refusal the loop read and dropped before a systemError settled the run", async () => {
    const events = await wire(
      vendor({
        afterTurn: [errorFrame(turnError(CREDITS, "usageLimitExceeded")), systemError],
        status: "systemError",
      }),
    );
    expect(errors(events)).toHaveLength(1);
    expect(errors(events)[0]).toMatchObject({
      error: "Codex app-server thread settled in systemError",
      rate_limit: USAGE_REFUSAL,
    });
    expect(limits(events)).toHaveLength(1);
  });

  it("types a failed turn whose own error carries only words from the root's non-retrying frame", async () => {
    for (const words of [CREDITS, WINDOW_WORDS]) {
      const events = await wire(
        vendor({
          afterTurn: [
            errorFrame(turnError(CREDITS, "usageLimitExceeded")),
            failedTurn(turnError(words)),
          ],
          status: "idle",
        }),
      );
      expect(errors(events)).toHaveLength(1);
      expect(errors(events)[0]).toMatchObject({ error: words, rate_limit: USAGE_REFUSAL });
      expect(limits(events)).toHaveLength(1);
    }
  });

  it("a retrying frame is not the refusal: it stays transport status and limits nothing", async () => {
    const events = await wire(
      vendor({
        afterTurn: [
          {
            method: "error",
            params: {
              error: turnError(CREDITS, "usageLimitExceeded"),
              willRetry: true,
              threadId: THREAD,
              turnId: TURN,
            },
          },
          systemError,
        ],
        status: "systemError",
      }),
    );
    expect(limits(events)).toEqual([]);
    expect(events.some((event) => event.status?.kind === "api_retry")).toBe(true);
  });

  it("a sub-agent's refusal never limits the root, on a root failure or a root success", async () => {
    const CHILD = "thread-child";
    const typed = turnError(CREDITS, "usageLimitExceeded");
    const childFrames: Frame[] = [
      { method: "error", params: { error: typed, willRetry: false, threadId: CHILD, turnId: "c" } },
      {
        method: "turn/completed",
        params: { threadId: CHILD, turn: { id: "c", status: "failed", error: typed, items: [] } },
      },
    ];
    const failed = await wire(
      vendor({
        afterTurn: [...childFrames, failedTurn(turnError("Selected model is at capacity."))],
        status: "idle",
      }),
    );
    expect(errors(failed)).toHaveLength(1);
    expect(limits(failed)).toEqual([]);
    const settled = await wire(
      vendor({ afterTurn: [...childFrames, systemError], status: "systemError" }),
    );
    expect(errors(settled)).toHaveLength(1);
    expect(limits(settled)).toEqual([]);
    const answered = await wire(
      vendor({
        afterTurn: [
          ...childFrames,
          {
            method: "item/completed",
            params: {
              threadId: THREAD,
              turnId: TURN,
              item: { type: "agentMessage", id: "answer", text: "done" },
            },
          },
          {
            method: "turn/completed",
            params: { threadId: THREAD, turn: { id: TURN, status: "completed", items: [] } },
          },
        ],
        status: "idle",
      }),
    );
    expect(errors(answered)).toEqual([]);
    expect(limits(answered)).toEqual([]);
    expect(answered.some((event) => event.final && event.text === "done")).toBe(true);
  });

  it.each([TURN, "turn-next"])(
    "a new root turn clears the earlier turn's refusal (completion %s)",
    async (id) => {
      const events = await wire(
        vendor({
          afterTurn: [
            errorFrame(turnError(CREDITS, "usageLimitExceeded")),
            nextTurn,
            failedTurn(turnError("Selected model is at capacity."), id),
          ],
          status: "idle",
        }),
      );
      expect(errors(events)).toMatchObject([{ error: "Selected model is at capacity." }]);
      expect(limits(events)).toEqual([]);
      // Only the turn that replaced the refused one can own the failure.
      expect(events.at(-1)).toMatchObject({
        type: "completed",
        payload: { native_turn_id: id === TURN ? null : id, harness_reported_error: true },
      });
    },
  );

  it.each([
    ["prior turn", "previous", false],
    ["unnamed turn", null, false],
    ["current turn superseded by the failed result", TURN, false],
    ["late quota contradicting the failed result", TURN, true],
  ] as const)("D1 wire: rejects %s as quota evidence", async (_case, turnId, closing) => {
    const quota = errorFrame(turnError(CREDITS, "usageLimitExceeded"), turnId);
    const network = failedTurn(turnError("fixture connection error", "httpConnectionFailed"));
    const events = await wire(
      vendor({
        afterTurn: closing ? [network] : [quota, network],
        closing: closing ? [quota] : [],
        status: "idle",
      }),
    );
    expect(errors(events)).toHaveLength(1);
    expect(limits(events)).toEqual([]);
    expect(events.at(-1)?.payload?.["vendor_failure"]).toMatchObject({
      code: "httpConnectionFailed",
    });
  });

  it("D1 wire: prior turn quota and current words-only failure do not establish a limit", async () => {
    const events = await wire(
      vendor({
        afterTurn: [
          errorFrame(turnError(CREDITS, "usageLimitExceeded"), "previous"),
          failedTurn(turnError("fixture connection ended")),
        ],
        status: "idle",
      }),
    );
    expect(limits(events).length, "stale quota signals").toBe(0);
    expect(events.at(-1)?.payload?.["vendor_failure"]).toMatchObject({ code: null });
  });

  it("a cancelled root turn keeps its cancel: the refusal it read adds no error and no limit", async () => {
    const events = await wire(
      vendor({
        afterTurn: [
          errorFrame(turnError(CREDITS, "usageLimitExceeded")),
          {
            method: "turn/completed",
            params: { threadId: THREAD, turn: { id: TURN, status: "interrupted", items: [] } },
          },
        ],
        status: "idle",
      }),
    );
    expect(errors(events)).toEqual([]);
    expect(limits(events)).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "completed", aborted: true });
  });

  it("D1a wire: keeps the confirmed refusal after an earlier active status", async () => {
    const error = turnError("fixture rejected the turn", "usageLimitExceeded");
    const events = await wire(
      vendor({
        beforeStart: [
          {
            method: "thread/status/changed",
            params: { threadId: THREAD, status: { type: "active" } },
          },
        ],
        afterTurn: [systemError, errorFrame(error), failedTurn(error)],
        status: "systemError",
        replyLast: true,
      }),
    );
    const payload = events.at(-1)?.payload;
    expect(payload?.["native_turn_id"]).toBe(TURN);
    expect(limits(events).length).toBe(1);
    expect(limits(events)[0]?.rate_limit?.reopening).toBe("unknown");
    expect((payload?.["vendor_failure"] as Frame | undefined)?.["code"]).toBe("usageLimitExceeded");
  });

  it("D1a wire: a systemError is terminal even with a later start but no later completion", async () => {
    const events = await wire(
      vendor({ beforeStart: [systemError], afterTurn: [], status: "systemError", replyLast: true }),
    );
    expect(errors(events)[0]?.error).toBe("Codex app-server thread settled in systemError");
    expect(limits(events).length).toBe(0);
    expect(events.at(-1)?.type).toBe("completed");
  });

  describe("C6 wire: ordinary transport retry", () => {
    const words = "stream disconnected before completion: error sending request";
    const connection = (httpStatusCode: number | null) =>
      turnError(words, { httpConnectionFailed: { httpStatusCode } });
    const transient = { kind: "stream_disconnect", retry_delay_ms: null };

    it.each(["split failure frames", "confirming status during shutdown"])(
      "emits one retry signal for %s on the settled turn",
      async (order) => {
        const split = order === "split failure frames";
        const broken = connection(null);
        const events = await wire(
          vendor({
            afterTurn: split
              ? [errorFrame(broken), failedTurn(turnError(words))]
              : [failedTurn(broken)],
            status: "systemError",
            closing: split ? [] : [systemError],
          }),
        );
        expect(errors(events)[0]?.transient?.kind, "C6 missing transport signal").toBe(
          "stream_disconnect",
        );
        expect(errors(events)).toMatchObject([
          { error: "Codex app-server thread settled in systemError", transient },
        ]);
        expect(events.filter((event) => event.transient)).toHaveLength(1);
        expect(limits(events)).toEqual([]);
        expect(events.at(-1)?.payload?.["native_turn_id"]).toBe(TURN);
        expect(events.at(-1)?.payload?.["vendor_failure"]).toEqual({
          code: "httpConnectionFailed",
          message: words,
          source: "codex_app_server",
        });
      },
    );

    it.each([
      ["split 403", [errorFrame(connection(403)), failedTurn(turnError(words))], "systemError"],
      [
        "HTTP 409 contradicting a disconnect",
        [errorFrame(connection(409)), failedTurn(connection(null))],
        "systemError",
      ],
      ["idle with HTTP 403", [failedTurn(connection(403))], "idle"],
      [
        "typed quota contradicting a disconnect",
        [errorFrame(connection(null)), failedTurn(turnError(words, "usageLimitExceeded"))],
        "systemError",
      ],
      ["no completed turn", [errorFrame(connection(null)), systemError], "systemError"],
    ] as const)("does not propose retry for %s", async (_case, afterTurn, status) => {
      const events = await wire(vendor({ afterTurn: [...afterTurn], status }));
      expect(errors(events)).toHaveLength(1);
      expect(events.filter((event) => event.transient)).toEqual([]);
      expect(events.at(-1)?.type).toBe("completed");
    });

    it("does not carry retry evidence through a turn change during shutdown", async () => {
      const next = "turn-next";
      const nextWords = `next turn: ${words}`;
      const events = await wire(
        vendor({
          afterTurn: [failedTurn(connection(null))],
          status: "systemError",
          closing: [
            { method: "turn/started", params: { threadId: THREAD, turn: { id: next } } },
            failedTurn(turnError(nextWords), next),
            systemError,
          ],
        }),
      );
      expect(errors(events)).toHaveLength(1);
      expect(events.filter((event) => event.transient)).toEqual([]);
      expect(events.at(-1)?.payload?.["native_turn_id"]).toBe(next);
      expect(events.at(-1)?.payload?.["vendor_failure"]).toEqual({
        code: null,
        message: nextWords,
        source: "codex_app_server",
      });
    });
  });

  it("C7 wire: a typed diagnostic does not hide a disconnect reported by completion", async () => {
    const generic = "error sending request";
    const disconnect = "stream disconnected before completion";
    const events = await wire(
      vendor({
        afterTurn: [
          errorFrame(turnError(generic, { httpConnectionFailed: { httpStatusCode: null } })),
          failedTurn(turnError(disconnect)),
        ],
        status: "idle",
      }),
    );
    expect(errors(events)[0]?.transient?.kind, "C7 missing transport signal").toBe(
      "stream_disconnect",
    );
    expect(errors(events)).toHaveLength(1);
    expect(errors(events)[0]?.error).toBe(disconnect);
    expect(limits(events)).toHaveLength(0);
    expect(events.at(-1)?.payload).toMatchObject({
      native_turn_id: TURN,
      vendor_failure: { code: "httpConnectionFailed", message: generic },
    });
  });

  it("C7 wire: a late generic diagnostic does not erase the settled disconnect", async () => {
    const generic = "error sending request";
    const events = await wire(
      vendor({
        afterTurn: [failedTurn(turnError("stream disconnected"))],
        closing: [errorFrame(turnError(generic))],
        status: "idle",
      }),
    );
    expect(errors(events)[0]?.transient?.kind, "C7 missing transport signal").toBe(
      "stream_disconnect",
    );
    expect(errors(events)).toHaveLength(1);
    expect(limits(events)).toHaveLength(0);
    expect(events.at(-1)?.payload).toMatchObject({
      native_turn_id: TURN,
      vendor_failure: { code: null, message: generic },
    });
  });

  it("C7 wire: closing HTTP evidence vetoes an earlier settled disconnect", async () => {
    const events = await wire(
      vendor({
        afterTurn: [failedTurn(turnError("stream disconnected"))],
        closing: [
          errorFrame(
            turnError("error sending request", { httpConnectionFailed: { httpStatusCode: 403 } }),
          ),
        ],
        status: "idle",
      }),
    );
    expect(errors(events)).toHaveLength(1);
    expect(errors(events)[0]?.transient).toBeUndefined();
    expect(limits(events)).toHaveLength(0);
    expect(events.at(-1)?.payload?.["vendor_failure"]).toMatchObject({
      code: "httpConnectionFailed",
    });
  });

  it("still terminates a systemError that never gets a later terminal frame, with no invented limit", async () => {
    const events = await wire(vendor({ afterTurn: [systemError], status: "systemError" }));
    expect(errors(events)).toEqual([
      expect.objectContaining({ error: "Codex app-server thread settled in systemError" }),
    ]);
    expect(limits(events)).toEqual([]);
    expect(events.at(-1)?.payload).not.toHaveProperty("vendor_failure");
    expect(events.at(-1)).toMatchObject({
      type: "completed",
      payload: { harness_reported_error: true },
    });
  });

  it("keeps background-command custody before terminalizing, then carries the reason that arrived meanwhile", async () => {
    const error = turnError(CREDITS, "usageLimitExceeded");
    const server = vendor({
      afterTurn: [commandStarted, systemError],
      status: "systemError",
      backgroundReads: 3,
      duringWait: [errorFrame(error), failedTurn(error)],
    });
    const events = await wire(server);
    // The owned command was reported three times before it ended; only then the terminal.
    expect(server.reads()).toBe(4);
    expect(errors(events)).toHaveLength(1);
    expect(errors(events)[0]?.rate_limit).toEqual(USAGE_REFUSAL);
    expect(events.at(-1)?.type).toBe("completed");
  });
});

/**
 * The root turn's own failure record (`codexErrorInfo` and its words) that only
 * the app-server wire carried, a gap read in source: with no readable rollout
 * record it was dropped. It rides the terminal `completed` as `vendor_failure`
 * evidence (source `codex_app_server`), whatever the arrival order, and decides
 * nothing: the overloaded code adds no limit. Synthetic frames, not a recording.
 */
describe("the root turn's own failure record on the app-server wire", () => {
  const OVERLOADED = "Selected model is at capacity. Please try a different model.";
  const overloaded = turnError(OVERLOADED, "serverOverloaded");
  const wireRecord = (code: string | null, message: string | null) => ({
    code,
    message,
    source: "codex_app_server",
  });
  const recorded = (events: HarnessEvent[]) => events.at(-1)?.payload?.["vendor_failure"];

  const short = "Selected model is at capacity.";
  it.each([
    [
      "systemError, error, failed turn (recorded order)",
      [systemError, errorFrame(overloaded), failedTurn(overloaded)],
      "systemError",
      OVERLOADED,
    ],
    [
      "the error before the systemError",
      [errorFrame(overloaded), systemError],
      "systemError",
      OVERLOADED,
    ],
    ["a failed turn alone", [failedTurn(overloaded)], "idle", OVERLOADED],
    ["a short failed turn", [failedTurn(turnError(short, "serverOverloaded"))], "idle", short],
  ] as const)(
    "keeps it on the terminal whatever the arrival order: %s",
    async (_order, afterTurn, status, message) => {
      const events = await wire(vendor({ afterTurn: [...afterTurn], status }));
      expect(recorded(events)).toEqual(wireRecord("serverOverloaded", message));
      expect(events.at(-1)).toMatchObject({
        type: "completed",
        payload: { harness_reported_error: true },
      });
      expect(errors(events)).toHaveLength(1);
      expect(limits(events)).toEqual([]);
    },
  );

  it("takes a record written only at shutdown or during background custody, without waiting for one", async () => {
    const atShutdown = await wire(
      vendor({
        afterTurn: [systemError],
        status: "systemError",
        closing: [errorFrame(overloaded)],
      }),
    );
    expect(recorded(atShutdown)).toEqual(wireRecord("serverOverloaded", OVERLOADED));
    const server = vendor({
      afterTurn: [commandStarted, systemError],
      status: "systemError",
      backgroundReads: 3,
      duringWait: [errorFrame(overloaded), failedTurn(overloaded)],
    });
    const delayed = await wire(server);
    expect(server.reads()).toBe(4);
    expect(recorded(delayed)).toEqual(wireRecord("serverOverloaded", OVERLOADED));
  });

  it("a typed record outranks a later words-only one; between typed records the later speaks", async () => {
    const kept = await wire(
      vendor({
        afterTurn: [errorFrame(overloaded), failedTurn(turnError("turn failed"))],
        status: "idle",
      }),
    );
    expect(recorded(kept)).toEqual(wireRecord("serverOverloaded", OVERLOADED));
    const later = await wire(
      vendor({
        afterTurn: [
          errorFrame(turnError("first words", "serverOverloaded")),
          failedTurn(turnError("second words", { httpConnectionFailed: { httpStatusCode: 502 } })),
        ],
        status: "idle",
      }),
    );
    expect(recorded(later)).toEqual(wireRecord("httpConnectionFailed", "second words"));
  });

  it("a new root turn clears the earlier turn's record, and a failure without one carries none", async () => {
    const bare = await wire(
      vendor({ afterTurn: [errorFrame(overloaded), nextTurn, systemError], status: "systemError" }),
    );
    expect(bare.at(-1)).toMatchObject({
      type: "completed",
      payload: { harness_reported_error: true, native_turn_id: "turn-next" },
    });
    expect(bare.at(-1)?.payload).not.toHaveProperty("vendor_failure");
    for (const id of [TURN, "turn-next"]) {
      const words = await wire(
        vendor({
          afterTurn: [errorFrame(overloaded), nextTurn, failedTurn(turnError("later words"), id)],
          status: "idle",
        }),
      );
      // A superseded turn's completion still ends the run, but proves nothing about its failure.
      const current = id === "turn-next";
      expect(words.at(-1)).toMatchObject({
        type: "completed",
        payload: { harness_reported_error: true, native_turn_id: current ? id : null },
      });
      if (current) expect(recorded(words)).toEqual(wireRecord(null, "later words"));
      else expect(words.at(-1)?.payload).not.toHaveProperty("vendor_failure");
    }
  });

  it("a retrying frame followed by an answer leaves no failure behind", async () => {
    const events = await wire(
      vendor({
        afterTurn: [
          {
            method: "error",
            params: { error: overloaded, willRetry: true, threadId: THREAD, turnId: TURN },
          },
          {
            method: "item/completed",
            params: {
              threadId: THREAD,
              turnId: TURN,
              item: { type: "agentMessage", id: "answer", text: "done" },
            },
          },
          {
            method: "turn/completed",
            params: { threadId: THREAD, turn: { id: TURN, status: "completed", items: [] } },
          },
        ],
        status: "idle",
      }),
    );
    expect(events.some((event) => event.final && event.text === "done")).toBe(true);
    expect(errors(events)).toEqual([]);
    expect(events.at(-1)?.payload).not.toHaveProperty("vendor_failure");
    expect(events.at(-1)?.payload).not.toHaveProperty("harness_reported_error");
  });

  it("a sub-agent's record never becomes the root's, and a cancelled turn carries none", async () => {
    const CHILD = "thread-child";
    const child: Frame[] = [
      {
        method: "error",
        params: { error: overloaded, willRetry: false, threadId: CHILD, turnId: "c" },
      },
      {
        method: "turn/completed",
        params: {
          threadId: CHILD,
          turn: { id: "c", status: "failed", error: overloaded, items: [] },
        },
      },
    ];
    const settled = await wire(
      vendor({ afterTurn: [...child, systemError], status: "systemError" }),
    );
    expect(settled.at(-1)?.payload).not.toHaveProperty("vendor_failure");
    const cancelled = await wire(
      vendor({
        afterTurn: [
          errorFrame(overloaded),
          {
            method: "turn/completed",
            params: { threadId: THREAD, turn: { id: TURN, status: "interrupted", items: [] } },
          },
        ],
        status: "idle",
      }),
    );
    expect(cancelled.at(-1)).toMatchObject({ type: "completed", aborted: true });
    expect(cancelled.at(-1)?.payload).not.toHaveProperty("vendor_failure");
  });
});

/** The recorded rollout of #558's mechanism: a workspace out of credits, typed `usage_limit_exceeded`. */
const ROLLOUT_THREAD = "00000000-0000-7000-0000-000000000000";
const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/rollout/${name}`, import.meta.url));
const homes: string[] = [];
function codexHome(name: string): string {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-refusal-"));
  homes.push(home);
  const day = join(home, "sessions", "2026", "09", "12");
  mkdirSync(day, { recursive: true });
  copyFileSync(fixture(name), join(day, `rollout-2026-09-12T07-27-38-${ROLLOUT_THREAD}.jsonl`));
  return home;
}
afterAll(
  () => homes.splice(0).forEach((home) => rmSync(home, { recursive: true, force: true })),
  0,
); // synchronous removal: no deadline (#376, see vitest.setup.ts)
afterEach(() => vi.useRealTimers());

const ts = "2026-09-12T07:27:42.843Z";
const ev = (event: Partial<HarnessEvent>): HarnessEvent =>
  ({ session_id: "ses-usage", ts, ...event }) as HarnessEvent;
/** An app-server failed turn's terminal: a voiced error and no OS exit evidence. */
const appServerCompletion = ev({
  type: "completed",
  payload: {
    harness_reported_error: true,
    native_turn_id: "00000000-0000-7000-0000-000000000001",
  },
});

async function rollout(
  events: HarnessEvent[],
  name: string,
  { appServer = false } = {},
): Promise<HarnessEvent[]> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1789198058_100); // spawned in the usage-limit recording’s second
  const out: HarnessEvent[] = [];
  async function* stream() {
    yield* events;
  }
  for await (const event of withCodexVendorFailure(
    stream(),
    HarnessRunSpec.parse({ session_id: "ses-usage", intent: "explain", prompt: "hi", cwd: "/" }),
    { CODEX_HOME: codexHome(name) },
    () => ROLLOUT_THREAD,
    { appServer },
  ))
    out.push(event);
  return out;
}

describe("Codex usage refusal from the rollout record (#558, #414)", () => {
  const c7TransportError = ev({
    type: "error",
    error: "stream disconnected before completion",
    transient: { kind: "stream_disconnect", retry_delay_ms: null },
  });
  const c7Completion = (code: string | null) => ({
    ...appServerCompletion,
    payload: {
      ...appServerCompletion.payload,
      vendor_failure: { code, message: c7TransportError.error, source: "codex_app_server" },
    },
  });

  it("C7 rollout: a typed same-turn conflict strips the wire transient without asserting quota", async () => {
    const out = await rollout(
      [c7TransportError, c7Completion("httpConnectionFailed")],
      "recorded-usage-limit-exceeded-0.153.3.jsonl",
      { appServer: true },
    );
    expect(errors(out)[0]?.transient?.kind, "C7 conflicting transport signal").toBeUndefined();
    expect(errors(out)[0]?.error).toBe(c7TransportError.error);
    expect(limits(out)).toHaveLength(0);
    expect(out.at(-1)?.payload?.["vendor_failure"]).toMatchObject({
      code: "httpConnectionFailed",
    });
  });

  it("C7 rollout: a held words-only transient does not consume a typed quota refusal", async () => {
    const out = await rollout(
      [c7TransportError, c7Completion(null)],
      "recorded-usage-limit-exceeded-0.153.3.jsonl",
      { appServer: true },
    );
    expect(errors(out)[0]?.transient?.kind, "C7 transport signal alongside quota").toBeUndefined();
    expect(errors(out)[0]?.error).toBe(c7TransportError.error);
    expect(limits(out)).toEqual([out.at(-1)]);
    expect(out.at(-1)).toMatchObject({
      rate_limit: USAGE_REFUSAL,
      payload: { vendor_failure: { code: "usage_limit_exceeded" } },
    });
  });

  it("C7 rollout: a settled transport transient survives a same-turn non-quota record", async () => {
    const live = ev({ type: "status", status: { kind: "api_retry" } });
    const out = await rollout(
      [live, c7TransportError, c7Completion("httpConnectionFailed")],
      "recorded-other-0.153.3.jsonl",
      { appServer: true },
    );
    expect(out[0]).toEqual(live);
    expect(errors(out)).toEqual([c7TransportError]);
    expect(limits(out)).toHaveLength(0);
    expect(out.at(-1)?.payload?.["vendor_failure"]).toMatchObject({ code: "other" });
  });

  it("C7 rollout: an unclosed app-server stream releases only the diagnostic", async () => {
    const out = await rollout([c7TransportError], "recorded-other-0.153.3.jsonl", {
      appServer: true,
    });
    expect(
      errors(out)[0]?.transient?.kind,
      "C7 transport signal without completion",
    ).toBeUndefined();
    expect(errors(out)[0]?.error).toBe(c7TransportError.error);
    expect(limits(out)).toHaveLength(0);
  });

  it("D1 rollout: preserves the wire diagnostic without a limit if the stream throws", async () => {
    const stopped = new Error("fixture stream threw before its terminal");
    async function* stream() {
      yield ev({ type: "error", error: CREDITS, rate_limit: USAGE_REFUSAL });
      throw stopped;
    }
    const events = withCodexVendorFailure(
      stream(),
      HarnessRunSpec.parse({ session_id: "ses-usage", intent: "explain", prompt: "hi", cwd: "/" }),
      {},
      () => undefined,
    );
    const first = await events.next();
    expect(first.value).toMatchObject({ type: "error", error: CREDITS });
    expect(first.value?.rate_limit).toBeUndefined();
    await expect(events.next()).rejects.toBe(stopped);
  });

  it("adds the typed limit beside the forwarded evidence on a completion without exit evidence", async () => {
    const out = await rollout(
      [
        ev({ type: "error", error: "Codex app-server thread settled in systemError" }),
        appServerCompletion,
      ],
      "recorded-usage-limit-exceeded-0.153.3.jsonl",
    );
    expect(out.at(-1)).toMatchObject({
      type: "completed",
      payload: {
        harness_reported_error: true,
      },
      rate_limit: USAGE_REFUSAL,
    });
    expect(out.at(-1)?.payload?.vendor_failure).toEqual({
      code: "usage_limit_exceeded",
      message: CREDITS,
      source: "codex_rollout",
    });
  });

  it("adds no limit for another recorded code", async () => {
    const out = await rollout([appServerCompletion], "recorded-other-0.153.3.jsonl");
    expect(out.at(-1)?.payload?.["vendor_failure"]).toMatchObject({ code: "other" });
    expect(out.at(-1)?.rate_limit).toBeUndefined();
  });

  it("S3 rollout: an answerless completion keeps its ID without acquiring a vendor limit", async () => {
    const out = await rollout(
      [
        {
          ...appServerCompletion,
          payload: { ...appServerCompletion.payload, native_failure_unproven: true },
        },
      ],
      "recorded-usage-limit-exceeded-0.153.3.jsonl",
    );
    expect(limits(out)).toHaveLength(0);
    expect(out.at(-1)?.payload?.["native_turn_id"]).toBe(
      appServerCompletion.payload?.["native_turn_id"],
    );
    expect(out.at(-1)?.payload).not.toHaveProperty("vendor_failure");
  });

  it("keeps ONE typed limit per try when the wire already carried it, while the evidence still rides", async () => {
    const wireLimit = ev({
      type: "error",
      error: CREDITS,
      rate_limit: structuredClone(USAGE_REFUSAL),
    });
    const out = await rollout(
      [wireLimit, appServerCompletion],
      "recorded-usage-limit-exceeded-0.153.3.jsonl",
    );
    expect(limits(out)).toMatchObject([
      { type: "error", error: CREDITS, rate_limit: USAGE_REFUSAL },
    ]);
    expect(out.at(-1)).toMatchObject({
      type: "completed",
      payload: { vendor_failure: { code: "usage_limit_exceeded", source: "codex_rollout" } },
    });
    expect(out.at(-1)?.rate_limit).toBeUndefined();
  });

  it("adds the typed limit after diagnostic words, so the unknown reopening is not lost", async () => {
    const plain = ev({
      type: "error",
      error: WINDOW_WORDS,
    });
    const out = await rollout(
      [plain, appServerCompletion],
      "recorded-usage-limit-exceeded-0.153.3.jsonl",
    );
    expect(limits(out).map((event) => event.rate_limit?.reopening)).toEqual(["unknown"]);
  });

  it.each(["different-root-turn", null])(
    "D1 rollout: another or unproven turn (%s) cannot supply a limit",
    async (turnId) => {
      const out = await rollout(
        [
          {
            ...appServerCompletion,
            payload: { ...appServerCompletion.payload, native_turn_id: turnId },
          },
        ],
        "recorded-usage-limit-exceeded-0.153.3.jsonl",
      );
      expect(limits(out)).toEqual([]);
      expect(out.at(-1)?.payload).not.toHaveProperty("vendor_failure");
    },
  );

  it("D1 rollout: keep an exec diagnostic without a turn id, but not an actionable limit", async () => {
    const out = await rollout(
      [ev({ type: "completed", payload: { exit_code: 1, harness_reported_error: true } })],
      "recorded-usage-limit-exceeded-0.153.3.jsonl",
    );
    expect(limits(out)).toEqual([]);
    expect(out.at(-1)?.payload?.["vendor_failure"]).toMatchObject({ code: "usage_limit_exceeded" });
  });

  it.each([true, false])(
    "D1 rollout: typed sources disagree (wire quota: %s)",
    async (wireQuota) => {
      const code = wireQuota ? "usageLimitExceeded" : "httpConnectionFailed";
      const out = await rollout(
        [
          ev({
            type: "error",
            error: "fixture",
            ...(wireQuota ? { rate_limit: USAGE_REFUSAL } : {}),
          }),
          {
            ...appServerCompletion,
            payload: {
              ...appServerCompletion.payload,
              vendor_failure: { code, message: "fixture", source: "codex_app_server" },
            },
          },
        ],
        wireQuota ? "recorded-other-0.153.3.jsonl" : "recorded-usage-limit-exceeded-0.153.3.jsonl",
      );
      expect(limits(out)).toEqual([]);
      expect(out.at(-1)?.payload?.["vendor_failure"]).toMatchObject({
        code: wireQuota ? "other" : "httpConnectionFailed",
      });
    },
  );
});
