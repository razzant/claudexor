import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import { AttachmentInputClass, ControlThreadAttachments } from "./attachment.js";

const max = Number.MAX_SAFE_INTEGER;
const sizes = [-(max + 1), -1, 0, 1, 1.5, max, max + 1, "1", null];
const limitFields = ["max_total_bytes", "max_turn_bytes"] as const;

function findPropertySchemas(node: unknown, match: (keys: string[]) => boolean): object[] {
  if (typeof node !== "object" || node === null) return [];
  const properties = (node as { properties?: object }).properties;
  if (properties && match(Object.keys(properties))) return [properties];
  return Object.values(node).flatMap((value) => findPropertySchemas(value, match));
}

function projectedAttachmentFields(name: string, keys: string[]): Record<string, object> {
  const json: unknown = JSON.parse(
    readFileSync(new URL(`../generated/${name}.schema.json`, import.meta.url), "utf8"),
  );
  const matches = findPropertySchemas(json, (present) =>
    keys.every((key) => present.includes(key)),
  );
  expect(matches).toHaveLength(1);
  return matches[0] as Record<string, object>;
}

describe("attachment byte ranges in generated Draft-07 schemas", () => {
  it.each(["ControlThreadDetail", "ThreadHistoryPage"])(
    "preserves the sizeBytes range in %s",
    (name) => {
      const fields = projectedAttachmentFields(name, ["kind", "mime", "name", "sizeBytes"]);
      const validate = new Ajv().compile(fields.sizeBytes!);
      for (const sizeBytes of sizes) {
        const expected =
          typeof sizeBytes === "number" && Number.isSafeInteger(sizeBytes) && sizeBytes >= 0;
        expect(
          ControlThreadAttachments.safeParse([
            { kind: "file", mime: "audio/wav", name: "clip.wav", sizeBytes },
          ]).success,
        ).toBe(expected);
        expect(validate(sizeBytes), String(sizeBytes)).toBe(expected);
      }
    },
  );

  it.each([
    "AgentCapabilityCatalog",
    "ControlCredentialProfilesQueryResponse",
    "ControlCredentialProfilesResourcesResponse",
    "ControlCredentialProfilesSnapshotResponse",
    "ControlHarnessListResponse",
    "ControlModelSourcesAccountsResponse",
    "ControlModelSourcesQueryResponse",
    "HarnessManifest",
    "HarnessStatusDto",
    "McpAccountsToolResult",
  ])("preserves the optional aggregate byte limits in %s", (name) => {
    const fields = projectedAttachmentFields(name, ["mime_types", ...limitFields]);
    const ajv = new Ajv();
    for (const field of limitFields) {
      const projected = fields[field]!;
      expect(projected).toMatchObject({ exclusiveMinimum: 0, maximum: max });
      expect(projected).not.toHaveProperty("minimum");
      const validate = ajv.compile(projected);
      for (const size of sizes) {
        const expected = typeof size === "number" && Number.isSafeInteger(size) && size > 0;
        expect(AttachmentInputClass.shape[field].safeParse(size).success).toBe(expected);
        expect(validate(size), `${field}=${String(size)}`).toBe(expected);
      }
    }
  });
});
