import {
  ThreadHistoryInput,
  ThreadHistoryPage,
  ThreadPromptPartInput,
  ThreadPromptPart,
  threadHistoryForReader,
} from "@claudexor/schema";
import historyInput from "@claudexor/schema/generated/ThreadHistoryInput.schema.json" with { type: "json" };
import historyOutput from "@claudexor/schema/generated/ThreadHistoryPage.schema.json" with { type: "json" };
import promptInput from "@claudexor/schema/generated/ThreadPromptPartInput.schema.json" with { type: "json" };
import promptOutput from "@claudexor/schema/generated/ThreadPromptPart.schema.json" with { type: "json" };
import { inlineJsonSchemaRefs } from "./inline-json-schema-refs.js";
import { mcpToolFailure } from "./tool-failure.js";
import type { McpTool, RunnerFn } from "./index.js";

const historyInputSchema = inlineJsonSchemaRefs(historyInput);
const routeReceiptInput = {
  ...historyInputSchema,
  properties: {
    ...(historyInputSchema["properties"] as Record<string, unknown>),
    includeRouteReceipt: {
      type: "boolean",
      description:
        "Include the deciding route receipt; omit or pass false to keep the released route fields.",
    },
  },
};

export function threadHistoryTools(runner: RunnerFn): McpTool[] {
  return [false, true].map((prompt) => ({
    name: prompt ? "claudexor_thread_prompt" : "claudexor_thread_history",
    description: prompt
      ? "Read a bounded UTF-8 part of any turn's complete stored prompt, including refused turns. Continue at nextOffset; totalBytes and sha256 identify the full prompt. Requires an existing daemon."
      : "Read one bounded page of thread turns with answer previews and receipt facts. limit 1..20; choose at most one cursor, beforeTurnId, afterTurnId or aroundTurnId. No selector reads the newest turns. aroundTurnId returns the anchor and earlier turns; follow newerCursor for later turns. Ascending ordinals; cursors bind store, epoch, thread and limit. Replay refreshes current facts. Requires an existing daemon; never starts work.",
    inputSchema: prompt ? inlineJsonSchemaRefs(promptInput) : routeReceiptInput,
    outputSchema: inlineJsonSchemaRefs(prompt ? promptOutput : historyOutput),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    handler: async (args, ctx) => {
      try {
        const { includeRouteReceipt, ...query } = args;
        if (
          !prompt &&
          includeRouteReceipt !== undefined &&
          typeof includeRouteReceipt !== "boolean"
        )
          throw new Error("includeRouteReceipt must be a boolean");
        // The packaged runner already reads the enriched HTTP wire projection. An
        // injected runner may return either daemon's shape; negotiate at this boundary.
        const input = prompt ? ThreadPromptPartInput.parse(args) : ThreadHistoryInput.parse(query);
        const raw = await runner(
          {
            mode: prompt ? "__thread_prompt" : "__thread_history",
            ...input,
            ...(!prompt && includeRouteReceipt === true ? { includeRouteReceipt: true } : {}),
          },
          { signal: ctx.signal },
        );
        const decoded = prompt ? ThreadPromptPart.parse(raw) : ThreadHistoryPage.parse(raw);
        if (decoded.threadId !== input.threadId) throw new Error("thread read identity mismatch");
        if ("turns" in decoded && "limit" in input) {
          if (
            decoded.turns.length > input.limit ||
            (input.expectedStoreId && decoded.storeId !== input.expectedStoreId)
          )
            throw new Error("thread read page limit or store mismatch");
        } else if (
          "turnId" in decoded &&
          "turnId" in input &&
          (decoded.turnId !== input.turnId ||
            decoded.offset !== input.offset ||
            Buffer.byteLength(decoded.text) > input.maxBytes)
        ) {
          throw new Error("thread read prompt part mismatch");
        }
        const result =
          "turns" in decoded
            ? threadHistoryForReader(decoded, {
                routeReceipt: includeRouteReceipt === true,
                readsDeadline: true,
                readsDegraded: true,
                readsClaudeReplies: true,
              })
            : decoded;
        return { text: JSON.stringify(result), structured: result };
      } catch (error) {
        return mcpToolFailure(error);
      }
    },
  }));
}
