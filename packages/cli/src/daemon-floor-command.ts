import { inspectRootAuthorityFloor } from "@claudexor/daemon";
import { DaemonFloorResponse, RootAuthorityFloor } from "@claudexor/schema";
import { print, printJson } from "./cli-io.js";

type NoneRecordedReason = Extract<RootAuthorityFloor, { status: "none_recorded" }>["reason"];
type UnreadableReason = Extract<RootAuthorityFloor, { status: "unreadable" }>["reason"];

const NONE_RECORDED: Record<NoneRecordedReason, string> = {
  data_root_absent: "the data root does not exist",
  marker_absent: "no root-authority record",
  vacant: "the barrier is vacant: no runtime has served this root yet",
};

const UNREADABLE: Record<
  Exclude<UnreadableReason, "invalid_marker" | "unsupported_epoch">,
  string
> = {
  unsafe_path:
    "the data root, daemon directory or barrier address is not a real, canonical directory owned by this user",
  served_without_floor: "the record says served but names no floor",
  vacant_with_floor: "the record says vacant but names a floor",
};

/** `claudexor daemon floor [--json]`: the data root's recorded serving floor,
 * read without a daemon, a token or a lease; usable under an external owner.
 * Every typed answer exits 0 and names no path. Both forms pass the schema's
 * contract first, so an answer outside it fails instead of printing. */
export function daemonFloorCommand(json: boolean): number {
  const answer = inspectRootAuthorityFloor();
  if (json) printJson(DaemonFloorResponse.parse({ ok: true, ...answer }));
  else print(floorLine(RootAuthorityFloor.parse(answer)));
  return 0;
}

function floorLine(answer: RootAuthorityFloor): string {
  switch (answer.status) {
    case "recorded":
      return `floor recorded: ${answer.floor} (writer epoch ${answer.epoch})`;
    case "none_recorded":
      return `no floor recorded: ${NONE_RECORDED[answer.reason]}`;
    case "unreadable":
      if (answer.reason === "invalid_marker") return `floor unreadable: ${answer.detail}`;
      if (answer.reason === "unsupported_epoch")
        return `floor unreadable: unsupported writer epoch ${answer.recordedEpoch}`;
      return `floor unreadable: ${UNREADABLE[answer.reason]}`;
  }
}
