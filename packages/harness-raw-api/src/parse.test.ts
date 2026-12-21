import { describe, expect, it } from "vitest";
import { parseChatCompletion, parseModelsList } from "./parse.js";

describe("parseChatCompletion", () => {
  it.each([
    [0, 7, { input_tokens: 0, output_tokens: 7 }],
    [-1, 0, { output_tokens: 0 }],
    [0, 0.5, { input_tokens: 0 }],
    [Number.NaN, 3, { output_tokens: 3 }],
    [3, Number.POSITIVE_INFINITY, { input_tokens: 3 }],
    [2 ** 53, 2, { output_tokens: 2 }],
    ["0", Number.NEGATIVE_INFINITY, {}],
  ] as const)(
    "validates Raw API token counts %s and %s independently",
    (input, output, expected) => {
      const result = parseChatCompletion({
        model: "fixture/model",
        choices: [{ message: { content: "done" }, finish_reason: "stop" }],
        usage: { prompt_tokens: input, completion_tokens: output, cost: 0 },
      });

      expect(result.usage).toStrictEqual({ ...expected, provider_cost: 0 });
    },
  );

  it.each([
    [
      "with a fractional cost",
      { content: "done" },
      "openrouter/model",
      { prompt_tokens: 2, completion_tokens: 3, cost: 0.000_123 },
      { input_tokens: 2, output_tokens: 3, provider_cost: 0.000_123 },
    ],
    [
      "with zero cost",
      { content: "done" },
      "openrouter/model",
      { prompt_tokens: 2, completion_tokens: 3, cost: 0 },
      { input_tokens: 2, output_tokens: 3, provider_cost: 0 },
    ],
    [
      "without cost",
      { role: "assistant", content: "Here is the plan." },
      "gpt-4o-mini",
      { prompt_tokens: 12, completion_tokens: 34 },
      { input_tokens: 12, output_tokens: 34 },
    ],
  ] as const)("reads text, model and neutral usage %s", (_, message, model, usage, expected) => {
    const parsed = parseChatCompletion({ model, choices: [{ message: { ...message } }], usage });
    expect(parsed.text).toBe(message.content);
    expect(parsed.model).toBe(model);
    expect(parsed.usage).toStrictEqual(expected);
  });

  it.each([undefined, "0.12", -1, Number.NaN, Number.POSITIVE_INFINITY, null])(
    "does not preserve an invalid provider cost (%s)",
    (cost) => {
      const r = parseChatCompletion({
        choices: [{ message: { content: "done" } }],
        usage: { prompt_tokens: 2, completion_tokens: 3, cost },
      });

      expect(r.usage).toEqual({ input_tokens: 2, output_tokens: 3 });
    },
  );

  it("handles empty/malformed responses gracefully", () => {
    expect(parseChatCompletion({}).text).toBe("");
    expect(parseChatCompletion({ choices: [] }).model).toBeNull();
    expect(parseChatCompletion({ choices: [] }).unusable_choice).toBe("no_choice");
    expect(parseChatCompletion({ choices: [{}] }).unusable_choice).toBe("no_message");
    expect(parseChatCompletion({ choices: [{ message: [] }] }).unusable_choice).toBe("no_message");
    expect(
      parseChatCompletion({ choices: [{ message: { content: "" }, finish_reason: "stop" }] }),
    ).toMatchObject({
      unusable_choice: null,
      refusal: null,
      text: "",
      diagnostic_text: "",
      finish_reason: "stop",
    });
  });

  it("retains allowlisted terminal provider-error facts and string diagnostics", () => {
    const result = parseChatCompletion({
      model: "openrouter/model",
      choices: [
        {
          message: { role: "assistant", content: "partial output" },
          finish_reason: "error",
          error: {
            code: 502,
            message: "Provider disconnected",
            metadata: {
              error_type: "provider_unavailable",
              provider_code: "upstream_502",
              flagged_input: "must not survive",
            },
            unknown: "must not survive either",
          },
        },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 3 },
    });

    expect(result.finish_reason).toBe("error");
    expect(result.diagnostic_text).toBe("partial output");
    expect(result.provider_error).toEqual({
      code: 502,
      message: "Provider disconnected",
      error_type: "provider_unavailable",
      provider_code: "upstream_502",
    });
    expect(JSON.stringify(result.provider_error)).not.toContain("flagged_input");
    expect(JSON.stringify(result.provider_error)).not.toContain("unknown");
  });

  it("keeps either terminal signal independently and rejects malformed choice errors", () => {
    expect(
      parseChatCompletion({
        choices: [{ message: { content: "partial" }, finish_reason: "error" }],
      }),
    ).toMatchObject({ finish_reason: "error", provider_error: null });

    expect(
      parseChatCompletion({
        choices: [
          {
            message: { content: "partial" },
            error: {
              code: 429,
              message: "limited",
              metadata: { error_type: "rate_limit_exceeded" },
            },
          },
        ],
      }),
    ).toMatchObject({
      finish_reason: null,
      provider_error: {
        code: 429,
        message: "limited",
        error_type: "rate_limit_exceeded",
        provider_code: null,
      },
    });

    for (const error of [
      null,
      "failed",
      [],
      { code: "502", message: "failed" },
      { code: 502 },
      { code: 502, message: 42 },
    ]) {
      expect(parseChatCompletion({ choices: [{ error }] }).provider_error).toBeNull();
    }

    expect(
      parseChatCompletion({
        choices: [
          {
            error: {
              code: 502,
              message: "failed",
              metadata: { error_type: 42, provider_code: { raw: true } },
            },
          },
        ],
      }).provider_error,
    ).toMatchObject({ error_type: null, provider_code: null });
  });

  it("retains stop/length and decodes native text parts without stringifying rich content", () => {
    expect(
      parseChatCompletion({
        choices: [
          { message: { content: [{ type: "text", text: "rich" }] }, finish_reason: "length" },
        ],
      }),
    ).toMatchObject({ finish_reason: "length", text: "rich", diagnostic_text: "rich" });
    expect(
      parseChatCompletion({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] }),
    ).toMatchObject({ finish_reason: "stop", diagnostic_text: "done" });
    expect(
      parseChatCompletion({ choices: [{ message: { content: "" }, finish_reason: "error" }] }),
    ).toMatchObject({ finish_reason: "error", diagnostic_text: "" });
    expect(
      parseChatCompletion({ choices: [{ message: { content: "done" }, finish_reason: 42 }] }),
    ).toMatchObject({ finish_reason: null, diagnostic_text: "done" });
  });

  it.each([
    ["-Number.MAX_VALUE", -Number.MAX_VALUE],
    ["-1", -1],
    ["-0", -0],
    ["0", 0],
    ["Number.MIN_VALUE", Number.MIN_VALUE],
    ["0.5", 0.5],
    ["Number.MAX_VALUE", Number.MAX_VALUE],
  ] as const)("accepts finite provider error code %s with an empty message", (_label, code) => {
    const providerError = parseChatCompletion({
      choices: [{ error: { code, message: "" } }],
    }).provider_error;

    expect(providerError?.code).toBe(code);
    expect(providerError).toMatchObject({
      message: "",
      error_type: null,
      provider_code: null,
    });
  });

  it.each([
    ["Number.NEGATIVE_INFINITY", Number.NEGATIVE_INFINITY],
    ["Number.NaN", Number.NaN],
    ["Number.POSITIVE_INFINITY", Number.POSITIVE_INFINITY],
  ] as const)("rejects non-finite provider error code %s", (_label, code) => {
    expect(
      parseChatCompletion({ choices: [{ error: { code, message: "" } }] }).provider_error,
    ).toBeNull();
  });
});

describe("parseModelsList", () => {
  const unknown = { input_modalities: null, max_output_tokens: null };

  it.each([
    ["absent metadata", { object: "model", created: 1, owned_by: "openai" }],
    ["missing", { architecture: {} }],
    ["empty", { architecture: { input_modalities: [] } }],
    ["not an array", { architecture: { input_modalities: "text" } }],
    ["a blank entry", { architecture: { input_modalities: ["text", " "] } }],
    ["a non-string entry", { architecture: { input_modalities: ["text", 3] } }],
  ] as const)("keeps %s modalities unknown, never 'none'", (_label, fields) => {
    const row =
      "architecture" in fields ? { ...fields, top_provider: { max_completion_tokens: 0 } } : fields;
    const parsed = parseModelsList({ data: [{ id: "m", ...row }] });
    expect(parsed).toEqual({
      ok: true,
      models: [{ id: "m", label: null, context_window: null, ...unknown }],
    });
  });
});
