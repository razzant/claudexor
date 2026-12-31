export * from "./git.js";
export * from "./preparation-hold.js";
export * from "./envelope-preparation.js";
export * from "./preparation-release.js";
export * from "./staging-owner.js";
export { noteCleanupFault } from "./cleanup-fault.js";
export {
  preparationStopsOf,
  preparationStopSummary,
  scopeMarkerOf,
  terminationDisclosure,
  withScopeMarker,
} from "./git-run.js";
export * from "./capture-failure.js";
export * from "./git-capability.js";
export * from "./revert.js";
export * from "./claude-bridge.js";
export * from "./raw-patch.js";
export * from "./artifact-paths.js";
export { CLAUDEXOR_ARTIFACT_DIR, CLAUDEXOR_BROWSER_ARTIFACT_SUBDIR } from "@claudexor/core";
export * from "./anchor-store.js";
export * from "./manager.js";
export type { ArtifactHandover } from "./artifact-ownership.js";
export * from "./envelope-custody.js";
export * from "./released-envelope.js";
export * from "./retained-envelopes.js";
export { accessOfRun, copiesOfRun, placedLikeCopy } from "./run-copies.js";
export * from "./run-files.js";
export { readEnvelopeRecoveryRecord } from "./envelope-recovery.js";
export * from "./lanes.js";
export { harnessHomeEnv } from "./harness-home.js";
export * from "./thread-tree.js";
export * from "./directory-workspace.js";
export * from "./files-io.js";
export * from "./file-copy.js";
export { RunContentIndex } from "./content-index.js";
export * from "./files-apply.js";
export * from "./continuation-sources.js";
export * from "./continuation-facts.js";
export * from "./auxiliary-writable-roots.js";

export {
  SESSION_ORIGIN_FILE,
  continuationSource,
  ownsContinuationSource,
  readContinuationEvidence,
  readSessionCapsule,
  recordedOutput,
  runFilesExpired,
  unrepresentedOutput,
  type LocatedCapsule,
} from "./continuation-evidence.js";
export * from "./git-observed.js";
export {
  gitResultDescriptor,
  gitResultDigest,
  makeGitObjectResult,
  repositoryObjectFormat,
  repositoryObjectFormatOrNull,
  storeBoundaryCommit,
  treeOf,
  verifiedGitObjectResult,
} from "./git-result.js";
export * from "./object-store.js";
export { overProjectStore, type StoreOver } from "./object-store-snapshot.js";
export * from "./object-compose.js";
export * from "./object-materialize.js";
export * from "./object-saved-files.js";
export * from "./object-revert.js";
