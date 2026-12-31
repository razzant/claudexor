import {
  AttemptExecutionEvidence,
  type CreditAdmission,
  type RunTelemetry,
} from "@claudexor/schema";

interface CreditAttempt {
  attemptId: string;
  creditAdmissions: CreditAdmission[];
}

export function creditAttempts(detail: Record<string, unknown> | null): CreditAttempt[] {
  const attempts = detail?.["attemptExecution"];
  if (!Array.isArray(attempts)) return [];
  return attempts.flatMap((attempt: unknown) => {
    const parsed = AttemptExecutionEvidence.safeParse(attempt);
    const data = parsed.success ? parsed.data : null;
    return data?.creditAdmissions?.length
      ? [{ attemptId: data.attemptId, creditAdmissions: data.creditAdmissions }]
      : [];
  });
}

export function creditAdmissionLines(attempts: CreditAttempt[]): string[] {
  return attempts.flatMap(({ attemptId, creditAdmissions }) =>
    creditAdmissions.map(
      ({ client, harnessId, profileId }) =>
        `  ${harnessId === "claude" ? "Claude Extra usage" : "purchased credits"} admitted: ${harnessId}/${profileId} (${client}; attempt ${attemptId}). Provider debit not observed.`,
    ),
  );
}

/** `inspect` reads the same final telemetry the engine uses for the wire receipt. */
export function inspectCreditLines(telemetry: RunTelemetry | null): string[] {
  return creditAdmissionLines(
    (telemetry?.attempts ?? []).map((attempt) => ({
      attemptId: attempt.attempt_id,
      creditAdmissions: (attempt.credit_admissions ?? []).map((entry) => ({
        client: entry.client,
        harnessId: entry.harness_id,
        profileId: entry.profile_id,
        payerId: entry.payer_id,
      })),
    })),
  );
}
