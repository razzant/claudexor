import { z } from "zod/v3";
import { ToolKind } from "./tool-ref.js";

export const ToolErrorRecord = z
  .object({
    tool: z.string().describe("Native tool name that errored."),
    kind: ToolKind.default("other"),
    target: z
      .string()
      .nullable()
      .default(null)
      .describe("Target of the tool use as issued, when known."),
    summary: z.string().describe("Redacted error summary."),
    /** True when a later successful result is attributable to this failed invocation. */
    recovered: z
      .boolean()
      .default(false)
      .describe("True when a later successful result matches this failed invocation."),
    tool_use_id: z
      .string()
      .nullable()
      .default(null)
      .describe("Tool use id correlating the error to its call, when known."),
  })
  .describe("One tool error observed during an attempt.");
export type ToolErrorRecord = z.infer<typeof ToolErrorRecord>;
