import { spawnSync } from "node:child_process";

/** Which processes a Win32 test started, and what became of them. Windows gives a freed PID to the
 * next process and leaves a dead parent's PID in its orphans, so a PID alone names no process. An
 * original is its PID and birth: the exact creation FILETIME from GetProcessTimes, a decimal string
 * because it exceeds a safe integer. Nothing here stops a process. */

const BIRTH = /^[1-9][0-9]*$/;

/** The native fixture's answers by PID: a birth, `gone`, or `error-N`. */
export function parseProcessBirths(output) {
  const answers = output.matchAll(/BIRTH\|([1-9][0-9]*)\|([^|\r\n]*)\|END/g);
  return new Map(Array.from(answers, ([, pid, birth]) => [Number(pid), birth]));
}

/** Asks the fixture about all PIDs in one native call: a PowerShell per PID can outlast the whole
 * cleanup budget. A call blocks for up to five seconds, but never past `until` on the monotonic
 * clock, so a test can keep all its looks inside its own limit. A failed call, or one with no time
 * left, answers nothing, which leaves every original unknown. */
export function processBirthReader(fixture, until = Infinity, run = spawnSync) {
  return (pids) => {
    // Whole milliseconds, and never 0: spawnSync takes that as no limit.
    const timeout = Math.floor(Math.min(5_000, until - performance.now()));
    if (pids.length === 0 || timeout < 1) return new Map();
    const { status, stdout } = run(fixture, ["--process-births", ...pids.map(String)], {
      encoding: "utf8",
      timeout,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return status === 0 ? parseProcessBirths(stdout) : new Map();
  };
}

/** Adds births to processes that are certainly the originals now: a live handle pins the PID, or
 * the process waits for this test. */
export function observeProcesses(processes, readBirths) {
  const births = readBirths(processes.map(({ pid }) => pid));
  return processes.map((original) => ({ ...original, birth: births.get(original.pid) }));
}

/** The snapshot rows below `root`. A row born before its supposed parent is an orphan that still
 * names a dead parent's reused PID, so it is not adopted. A row with an unread birth is adopted and
 * stays unknown. */
export function descendantsOf(rows, root) {
  const found = [];
  let parents = [root];
  while (parents.length > 0) {
    const children = rows.filter(
      (row) =>
        !found.includes(row) &&
        parents.some((parent) => row.ppid === parent.pid && !bornBefore(row, parent)),
    );
    found.push(...children);
    parents = children;
  }
  return found;
}

/** The processes in the fixture's answers that are none of these originals. Its console host names
 * whatever is left in its Job, so a process nobody recorded cannot be ended unseen. */
export function unrecordedProcesses(output, originals) {
  const recorded = ([pid, birth]) =>
    originals.some((original) => original.pid === pid && original.birth === birth);
  return [...parseProcessBirths(output)]
    .filter((answer) => !recorded(answer))
    .map(([pid, birth]) => ({ pid, role: "unrecorded", birth }));
}

/** The originals not proven gone, each with its state now: `alive`, or `unknown` and what hid it. */
export function remainingProcesses(originals, readBirths) {
  return processStates(originals, readBirths).filter(({ state }) => state !== "gone");
}

export function describeProcesses(processes) {
  return processes.map(({ pid, state, role }) => `${pid} ${state} (${role})`).join("; ");
}

/** Requires originals that are certainly running to read as alive: a check that misreads them now
 * could also miss them as survivors. */
export function expectProcessesAlive(originals, readBirths, failure) {
  const misread = processStates(originals, readBirths).filter(({ state }) => state !== "alive");
  if (misread.length > 0) throw new Error(`${failure} ${describeProcesses(misread)}`);
}

/** Waits until every original is gone. One proven gone stays gone, whoever has its PID later. */
export async function expectProcessesGone(originals, readBirths, timeoutMs, failure) {
  const deadline = performance.now() + timeoutMs;
  let remaining = originals;
  for (;;) {
    remaining = remainingProcesses(remaining, readBirths);
    if (remaining.length === 0) return;
    if (performance.now() >= deadline)
      throw new Error(`${failure} ${describeProcesses(remaining)}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
}

/** Each original with its state now: `alive`, `gone`, or `unknown` and what hid it. */
function processStates(originals, readBirths) {
  const births = readBirths([...new Set(originals.map(({ pid }) => pid))]);
  return originals.map((original) => ({
    ...original,
    state: currentState(original.birth, births.get(original.pid)),
  }));
}

/** Only a free PID or another birth proves an original gone. */
function currentState(first, now) {
  if (first === "gone" || now === "gone") return "gone";
  if (!BIRTH.test(first)) return `unknown first birth ${first ?? "unread"}`;
  if (!BIRTH.test(now)) return `unknown ${now ?? "unread"}`;
  return now === first ? "alive" : "gone";
}

function bornBefore(row, parent) {
  if (!BIRTH.test(row.birth) || !BIRTH.test(parent.birth)) return false;
  return BigInt(row.birth) < BigInt(parent.birth);
}
