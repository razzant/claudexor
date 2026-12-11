import { Ajv } from "ajv";
import addFormatsModule from "ajv-formats";
import failure from "./run-failure-6.6.4.schema.json" with { type: "json" };
import routeHealth from "./route-health-6.6.4.schema.json" with { type: "json" };

/** The 6.6.4 release's generated RunFailure and ControlRouteHealth schemas,
 * verbatim from tag v6.6.4: the strict readers a new closed-set value breaks. */
const ajv = new Ajv({ strict: false });
const addFormats =
  addFormatsModule.default ?? (addFormatsModule as unknown as typeof addFormatsModule.default);
addFormats(ajv);
ajv.addSchema(failure, "release-6.6.4-failure");
ajv.addSchema(routeHealth, "release-6.6.4-route-health");

export function released664Reader(name: "RunFailure" | "ControlRouteHealth") {
  return name === "RunFailure"
    ? ajv.getSchema("release-6.6.4-failure#/definitions/RunFailure")!
    : ajv.getSchema("release-6.6.4-route-health#/definitions/ControlRouteHealth")!;
}
