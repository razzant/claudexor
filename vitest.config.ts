import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/src/**/*.test.ts",
      "benchmarks/runner/src/**/*.test.ts",
      "scripts/lib/**/*.test.mjs",
    ],
    environment: "node",
    passWithNoTests: true,
    clearMocks: true,
    // Many suites drive real git worktrees on disk; under full-suite
    // parallelism (one fork per core) individual tests can blow the 5s
    // default on contention spikes. The timeout is a hang detector, not a
    // perf gate — keep it generous.
    testTimeout: 30_000,
    // Hermeticity: no test may touch the operator's real ~/.claudexor.
    setupFiles: [fileURLToPath(new URL("./vitest.setup.ts", import.meta.url))],
    ...(process.env.CLAUDEXOR_VITEST_FORK_DIAGNOSTICS === "1" && {
      globalSetup: fileURLToPath(new URL("./vitest.fork-setup.ts", import.meta.url)),
      runner: fileURLToPath(new URL("./scripts/lib/vitest-fork-runner.mjs", import.meta.url)),
    }),
  },
});
