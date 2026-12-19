/**
 * Every catalog read of a route (the strict pre-run gate, the listing check and the
 * dispatch gate's repeat read) carries the probe mode of the admission that built
 * the route. A withheld mode never widens what an absence may refuse: the
 * harness's own declaration still judges. Fictitious adapter; no provider, no network.
 */
import { describe, expect, it } from "vitest";
import {
  HarnessUnavailableError,
  type HarnessAdapter,
  type HarnessModelSpec,
} from "@claudexor/core";
import { HarnessModel, HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import {
  assertRouteModelsAllowed,
  routeListsModel,
  runModelGovernedRoute,
  type ModelGovernedRoute,
} from "./modelGovernance.js";

const listed = () => [HarnessModel.parse({ id: "listed" })];

/** What the fixture's second (dispatch-time) model preparation answers. */
const PREPARED = {
  model: "listed",
  receipt: {
    requested: null,
    submitted: null,
    submittedNative: null,
    observed: "unknown" as const,
    observedNative: [],
    reason: null,
    source: "fixture",
  },
  costBasis: { nativeMode: null, kind: "unknown" as const, source: "fixture" },
};

/** One route over an adapter whose catalog read is a recorder. */
function lane(
  catalog: ReturnType<typeof listed>,
  options: { mode?: "forbidden"; absence?: "advisory" } = {},
) {
  const modeOf = (spec?: { diagnosticGeneration?: string }) =>
    spec && Object.hasOwn(spec, "diagnosticGeneration") ? spec.diagnosticGeneration : null;
  const reads: Array<ReturnType<typeof modeOf>> = [];
  const prepares: Array<ReturnType<typeof modeOf>> = [];
  const adapter = {
    id: "fixture",
    async prepareProcessing(spec: { diagnosticGeneration?: string }) {
      prepares.push(modeOf(spec));
      return PREPARED;
    },
    async models(spec?: HarnessModelSpec) {
      reads.push(modeOf(spec));
      return catalog;
    },
    async *run(spec: HarnessRunSpec): AsyncIterable<HarnessEvent> {
      yield {
        type: "completed",
        session_id: spec.session_id,
        ts: new Date().toISOString(),
      } as HarnessEvent;
    },
  } as unknown as HarnessAdapter;
  const routed: ModelGovernedRoute = {
    adapter,
    knownModels: [],
    authRouteEstimate: "local_session",
    quotaAdmission: { profile: null },
    settings: null,
    ...(options.absence ? { modelInventory: { model_inventory_absence: options.absence } } : {}),
    ...(options.mode ? { diagnosticGeneration: options.mode } : {}),
  };
  return {
    reads,
    prepares,
    routed,
    admit: (model: string) => assertRouteModelsAllowed([routed], { fixture: model }, "/repo"),
  };
}

describe("the model gate keeps the admission's probe mode", () => {
  it("reads the catalog under the forbidden mode and adds nothing otherwise", async () => {
    const forbidden = lane(listed(), { mode: "forbidden" });
    const allowed = lane(listed());
    await expect(forbidden.admit("listed")).resolves.toBeUndefined();
    await allowed.admit("listed");
    expect(forbidden.reads).toEqual(["forbidden"]);
    expect(allowed.reads).toEqual([null]);
  });

  it.each(["forbidden", undefined] as const)(
    "leaves catalog absence to the harness (mode: %s)",
    async (mode) => {
      const options = mode ? { mode } : {};
      const advisory = lane([], { ...options, absence: "advisory" });
      await expect(advisory.admit("pinned")).resolves.toBeUndefined();
      expect(advisory.reads).toEqual([mode ?? null]);
      await expect(lane([], options).admit("pinned")).rejects.toBeInstanceOf(
        HarnessUnavailableError,
      );
      await expect(lane(listed(), options).admit("absent")).rejects.toBeInstanceOf(
        HarnessUnavailableError,
      );
    },
  );

  const dispatchSpec = () =>
    HarnessRunSpec.parse({
      session_id: "ses-gate",
      intent: "audit",
      prompt: "q",
      cwd: "/repo",
      model_hint: "listed",
    });
  async function drain(dispatch: ReturnType<typeof lane>, spec: HarnessRunSpec): Promise<void> {
    for await (const _event of runModelGovernedRoute(dispatch.routed, spec)) {
      // Drained: the gate's own catalog read and preparation happen before the first event.
    }
  }

  it.each(["forbidden", undefined] as const)(
    "carries the mode through dispatch, preparation and listing (mode: %s)",
    async (mode) => {
      const dispatch = lane(listed(), mode ? { mode } : {});
      const spec = dispatchSpec();
      const expected = mode ?? null;
      await drain(dispatch, spec);
      expect(dispatch.reads).toEqual([expected]);
      expect(dispatch.prepares).toEqual([expected]);
      expect(await routeListsModel(dispatch.routed, spec, "listed")).toBe(true);
      expect(dispatch.reads).toEqual([expected, expected]);
    },
  );
});
