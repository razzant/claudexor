import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  streamExpectationViolations,
  validateTypedStream,
  type FixtureStreamExpectations,
} from "@claudexor/core";
import { parse as parseYaml } from "yaml";
import { createGrokParser } from "./parse.js";

const fixtures = new URL("../fixtures/", import.meta.url);
/** Per-fixture stream semantics, declared beside provenance in the manifest. */
const manifest = parseYaml(readFileSync(new URL("manifest.yaml", fixtures), "utf8")) as {
  fixtures: Record<string, { source: string; expectations?: FixtureStreamExpectations }>;
};

describe("Grok recorded stream conformance", () => {
  for (const [name, entry] of Object.entries(manifest.fixtures)) {
    it(name, () => {
      const parser = createGrokParser();
      const events = readFileSync(new URL(name, fixtures), "utf8")
        .trim()
        .split("\n")
        .flatMap((line) => parser.parseEvent(JSON.parse(line), "fixture") ?? []);
      expect(entry.expectations, `manifest expectations missing for ${name}`).toBeTruthy();
      expect(streamExpectationViolations(events, entry.expectations!)).toEqual([]);
      const stats = validateTypedStream(events);
      expect(stats.started).toBe(1);
      expect(stats.usageEvents).toBe(1);
      expect(stats.statuslessToolResults).toBe(0);
      if (entry.source === "recorded") {
        expect(stats.errors).toBe(0);
        expect(events.find((event) => event.final)?.text).toBe("OK");
      }
      const usage = events.find((event) => event.type === "usage")?.usage;
      if (name === "errors/quota.jsonl") {
        expect(stats.errors).toBe(1);
        expect(events.find((event) => event.rate_limit)?.rate_limit?.retry_delay_ms).toBe(60_000);
        expect(events.some((event) => event.final)).toBe(false);
        expect(usage).toMatchObject({ input_tokens: 10, output_tokens: 0, cached_input_tokens: 0 });
      }
      if (name === "write.jsonl") {
        // Recorded 1.0.67 has disjoint uncached and cache-read input.
        expect(usage).toMatchObject({ input_tokens: 6086, cached_input_tokens: 9856 });
        expect(usage?.input_token_usage).toEqual({
          total_tokens: 15942,
          cache_read_tokens: 9856,
          cache_write_tokens: 0,
        });
        expect(stats.toolCalls).toBeGreaterThan(0);
        expect(stats.toolResults).toBe(stats.toolCalls);
        expect(stats.fileChanges).toBe(1);
      }
    });
  }
});
