import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import type { ResourceAttachmentRef } from "@claudexor/schema";
import { orderedAttachmentFlags, type ParsedArgs } from "./args.js";
import { resolveLocalAttachment, type LocalAttachment } from "./local-attachment.js";

export type CliRunAttachment = ResourceAttachmentRef | LocalAttachment;

function isRegularLocalFile(path: string): boolean {
  try {
    return lstatSync(resolve(path)).isFile();
  } catch {
    // The entire argument need not be a valid filesystem path to be a valid list.
    return false;
  }
}

/** Select and stat local files as usual; ready IDs never enter the file reader. */
export function cliRunAttachments(args: ParsedArgs): CliRunAttachment[] {
  return orderedAttachmentFlags(
    args,
    (key, value) => key !== "attach-resource" && isRegularLocalFile(value),
  ).map(({ key, value }) =>
    key === "attach-resource"
      ? { resourceId: value }
      : resolveLocalAttachment(value, key === "image"),
  );
}

/** Uploads can complete in a different order; substitute their IDs in argv slots. */
export function materializeCliRunAttachments(
  inputs: readonly CliRunAttachment[],
  upload: (file: LocalAttachment) => Promise<ResourceAttachmentRef>,
): Promise<ResourceAttachmentRef[]> {
  return Promise.all(inputs.map((input) => ("resourceId" in input ? input : upload(input))));
}
