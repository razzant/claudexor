import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  streamExpectationViolations,
  validateTypedStream,
  type FixtureStreamExpectations,
} from "@claudexor/core";
import { parseOpenCodeEvent } from "./parse.js";
import { parse as parseYaml } from "yaml";

const FIXTURES = fileURLToPath(new URL("../fixtures", import.meta.url));
/** W3.8: per-fixture STREAM SEMANTICS expectations, declared next to the
 * fixture's provenance and asserted through the one core owner. */
const manifest = parseYaml(readFileSync(join(FIXTURES, "manifest.yaml"), "utf8")) as {
  fixtures: Record<string, { expectations?: FixtureStreamExpectations }>;
};

describe("opencode adapter conformance fixtures", () => {
  // These two streams also own the flat and nested token-count regressions.
  const streams = readdirSync(FIXTURES).filter((f) => f.endsWith(".jsonl"));
  for (const name of new Set(["basic-run.jsonl", "session-resume.jsonl", ...streams])) {
    it(`parses ${name} into a conformant typed stream`, () => {
      const events = readFileSync(join(FIXTURES, name), "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => parseOpenCodeEvent(JSON.parse(line), "ses-fixture") ?? []);
      const stats = validateTypedStream(events);
      // Stream SEMANTICS, not just shape (W3.8): finality/delta/lifecycle/
      // rate-limit counts pinned by the manifest expectations.
      const expectations = manifest.fixtures[name]?.expectations;
      expect(expectations, `manifest expectations missing for ${name}`).toBeTruthy();
      expect(streamExpectationViolations(events, expectations!)).toEqual([]);
      expect(stats.started).toBeGreaterThan(0);
      expect(stats.toolCalls).toBeGreaterThan(0);
      expect(stats.toolResults).toBeGreaterThan(0);
      expect(stats.statuslessToolResults).toBe(0);
      expect(stats.errorToolResults).toBeGreaterThan(0);
      const usage = events.filter((event) => event.type === "usage").map((event) => event.usage);
      expect(stats.usageEvents).toBeGreaterThan(0);
      if (name === "basic-run.jsonl") {
        expect(usage).toMatchObject([
          { cost_usd: 0.03, input_tokens: 500, output_tokens: 80, cached_input_tokens: 100 },
        ]);
      }
      if (name === "session-resume.jsonl") {
        // A finish frame carrying both cost and nested usage must retain its token counts.
        expect(usage).toMatchObject([{ cost_usd: 0.004, input_tokens: 300, output_tokens: 60 }]);
        const started = events.find((event) => event.type === "started");
        expect(started?.payload?.["native_session_id"]).toBe("ses_8f00aa11bb22cc33");
      }
    });
  }
});
