import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import { ModelCallRequest } from "./model-operation.js";

const base = { source: "codex", model: "m", messages: [{ role: "user", content: "hi" }] };
const pin = { mode: "pin", profileId: "p" } as const;
const issues = (value: unknown) => {
  const parsed = ModelCallRequest.safeParse(value);
  return parsed.success ? [] : parsed.error.issues.map(({ path, message }) => ({ path, message }));
};

describe("ModelCallRequest.inputRequirements", () => {
  it("names the pinned account's fingerprint and never one for Auto", () => {
    expect(
      issues({
        ...base,
        account: pin,
        inputRequirements: { modalities: ["audio"], accountFingerprint: "fp" },
      }),
    ).toEqual([]);
    expect(
      issues({ ...base, account: { mode: "auto" }, inputRequirements: { modalities: ["audio"] } }),
    ).toEqual([]);
    expect(issues({ ...base, account: pin, inputRequirements: { modalities: ["audio"] } })).toEqual(
      [
        {
          path: ["inputRequirements", "accountFingerprint"],
          message: "Required with a pinned account.",
        },
      ],
    );
    expect(
      issues({
        ...base,
        account: { mode: "auto" },
        inputRequirements: { modalities: ["audio"], accountFingerprint: "fp" },
      }),
    ).toEqual([
      {
        path: ["inputRequirements", "accountFingerprint"],
        message: "Absent with Auto: the selected account is not known in advance.",
      },
    ]);
  });

  it.each([
    { modalities: [] },
    { modalities: [" "] },
    { modalities: ["audio"], kinds: ["audio"] },
    { modalities: ["audio"], accountFingerprint: "" },
  ])("rejects the malformed requirement %j", (inputRequirements) => {
    expect(issues({ ...base, account: pin, inputRequirements })).not.toEqual([]);
  });

  it("keeps the object's field schemas readable while every parse applies the account rule", () => {
    expect(ModelCallRequest.shape).toBe(ModelCallRequest.innerType().shape);
    expect(Object.keys(ModelCallRequest.shape)).toEqual(
      expect.arrayContaining(["source", "model", "account", "messages", "inputRequirements"]),
    );
    expect(ModelCallRequest.shape.model.parse("gpt-test")).toBe("gpt-test");
    expect(ModelCallRequest.shape.model.safeParse(" ").success).toBe(false);
    expect(
      ModelCallRequest.safeParse({
        ...base,
        account: pin,
        inputRequirements: { modalities: ["audio"] },
      }).success,
    ).toBe(false);
  });

  it("adds nothing to a request without requirements", () => {
    expect(ModelCallRequest.parse({ ...base, account: pin })).not.toHaveProperty(
      "inputRequirements",
    );
  });

  it("enforces the same Pin and Auto contract in the generated Draft-07 schema", () => {
    const schema = JSON.parse(
      readFileSync(new URL("../generated/ModelCallRequest.schema.json", import.meta.url), "utf8"),
    );
    const validate = new Ajv({ strict: false }).compile(schema);
    for (const account of [pin, { mode: "auto", preferredProfileId: "p" }]) {
      const audio = { modalities: ["audio"] };
      for (const [inputRequirements, expected] of [
        [undefined, true],
        [audio, account.mode === "auto"],
        [{ ...audio, accountFingerprint: "fp" }, account.mode === "pin"],
        [{ ...audio, accountFingerprint: " " }, false],
      ] as const) {
        const request = { ...base, account, ...(inputRequirements && { inputRequirements }) };
        expect(ModelCallRequest.safeParse(request).success).toBe(expected);
        expect(validate(request), JSON.stringify(request)).toBe(expected);
      }
    }
  });
});
