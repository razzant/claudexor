import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AgentCapabilityCatalog,
  CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER,
  ControlCredentialProfilesResourcesResponse,
  ControlCredentialProfilesSnapshotResponse,
  ControlHarnessListResponse,
  releasedAttachmentInputClass,
  type HarnessStatusDto,
} from "@claudexor/schema";

function releasedStatusView<T extends { harnesses: HarnessStatusDto[] }>({
  harnesses,
  ...response
}: T) {
  return {
    ...response,
    harnesses: harnesses.map((harness) => {
      const manifest = harness.manifest;
      if (!manifest) return harness;
      const profile = manifest.capability_profile;
      return {
        ...harness,
        manifest: {
          ...manifest,
          capability_profile: {
            ...profile,
            attachment_inputs: profile.attachment_inputs.map(releasedAttachmentInputClass),
          },
        },
      };
    }),
  };
}

const releasedStatus = ControlHarnessListResponse.transform(releasedStatusView);
const releasedSnapshot = ControlCredentialProfilesSnapshotResponse.transform(releasedStatusView);
const releasedResources = ControlCredentialProfilesResourcesResponse.transform(releasedStatusView);

const releasedCatalog = AgentCapabilityCatalog.transform(({ harnesses, ...response }) => ({
  ...response,
  harnesses: harnesses.map((harness) => ({
    ...harness,
    attachmentInputs: harness.attachmentInputs.map(releasedAttachmentInputClass),
  })),
}));

export function attachmentInputSchemas(
  req: Pick<IncomingMessage, "headers">,
  res: Pick<ServerResponse, "appendHeader">,
) {
  res.appendHeader("Vary", CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER);
  return req.headers[CONTROL_ATTACHMENT_INPUT_LIMITS_HEADER] === "1"
    ? {
        status: ControlHarnessListResponse,
        catalog: AgentCapabilityCatalog,
        snapshot: ControlCredentialProfilesSnapshotResponse,
        resources: ControlCredentialProfilesResourcesResponse,
      }
    : {
        status: releasedStatus,
        catalog: releasedCatalog,
        snapshot: releasedSnapshot,
        resources: releasedResources,
      };
}
