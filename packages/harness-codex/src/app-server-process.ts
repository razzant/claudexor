import { spawnProcess, type ProcEvent, type SpawnOptions } from "@claudexor/core";
import { measureWork } from "@claudexor/util";
import {
  CodexServerRequestRefusal,
  errorText,
  type CodexAppServerRunInput,
} from "./app-server-protocol.js";

/** Physical LF-framed stdio transport; the run owns RPC state, scope and finality. */
export async function streamCodexAppServer(
  input: CodexAppServerRunInput,
  signal: AbortSignal,
  onMessage: (message: unknown) => void,
  observer: Pick<SpawnOptions, "onSpawn" | "onTerminationUnconfirmed"> & {
    launchAdvisory(detail: string): void;
    stderr: string[];
    termination(event: Extract<ProcEvent, { type: "termination_unconfirmed" }>): void;
    drainTruncated(truncated: boolean): void;
  },
): Promise<void> {
  for await (const event of (input.spawn ?? spawnProcess)(
    input.bin,
    [...input.args, "app-server", "--stdio"],
    {
      stdoutFraming: "lf",
      cwd: input.spec.cwd,
      env: input.env,
      inheritEnv: input.spec.env_inheritance,
      keepStdinOpen: true,
      abortSignal: signal,
      onTerminationUnconfirmed: observer.onTerminationUnconfirmed,
      onSpawn: observer.onSpawn,
    },
  )) {
    if (event.type === "stdout") {
      try {
        measureWork("run.stream", () => onMessage(JSON.parse(event.line)), "codex");
      } catch (error) {
        if (error instanceof CodexServerRequestRefusal) throw error;
        throw new Error(`Invalid Codex app-server frame: ${errorText(error)}`);
      }
    } else if (event.type === "launch_advisory") {
      observer.launchAdvisory(event.detail);
    } else if (event.type === "stderr") {
      observer.stderr.push(event.line);
      if (observer.stderr.length > 40) observer.stderr.shift();
    } else if (event.type === "termination_unconfirmed") {
      observer.termination(event);
    } else if (event.type === "exit") {
      observer.drainTruncated(event.drain === "truncated");
      if (!signal.aborted)
        throw new Error(
          `Codex app-server exited before the run completed (code ${event.code ?? "null"})`,
        );
    }
  }
}
