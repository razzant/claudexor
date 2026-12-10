import { WorkspaceFilesManifest } from "@claudexor/schema";

type FileAddress = { sha256: string; sizeBytes: number };

// Account for UTF-16 path and digest strings plus per-path object/Map overhead.
// This bounds retained entries and accounting, independent of V8's actual RSS.
const MAX_PATHS = 1_000_000;
const MAX_ACCOUNTED_BYTES = 256 * 1024 * 1024;
const OVERHEAD_PER_PATH = 96;

function* fileAddresses({ entries }: WorkspaceFilesManifest) {
  for (const { before, after } of entries) {
    for (const state of [before, after]) {
      if (state && state !== "unknown" && state.kind === "file") yield state;
    }
  }
}

/** The first exact path wins, in entry order and with preimage before output. */
export function buildFilesArtifactIndex(
  manifest: WorkspaceFilesManifest,
  maxPaths = MAX_PATHS,
  maxBytes = MAX_ACCOUNTED_BYTES,
): ((path: string) => FileAddress | undefined) | null {
  const index = new Map<string, FileAddress>();
  let bytes = 0;
  for (const { artifactPath, sha256, sizeBytes } of fileAddresses(manifest)) {
    if (artifactPath === undefined || index.has(artifactPath)) continue;
    bytes += 2 * (artifactPath.length + sha256.length) + OVERHEAD_PER_PATH;
    if (index.size === maxPaths || bytes > maxBytes) return null;
    index.set(artifactPath, { sha256, sizeBytes });
  }
  return (path) => {
    const file = index.get(path);
    return file && { ...file };
  };
}

export function createFilesArtifactLookup(buildIndex = buildFilesArtifactIndex) {
  let slot: { digest: string; lookup: ReturnType<typeof buildIndex> } | null = null;

  /** The caller has already verified the current manifest text against the WorkProduct. */
  return function findVerifiedFilesArtifact(
    text: string,
    digest: string,
    relative: string,
    manifestRequested: boolean,
    reuse: boolean,
  ): FileAddress | undefined {
    const sameDigest = reuse && slot?.digest === digest;
    if (sameDigest && slot?.lookup) return manifestRequested ? undefined : slot.lookup(relative);

    // Release the previous index before allocating the next manifest's parse graph.
    if (reuse && !sameDigest) slot = null;
    const manifest = WorkspaceFilesManifest.parse(JSON.parse(text));
    if (reuse && !sameDigest) {
      const lookup = buildIndex(manifest);
      // An over-bound digest skips only the Map build on later reads.
      slot = { digest, lookup };
      if (lookup) return manifestRequested ? undefined : lookup(relative);
    }
    if (!manifestRequested) {
      for (const file of fileAddresses(manifest)) {
        if (file.artifactPath === relative) return file;
      }
    }
    return undefined;
  };
}

export const findVerifiedFilesArtifact = createFilesArtifactLookup();
