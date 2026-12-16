/**
 * The read-only opt-in for account-credit evidence on a run detail and on a raw
 * model operation detail (Claudexor #842). The header only widens a read: it
 * never grants an approval, and #843 / `x-claudexor-quota-sources` stay
 * independent. One owner for the header name, so the run and raw readers
 * cannot drift apart.
 */
import type { IncomingMessage } from "node:http";
import type { CreditAdmissionRecord } from "@claudexor/schema";
import { headerParam } from "./operation-parameters.js";

export const ACCOUNT_CREDITS_HEADER = "x-claudexor-account-credits";

export const ACCOUNT_CREDITS_HEADER_PARAM = headerParam({
  name: ACCOUNT_CREDITS_HEADER,
  enum: ["1"],
  description:
    "Send `1` to read the credit admissions an attempt actually selected (`attemptExecution[].creditAdmissions` on a run detail, `dispatch.creditAdmission` on a model operation). Omission keeps the released response shape; the header never grants an approval.",
});

export function readsAccountCredits(req: IncomingMessage): boolean {
  return req.headers[ACCOUNT_CREDITS_HEADER] === "1";
}

/** The recorded admissions of one attempt in wire shape, in admission order;
 * undefined when the attempt recorded none (an empty optional stays omitted). */
export function wireCreditAdmissions(
  records: readonly CreditAdmissionRecord[] | undefined,
): { client: string; harnessId: string; profileId: string; payerId: string }[] | undefined {
  return records?.length
    ? records.map((record) => ({
        client: record.client,
        harnessId: record.harness_id,
        profileId: record.profile_id,
        payerId: record.payer_id,
      }))
    : undefined;
}
