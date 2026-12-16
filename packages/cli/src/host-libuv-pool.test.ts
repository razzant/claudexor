import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import os from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { composeSpawnEnv } from "@claudexor/core";
import { applyHostLibuvPool, hostLibuvPoolSize } from "./host-libuv-pool.js";

const repoRoot = join(import.meta.dirname, "../../..");
const APPLIED_POOL = Symbol.for("claudexor.libuvPoolSize");

/** The npm bin and the built entry (`dist/claudexord.js`, the bundle) each carry a copy. */
const twins = [
  {
    name: "npm bin",
    path: join(repoRoot, "packages/claudexor/bin/libuv-pool.js"),
    entry: join(repoRoot, "packages/claudexor/bin/claudexord.js"),
  },
  {
    name: "built entry",
    path: join(import.meta.dirname, "../dist/host-libuv-pool.js"),
    entry: join(import.meta.dirname, "../dist/claudexord.js"),
  },
];
function moduleUrl(path: string): string {
  if (!existsSync(path)) throw new Error(`build @claudexor/cli before this test: ${path}`);
  return pathToFileURL(path).href;
}

const execute = promisify(execFile);
async function probe<T>(code: string, env: NodeJS.ProcessEnv): Promise<T> {
  const { stdout } = await execute(process.execPath, ["--input-type=module", "-e", code], {
    env,
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  return JSON.parse(stdout) as T;
}

function runApply(poolModule: string, env: NodeJS.ProcessEnv) {
  const code = `
import { applyHostLibuvPool, hostLibuvPoolSize } from ${JSON.stringify(poolModule)};
import os from "node:os";
applyHostLibuvPool();
const host=hostLibuvPoolSize();
const limits=[1,12,1023].map(cores=>{
  os.availableParallelism=()=>cores;
  return hostLibuvPoolSize();
});
process.stdout.write(JSON.stringify({
  env: process.env.UV_THREADPOOL_SIZE ?? null,
  applied: globalThis[Symbol.for("claudexor.libuvPoolSize")] ?? null,
  host, limits,
}));
`;
  return probe(code, env);
}

describe("host libuv pool", () => {
  it.each(twins)(
    "sizes the pool only when the operator has not, and removes its own assignment ($name)",
    async (twin) => {
      const poolModule = moduleUrl(twin.path);
      const unset = { ...process.env };
      delete unset.UV_THREADPOOL_SIZE;
      const assigned = await runApply(poolModule, unset);
      const expected = Math.min(1024, Math.max(8, os.availableParallelism() + 4));
      expect(hostLibuvPoolSize()).toBe(expected);
      expect(assigned).toEqual({
        env: null,
        applied: expected,
        host: expected,
        limits: [8, 16, 1024],
      });
      const kept = await runApply(poolModule, { ...unset, UV_THREADPOOL_SIZE: "3" });
      expect(kept).toMatchObject({ env: "3", applied: null });
      const huge = await runApply(poolModule, { ...unset, UV_THREADPOOL_SIZE: "5000" });
      expect(huge).toMatchObject({ env: "5000", applied: null });
    },
  );

  it("keeps the daemon's pool size out of harness children, and passes an operator value on", () => {
    const global = globalThis as Record<symbol, unknown>;
    const savedEnv = process.env.UV_THREADPOOL_SIZE;
    const savedApplied = global[APPLIED_POOL];
    try {
      delete process.env.UV_THREADPOOL_SIZE;
      delete global[APPLIED_POOL];
      applyHostLibuvPool();
      expect(global[APPLIED_POOL]).toBe(hostLibuvPoolSize());
      expect(process.env.UV_THREADPOOL_SIZE).toBeUndefined();
      expect(composeSpawnEnv("mirror_native")).not.toHaveProperty("UV_THREADPOOL_SIZE");
      // A second entry in the same process (the npm bin, then the built entry) keeps it so.
      applyHostLibuvPool();
      expect(composeSpawnEnv("mirror_native")).not.toHaveProperty("UV_THREADPOOL_SIZE");

      delete global[APPLIED_POOL];
      process.env.UV_THREADPOOL_SIZE = "3";
      applyHostLibuvPool();
      expect(global[APPLIED_POOL]).toBeUndefined();
      expect(composeSpawnEnv("mirror_native").UV_THREADPOOL_SIZE).toBe("3");
    } finally {
      if (savedEnv === undefined) delete process.env.UV_THREADPOOL_SIZE;
      else process.env.UV_THREADPOOL_SIZE = savedEnv;
      if (savedApplied === undefined) delete global[APPLIED_POOL];
      else global[APPLIED_POOL] = savedApplied;
    }
  });

  it.each(twins)(
    "applies the pool before evaluating the first daemon dependency ($name)",
    async (twin) => {
      // Sample on evaluation, after static linking but before the dependency's own imports.
      // In particular, the built entry must not be able to mask a missing npm bootstrap.
      const code = String.raw`
import {registerHooks} from "node:module";
const entry=${JSON.stringify(moduleUrl(twin.entry))};
const marker="data:text/javascript,"+encodeURIComponent('throw Symbol.for("graph-entry")');
let first, graph, bootFs=false;
registerHooks({
  resolve(specifier,context,next) {
    const resolved=next(specifier,context);
    if(context.parentURL===entry) {
      first??=specifier;
      if(specifier.startsWith("@claudexor/")) graph??=resolved.url;
    }
    if(context.parentURL?.endsWith("/host-libuv-pool-boot.js") && resolved.url.startsWith("node:fs"))bootFs=true;
    return resolved;
  },
  load(url,context,next){
    const loaded=next(url,context);
    if(url!==graph)return loaded;
    const source=Buffer.from(loaded.source).toString().replace(/^#![^\n]*\n/,"");
    return {...loaded,source:"import "+JSON.stringify(marker)+";\n"+source};
  }
});
process.argv=[process.execPath,entry,"--probe"];
try {
  await import(entry);
  throw new Error("daemon graph was never reached");
} catch (error) {
  if(error!==Symbol.for("graph-entry"))throw error;
  process.stdout.write(JSON.stringify({
    size:globalThis[Symbol.for("claudexor.libuvPoolSize")]??null,
    env:process.env.UV_THREADPOOL_SIZE??null,
    bootFs,first,
  }));
}
`;
      const env = { ...process.env };
      delete env.UV_THREADPOOL_SIZE;
      expect(await probe(code, env)).toEqual({
        size: hostLibuvPoolSize(),
        env: null,
        bootFs: false,
        first: twin.name === "npm bin" ? "./libuv-pool.js" : "./host-libuv-pool-boot.js",
      });
    },
  );

  it.each(twins)(
    "enlarges the pool before filesystem work, so six blocked reads still leave dns.lookup a thread ($name)",
    async (twin) => {
      const poolModule = moduleUrl(twin.path);
      const unset = { ...process.env };
      delete unset.UV_THREADPOOL_SIZE;
      const code = `
import { applyHostLibuvPool, hostLibuvPoolSize } from ${JSON.stringify(poolModule)};
applyHostLibuvPool();
const env = process.env.UV_THREADPOOL_SIZE ?? null;
const fs = await import("node:fs/promises");
const dns = await import("node:dns/promises");
const { spawn } = await import("node:child_process");
const { mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const count = 6;
const dir = mkdtempSync(join(tmpdir(), "cx-host-pool-"));
const fifos = Array.from({ length: count }, (_, index) => join(dir, "f" + index));
const holders = [];
try {
  await new Promise((resolve, reject) => {
    const maker = spawn("/usr/bin/mkfifo", fifos);
    maker.once("error", reject);
    maker.once("exit", (status) => (status === 0 ? resolve() : reject(new Error("mkfifo " + status))));
  });
  let ready = 0;
  for (const fifo of fifos) {
    const holder = spawn("/usr/bin/python3", ["-c", "import os,sys\\nfd=os.open(sys.argv[1], os.O_WRONLY)\\nsys.stdout.buffer.write(b'ready\\\\n'); sys.stdout.buffer.flush()\\nsys.stdin.buffer.read(1)\\nos.write(fd, b'x')\\nos.close(fd)\\n", fifo], { stdio: ["pipe", "pipe", "pipe"] });
    holders.push(holder);
    holder.stdout.on("data", (chunk) => { if (String(chunk).includes("ready")) ready += 1; });
  }
  const reads = fifos.map(async (fifo) => {
    const handle = await fs.open(fifo, fs.constants.O_RDONLY);
    try { await handle.read(Buffer.alloc(1), 0, 1, null); } finally { await handle.close(); }
  });
  const started = Date.now();
  while (ready < count && Date.now() - started < 4_000) await new Promise((resolve) => setTimeout(resolve, 20));
  const dnsStarted = Date.now();
  let timeout;
  const dnsOutcome = await Promise.race([
    dns.lookup("localhost").then(() => "ok", () => "error"),
    new Promise((resolve) => {timeout=setTimeout(() => resolve("timeout"), 2_000);}),
  ]).finally(()=>clearTimeout(timeout));
  process.stdout.write(JSON.stringify({ host: hostLibuvPoolSize(), env, ready, dnsOutcome, dnsMs: Date.now() - dnsStarted }) + "\\n");
  for (const holder of holders) { try { holder.stdin.write("\\n"); } catch { /* already gone */ } }
  await Promise.allSettled(reads);
} finally {
  for (const holder of holders) { if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL"); }
  rmSync(dir, { recursive: true, force: true });
}
`;
      const result = await probe<{
        host: number;
        env: string | null;
        ready: number;
        dnsOutcome: string;
        dnsMs: number;
      }>(code, unset);
      process.stdout.write(`HOST_POOL_PROBE ${JSON.stringify({ twin: twin.name, ...result })}\n`);
      expect(result.host).toBe(hostLibuvPoolSize());
      expect(result.host).toBeGreaterThan(6);
      // The variable is already gone; the pool libuv created from it stays enlarged.
      expect(result.env).toBeNull();
      expect(result.ready).toBe(6);
      expect(result.dnsOutcome).toBe("ok");
      expect(result.dnsMs).toBeLessThan(2_000);
    },
  );
});
