import { RoutingPreflightError } from "@claudexor/budget";
import {
  ModelCatalogUnavailableError,
  ModelSelectionRequiredError,
  RawContextRefusalError,
  RunPreparationError,
} from "@claudexor/core";
import { ProcessingBudgetAdmissionError } from "./processing-dispatch.js";
import { AskReadinessRefusal } from "./account-admission-refusal.js";
import { ClaudeResumeJournalError } from "./claude-resume-opening.js";
import * as familyAccount from "./family-account-admission.js";

/** What `runModelGovernedRoute` refuses with BEFORE anything is sent: budget
 * or routing admission, no model on a route that must name one, an unreadable
 * catalog, an undeliverable packet, a family member this account cannot send, local
 * files that could not be prepared. An attempt records it as its declared failure,
 * never as a crashed harness. */
export type DispatchRefusal =
  | ProcessingBudgetAdmissionError
  | AskReadinessRefusal
  | RoutingPreflightError
  | ModelCatalogUnavailableError
  | ModelSelectionRequiredError
  | RawContextRefusalError
  | RunPreparationError
  | ClaudeResumeJournalError
  | familyAccount.AccountScopedRefusal;

export function isDispatchRefusal(err: unknown): err is DispatchRefusal {
  return (
    err instanceof ProcessingBudgetAdmissionError ||
    err instanceof AskReadinessRefusal ||
    err instanceof RoutingPreflightError ||
    err instanceof ModelCatalogUnavailableError ||
    err instanceof ModelSelectionRequiredError ||
    err instanceof RawContextRefusalError ||
    err instanceof RunPreparationError ||
    err instanceof ClaudeResumeJournalError ||
    familyAccount.isAccountScopedRefusal(err)
  );
}
