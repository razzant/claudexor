/**
 * The recorded catalog pair behind `CODEX_HTTP_CLIENT_VERSION` (issue #339):
 * the same account's `/backend-api/codex/models` read at the previous declared
 * version and at the verified one. Bumping the constant is a contract change
 * for every model listed at BOTH versions (efforts gate `unsupported_parameter`,
 * service tiers feed processing, `isDefault` drives fresh-install defaults
 * downstream), so the pair pins that shared rows stayed byte-identical and only
 * the newly floored models were added. Re-record both files with the next bump.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CODEX_HTTP_CLIENT_VERSION } from "./http-client-version.js";
import { parseCodexModelCatalog } from "./model.js";

const PREVIOUS = "0.153.3";
const read = (
  version: string,
): { models: Array<{ slug: string; minimal_client_version: string }> } =>
  JSON.parse(
    readFileSync(new URL(`../fixtures/models-http-${version}.json`, import.meta.url), "utf8"),
  );

describe(`Codex HTTP catalog at client_version ${PREVIOUS} vs ${CODEX_HTTP_CLIENT_VERSION}`, () => {
  const previous = read(PREVIOUS);
  const current = read(CODEX_HTTP_CLIENT_VERSION);
  const before = parseCodexModelCatalog(structuredClone(previous));
  const after = parseCodexModelCatalog(structuredClone(current));

  it("keeps every shared row identical (efforts, tiers, windows, modalities, default)", () => {
    for (const [fixture, rows] of [
      [previous, before],
      [current, after],
    ] as const) {
      expect(rows.map((row) => row.id).sort()).toEqual(
        fixture.models.map((row) => row.slug).sort(),
      );
    }
    const byId = new Map(after.map((entry) => [entry.id, entry]));
    for (const entry of before) {
      expect(byId.get(entry.id), `${entry.id} disappeared at ${CODEX_HTTP_CLIENT_VERSION}`).toEqual(
        entry,
      );
    }
  });

  it("only adds the models the backend floors at a newer client version, and keeps the default", () => {
    const added = after.filter((entry) => !before.some((old) => old.id === entry.id));
    expect(added.map((entry) => entry.id).sort()).toEqual(["gpt-6-luna", "gpt-6-sol"]);
    for (const rows of [before, after]) {
      expect(rows.filter((entry) => entry.isDefault).map((entry) => entry.id)).toEqual([
        "gpt-6-astra",
      ]);
    }
    for (const entry of added) {
      expect(entry.contextWindow).toBe(272000);
      expect(entry.reasoningEfforts).toContain("xhigh");
      expect(current.models.find((row) => row.slug === entry.id)?.minimal_client_version).toBe(
        "0.155.0",
      );
    }
  });
});
