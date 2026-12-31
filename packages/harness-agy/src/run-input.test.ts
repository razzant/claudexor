import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import {
  agyProfileSettingsRevisionMatch,
  agySettingsPath,
  ensureAgyReadGrant,
  snapshotAgyProfileSettingsRevision,
} from "./read-grant.js";
import { prepareAgyRunInput } from "./run-input.js";
import {
  AGY_READONLY_NOTE,
  AGY_WORKSPACE_WRITE_ASK_NOTE,
  AGY_WORKSPACE_WRITE_TERMINAL_NOTE,
} from "./session-policy.js";
import { agyWorkspaceWriteCliFacts } from "./vendor-cli-version.js";

const between = vi.hoisted(() => ({
  /** Applied once, right after the run's one read of the profile settings. */
  change: null as ((home: string) => void) | null,
  /** Applied once, right after ensureAgyReadGrant returns. */
  afterGrant: null as ((home: string) => void) | null,
}));
vi.mock("./read-grant.js", async (original) => {
  const actual = await original<typeof import("./read-grant.js")>();
  return {
    ...actual,
    readAgyProfileSettings: (home: string) => {
      const snapshot = actual.readAgyProfileSettings(home);
      const change = between.change;
      between.change = null;
      change?.(home);
      return snapshot;
    },
    ensureAgyReadGrant: (
      home: string,
      profile?: Parameters<typeof actual.ensureAgyReadGrant>[1],
    ) => {
      const grant = actual.ensureAgyReadGrant(home, profile);
      const after = between.afterGrant;
      between.afterGrant = null;
      after?.(home);
      return grant;
    },
  };
});

const homes: string[] = [];
afterEach(() => {
  between.change = null;
  between.afterGrant = null;
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function prepare(
  access: HarnessRunSpec["access"],
  saved: string,
  version = "1.5.14",
  withContext?: (dir: string) => Partial<HarnessRunSpec>,
) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "agy-run-input-")));
  homes.push(home);
  const path = agySettingsPath(home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, saved);
  const dir = join(home, "context");
  if (withContext) mkdirSync(dir);
  const spec = HarnessRunSpec.parse({
    session_id: "agy-run-input",
    intent: "implement",
    cwd: home,
    prompt: "Fix it.",
    access,
    ...(withContext ? { input_file_dir: dir, ...withContext(dir) } : {}),
  });
  const events: HarnessEvent[] = [];
  const run = prepareAgyRunInput(spec, home, agyWorkspaceWriteCliFacts(version));
  let step = run.next();
  while (!step.done) {
    events.push(step.value);
    step = run.next();
  }
  return { home, path, events, prepared: step.value };
}

describe("agy run preparation from one settings snapshot", () => {
  it.each([
    "prompt",
    "instructions",
    "directory",
    "files",
    "inline",
    "sibling",
    ",",
    ".",
    ":",
    ";",
  ])(
    "only replaces allow for workspace_write with a context reference or file input (%s)",
    (kind) => {
      const saved = {
        permissions: { allow: ["command(test)", "read_file(*)"], deny: [], ask: [] },
      };
      between.afterGrant = (home) =>
        writeFileSync(
          agySettingsPath(home),
          JSON.stringify({
            permissions: { ...saved.permissions, deny: ["command(test)"], ask: ["mcp(*)"] },
          }),
        );
      const { home, prepared } = prepare(
        "workspace_write",
        JSON.stringify(saved),
        "1.6.4",
        (dir) => {
          if (kind.length === 1) return { prompt: `Read ${dir}${kind} then report.` };
          if (kind === "directory") return { prompt: `Read "${dir}" first.` };
          if (kind === "files") return { prompt: "x".repeat(140000) };
          if (kind === "sibling") return { prompt: `Read ${dir}-other/file.` };
          if (kind === "inline") return {};
          return { [kind]: `Read ${join(dir, "PLAN.md")}` };
        },
      );
      expect(prepared).not.toBeNull();
      const named = kind !== "sibling" && kind !== "inline" && process.platform !== "win32";
      expect(prepared?.settings?.permissions).toEqual(
        named
          ? { allow: [...saved.permissions.allow, `read_file(${join(home, "context")})`] }
          : undefined,
      );
    },
  );

  it.each(["readonly", "workspace_write", "full"] as const)(
    "refuses a %s run before anything is sent when the settings change before its grant is saved",
    (access) => {
      const newer = JSON.stringify({ theme: "dark", toolPermission: "request-review" });
      between.change = (home) => writeFileSync(agySettingsPath(home), newer);
      const { path, events, prepared } = prepare(access, JSON.stringify({ theme: "dark" }));
      expect(prepared).toBeNull();
      expect(events.map((event) => event.type)).toEqual(["error", "completed"]);
      expect(events[0]).toMatchObject({
        payload: { code: "agy_profile_settings_changed" },
        error:
          "agy did not start, so nothing was sent: settings.json changed after this run read it; the newer file was left as it is; this run's access decisions came from the earlier settings, so start it again",
      });
      // The newer settings stay exactly as saved: no grant is written over them.
      expect(readFileSync(path, "utf8")).toBe(newer);
      expect(readdirSync(dirname(path))).toEqual(["settings.json"]);
    },
  );

  it("takes the same grant saved meanwhile from the same settings as no change", () => {
    // Another run on this profile saves the grant between this run's read and its save.
    between.change = (home) => void ensureAgyReadGrant(home);
    const { path, events, prepared } = prepare(
      "workspace_write",
      JSON.stringify({ theme: "dark" }),
    );
    expect(prepared).toMatchObject({ terminalRequested: true });
    const codes = events.map((event) => event.payload?.["code"]);
    expect(codes).not.toContain("agy_profile_settings_changed");
    expect(codes).not.toContain("agy_read_grant_unavailable");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      theme: "dark",
      permissions: { allow: ["read_file(*)"] },
    });
  });

  it("pins initial policyRevision to the read snapshot or written grant, never an independent post-hoc re-read (#818)", () => {
    // 1. Positive: unchanged settings with grant already present match the read bytes.
    const initialPresent = JSON.stringify({ permissions: { allow: ["read_file(*)"] } });
    const unchanged = prepare("workspace_write", initialPresent);
    expect(unchanged.prepared?.policyRevision).toEqual({
      state: "file",
      sha256: sha256(initialPresent),
    });
    expect(
      agyProfileSettingsRevisionMatch(
        unchanged.prepared!.policyRevision,
        snapshotAgyProfileSettingsRevision(unchanged.home),
      ),
    ).toEqual({ ok: true });

    // 2. Negative: settings already had read_file(*), then mutated right after readAgyProfileSettings.
    // policyRevision must keep the read snapshot's bytes, not the mutated file on disk.
    const mutatedAfterRead = JSON.stringify({
      toolPermission: "strict",
      permissions: { allow: ["read_file(*)"] },
    });
    between.change = (home) => writeFileSync(agySettingsPath(home), mutatedAfterRead);
    const driftedAfterRead = prepare("workspace_write", initialPresent);
    expect(driftedAfterRead.prepared?.policyRevision).toEqual({
      state: "file",
      sha256: sha256(initialPresent),
    });
    expect(
      agyProfileSettingsRevisionMatch(
        driftedAfterRead.prepared!.policyRevision,
        snapshotAgyProfileSettingsRevision(driftedAfterRead.home),
      ),
    ).toMatchObject({ ok: false, reason: "policy_changed" });

    // 3. Negative: ensureAgyReadGrant wrote the grant, then settings mutated before prepare finished.
    // policyRevision must keep the exact written grant bytes, not the later mutated file.
    let writtenGrantBytes = "";
    between.afterGrant = (home) => {
      writtenGrantBytes = readFileSync(agySettingsPath(home), "utf8");
      writeFileSync(agySettingsPath(home), mutatedAfterRead);
    };
    const driftedAfterGrant = prepare("workspace_write", JSON.stringify({ theme: "dark" }));
    expect(writtenGrantBytes).toContain("read_file(*)");
    expect(driftedAfterGrant.prepared?.policyRevision).toEqual({
      state: "file",
      sha256: sha256(writtenGrantBytes),
    });
    expect(
      agyProfileSettingsRevisionMatch(
        driftedAfterGrant.prepared!.policyRevision,
        snapshotAgyProfileSettingsRevision(driftedAfterGrant.home),
      ),
    ).toMatchObject({ ok: false, reason: "policy_changed" });

    // 4. Negative: invalid rules leave policyRevision unverifiable (fails closed before continuation).
    const invalidRules = prepare(
      "workspace_write",
      JSON.stringify({ permissions: { ask: "mcp(*)" } }),
    );
    expect(invalidRules.prepared?.policyRevision).toEqual({
      state: "unverifiable",
      reason: "settings.json permissions.ask is not a list of rules",
    });
    expect(
      agyProfileSettingsRevisionMatch(
        invalidRules.prepared!.policyRevision,
        snapshotAgyProfileSettingsRevision(invalidRules.home),
      ),
    ).toMatchObject({ ok: false, reason: "policy_unverifiable" });
  });
});

describe("agy access notes in the child's instructions (#818)", () => {
  it.each([
    ["the terminal request", "workspace_write", {}, "1.5.14", AGY_WORKSPACE_WRITE_TERMINAL_NOTE],
    [
      "the first supported terminal request",
      "workspace_write",
      {},
      "1.5.8",
      AGY_WORKSPACE_WRITE_TERMINAL_NOTE,
    ],
    [
      "a saved request-review",
      "workspace_write",
      { toolPermission: "request-review" },
      "1.5.14",
      AGY_WORKSPACE_WRITE_ASK_NOTE,
    ],
    ["an agy older than 1.5.8", "workspace_write", {}, "1.5.7", AGY_WORKSPACE_WRITE_ASK_NOTE],
    ["a readonly run", "readonly", {}, "1.5.14", AGY_READONLY_NOTE],
    ["a full run", "full", {}, "1.5.14", null],
  ] as const)(
    "%s: the matching note, inline and disclosed",
    (_label, access, saved, version, note) => {
      const { events, prepared } = prepare(access, JSON.stringify(saved), version);
      expect(prepared).not.toBeNull();
      // workspace_write access notes are deferred until launch knows whether --settings was written.
      expect(
        events.some((event) => event.payload?.["code"] === "agy_workspace_write_access_note"),
      ).toBe(false);
      const readonly = events.filter((event) => event.payload?.code === "agy_readonly_access_note");
      expect(readonly).toMatchObject(
        access === "readonly" ? [{ type: "status", payload: { note: AGY_READONLY_NOTE } }] : [],
      );
      expect(prepared!.terminalRequested).toBe(note === AGY_WORKSPACE_WRITE_TERMINAL_NOTE);
      expect(events.some((e) => e.payload?.code === "agy_workspace_write_session_policy")).toBe(
        false,
      );
      const launch = prepared!.forLaunch(true);
      const notes = [
        AGY_WORKSPACE_WRITE_TERMINAL_NOTE,
        AGY_WORKSPACE_WRITE_ASK_NOTE,
        AGY_READONLY_NOTE,
      ];
      for (const each of notes) expect(launch.input.includes(each)).toBe(each === note);
      expect(launch.accessNote?.payload?.["note"] ?? null).toBe(
        access === "workspace_write" ? note : null,
      );
      if (access === "workspace_write" && !prepared!.terminalRequested)
        expect(launch.input).not.toContain("network");
      if (prepared!.terminalRequested) {
        expect(launch.input).toContain("unless the profile's own rules allow them");
        expect(launch.input).toContain("127.0.0.1");
        // Without written session settings, never claim the terminal sandbox.
        const fallback = prepared!.forLaunch(false);
        expect(fallback.input).toContain(AGY_WORKSPACE_WRITE_ASK_NOTE);
        expect(fallback.input).not.toContain(AGY_WORKSPACE_WRITE_TERMINAL_NOTE);
        expect(fallback.accessNote?.payload?.["note"]).toBe(AGY_WORKSPACE_WRITE_ASK_NOTE);
        expect(fallback.input).not.toContain("network");
      }
    },
  );

  it("reuses prepared input files when swapping the fallback note for unwritable optional settings", () => {
    const home = mkdtempSync(join(tmpdir(), "agy-run-input-large-"));
    homes.push(home);
    const inputDir = join(home, "context");
    const path = agySettingsPath(home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ permissions: { allow: ["read_file(*)"] } }));
    const spec = HarnessRunSpec.parse({
      session_id: "agy-run-input-large",
      intent: "implement",
      cwd: home,
      prompt: "L".repeat(140 * 1024),
      access: "workspace_write",
      input_file_dir: inputDir,
    });
    const events: HarnessEvent[] = [];
    const run = prepareAgyRunInput(spec, home, agyWorkspaceWriteCliFacts("1.5.14"));
    let step = run.next();
    while (!step.done) {
      events.push(step.value);
      step = run.next();
    }
    const prepared = step.value;
    expect(prepared).not.toBeNull();
    expect(prepared!.terminalRequested).toBe(true);
    const deliveryStatus = events.find((e) => e.payload?.["code"] === "agy_input_file_delivery");
    const entries = readdirSync(inputDir);
    expect(entries).toEqual([expect.stringMatching(/^agy-input-[0-9a-f]{64}$/)]);
    const publishedDir = join(inputDir, entries[0]!);
    const parts = readdirSync(publishedDir).sort();
    expect(parts).toEqual([
      "task-001.txt",
      "task-002.txt",
      "task-003.txt",
      "task-004.txt",
      "task-005.txt",
    ]);
    expect(parts.map((name) => readFileSync(join(publishedDir, name), "utf8")).join("")).toBe(
      spec.prompt,
    );
    expect(deliveryStatus).toMatchObject({
      type: "status",
      payload: {
        directory: publishedDir,
        sections: [{ role: "task", parts: 5, bytes: 140 * 1024, sha256: sha256(spec.prompt) }],
      },
    });
    // Remove the published directory after preparation: forLaunch(false) must NOT re-publish or touch disk.
    rmSync(publishedDir, { recursive: true, force: true });
    const fallback = prepared!.forLaunch(false);
    expect(fallback.input).toContain(publishedDir);
    expect(fallback.input).toContain(AGY_WORKSPACE_WRITE_ASK_NOTE);
    expect(fallback.input).not.toContain(AGY_WORKSPACE_WRITE_TERMINAL_NOTE);
    expect(fallback.accessNote?.payload?.["note"]).toBe(AGY_WORKSPACE_WRITE_ASK_NOTE);
    expect(readdirSync(inputDir)).toEqual([]);
  });
});
