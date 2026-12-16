import { NativeProgramEvidence } from "./harness-program.js";
import { z } from "zod/v3";
import { Id } from "./primitives.js";
import { ProcessingReceipt, ProcessingCostBasis } from "./processing.js";
import { UsageCostSummary } from "./budget.js";
import { CreditAdmission } from "./account-credits.js";

export const AttemptExecutionEvidence = z
  .object({
    programs: z.array(NativeProgramEvidence).optional(),
    attemptId: Id,
    harnessId: Id,
    processing: ProcessingReceipt.optional(),
    processingCostBasis: ProcessingCostBasis.optional(),
    usageCost: UsageCostSummary.optional(),
    creditAdmissions: z
      .array(CreditAdmission)
      .optional()
      .describe(
        "Credit admissions of this attempt in admission order, including on errors and rotations; absent when the attempt had none.",
      ),
  })
  .strict()
  .describe("Compact projection of existing attempt execution and amount evidence.");
export type AttemptExecutionEvidence = z.infer<typeof AttemptExecutionEvidence>;
