import { ArtifactStore } from "@claudexor/artifact-store";
import { onTestFinished, vi } from "vitest";

/** Observe the real writes at the terminal event and again once the run returns. */
export function observeScopeWrites() {
  const write = vi.spyOn(ArtifactStore.prototype, "writeYamlAsync");
  onTestFinished(() => {
    write.mockRestore();
  });
  return (path: string) =>
    write.mock.calls.flatMap(([file], i) =>
      file === path ? [write.mock.settledResults[i]?.type] : [],
    );
}
