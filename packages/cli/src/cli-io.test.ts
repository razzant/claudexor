import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { printJson, printJsonLine } from "./cli-io.js";

const require = createRequire(import.meta.url);
const tsxLoader = pathToFileURL(require.resolve("tsx")).href;
const cliIo = new URL("./cli-io.ts", import.meta.url).href;
const tempRoots: string[] = [];

describe("cli-io NDJSON contract (W13/G2)", () => {
  function stdout(print: () => void): string {
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      print();
      return chunks.join("");
    } finally {
      spy.mockRestore();
    }
  }

  it("printJsonLine emits exactly one line of COMPACT JSON (valid NDJSON)", () => {
    const line = stdout(() =>
      printJsonLine({ frame: "run.started", runId: "run-1", nested: { a: 1, b: [2, 3] } }),
    );
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
    expect(JSON.parse(line)).toEqual({
      frame: "run.started",
      runId: "run-1",
      nested: { a: 1, b: [2, 3] },
    });
  });

  it("printJson stays PRETTY (multi-line) — the exactly-one-object --json surface", () => {
    const output = stdout(() => printJson({ a: 1, b: 2 }));
    expect(output.trimEnd()).toContain("\n");
    expect(JSON.parse(output)).toEqual({ a: 1, b: 2 });
  });
});

const tailTimeoutMs = 20_000;

/** Node arguments that run `body` as a CLI tail; a forced exit is reported on stderr. */
function exitTail(body: string): string[] {
  const root = mkdtempSync(join(tmpdir(), "claudexor-cli-exit-"));
  tempRoots.push(root);
  const script = join(root, "tail.mts");
  writeFileSync(
    script,
    [
      `import { exitAfterOutputFlush, printJson } from ${JSON.stringify(cliIo)};`,
      "const exit = process.exit.bind(process);",
      'process.exit = (code) => { process.stderr.write("forced-exit\\n"); return exit(code); };',
      body,
    ].join("\n"),
  );
  return ["--import", tsxLoader, script];
}

function runExitTail(body: string) {
  return spawnSync(process.execPath, exitTail(body), { encoding: "utf8", timeout: tailTimeoutMs });
}

describe("exitAfterOutputFlush", () => {
  afterEach(() => {
    for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  }, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

  it("drains >64 KiB after fetch() without a forced exit (nodejs/node#64274, #56645)", () => {
    // The doctor shape: fetch() leaves V8 background work behind, then one large JSON
    // object. process.exit() can wait for that work forever, and Windows Node < 24.20
    // aborts with 0xC0000409 after the JSON is written; the natural exit disposes the
    // isolate first.
    const result = runExitTail(`
import { createServer } from "node:http";
const server = createServer((_, res) => { res.writeHead(302, { Location: "/" }); res.end(); });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let fetchError = null;
try { await fetch(\`http://127.0.0.1:\${server.address().port}/\`); } catch (error) { fetchError = error.name; }
server.closeAllConnections();
server.close();
printJson({ fetchError, tail: "x".repeat(96 * 1024) });
exitAfterOutputFlush(0);
`);
    expect({ status: result.status, signal: result.signal, stderr: result.stderr }).toEqual({
      status: 0,
      signal: null,
      stderr: "",
    });
    expect(JSON.parse(result.stdout)).toEqual({
      fetchError: "TypeError",
      tail: "x".repeat(96 * 1024),
    });
  });

  it("delivers more than a pipe holds on both streams with the exact code", () => {
    const result = runExitTail(`
process.stderr.write("e".repeat(96 * 1024));
printJson({ ok: false, exitCode: 7, tail: "x".repeat(96 * 1024) });
exitAfterOutputFlush(7);
`);
    expect({ status: result.status, signal: result.signal }).toEqual({ status: 7, signal: null });
    expect(result.stderr).toBe("e".repeat(96 * 1024));
    expect(JSON.parse(result.stdout)).toEqual({
      ok: false,
      exitCode: 7,
      tail: "x".repeat(96 * 1024),
    });
  });

  it("lets pending work finish within the grace and keeps the command's code", () => {
    const result = runExitTail(`
setTimeout(() => process.stderr.write("late\\n"), 50);
printJson({ ok: false, exitCode: 5 });
exitAfterOutputFlush(5);
`);
    expect({ status: result.status, signal: result.signal, stderr: result.stderr }).toEqual({
      status: 5,
      signal: null,
      stderr: "late\n",
    });
    expect(JSON.parse(result.stdout)).toEqual({ ok: false, exitCode: 5 });
  });

  it("keeps the command's code without a stack trace when the reader closed first", async () => {
    // The `claudexor … | head` shape. The child writes only after stdin ends, and by
    // then nobody can read its stdout.
    const child = spawn(
      process.execPath,
      exitTail(`
await new Promise((resolve) => process.stdin.once("end", resolve).resume());
printJson({ ok: false, exitCode: 3 });
exitAfterOutputFlush(3);
`),
      { timeout: tailTimeoutMs },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const closed = once(child, "close");
    child.stdout.destroy();
    child.stdin.end();
    const [code, signal] = await closed;
    expect({ code, signal, stderr }).toEqual({ code: 3, signal: null, stderr: "" });
  });

  it.each([
    { code: 0, status: 1 },
    { code: 7, status: 7 },
  ])("names output it could not write and exits $status for code $code", ({ code, status }) => {
    // The `claudexor … > file` shape on a full disk: the write fails, and not because
    // the reader has gone.
    const result = runExitTail(`
const full = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
process.stdout._write = (_chunk, _encoding, done) => done(full);
printJson({ exitCode: ${code} });
exitAfterOutputFlush(${code});
`);
    expect({ status: result.status, signal: result.signal, stderr: result.stderr }).toEqual({
      status,
      signal: null,
      stderr: "claudexor: output is incomplete: ENOSPC: no space left on device, write\n",
    });
  });

  it("still terminates with the command's code when a stray handle keeps the loop alive", () => {
    const result = runExitTail(`
setInterval(() => {}, 60_000);
printJson({ ok: false, exitCode: 4 });
exitAfterOutputFlush(4);
`);
    expect({ status: result.status, signal: result.signal, stderr: result.stderr }).toEqual({
      status: 4,
      signal: null,
      stderr: "forced-exit\n",
    });
    expect(JSON.parse(result.stdout)).toEqual({ ok: false, exitCode: 4 });
  });
});
