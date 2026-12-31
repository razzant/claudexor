/** Kept independent of skew detection and the output projector. */
export type CliErrorCategory = "usage" | "operational";

export interface CliProblemFields {
  code?: string;
  retryable?: boolean;
  fieldErrors?: Record<string, string[]>;
  requiredActions?: string[];
  details?: Record<string, unknown>;
  /** Typed route-specific recovery context (bounded). Never a duplicate of message. */
  context?: Record<string, unknown>;
}

/** A typed CLI failure: category picks the exit code, the rest survive projection. */
export class CliError extends Error {
  readonly category: CliErrorCategory;
  readonly code?: string;
  readonly retryable?: boolean;
  readonly fieldErrors?: Record<string, string[]>;
  readonly requiredActions?: string[];
  readonly details?: Record<string, unknown>;
  readonly context?: Record<string, unknown>;

  constructor(category: CliErrorCategory, message: string, fields: CliProblemFields = {}) {
    super(message);
    this.name = "CliError";
    this.category = category;
    this.code = fields.code;
    this.retryable = fields.retryable;
    this.fieldErrors = fields.fieldErrors;
    this.requiredActions = fields.requiredActions;
    this.details = fields.details;
    this.context = fields.context;
  }
}
