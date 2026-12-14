// QA helper inserted by a one-use workflow; it is not part of the product.
// Runs the HTTP body capture with the repository's own test setup, resolving
// every workspace package to its build in packages/<name>/dist.
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

const root = process.cwd();
const cacheDir = process.env.QA_VITE_CACHE;
if (!cacheDir) throw new Error("QA_VITE_CACHE must name a cache directory outside the repository");

export default defineConfig({
  root,
  cacheDir,
  resolve: {
    alias: [
      {
        find: /^@claudexor\/schema\/generated\/(.*)$/,
        replacement: `${root}/packages/schema/generated/$1`,
      },
      { find: /^@claudexor\/([a-z0-9-]+)$/, replacement: `${root}/packages/$1/dist/index.js` },
    ],
  },
  test: {
    include: [".toolchain/qa-793/credential-profile-wire.test.ts"],
    environment: "node",
    setupFiles: [resolve(root, "vitest.setup.ts")],
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 30_000,
    passWithNoTests: false,
  },
});
