import { appendFileSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { inject, TestRunner } from "vitest";
import { sensitiveResourcePolicy } from "../../packages/util/src/sensitive-resource.ts";

function title(test) {
  // Parameterized cases can include URLs, local paths and credential-shaped input.
  const original = test.fullTestName || test.name;
  const name = sensitiveResourcePolicy
    .redact(original)
    .replace(/(?:https?:\/\/|[a-z]:[\\/]|\\\\|(?<![\w.-])\/(?=\S)).*/is, "<path>");
  if (name === original && name.length <= 512) return name;
  const suffix = ` [${test.id}]`;
  const limit = 512 - suffix.length;
  return (name.length > limit ? `${name.slice(0, limit - 1)}…` : name) + suffix;
}

// Vitest batches task updates. Record the latest progress inside each fork
// without changing the pool protocol or waiting for the next reporter update.
export default class ForkRunner extends TestRunner {
  #path;
  #file;
  #active = new Map();
  #lastStarted = null;
  #lastFinished = null;

  onBeforeCollect(paths) {
    // Vitest 4 starts one file at a time, before importing its setup and tests.
    const dir = inject("forkTraceDir");
    if (dir && paths.length) {
      this.#active.clear();
      this.#lastStarted = null;
      this.#lastFinished = null;
      const file = relative(this.config.root, paths[0]);
      this.#file =
        isAbsolute(file) || file.startsWith(`..${sep}`) ? null : file.split(sep).join("/");
      this.#path = join(dir, String(process.pid));
      this.#save();
    }
    return super.onBeforeCollect?.(paths);
  }

  async onBeforeRunTask(test) {
    await super.onBeforeRunTask(test);
    // The base runner may mark a cancelled test as skipped.
    if ((test.mode === "run" || test.mode === "queued") && test.result?.state !== "fail") {
      this.#lastStarted = title(test);
      this.#active.set(test, this.#lastStarted);
      this.#save();
    }
  }

  async onAfterRetryTask(test, options) {
    await super.onAfterRetryTask?.(test, options);
    // context.skip() returns after cleanup without calling onAfterRunTask.
    if (test.result?.pending || test.result?.state === "skip") this.#finish(test);
  }

  onAfterRunTask(test) {
    super.onAfterRunTask(test);
    this.#finish(test);
  }

  #finish(test) {
    const name = this.#active.get(test);
    if (!this.#active.delete(test)) return;
    this.#lastFinished = name;
    this.#save();
  }

  #save() {
    if (!this.#path) return;
    const record = {
      file: this.#file,
      active: [...this.#active.values()],
      lastStarted: this.#lastStarted,
      lastFinished: this.#lastFinished,
    };
    try {
      // Keep the prior complete line if the fork dies during this write.
      appendFileSync(this.#path, JSON.stringify(record) + "\n", { mode: 0o600 });
    } catch {
      try {
        rmSync(this.#path, { force: true });
      } catch {
        // Never turn an observation failure into a test failure.
      }
      this.#path = undefined;
    }
  }
}
