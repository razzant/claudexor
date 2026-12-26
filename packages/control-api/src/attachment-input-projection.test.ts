import { expect, it, vi } from "vitest";
import {
  AttachmentInputClass,
  CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER,
  HarnessManifest,
} from "@claudexor/schema";
import { AttachmentInputClass as ReleasedClass } from "../../daemon/src/store/test-support/fixtures/legacy/schema/attachment.js";
import { attachmentInputSchemas } from "./attachment-input-projection.js";

const released = {
  kind: "file",
  mime_types: ["application/pdf"],
  max_bytes: 100,
  max_count: 10,
  transport: "base64_stream",
} as const;
const extended = { ...released, max_total_bytes: 400, max_turn_bytes: 1000 };

it("keeps the previous strict class intact by default without losing the extended status", () => {
  const manifest = HarnessManifest.parse({
    id: "fixture",
    display_name: "Fixture",
    kind: "local_cli",
    provider_family: "local",
    capabilities: { explain: true },
    capability_profile: { attachment_inputs: [extended] },
  });
  const row = { id: "fixture", status: "ok", manifest };
  const reply = { harnesses: [row, { id: "empty", status: "unavailable", manifest: null }] };
  const appendHeader = vi.fn();
  const read = (headers: Record<string, string>) =>
    attachmentInputSchemas({ headers }, { appendHeader }).status.parse(reply);
  const attachment = (res: ReturnType<typeof read>) =>
    res.harnesses[0]?.manifest?.capability_profile.attachment_inputs[0];
  expect(ReleasedClass.safeParse(extended).success).toBe(false);
  expect(ReleasedClass.parse(attachment(read({})))).toEqual(released);
  expect(
    ReleasedClass.parse(attachment(read({ [CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER]: "2" }))),
  ).toEqual(released);
  expect(attachment(read({ [CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER]: "1" }))).toEqual(extended);
  expect(read({}).harnesses[1]?.manifest).toBeNull();
  expect(appendHeader).toHaveBeenCalledWith("Vary", CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER);
  // The default query must not mutate the producer's manifest or write into a cache.
  expect(row.manifest.capability_profile.attachment_inputs[0]).toEqual(extended);
});

it("treats omitted aggregate fields as legacy and refuses invalid bounds", () => {
  expect(AttachmentInputClass.parse(released)).toEqual(released);
  expect(AttachmentInputClass.parse(extended)).toEqual(extended);
  for (const bad of [0, -1, Infinity, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
    expect(AttachmentInputClass.safeParse({ ...released, max_total_bytes: bad }).success).toBe(
      false,
    );
    expect(AttachmentInputClass.safeParse({ ...released, max_turn_bytes: bad }).success).toBe(
      false,
    );
  }
});

it("negotiates the same class projection in the agent capability catalog", () => {
  const catalog = {
    ok: true,
    version: "6.8.0",
    generatedAt: "2026-12-21T08:00:00Z",
    git: { status: "available", version: "git version test", detail: null, remediation: null },
    harnesses: [
      {
        id: "fixture",
        enabled: true,
        displayName: "Fixture",
        status: "ok",
        providerFamily: "local",
        configuredModel: null,
        configuredModelValid: null,
        enabledIntents: ["plan"],
        disabledIntents: [],
        reasons: [],
        webPolicy: "none",
        effortLevels: [],
        models: { source: "none", count: 0, verifiedAgainst: null },
        attachmentInputs: [extended],
        accessProfilesSupported: ["readonly"],
        readonlyMechanism: "none",
        delegation: {
          available: false,
          reason: "manifest_unsupported",
          remediation: "Desk fixture",
        },
      },
    ],
    availableHarnesses: ["fixture"],
    modes: ["plan"],
    runControlKeys: [],
    runDecisionActions: [],
    outputSchemaDialects: [
      {
        dialect: "draft-07",
        uri: "http://json-schema.org/draft-07/schema#",
        defaultWhenOmitted: true,
      },
    ],
    mutability: {
      readOnlyModes: ["plan"],
      writeModes: [],
      isolationKinds: [],
      workspaceModes: [],
      accessProfiles: [],
      applyModes: [],
    },
    cliCommands: [],
    mcpTools: [],
    runApplyStates: [],
  };
  const appendHeader = vi.fn();
  const project = (headers: Record<string, string>) =>
    attachmentInputSchemas({ headers }, { appendHeader }).catalog.parse(catalog).harnesses[0]
      ?.attachmentInputs[0];
  expect(ReleasedClass.parse(project({}))).toEqual(released);
  expect(project({ [CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER]: "1" })).toEqual(extended);
  expect(appendHeader).toHaveBeenCalledWith("Vary", CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER);
});
