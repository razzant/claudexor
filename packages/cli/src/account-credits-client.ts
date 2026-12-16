import {
  ControlAccountCreditsResponse,
  ControlAccountCreditsUpdateRequest,
  ControlOperationCatalog,
  CreditApproval,
  type PaidBudget,
} from "@claudexor/schema";
import { CliError, controlProblemError } from "./cli-error.js";
import { daemonOwner } from "./daemon-owner.js";
import { controlApiFetch, type ControlApiAddress } from "./live.js";

export const CLI_CREDIT_CLIENT = "claudexor";
const ACCOUNT_CREDITS_PATH = "/v2/account-credits";

async function checkResponse(response: Response, operation: string): Promise<unknown> {
  if (!response.ok)
    throw controlProblemError(
      response.status,
      await response.json().catch(() => null),
      `${operation} failed (HTTP ${response.status})`,
    );
  return response.json();
}

export async function supportsAccountCredits(
  addr: ControlApiAddress,
  signal = AbortSignal.timeout(5_000),
): Promise<boolean> {
  const result = await controlApiFetch(addr, "/operations", { signal });
  const catalog = ControlOperationCatalog.parse(await checkResponse(result, "Operation catalog"));
  return ["GET", "PATCH"].every((method) =>
    catalog.operations.some((op) => op.method === method && op.path === ACCOUNT_CREDITS_PATH),
  );
}

async function parseCredits(response: Response): Promise<ControlAccountCreditsResponse> {
  const data = ControlAccountCreditsResponse.parse(
    await checkResponse(response, "Account credits"),
  );
  if (data.client !== CLI_CREDIT_CLIENT) {
    throw new CliError("operational", "The daemon returned credit settings for another client.");
  }
  return data;
}

export async function readAccountCredits(
  addr: ControlApiAddress,
  signal = AbortSignal.timeout(5_000),
): Promise<ControlAccountCreditsResponse> {
  return parseCredits(
    await controlApiFetch(addr, `${ACCOUNT_CREDITS_PATH}?client=${CLI_CREDIT_CLIENT}`, { signal }),
  );
}

export async function updateAccountCredits(
  addr: ControlApiAddress,
  request: ControlAccountCreditsUpdateRequest,
): Promise<ControlAccountCreditsResponse> {
  return parseCredits(
    await controlApiFetch(addr, ACCOUNT_CREDITS_PATH, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(10_000),
    }),
  );
}

/** Only the standalone CLI's new send paths call this. Stored consent is not
 * inherited and says nothing about current eligibility or the cost of an attempt. */
export async function cliCreditApproval(
  addr: ControlApiAddress,
  paidBudget?: PaidBudget,
): Promise<CreditApproval | undefined> {
  if (daemonOwner() !== "standalone" || (paidBudget?.kind === "finite" && paidBudget.maxUsd === 0))
    return undefined;
  try {
    const signal = AbortSignal.timeout(2_000);
    if (!(await supportsAccountCredits(addr, signal))) return undefined;
    const { accounts } = await readAccountCredits(addr, signal);
    const revisions = accounts.flatMap((row) =>
      row.mode === "native_credits" && row.enabled && row.payerId && row.revision
        ? [row.revision]
        : [],
    );
    return revisions.length
      ? CreditApproval.parse({ client: CLI_CREDIT_CLIENT, revisions })
      : undefined;
  } catch {
    process.stderr.write(
      "claudexor: could not verify account-credit settings; sending without credit approval.\n",
    );
    return undefined;
  }
}
