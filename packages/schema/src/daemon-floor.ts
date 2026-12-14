import { z } from "zod/v3";

// `claudexor daemon floor` (#820): the data root's recorded serving floor as its
// barrier record states it, read offline. Key order is the printed order.

const epoch = z.number().int().positive();

const Recorded = z
  .object({
    status: z.literal("recorded"),
    floor: z.string().min(1).describe("Lowest engine version (x.y.z) that may serve this root."),
    epoch: epoch.describe("The record's writer epoch."),
  })
  .strict();
const NoneRecorded = z
  .object({
    status: z.literal("none_recorded"),
    reason: z.enum(["data_root_absent", "marker_absent", "vacant"]),
  })
  .strict()
  .describe("No floor is recorded; this promises no compatibility.");
const InvalidMarker = z
  .object({
    status: z.literal("unreadable"),
    reason: z.literal("invalid_marker"),
    detail: z.string().describe("The barrier reader's refusal; names no path."),
  })
  .strict();
const UnsupportedEpoch = z
  .object({
    status: z.literal("unreadable"),
    reason: z.literal("unsupported_epoch"),
    recordedEpoch: epoch,
  })
  .strict();
const OtherUnreadable = z
  .object({
    status: z.literal("unreadable"),
    reason: z.enum(["unsafe_path", "served_without_floor", "vacant_with_floor"]),
  })
  .strict();

/** Each answer the offline floor read gives; `unreadable` is never "no floor". */
export const RootAuthorityFloor = z.union([
  Recorded,
  NoneRecorded,
  InvalidMarker,
  UnsupportedEpoch,
  OtherUnreadable,
]);
export type RootAuthorityFloor = z.infer<typeof RootAuthorityFloor>;

const ok = z.object({ ok: z.literal(true) });

/** `claudexor daemon floor --json`: one answer, after the CLI's `ok` marker. Every answer exits 0. */
export const DaemonFloorResponse = z.union([
  ok.merge(Recorded),
  ok.merge(NoneRecorded),
  ok.merge(InvalidMarker),
  ok.merge(UnsupportedEpoch),
  ok.merge(OtherUnreadable),
]);
export type DaemonFloorResponse = z.infer<typeof DaemonFloorResponse>;
