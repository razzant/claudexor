import { describe, expect, it } from "vitest";
import { HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import {
  isFinalAccessRefusal,
  observeCredentialEventOnArrival,
  observeCredentialExecution,
} from "./credential-execution.js";
import { admitPreparedProcessing, confirmedNativeModel } from "./processing.js";

describe("credential evidence stream boundary", () => {
  it("observes an arrival once across event decoration and preserves the source failure", async () => {
    const spec = HarnessRunSpec.parse({
      session_id: "session-arrival",
      intent: "explain",
      prompt: "fixture",
      cwd: "/tmp",
    });
    const event: HarnessEvent = {
      type: "status",
      session_id: spec.session_id,
      ts: new Date().toISOString(),
    };
    const failure = new Error("dispatch refused");
    const observed: string[] = [];
    const displayed: HarnessEvent[] = [];
    let finished = false;
    async function* source(): AsyncGenerator<HarnessEvent> {
      // The adapter's Processing copy still carries the same execution extras.
      observeCredentialEventOnArrival({ ...spec }, event);
      expect(observed).toEqual(["status"]);
      yield {
        type: "message",
        session_id: spec.session_id,
        ts: event.ts,
        text: "already queued",
      };
      yield { ...event, observed_model: "fixture-native-model" };
      throw failure;
    }
    const consume = async () => {
      for await (const current of observeCredentialExecution("fake", spec, source(), () => ({
        observe: (item) => {
          observed.push(item.type);
          if (item.type === "status") throw new Error("observation failed");
        },
        finish: () => {
          finished = true;
        },
      })))
        displayed.push(current);
    };
    await expect(consume()).rejects.toBe(failure);
    expect(finished).toBe(true);
    expect(displayed.map((item) => item.type)).toEqual(["message", "status"]);
    expect(observed).toEqual(["status", "message", "error"]);
    expect(JSON.parse(JSON.stringify(displayed[1]))).toEqual({
      type: "status",
      session_id: spec.session_id,
      ts: event.ts,
      observed_model: "fixture-native-model",
    });
    observeCredentialEventOnArrival(spec, { ...event });
    expect(observed).toEqual(["status", "message", "error"]);
  });

  it("keeps native events and cleanup when observer maintenance throws", async () => {
    const spec = HarnessRunSpec.parse({
      session_id: "session-1",
      intent: "explain",
      prompt: "fixture",
      cwd: "/tmp",
    });
    const callbacks: string[] = [];
    let closed = false;
    async function* source(): AsyncGenerator<HarnessEvent> {
      try {
        yield {
          type: "message",
          session_id: spec.session_id,
          ts: new Date().toISOString(),
          text: "native result",
        };
      } finally {
        closed = true;
      }
    }
    const events = [];
    for await (const event of observeCredentialExecution("fake", spec, source(), () => ({
      observe: () => {
        callbacks.push("observe");
        throw new Error("observation failed");
      },
      finish: () => {
        callbacks.push("finish");
        throw new Error("maintenance failed");
      },
    })))
      events.push(event);
    expect(events).toMatchObject([{ text: "native result" }]);
    expect(closed).toBe(true);
    expect(callbacks).toEqual(["observe", "finish"]);
  });

  it("admits an in-call send only while the observed execution's binding is current", async () => {
    let current = true;
    const admitted: Array<string | null> = [];
    const spec = HarnessRunSpec.parse({
      session_id: "session-fence",
      intent: "implement",
      prompt: "fixture",
      cwd: "/tmp",
      extra: {
        confirmedNativeModel: "ordinary-metadata-is-not-an-observation",
        processingAdmission: (actual: HarnessRunSpec) => {
          admitted.push(confirmedNativeModel(actual));
        },
      },
    });
    const original = { ...spec.extra };
    // Initial dispatch: admitted before its observation, so no fence applies.
    current = false;
    await expect(admitPreparedProcessing(spec)).resolves.toBeUndefined();
    current = true;
    const outcomes: string[] = [];
    // A lazy fictional adapter: reads its spec on first pull, then makes in-call sends.
    async function* adapter(): AsyncGenerator<HarnessEvent> {
      const own = { ...spec, extra: { ...spec.extra } };
      yield { type: "status", session_id: own.session_id, ts: new Date().toISOString() };
      await admitPreparedProcessing(own, { confirmedModel: "fixture-model" });
      outcomes.push("admitted");
      current = false;
      await admitPreparedProcessing(own, { confirmedModel: "fixture-model" }).catch(
        (error: Error & { code?: string }) => outcomes.push(error.code ?? "?"),
      );
    }
    let seen = 0;
    for await (const event of observeCredentialExecution("fake", spec, adapter(), () => ({
      observe: () => {},
      finish: () => {},
      bindingCurrent: () => current,
    })))
      if (event.type === "status") seen += 1;
    expect(seen).toBe(1);
    expect(outcomes).toEqual(["admitted", "credential_binding_changed"]);
    // Exactly one budget/quota admission per admitted send; none for the refused one.
    expect(admitted).toEqual([null, "fixture-model"]);
    // The fence ends with the observation: a later, separately observed dispatch is unaffected.
    expect(spec.extra).toStrictEqual(original);
    await expect(admitPreparedProcessing(spec)).resolves.toBeUndefined();
    expect(admitted).toEqual([null, "fixture-model", null]);
  });

  it("installs no fence for an observer without a binding check", async () => {
    const spec = HarnessRunSpec.parse({
      session_id: "session-nofence",
      intent: "explain",
      prompt: "fixture",
      cwd: "/tmp",
    });
    const original = { ...spec.extra };
    async function* adapter(): AsyncGenerator<HarnessEvent> {
      expect(spec.extra).toStrictEqual(original);
      await admitPreparedProcessing(spec);
      yield { type: "status", session_id: spec.session_id, ts: new Date().toISOString() };
    }
    const events = [];
    for await (const event of observeCredentialExecution("fake", spec, adapter(), () => ({
      observe: () => {},
      finish: () => {},
    })))
      events.push(event);
    expect(events).toHaveLength(1);
  });
});

describe("the vendor's final refusal of a login's access (#318)", () => {
  const refusal = (error_category: string, payload?: Record<string, unknown>) =>
    isFinalAccessRefusal({
      status: { kind: "api_retry", error_category },
      ...(payload ? { payload } : {}),
    } as Pick<HarnessEvent, "status" | "payload">);

  it.each(["authentication_failed", "oauth_org_not_allowed", "verification_required"])(
    "%s on a failed result is final, and on a retry notice it is not",
    (category) => {
      expect(refusal(category)).toBe(true);
      expect(refusal(category, { api_error_status: 401 })).toBe(true);
      expect(refusal(category, { api_retry: true })).toBe(false);
    },
  );

  it.each([
    "billing_error",
    "rate_limit",
    "overloaded",
    "invalid_request",
    "model_not_found",
    "server_error",
    "timeout",
    "unknown",
  ])("%s refuses no login", (category) => expect(refusal(category)).toBe(false));

  it("reads no HTTP status or vendor record in place of the typed category", () => {
    expect(isFinalAccessRefusal({ payload: { api_error_status: 401 } })).toBe(false);
    expect(isFinalAccessRefusal({})).toBe(false);
  });
});
