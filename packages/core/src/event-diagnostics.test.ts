import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import ts from "typescript-api";
import type { HarnessEvent } from "@claudexor/schema";
import { orderedAppender } from "@claudexor/util";
import { appendHarnessEvent, maskHarnessEventDiagnostics } from "./event-diagnostics.js";

// Synthetic token-shaped values, assembled at runtime.
const SECRET = ["sk-proj", "Diag", "q7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0Yc2Ae9U"].join("-");
const WORK = ["ghp", "W0rk7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0Yc2Ae"].join("_");
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })), 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

describe("harness event diagnostics seam (INV-146)", () => {
  it("masks an error event's text, error and whole native payload", () => {
    const ev: HarnessEvent = {
      type: "error",
      session_id: "s",
      ts: "t",
      error: `rejected ${SECRET}`,
      text: `rejected ${SECRET}`,
      payload: { type: "turn.failed", error: { message: `rejected ${SECRET}` }, code: "x" },
    };
    const before = structuredClone(ev);
    const masked = maskHarnessEventDiagnostics(ev);
    expect(JSON.stringify(masked)).not.toContain(SECRET);
    expect(masked).toMatchObject({
      text: "rejected [redacted]",
      error: "rejected [redacted]",
      payload: { type: "turn.failed", code: "x", error: { message: "rejected [redacted]" } },
    });
    expect(ev).toStrictEqual(before);
  });

  it("masks diagnostic payload keys on any event and keeps working content exact", () => {
    const ev: HarnessEvent = {
      type: "completed",
      session_id: "s",
      ts: "t",
      text: `answer ${WORK}`,
      tool: { name: "Bash", kind: "command", target: `export KEY=${WORK}` },
      payload: {
        vendor_failure: { message: `key ${SECRET}` },
        stderr_tail: `boom ${SECRET}`,
        launch_advisory: `adv ${SECRET}`,
        provider_error: { message: `p ${SECRET}` },
        error: { message: `e ${SECRET}` },
        stderr: `s ${SECRET}`,
        final_source: `work ${WORK}`,
      },
    };
    const masked = maskHarnessEventDiagnostics(ev);
    expect(JSON.stringify(masked)).not.toContain(SECRET);
    expect(masked.text).toBe(`answer ${WORK}`);
    expect(masked.tool?.target).toBe(`export KEY=${WORK}`);
    expect(masked.payload).toEqual({
      vendor_failure: { message: "key [redacted]" },
      stderr_tail: "boom [redacted]",
      launch_advisory: "adv [redacted]",
      provider_error: { message: "p [redacted]" },
      error: { message: "e [redacted]" },
      stderr: "s [redacted]",
      final_source: `work ${WORK}`,
    });
  });

  it("keeps a failed completion's partial output exact and masks the rest of its error payload", () => {
    const ev: HarnessEvent = {
      type: "error",
      session_id: "s",
      ts: "t",
      error: "raw-api provider completion failed",
      payload: {
        finish_reason: "error",
        provider_error: { code: 502, message: `upstream ${SECRET}` },
        partial_output: `const key = "${WORK}";`,
        partial_output_truncated: false,
      },
    };
    const masked = maskHarnessEventDiagnostics(ev);
    expect(masked.payload?.["partial_output"]).toBe(`const key = "${WORK}";`);
    expect(masked.payload?.["partial_output_truncated"]).toBe(false);
    expect(masked.payload?.["provider_error"]).toEqual({
      code: 502,
      message: "upstream [redacted]",
    });
    expect(JSON.stringify(masked)).not.toContain(SECRET);
  });

  it("masks credential-shaped keys of an error payload as well as nested values", () => {
    const ev: HarnessEvent = {
      type: "error",
      session_id: "s",
      ts: "t",
      error: "failed",
      payload: {
        [`x-${SECRET}`]: "extension",
        native: { [SECRET]: `nested ${SECRET}` },
        code: 7,
        partial_output: `const key = "${WORK}";`,
      },
    };
    const masked = maskHarnessEventDiagnostics(ev);
    expect(JSON.stringify(masked).includes(SECRET), "a key or value keeps the value").toBe(false);
    expect(masked.payload?.["x-[redacted]"]).toBe("extension");
    expect(masked.payload?.["native"]).toEqual({ "[redacted]": "nested [redacted]" });
    expect(masked.payload?.["code"]).toBe(7);
    expect(masked.payload?.["partial_output"]).toBe(`const key = "${WORK}";`);
  });

  it("appends the masked view as one JSON line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claudexor-event-diagnostics-"));
    dirs.push(dir);
    const path = join(dir, "events.jsonl");
    appendHarnessEvent(path, { type: "error", session_id: "s", ts: "t", error: SECRET });
    appendHarnessEvent(path, { type: "message", session_id: "s", ts: "t", text: WORK });
    // The lines are queued on the ordered appender; read them once they landed.
    await orderedAppender.settled(path);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines[0]).not.toContain(SECRET);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { type: "error", session_id: "s", ts: "t", error: "[redacted]" },
      { type: "message", session_id: "s", ts: "t", text: WORK },
    ]);
  });

  it("never returns an unmasked diagnostic it cannot serialize", () => {
    const cyclic: Record<string, unknown> = { message: `rejected ${SECRET}` };
    cyclic["self"] = cyclic;
    const masked = maskHarnessEventDiagnostics({
      type: "completed",
      session_id: "s",
      ts: "t",
      payload: { provider_error: cyclic },
    });
    expect(masked.payload?.["provider_error"]).toBe("[unserializable diagnostic]");
  });

  it("keeps an error payload a record when part of it cannot be serialized", () => {
    const cyclic: Record<string, unknown> = { message: `rejected ${SECRET}` };
    cyclic["self"] = cyclic;
    const masked = maskHarnessEventDiagnostics({
      type: "error",
      session_id: "s",
      ts: "t",
      error: "failed",
      payload: { [`k-${SECRET}`]: cyclic, code: 7, partial_output: WORK },
    });
    expect(masked.payload).toEqual({
      "k-[redacted]": "[unserializable diagnostic]",
      code: 7,
      partial_output: WORK,
    });
  });
});

/** Proof that no writer bypasses the seam: every production source that
 * persists harness events either emits `harness.event` through
 * `harnessEventPayload` (which masks with this seam) or appends through
 * `appendHarnessEvent`. */
describe("no harness-event journal writer bypasses the seam", () => {
  const packagesDir = fileURLToPath(new URL("../../", import.meta.url));
  const sources: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== "node_modules" && name !== "dist" && name !== "test-support") walk(path);
      } else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts"))
        sources.push(path);
    }
  };
  for (const pkg of readdirSync(packagesDir)) {
    const src = join(packagesDir, pkg, "src");
    if (pkg !== "canary" && existsSync(src) && statSync(src).isDirectory()) walk(src);
  }

  // Limit parsing to potential writers. Bind local references so line breaks and
  // an adapter's choice of variable name do not affect the journal check.
  const program = ts.createProgram(
    sources.filter((path) =>
      /harness\.event|appendLine|orderedAppender/.test(readFileSync(path, "utf8")),
    ),
    { noResolve: true, noLib: true, types: [] },
  );
  const checker = program.getTypeChecker();
  function calls(node: ts.Node): ts.CallExpression[] {
    const found: ts.CallExpression[] = [];
    const visit = (child: ts.Node) => {
      if (ts.isCallExpression(child)) found.push(child);
      ts.forEachChild(child, visit);
    };
    visit(node);
    return found;
  }
  const writers = program.getSourceFiles().flatMap((file) => calls(file));
  function location(call: ts.CallExpression) {
    const file = call.getSourceFile();
    return `${relative(packagesDir, file.fileName).split(sep).join("/")}:${file.getLineAndCharacterOfPosition(call.getStart()).line + 1}`;
  }

  it("emits harness.event only through harnessEventPayload (or an engine-authored status)", () => {
    const offenders: string[] = [];
    let projected = 0;
    for (const call of writers) {
      const callee = ts.isPropertyAccessExpression(call.expression)
        ? call.expression.name
        : call.expression;
      if (!["emit", "emitAside", "emitBestEffort"].includes(callee.getText())) continue;
      const index = call.arguments.findIndex(
        (arg) => ts.isStringLiteralLike(arg) && arg.text === "harness.event",
      );
      if (index < 0) continue;
      const argument = call.arguments[index + 1];
      if (
        argument &&
        ts.isCallExpression(argument) &&
        argument.expression.getText() === "harnessEventPayload"
      ) {
        projected++;
        continue;
      }
      // The Job notice is built solely from schema constants. No adapter data
      // can enter through this zero-argument status factory.
      if (
        argument &&
        ts.isCallExpression(argument) &&
        argument.expression.getText() === "processScopeDescendantsStopped" &&
        argument.arguments.length === 0 &&
        location(call).startsWith("orchestrator/src/runScope.ts:")
      )
        continue;
      // These three notices originate in the engine, outside the adapter stream.
      if (
        argument &&
        ts.isObjectLiteralExpression(argument) &&
        /^orchestrator\/src\/(laneStreamEvents|retainedOutput|continuation-custody)\.ts:/.test(
          location(call),
        ) &&
        argument.properties.some(
          (field) =>
            ts.isPropertyAssignment(field) &&
            field.name.getText() === "type" &&
            ts.isStringLiteral(field.initializer) &&
            field.initializer.text === "status",
        )
      )
        continue;
      offenders.push(location(call));
    }
    expect(projected).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  it("never appends a raw harness event to a journal", () => {
    const offenders: string[] = [];
    let checked = 0;
    for (const call of writers) {
      if (!/(^|\.)(appendLine|orderedAppender\.append)$/.test(call.expression.getText())) continue;
      const line = call.arguments[1];
      if (!line) continue;
      for (const json of calls(line)) {
        if (json.expression.getText() !== "JSON.stringify") continue;
        checked++;
        const value = json.arguments[0]!;
        const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration;
        const origin =
          declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : value;
        const producer = origin && ts.isCallExpression(origin) ? origin.expression.getText() : null;
        if (producer === "maskHarnessEventDiagnostics") continue;
        const path = location(call);
        if (path.startsWith("review/src/") && producer === "redactValue") continue;
        // The EventLog writes stamped RunEvent envelopes, whose adapter
        // payloads pass the independent projection check above.
        if (
          path.startsWith("event-log/src/") &&
          ((declaration &&
            ts.isParameter(declaration) &&
            declaration.type?.getText() === "RunEvent") ||
            producer === "this.stamp" ||
            producer === "terminalEventForCommit" ||
            producer === "RunEventSchema.parse")
        )
          continue;
        offenders.push(path);
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
