import { describe, expect, it } from "vitest";
import { quotaRefusalWithScope } from "./quota-refusal-scope.js";

describe("known request scope beside typed quota refusal", () => {
  it("retains exact model, request kind, subject and constraint without parsing prose", () => {
    const error = quotaRefusalWithScope(
      Object.assign(new Error("opaque vendor-independent message"), {
        code: "subscription_window_exhausted",
        resetsAt: null,
      }),
      {
        harness: "agy",
        profileId: "fixture",
        model: "model-that-must-not-change",
        requestKind: "image",
        constraintId: "3p-weekly",
      },
    );
    expect((error as any).problem.context).toEqual({
      resetsAt: null,
      subject: { harness: "agy", profile_id: "fixture" },
      model: "model-that-must-not-change",
      requestKind: "image",
      constraint_id: "3p-weekly",
    });
    expect(error.message).toBe("opaque vendor-independent message");
  });
});
