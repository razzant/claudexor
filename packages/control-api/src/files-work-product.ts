import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { WorkProduct, WorkspaceFilesManifest } from "@claudexor/schema";
import { sha256, readFileUtf8BoundedSync } from "@claudexor/util";
import { safeArtifactPath } from "./artifact-paths.js";
import { artifactReadFault } from "./run-artifact-read.js";
import type { DaemonRunRecord } from "./run-record.js";
import { projectionRead } from "./projection-context.js";

/** Exact immutable result for callers that need the full manifest. */
export function readFilesWorkProduct(record: Pick<DaemonRunRecord, "runDir">, maxBytes?: number) {
  return projectionRead(record.runDir ?? "", `files-work-product:${maxBytes ?? "all"}`, () => {
    const verified = readVerifiedFilesManifest(record, maxBytes);
    return (
      verified && {
        ...verified,
        manifest: WorkspaceFilesManifest.parse(JSON.parse(verified.text)),
      }
    );
  });
}

/** Read the manifest under the current WorkProduct authority and verify its UTF-8 text. */
export function readVerifiedFilesManifest(
  record: Pick<DaemonRunRecord, "runDir">,
  maxBytes?: number,
) {
  if (!record.runDir) return null;
  const runDir = record.runDir;
  // A record that is there but cannot be read is refused typed (#535 R14 O3).
  const read = (relPath: string) => {
    try {
      const path = safeArtifactPath(runDir, relPath);
      if (!path) return null;
      return maxBytes === undefined
        ? readFileSync(path, "utf8")
        : readFileUtf8BoundedSync(path, maxBytes);
    } catch (error) {
      throw artifactReadFault(relPath, error);
    }
  };
  const workProductText = projectionRead<string | null>(
    runDir,
    `files-work-product:raw:${maxBytes ?? "all"}:final/work_product.yaml`,
    () => read("final/work_product.yaml"),
  );
  if (workProductText === null) return null;
  // Authority parsing keeps this reader's path policy and unredacted bytes:
  // presentation redaction must not change the immutable manifest binding.
  const workProduct = WorkProduct.parse(parseYaml(workProductText));
  if (workProduct.kind !== "files") return null;
  const manifestPath = workProduct.files.manifest;
  const declaredDigest = workProduct.meta.manifest_sha256;
  if (typeof manifestPath !== "string" || typeof declaredDigest !== "string")
    throw new Error("Files work product has no immutable manifest reference");
  const text = projectionRead<string | null>(
    runDir,
    `files-work-product:raw:${maxBytes ?? "all"}:${manifestPath}`,
    () => read(manifestPath),
  );
  if (text === null) throw new Error("Files work product manifest is unavailable");
  const manifestSha256 = sha256(text);
  if (manifestSha256 !== declaredDigest) throw new Error("Files manifest digest mismatch");
  // The bulk worker retains this key. A string sliced from the parsed YAML can
  // keep the whole WorkProduct text alive; keep the freshly computed digest.
  return { workProduct, manifestPath, manifestSha256, artifactRoot: runDir, text };
}
