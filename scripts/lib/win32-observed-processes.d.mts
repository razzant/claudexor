import type { spawnSync } from "node:child_process";

export interface ObservedProcess {
  pid: number;
  role: string;
  /** The exact creation FILETIME, or why it could not be read. */
  birth?: string | undefined;
}

export type ProcessState = ObservedProcess & {
  /** `alive`, `gone`, or `unknown` with its reason. */
  state: string;
};

export type BirthReader = (pids: readonly number[]) => ReadonlyMap<number, string>;

export function parseProcessBirths(output: string): Map<number, string>;
export function processBirthReader(
  fixture: string,
  /** The `performance.now()` by which every call has ended. */
  until?: number,
  run?: typeof spawnSync,
): BirthReader;
export function observeProcesses<Process extends { pid: number }>(
  processes: readonly Process[],
  readBirths: BirthReader,
): Array<Process & { birth: string | undefined }>;
export function descendantsOf<
  Row extends { pid: number; ppid: number; birth?: string | undefined },
>(rows: readonly Row[], root: Pick<ObservedProcess, "pid" | "birth">): Row[];
export function unrecordedProcesses(
  output: string,
  originals: readonly ObservedProcess[],
): ObservedProcess[];
export function remainingProcesses(
  originals: readonly ObservedProcess[],
  readBirths: BirthReader,
): ProcessState[];
export function describeProcesses(processes: readonly ProcessState[]): string;
export function expectProcessesAlive(
  originals: readonly ObservedProcess[],
  readBirths: BirthReader,
  failure: string,
): void;
export function expectProcessesGone(
  originals: readonly ObservedProcess[],
  readBirths: BirthReader,
  timeoutMs: number,
  failure: string,
): Promise<void>;
