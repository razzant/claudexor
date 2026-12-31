import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HarnessRunSpec,
  type Attachment,
  type CredentialProfile,
  type HarnessEvent,
} from "@claudexor/schema";
import type { CliRunLoopOptions } from "@claudexor/core";
import { claudexorOwnedRoot } from "@claudexor/util";
import {
  AGY_ATTACHMENT_EXTENSIONS,
  offerAgyAttachments,
  watchAgyAttachments,
} from "./attachments.js";
import { createAgyAdapter } from "./index.js";
import { AGY_CAPABILITY_PROFILE } from "./program.js";
import { agySettingsPath } from "./read-grant.js";
import { prepareAgyRunInput } from "./run-input.js";
import { AGY_WORKSPACE_WRITE_ASK_NOTE } from "./session-policy.js";
import { agyWorkspaceWriteCliFacts } from "./vendor-cli-version.js";

const observed = vi.hoisted(() => ({
  version: "1.6.1" as string | null,
  changedVersion: null as string | null,
  observations: 0,
  beforeVerify: undefined as undefined | ((attachment: Attachment) => void),
  scenario: "read-ok",
  launches: [] as CliRunLoopOptions[],
  // A stand-in for agy: echoes its stdin and args, and opens each offered copy
  // named in the engine note's record, as the scenario says.
  fakeAgy: `
    const fs = require('node:fs'); const crypto = require('node:crypto');
    const input = fs.readFileSync(0, 'utf8');
    const args = JSON.parse(process.argv[1]); const scenario = process.argv[2];
    const record = input.split('\\n').find((line) => line.startsWith('{"attachments":'));
    const offered = record ? JSON.parse(record).attachments : [];
    if (scenario === 'silent-exit') process.exit(3);
    const at = args.indexOf('--conversation');
    const cid = scenario === 'mismatch-after-read' ? 'conv-other' : at < 0 ? 'conv-1' : args[at + 1];
    const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    out({ event: 'init', conversation_id: cid, init: { model: 'gemini-fixture', cwd: process.cwd() } });
    let step = 1;
    // The 1.5.25+ frame shapes: read_file names its Path; a refused call ends ERROR.
    const tool = (path, done, name = 'read_file', state = 'DONE') => {
      const info = { name, parameters: name === 'read_file' ? { Path: path } : { CommandLine: path } };
      const frame = (state, extra) => out({ event: 'step_update', step_update: { conversation_id: cid,
        step_index: step, state, step_type: 'tool', tool_name: name, tool_info: { ...info, ...extra } } });
      frame('ACTIVE', {});
      if (done) frame(state, done);
      step += 1;
    };
    const deny = () => {
      tool('touch x', { error: 'permission denied' }, 'run_command', 'ERROR');
      result('SUCCESS', { response: 'partial', denied_actions: [{ action: 'command', display_name: 'Bash' }] });
    };
    const files = (scenario === 'read-none' ? [] : offered).map((item) => {
      const bytes = fs.readFileSync(item.path);
      return { path: item.path, mode: (fs.statSync(item.path).mode & 0o777).toString(8),
        sha256: 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex') };
    });
    const result = (status, extra) => out({ event: 'result', result: { conversation_id: cid, status,
      ...extra, usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 } } });
    const answer = JSON.stringify({ input, args, files });
    const other = require('node:path').join(process.cwd(), 'other.txt');
    if (scenario === 'exit-after-init') {
      process.exitCode = 3;
    } else if (scenario === 'read-ok') {
      for (const item of offered) tool(item.path, { output: item.bytes + ' bytes' });
      result('SUCCESS', { response: answer });
    } else if (scenario === 'read-none') {
      result('SUCCESS', { response: 'Answer without reading' });
    } else if (scenario === 'read-error') {
      tool(offered[0].path, { error: 'the file could not be read' });
      result('SUCCESS', { response: answer });
    } else if (scenario === 'read-then-fail') {
      tool(offered[0] ? offered[0].path : other, { output: 'ok' });
      result('ERROR', { error: 'the model request failed' });
      process.exitCode = 3;
    } else if (scenario === 'quota-first') {
      result('ERROR', { error: 'Individual quota reached. Resets in 1h2m3s.' });
      process.exitCode = 3;
    } else if (scenario === 'deny-first-then-answer') {
      // The continuation's stdin names no copy: like the model, recall turn 0's paths.
      if (at < 0) {
        fs.writeFileSync('offered.json', JSON.stringify(offered));
        deny();
      } else {
        for (const item of JSON.parse(fs.readFileSync('offered.json', 'utf8')))
          tool(item.path, { output: item.bytes + ' bytes' });
        result('SUCCESS', { response: answer });
      }
    } else if (scenario === 'read-then-deny') {
      if (at < 0) {
        for (const item of offered) tool(item.path, { output: item.bytes + ' bytes' });
        deny();
      } else result('SUCCESS', { response: answer });
    } else if (scenario === 'mismatch-after-read') {
      for (const item of offered) tool(item.path, { output: item.bytes + ' bytes' });
      result('SUCCESS', { response: answer });
    } else if (scenario === 'hang-after-call') {
      tool(offered[0].path, null);
      setInterval(() => {}, 1000);
    }
  `,
}));
vi.mock("@claudexor/core", async (original) => {
  const actual = await original<typeof import("@claudexor/core")>();
  return {
    ...actual,
    resolveSelectedProgramAsync: async () => ({ versionOutput: observed.version }),
    observeHarnessProgram: async () => {
      const version =
        ++observed.observations > 1
          ? (observed.changedVersion ?? observed.version)
          : observed.version;
      return { selection: { version }, program: null, key: `fixture:${version}` };
    },
    readVerifiedAttachmentBytes: (attachment: Attachment) => {
      observed.beforeVerify?.(attachment);
      return actual.readVerifiedAttachmentBytes(attachment);
    },
    runCliHarness: (options: CliRunLoopOptions) => {
      observed.launches.push(options);
      return actual.runCliHarness({
        ...options,
        bin: process.execPath,
        args: ["-e", observed.fakeAgy, JSON.stringify(options.args), observed.scenario],
      });
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  observed.version = "1.6.1";
  observed.changedVersion = null;
  observed.observations = 0;
  observed.beforeVerify = undefined;
  observed.scenario = "read-ok";
  observed.launches.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

function fixtureRoot(): string {
  const parent = join(claudexorOwnedRoot(), "profiles");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "agy-attach-"));
  roots.push(root);
  for (const dir of ["work", "context", "blobs"]) mkdirSync(join(root, dir));
  return root;
}

/** A daemon-style immutable blob: named by its digest, without an extension. */
function blob(root: string, name: string, mime: string, bytes: Buffer): Attachment {
  const hex = createHash("sha256").update(bytes).digest("hex");
  const path = join(root, "blobs", hex);
  writeFileSync(path, bytes);
  const kind = mime.startsWith("image/") ? "image" : "file";
  const id = `res-${hex.slice(0, 12)}`;
  return {
    resource_id: id,
    kind,
    mime,
    name,
    sha256: `sha256:${hex}`,
    size_bytes: bytes.length,
    path,
  };
}

const png = (tag: string) =>
  Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(tag)]);
const pdf = (tag: string) => Buffer.from(`%PDF-1.7\n${tag}\n%%EOF\n`);

function runSpec(root: string, fields: Record<string, unknown> = {}): HarnessRunSpec {
  const profile: CredentialProfile = {
    profile_id: "fixture",
    harness_id: "agy",
    display_name: "Fixture",
    credential_kind: "config_dir_login",
    isolation_locator: root,
    secret_ref: null,
    enabled: true,
    created_at: null,
  };
  return HarnessRunSpec.parse({
    session_id: "agy-attach",
    intent: "explain",
    cwd: join(root, "work"),
    prompt: "What do the attachments show?",
    access: "readonly",
    model_hint: "gemini-fixture",
    credential_profile: profile,
    input_file_dir: join(root, "context"),
    ...fields,
  });
}

async function collect(
  input: HarnessRunSpec,
  onEvent?: (event: HarnessEvent) => void,
): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  for await (const event of createAgyAdapter({ prepareProfileKeychain: () => undefined }).run(
    input,
  )) {
    events.push(event);
    onEvent?.(event);
  }
  return events;
}

const answerOf = (events: HarnessEvent[]) =>
  JSON.parse(events.find((event) => event.type === "message" && event.final)!.text!) as {
    input: string;
    args: string[];
    files: Array<{ path: string; mode: string; sha256: string }>;
  };
const withCode = (events: HarnessEvent[], code: string) =>
  events.filter((event) => event.payload?.["code"] === code);
const refusals = (events: HarnessEvent[]) =>
  events.flatMap((event) => (event.request_refusal ? [event.request_refusal] : []));
/** Args with the per-process session file path masked. */
const argsShape = (args: string[]) =>
  args.map((arg, index) => (args[index - 1] === "--settings" ? "<settings file>" : arg));

describe("agy attachment declaration", () => {
  it.each([
    ["agy 1.5.8", false],
    ["agy 1.6.1-beta.1", false],
    ["unknown", false],
    ["agy 1.6.1", true],
  ] as const)("publishes the installed agy capability for %s", async (version, supportsFiles) => {
    observed.version = version;
    expect((await createAgyAdapter().discover()).capability_profile.attachment_inputs).toEqual(
      supportsFiles ? AGY_CAPABILITY_PROFILE.attachment_inputs : [],
    );
  });
  it("declares only the types read through read_file on agy 1.6.1, as file paths", () => {
    const inputs = AGY_CAPABILITY_PROFILE.attachment_inputs;
    expect(inputs.map((input) => [input.kind, input.mime_types, input.transport])).toEqual([
      ["image", ["image/png"], "file_path"],
      ["file", ["application/pdf", "video/mp4"], "file_path"],
    ]);
    for (const input of inputs)
      for (const mime of input.mime_types) expect(AGY_ATTACHMENT_EXTENSIONS[mime]).toBeTruthy();
    expect(inputs.flatMap((input) => input.mime_types).some((m) => m.startsWith("audio/"))).toBe(
      false,
    );
  });
});

describe("offerAgyAttachments", () => {
  const offer = (root: string, attachments: Attachment[], overrides = {}) =>
    offerAgyAttachments({
      attachments,
      dir: join(root, "context"),
      installed: "1.6.1",
      unreadable: null,
      sessionId: "s",
      ...overrides,
    });

  it("saves exact private copies named by type and keeps names inert in one JSON line", () => {
    const root = fixtureRoot();
    const name = 'shot <b>&"x"\n\u2028.png';
    const attachments = [
      blob(root, name, "image/png", png("a")),
      blob(root, "d.pdf", "application/pdf", pdf("b")),
    ];
    const first = offer(root, attachments);
    if (first.kind !== "offered") throw new Error(first.kind);
    expect(first.offered.map((item) => basename(item.path))).toEqual(["1.png", "2.pdf"]);
    const [line] = first.note.split("\n").filter((text) => text.startsWith('{"attachments":'));
    expect(line).not.toMatch(/[<>&\u2028]/u);
    expect(JSON.parse(line!).attachments.map((item: { name: string }) => item.name)).toEqual([
      name,
      "d.pdf",
    ]);
    expect(first.note.split("\n")).toHaveLength(2);
    expect(first.status.payload).toMatchObject({
      code: "agy_attachment_file_offer",
      transport: "file_path",
    });
    // The same attachments reuse the published copies after checking them.
    const again = offer(root, attachments);
    expect(again.kind === "offered" && again.offered.map((item) => item.path)).toEqual(
      first.offered.map((item) => item.path),
    );
    expect(readdirSync(join(root, "context"))).toHaveLength(1);
  });

  it.each([
    ["an older agy", { installed: "1.6.0" }, "version", "agy_attachment_version_unsupported"],
    ["an unknown version", { installed: null }, "version", "agy_attachment_version_unknown"],
    ["no run directory", { dir: null }, "transport", "agy_attachment_no_directory"],
    [
      "reads the profile holds",
      { unreadable: "the profile's deny rule read_file(*) refuses every read" },
      "transport",
      "agy_attachment_reads_held",
    ],
  ])("refuses %s before anything is sent", (_case, overrides, reason, code) => {
    const root = fixtureRoot();
    const result = offer(root, [blob(root, "a.png", "image/png", png("a"))], overrides);
    expect(result.kind).toBe("refused");
    const error = result.kind === "refused" ? result.error : null;
    expect(error?.error).toMatch(/^agy did not start, so nothing was sent: /);
    expect(error?.request_refusal).toEqual({
      kind: "native_attachment_unavailable",
      source: "agy_print",
      reason,
    });
    expect(error?.payload?.["code"]).toBe(code);
    expect(readdirSync(join(root, "context"))).toEqual([]);
  });

  it("refuses an undeclared type, an oversized copy and too many files as invalid input", () => {
    const root = fixtureRoot();
    const wav = blob(root, "a.wav", "audio/wav", Buffer.from("RIFF0000WAVEfmt "));
    const big = { ...blob(root, "b.png", "image/png", png("b")), size_bytes: 21 * 1024 * 1024 };
    const many = ["1", "2", "3", "4", "5"].map((tag) =>
      blob(root, `${tag}.png`, "image/png", png(tag)),
    );
    for (const attachments of [[wav], [big], many]) {
      const result = offer(root, attachments);
      expect(result.kind === "refused" && result.error.request_refusal).toEqual({
        kind: "native_attachment_unavailable",
        source: "agy_print",
        reason: "invalid_input",
      });
    }
  });

  it("refuses bytes that no longer match the resource digest, or cannot be read", () => {
    const root = fixtureRoot();
    const changed = blob(root, "a.png", "image/png", png("a"));
    writeFileSync(changed.path, png("tampered"));
    const missing = { ...blob(root, "b.png", "image/png", png("b")), path: join(root, "gone") };
    for (const [attachment, code] of [
      [changed, "agy_attachment_digest_mismatch"],
      [missing, "agy_attachment_unreadable"],
    ] as const) {
      const result = offer(root, [attachment]);
      const error = result.kind === "refused" ? result.error : null;
      expect(error?.request_refusal).toMatchObject({ reason: "integrity" });
      expect(error?.payload?.["code"]).toBe(code);
    }
  });

  it("checks and writes each file before reading the next, then publishes the set atomically", () => {
    const root = fixtureRoot();
    const place = join(root, "context");
    const one = blob(root, "one.png", "image/png", png("one"));
    const two = blob(root, "two.png", "image/png", png("two"));
    const calls: string[] = [];
    observed.beforeVerify = (attachment) => {
      const dirs = readdirSync(place);
      expect(dirs).toHaveLength(1);
      expect(dirs[0]).toMatch(/\.tmp$/);
      expect(readdirSync(join(place, dirs[0]!))).toEqual(attachment === one ? [] : ["1.png"]);
      calls.push(attachment.resource_id);
    };
    const first = offer(root, [one, two]);
    expect(first.kind).toBe("offered");
    expect(calls).toEqual([one.resource_id, two.resource_id]);
    observed.beforeVerify = undefined;
    const [published] = readdirSync(place);
    expect(published).not.toMatch(/\.tmp$/);
    // A valid cached copy must not erase contradictory bytes at the source.
    writeFileSync(two.path, png("now"));
    expect(offer(root, [one, two])).toMatchObject({
      kind: "refused",
      error: {
        request_refusal: { reason: "integrity" },
        payload: { resource_id: two.resource_id },
      },
    });
    expect(readFileSync(join(place, published!, "2.png"))).toEqual(png("two"));
  });

  it("offers nothing to a run without attachments", () => {
    expect(offer(fixtureRoot(), [])).toEqual({ kind: "none" });
  });
});

describe("agy run with attachments", () => {
  it("names exact copies in the engine note and keeps every flag of the same run without them", async () => {
    const root = fixtureRoot();
    const attachments = [
      blob(root, "a.png", "image/png", png("a")),
      blob(root, "b.pdf", "application/pdf", pdf("b")),
    ];
    const events = await collect(runSpec(root, { attachments }));
    const answer = answerOf(events);
    expect(answer.input.startsWith("[SYSTEM INSTRUCTIONS]\n")).toBe(true);
    expect(answer.input).toContain("ENGINE NOTE (attachments)");
    expect(answer.files.map(({ sha256 }) => sha256)).toEqual(
      attachments.map((attachment) => attachment.sha256),
    );
    if (process.platform !== "win32")
      expect(answer.files.map(({ mode }) => mode)).toEqual(["600", "600"]);
    for (const { path } of answer.files) {
      const child = relative(join(root, "context"), path);
      expect(isAbsolute(child)).toBe(false);
      expect(child.startsWith("..")).toBe(false);
    }
    expect(withCode(events, "agy_attachment_file_offer")).toHaveLength(1);
    const [seen] = withCode(events, "agy_attachment_read_observation");
    expect(seen?.payload?.["exposure_possible"]).toBe(true);
    expect(seen?.payload?.["attachments"]).toEqual(
      answer.files.map(({ path }, index) => ({
        resource_id: attachments[index]!.resource_id,
        path,
        calls: 1,
        with_output: 1,
        without_output: 0,
        errors: 0,
      })),
    );
    expect(refusals(events)).toEqual([]);
    expect(events.at(-1)?.type).toBe("completed");

    observed.launches.length = 0;
    const plain = answerOf(await collect(runSpec(root)));
    expect(argsShape(plain.args)).toEqual(argsShape(answer.args));
    expect(plain.input).not.toContain("ENGINE NOTE (attachments)");
  });

  it("records a failed read on the copy without failing an answered run", async () => {
    const root = fixtureRoot();
    observed.scenario = "read-error";
    const events = await collect(
      runSpec(root, { attachments: [blob(root, "a.png", "image/png", png("a"))] }),
    );
    const [seen] = withCode(events, "agy_attachment_read_observation");
    expect(seen?.payload?.["attachments"]).toMatchObject([{ calls: 1, with_output: 0, errors: 1 }]);
    expect(seen?.payload?.["unconfirmed_read_count"]).toBe(1);
    expect(seen?.text).toMatch(/Warning:.*without observed read output/);
    expect(seen?.text).toContain("read_file on attachment 1:");
    expect(seen?.text).not.toContain(root);
    expect(refusals(events)).toEqual([]);
  });

  it("warns on a successful answer without a read, without inventing a refusal", async () => {
    const root = fixtureRoot();
    observed.scenario = "read-none";
    const events = await collect(
      runSpec(root, { attachments: [blob(root, "a.png", "image/png", png("a"))] }),
    );
    const [seen] = withCode(events, "agy_attachment_read_observation");
    expect(seen?.text).toMatch(/Warning:.*answer may omit/);
    expect(seen?.payload).toMatchObject({
      exposure_possible: false,
      unconfirmed_read_count: 1,
      attachments: [{ calls: 0 }],
    });
    expect(events.find((event) => event.final)?.text).toBe("Answer without reading");
    expect(refusals(events)).toEqual([]);
  });

  it("sends a short offer and keeps an oversized exact name in run-owned metadata", async () => {
    const root = fixtureRoot();
    const name = "&".repeat(30_000) + "🎬\n<&>.png";
    const attachment = blob(root, name, "image/png", png("sample"));
    for (const displayName of [name, `${name} revised`]) {
      const events = await collect(
        runSpec(root, { attachments: [{ ...attachment, name: displayName }] }),
      );
      const answer = answerOf(events);
      expect(Buffer.byteLength(answer.input)).toBeLessThan(4096);
      const record = JSON.parse(
        answer.input.split("\n").find((line) => line.startsWith('{"attachments":'))!,
      );
      expect(record.attachments[0]).toMatchObject({ name: null, sha256: attachment.sha256 });
      expect(JSON.parse(readFileSync(record.full_display_names_path, "utf8"))).toEqual([
        { file: "1.png", name: displayName },
      ]);
      expect(answer.files[0]?.sha256).toBe(attachment.sha256);
    }
    expect(
      readdirSync(join(root, "context")).filter((name) => name.startsWith("agy-attachments-")),
    ).toHaveLength(2);
  });

  it("carries a typed attachment refusal when the selected CLI changes before spawn", async () => {
    const root = fixtureRoot();
    observed.changedVersion = "1.6.0";
    const events = await collect(
      runSpec(root, { attachments: [blob(root, "a.png", "image/png", png("a"))] }),
    );
    expect(observed.launches).toEqual([]);
    expect(refusals(events)).toEqual([
      { kind: "native_attachment_unavailable", reason: "version", source: "agy_print" },
    ]);
    expect(events.at(-2)?.payload).toMatchObject({
      code: "agy_attachment_program_changed",
      installed_version: "1.6.1",
      launch_version: "1.6.0",
    });
  });

  it.each([
    ["1.6.0", "agy_attachment_version_unsupported"],
    [null, "agy_attachment_version_unknown"],
  ])("never launches agy %s with attachments", async (version, code) => {
    const root = fixtureRoot();
    observed.version = version;
    const events = await collect(
      runSpec(root, { attachments: [blob(root, "a.png", "image/png", png("a"))] }),
    );
    expect(observed.launches).toEqual([]);
    // The readonly policy is disclosed first, then the refusal ends the run.
    expect(events.slice(-2).map((event) => event.type)).toEqual(["error", "completed"]);
    expect(events.at(-2)?.payload?.["code"]).toBe(code);
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
  });

  it("fails delivery_unknown after agy used a tool and no usable answer came back", async () => {
    const root = fixtureRoot();
    observed.scenario = "read-then-fail";
    const events = await collect(
      runSpec(root, { attachments: [blob(root, "a.png", "image/png", png("a"))] }),
    );
    const vendor = events.find(
      (event) => event.type === "error" && event.payload?.["vendor_failure"],
    );
    const unknown = events.find((event) => event.request_refusal?.kind === "delivery_unknown");
    expect(vendor).toBeDefined();
    expect(unknown).toMatchObject({
      type: "error",
      request_refusal: { kind: "delivery_unknown", source: "agy_print", reason: "provider_error" },
    });
    expect(unknown?.rate_limit).toBeUndefined();
    expect(unknown?.transient).toBeUndefined();
    expect(events.indexOf(unknown!)).toBeGreaterThan(events.indexOf(vendor!));
    expect(events.at(-1)?.type).toBe("completed");
  });

  it("keeps the ordinary failure, quota limit included, when agy failed before any tool call", async () => {
    const root = fixtureRoot();
    observed.scenario = "quota-first";
    const events = await collect(
      runSpec(root, { attachments: [blob(root, "a.png", "image/png", png("a"))] }),
    );
    expect(events.some((event) => event.type === "error" && event.rate_limit)).toBe(true);
    expect(refusals(events)).toEqual([]);
    const [seen] = withCode(events, "agy_attachment_read_observation");
    expect(seen?.payload).toMatchObject({ exposure_possible: false });
    expect(seen?.payload?.["attachments"]).toMatchObject([{ calls: 0, with_output: 0 }]);
    expect(observed.launches).toHaveLength(1);
  });

  it("keeps a Stop after a tool call stopped, with unknown delivery before its completed", async () => {
    const root = fixtureRoot();
    observed.scenario = "hang-after-call";
    const controller = new AbortController();
    const input = runSpec(root, { attachments: [blob(root, "a.png", "image/png", png("a"))] });
    const events = await collect(
      { ...input, extra: { abortSignal: controller.signal } },
      (event) => {
        if (event.type === "tool_call") controller.abort();
      },
    );
    const unknown = events.find((event) => event.request_refusal?.kind === "delivery_unknown");
    expect(unknown?.request_refusal).toMatchObject({ reason: "aborted", source: "agy_print" });
    expect(events.at(-1)).toMatchObject({ type: "completed", aborted: true });
  });

  it.each(["silent-exit", "exit-after-init"])(
    "keeps a launched attachment turn uncertain without a vendor terminal (%s)",
    async (scenario) => {
      const root = fixtureRoot();
      observed.scenario = scenario;
      const events = await collect(
        runSpec(root, { attachments: [blob(root, "a.png", "image/png", png("a"))] }),
      );
      expect(observed.launches).toHaveLength(1);
      expect(refusals(events)).toEqual([
        { kind: "delivery_unknown", source: "agy_print", reason: "unreadable_response" },
      ]);
      expect(withCode(events, "agy_attachment_read_observation")[0]?.payload).toMatchObject({
        exposure_possible: true,
        attachments: [{ calls: 0, with_output: 0 }],
      });
      expect(events.at(-1)?.type).toBe("completed");
    },
  );

  it("never types a refusal on a text run or a continuation that carries no attachment", async () => {
    const root = fixtureRoot();
    observed.scenario = "read-then-fail";
    const text = await collect(runSpec(root));
    expect(refusals(text)).toEqual([]);
    expect(withCode(text, "agy_attachment_read_observation")).toEqual([]);
    observed.scenario = "read-ok";
    const resumed = await collect(runSpec(root, { resume_session_id: "conv-1" }));
    expect(answerOf(resumed).input).not.toContain("ENGINE NOTE (attachments)");
    expect(answerOf(resumed).args).toContain("--conversation");
    expect(withCode(resumed, "agy_attachment_file_offer")).toEqual([]);
  });

  it("recovers a refusal that ran nothing in the same conversation, without the copies again", async () => {
    const root = fixtureRoot();
    observed.scenario = "deny-first-then-answer";
    const events = await collect(
      runSpec(root, { attachments: [blob(root, "a.png", "image/png", png("a"))] }),
    );
    expect(observed.launches).toHaveLength(2);
    expect(observed.launches[0]!.input).toContain("ENGINE NOTE (attachments)");
    expect(observed.launches[1]!.input).toContain("ENGINE NOTE (Claudexor continuation 1 of 2)");
    expect(observed.launches[1]!.input).not.toContain("ENGINE NOTE (attachments)");
    expect(observed.launches[1]!.args.slice(-2)).toEqual(["--conversation", "conv-1"]);
    const [seen] = withCode(events, "agy_attachment_read_observation");
    expect(seen?.payload?.["attachments"]).toMatchObject([{ calls: 1, with_output: 1 }]);
    expect(refusals(events)).toEqual([]);
    expect(events.filter((event) => event.type === "message" && event.final)).toHaveLength(1);
  });

  it("keeps one launch when a copy may have been read before a refused other tool", async () => {
    const root = fixtureRoot();
    observed.scenario = "read-then-deny";
    const events = await collect(
      runSpec(root, { attachments: [blob(root, "a.png", "image/png", png("a"))] }),
    );
    expect(observed.launches).toHaveLength(1);
    const cut = events.find((event) => event.type === "error" && event.permission_denial);
    expect(cut?.payload).toMatchObject({ continuation_stopped: "single_native_dispatch" });
    expect(events.some((event) => event.type === "usage")).toBe(true);
    expect(refusals(events)).toEqual([
      { kind: "delivery_unknown", source: "agy_print", reason: "provider_error" },
    ]);
    expect(events.indexOf(cut!)).toBeLessThan(
      events.findIndex((event) => event.request_refusal?.kind === "delivery_unknown"),
    );
    expect(events.some((event) => event.type === "message" && event.final)).toBe(false);
  });

  it("keeps a possible exposure typed on the resumed conversation mismatch itself", async () => {
    const root = fixtureRoot();
    observed.scenario = "mismatch-after-read";
    const events = await collect(
      runSpec(root, {
        resume_session_id: "conv-requested",
        attachments: [blob(root, "a.png", "image/png", png("a"))],
      }),
    );
    const [mismatch] = withCode(events, "resume_identity_mismatch");
    expect(mismatch).toMatchObject({
      type: "error",
      error:
        "agy reported conversation conv-other, not requested conversation conv-requested; response rejected",
      payload: { native_session_id: "conv-other", requested_session_id: "conv-requested" },
    });
    // The filtered turn hides the vendor's tool frames; the raw ones still count.
    expect(events.some((event) => event.type === "tool_call")).toBe(false);
    expect(events.some((event) => event.final)).toBe(false);
    const observations = withCode(events, "agy_attachment_read_observation");
    expect(observations).toHaveLength(1);
    const [seen] = observations;
    expect(seen?.payload).toMatchObject({
      exposure_possible: true,
      attachments: [{ calls: 1, with_output: 1 }],
    });
    const unknown = {
      kind: "delivery_unknown",
      source: "agy_print",
      reason: "unreadable_response",
    };
    expect(mismatch?.request_refusal).toEqual(unknown);
    expect(refusals(events)).toEqual([unknown]);
    expect(events.indexOf(seen!)).toBeLessThan(events.indexOf(mismatch!));
  });

  it("counts a copy's exact long path while the displayed tool target stays bounded", async () => {
    const root = fixtureRoot();
    const deep = join(root, "context", "a".repeat(200), "b".repeat(200), "c".repeat(120));
    mkdirSync(deep, { recursive: true });
    const events = await collect(
      runSpec(root, {
        input_file_dir: deep,
        attachments: [blob(root, "a.png", "image/png", png("a"))],
      }),
    );
    const [path] = answerOf(events).files.map((file) => file.path);
    expect(path!.length).toBeGreaterThan(600);
    const call = events.find((event) => event.type === "tool_call");
    expect(call?.tool?.target).toBe(path!.slice(0, 500));
    const [seen] = withCode(events, "agy_attachment_read_observation");
    expect(seen?.payload?.["attachments"]).toMatchObject([{ path, calls: 1, with_output: 1 }]);
  });

  it("keeps the note inline when a long input is delivered as files", async () => {
    const root = fixtureRoot();
    const attachments = [blob(root, "a.png", "image/png", png("a"))];
    const events = await collect(runSpec(root, { attachments, prompt: "x".repeat(200 * 1024) }));
    expect(withCode(events, "agy_input_file_delivery")).toHaveLength(1);
    const answer = answerOf(events);
    expect(answer.input.length).toBeLessThan(16 * 1024);
    expect(answer.input).toContain("ENGINE NOTE (attachments)");
    expect(answer.files.map(({ sha256 }) => sha256)).toEqual([attachments[0]!.sha256]);
  });

  it("keeps the note when a workspace_write run falls back without its session file", () => {
    const root = fixtureRoot();
    const input = runSpec(root, {
      access: "workspace_write",
      intent: "implement",
      attachments: [blob(root, "a.pdf", "application/pdf", pdf("a"))],
    });
    const prepare = prepareAgyRunInput(input, root, agyWorkspaceWriteCliFacts("1.6.1"));
    let step = prepare.next();
    while (!step.done) step = prepare.next();
    const prepared = step.value!;
    expect(prepared.terminalRequested).toBe(true);
    expect(prepared.inputParts).toBeNull();
    if (process.platform === "win32") expect(prepared.settings?.permissions).toBeUndefined();
    else
      expect(prepared.settings?.permissions?.allow).toContain(`read_file(${input.input_file_dir})`);
    const fallback = prepared.forLaunch(false).input;
    expect(fallback).toContain(AGY_WORKSPACE_WRITE_ASK_NOTE);
    expect(fallback).toContain("ENGINE NOTE (attachments)");
    expect(prepared.attachments).toHaveLength(1);
  });

  it("refuses typed when the profile's own rules deny every read", async () => {
    const root = fixtureRoot();
    const settings = agySettingsPath(root);
    mkdirSync(join(settings, ".."), { recursive: true });
    writeFileSync(
      settings,
      JSON.stringify({ permissions: { allow: [], deny: ["read_file(*)"], ask: [] } }),
    );
    const events = await collect(
      runSpec(root, { attachments: [blob(root, "a.png", "image/png", png("a"))] }),
    );
    expect(observed.launches).toEqual([]);
    expect(events.at(-1)?.type).toBe("completed");
    expect(events.at(-2)?.request_refusal).toEqual({
      kind: "native_attachment_unavailable",
      source: "agy_print",
      reason: "transport",
    });
  });
});

describe("watchAgyAttachments", () => {
  const offered = [
    {
      resource_id: "r",
      kind: "image" as const,
      mime: "image/png",
      sha256: "sha256:x",
      size_bytes: 1,
      path: "/p/1.png",
    },
  ];
  const base = { session_id: "s", ts: "2026-12-20T00:00:00.000Z" };
  const step = (index: number, state: string, info: Record<string, unknown>) => ({
    event: "step_update",
    step_update: { step_index: index, state, step_type: "tool", tool_info: info },
  });
  const read = (key: string, path: string) => ({ name: "read_file", parameters: { [key]: path } });
  /** One launch: its raw frames through the wrapped parser, then its own completed. */
  async function launch(
    watch: ReturnType<typeof watchAgyAttachments>,
    frames: unknown[],
    completed: HarnessEvent = { ...base, type: "completed" },
  ): Promise<void> {
    const parse = watch.parser(() => []);
    for (const frame of frames) parse(frame, "s");
    for await (const _ of watch.launch(
      (async function* () {
        yield completed;
      })(),
    ));
  }
  async function deliver(
    watch: ReturnType<typeof watchAgyAttachments>,
    events: HarnessEvent[],
  ): Promise<HarnessEvent[]> {
    const out: HarnessEvent[] = [];
    for await (const event of watch.delivery(
      (async function* () {
        yield* events;
      })(),
    ))
      out.push(event);
    return out;
  }

  it("counts only exact read_file Path or AbsolutePath frames and keeps no output", async () => {
    const watch = watchAgyAttachments(offered);
    watch.started();
    await launch(watch, [
      step(1, "ACTIVE", read("Path", "/p/1.png")),
      step(1, "DONE", { ...read("Path", "/p/1.png"), output: "MEDIA-SUMMARY-MARKER" }),
      step(2, "ACTIVE", read("AbsolutePath", "/p/1.png")),
      step(2, "DONE", read("AbsolutePath", "/p/1.png")),
      step(3, "DONE", { ...read("Path", "/p/1.png.x"), output: "x" }),
      step(4, "DONE", { name: "view_file", parameters: { Path: "/p/1.png" }, output: "x" }),
      step(5, "ERROR", { ...read("Path", "/p/1.png"), error: "denied" }),
    ]);
    const out = await deliver(watch, [{ ...base, type: "completed" }]);
    expect(out[0]?.payload?.["attachments"]).toEqual([
      {
        resource_id: "r",
        path: "/p/1.png",
        calls: 2,
        with_output: 1,
        without_output: 1,
        errors: 1,
      },
    ]);
    expect(JSON.stringify(out)).not.toContain("MEDIA-SUMMARY-MARKER");
  });

  it("keeps a failed step uncertain without a matching refusal, even for a command", async () => {
    const watch = watchAgyAttachments(offered);
    watch.started();
    await launch(watch, [
      step(1, "ACTIVE", { name: "run_command" }),
      step(1, "ERROR", { name: "run_command" }),
    ]);
    expect(watch.exposed()).toBe(true);
    const out = await deliver(watch, [{ ...base, type: "completed" }]);
    expect(refusals(out)).toEqual([
      { kind: "delivery_unknown", source: "agy_print", reason: "unreadable_response" },
    ]);
  });

  it("does not clear a read on an unrelated typed command denial", async () => {
    const watch = watchAgyAttachments(offered);
    watch.started();
    await launch(watch, [
      step(1, "ACTIVE", read("Path", "/p/1.png")),
      step(1, "ERROR", read("Path", "/p/1.png")),
      { event: "result", result: { status: "SUCCESS", denied_actions: [{ action: "command" }] } },
    ]);
    expect(watch.exposed()).toBe(true);
  });

  it("cannot attribute one denial to overlapping calls", async () => {
    const watch = watchAgyAttachments(offered);
    watch.started();
    await launch(watch, [
      step(1, "ACTIVE", { name: "run_command" }),
      step(2, "ACTIVE", { name: "run_command" }),
      step(1, "ERROR", { name: "run_command" }),
      { event: "result", result: { status: "SUCCESS", denied_actions: [{ action: "command" }] } },
    ]);
    expect(watch.exposed()).toBe(true);
  });

  it("keeps a step in flight at exit uncertain", async () => {
    const watch = watchAgyAttachments(offered);
    watch.started();
    await launch(watch, [step(2, "ACTIVE", { name: "run_command" })]);
    expect(watch.exposed()).toBe(true);
  });

  it("treats a launch stream that could have missed a step as possible exposure", async () => {
    const watch = watchAgyAttachments(offered);
    watch.started();
    await launch(watch, [], { ...base, type: "completed", payload: { output_drain: "truncated" } });
    const out = await deliver(watch, [
      { ...base, type: "error", error: "agy exited with code 1" },
      { ...base, type: "completed" },
    ]);
    expect(refusals(out)).toEqual([
      { kind: "delivery_unknown", source: "agy_print", reason: "unreadable_response" },
    ]);
  });

  it("keeps a refused approval's error and types the unknown delivery after exposure", async () => {
    const watch = watchAgyAttachments(offered);
    watch.started();
    await launch(watch, [step(1, "DONE", { ...read("Path", "/p/1.png"), output: "x" })]);
    const denial: HarnessEvent = {
      ...base,
      type: "error",
      error: "refused",
      permission_denial: { permission: "command", source: "x" },
    };
    const out = await deliver(watch, [denial, { ...base, type: "completed" }]);
    expect(out).toContain(denial);
    expect(refusals(out)).toEqual([
      { kind: "delivery_unknown", source: "agy_print", reason: "provider_error" },
    ]);
  });

  it.each([true, false])(
    "keeps the vendor's not-retryable refusal beside a possible exposure only (opened=%s)",
    async (opened) => {
      const watch = watchAgyAttachments(offered);
      watch.started();
      await launch(watch, [
        ...(opened ? [step(1, "DONE", { ...read("Path", "/p/1.png"), output: "x" })] : []),
        { event: "result", result: { status: "ERROR" } },
      ]);
      const refusal = {
        kind: "vendor_not_retryable",
        source: "agy_stderr",
        error_id: "fx-1",
      } as const;
      const refused: HarnessEvent = {
        ...base,
        type: "error",
        error: "agy marked the failed request not retryable: fixture words",
        request_refusal: refusal,
      };
      const out = await deliver(watch, [refused, { ...base, type: "completed" }]);
      expect(out).toContain(refused);
      // The last refusal decides the run, so the exposure must not end before it.
      expect(refusals(out)).toEqual([
        refusal,
        ...(opened
          ? [
              {
                kind: "delivery_unknown",
                source: "agy_print",
                reason: "provider_error",
                vendor_refusal: refusal,
              },
            ]
          : []),
      ]);
      expect(out.at(-1)?.type).toBe("completed");
    },
  );

  it("adds nothing when agy never started, or when nothing was offered", async () => {
    const quiet = await deliver(watchAgyAttachments(offered), [
      { ...base, type: "error", error: "x" },
      { ...base, type: "completed" },
    ]);
    expect(quiet.map((event) => event.type)).toEqual(["error", "completed"]);
    const none = watchAgyAttachments([]);
    none.started();
    await launch(none, [step(1, "DONE", { name: "run_command" })]);
    expect(none.exposed()).toBe(false);
  });
});
