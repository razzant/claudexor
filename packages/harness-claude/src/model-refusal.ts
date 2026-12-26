/** The typed error of the Claude raw model source (model.ts), and its refusals of a request
 * before anything is sent. */
export class ClaudeModelError extends Error {
  readonly problem: {
    code: string;
    message: string;
    context: Record<string, unknown>;
    retryable: boolean;
    fieldErrors: Record<string, string[]>;
    requiredActions: never[];
    evidenceRefs: never[];
  };
  constructor(
    code: string,
    message: string,
    context: Record<string, unknown> = {},
    retryable = false,
  ) {
    super(message);
    this.name = "ClaudeModelError";
    this.problem = {
      code,
      message,
      context,
      retryable,
      fieldErrors: {},
      requiredActions: [],
      evidenceRefs: [],
    };
  }
}

/** The request's own structure is at fault. */
export function invalid(message: string, context: Record<string, unknown> = {}): never {
  throw new ClaudeModelError("invalid_request", message, context);
}

/** Every reason an input is refused for, with `modelInput`: the word callers use to ask again
 * without that input. The Codex source gives the same words (harness-codex, response-content). */
const MODEL_INPUT = {
  content_type: "source_undeclared",
  image_form: "source_undeclared",
  image_detail: "source_undeclared",
  image_url_not_data: "source_undeclared",
  image_type: "source_undeclared",
  image_encoding: "encoding_invalid",
  image_too_large: "limit_exceeded",
  too_many_images: "limit_exceeded",
  image_role: "role_unsupported",
  pdf_form: "source_undeclared",
  pdf_type: "source_undeclared",
  pdf_cli_version: "source_undeclared",
  pdf_encoding: "encoding_invalid",
  pdf_too_large: "limit_exceeded",
  too_many_pdfs: "limit_exceeded",
  pdf_media_too_large: "limit_exceeded",
  pdf_role: "role_unsupported",
} as const satisfies Record<
  string,
  "encoding_invalid" | "limit_exceeded" | "role_unsupported" | "source_undeclared"
>;

/** An input this transport cannot carry exactly. Never stripped or rewritten. */
export function unsupported(
  message: string,
  context: { reason: keyof typeof MODEL_INPUT } & Record<string, unknown>,
): never {
  throw new ClaudeModelError("unsupported_input", message, {
    ...context,
    modelInput: MODEL_INPUT[context.reason],
  });
}
