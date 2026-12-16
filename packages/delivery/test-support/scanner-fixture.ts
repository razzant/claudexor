import { existsSync, readFileSync } from "node:fs";
import { expect } from "vitest";
import {
  allAlive,
  allEnded,
  identify,
  publishedPid,
  until,
  type Identity,
} from "../../core/src/test-support/process-fixtures.js";

/** Watch from the start, including an early rejection. A missing PID or an
 * unreadable process state is never evidence that cancellation worked. */
export function trackScannerChild(run: Promise<unknown>, pidFile: string) {
  let settled = false;
  const done = () => {
    settled = true;
  };
  run.then(done, done);
  let child: Identity[] = [];
  return {
    async waitForStart() {
      await until(
        "child startup",
        () => settled || (existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== ""),
        15_000,
      );
      expect(settled).toBe(false);
      child = await identify([publishedPid(readFileSync(pidFile, "utf8").trim(), pidFile)]);
      expect(await allAlive(child)).toBe(true);
    },
    childEnded: () => child.length === 1 && allEnded(child),
    finished: () => settled && allEnded(child),
  };
}

/** Await the end of an owned fixture on every path through its test. One still running after
 * 10 s keeps its root, so nothing is deleted under it, and adds a soft failure that is reported
 * alongside any failure of the test itself. */
export async function awaitFixtureEnd(
  roots: string[],
  root: string,
  what: string,
  ended: () => boolean,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!ended() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  const running = !ended();
  if (running) {
    const at = roots.indexOf(root);
    if (at >= 0) roots.splice(at, 1);
  }
  expect.soft(running, `${what} was still running after 10 s, so ${root} was kept`).toBe(false);
}
