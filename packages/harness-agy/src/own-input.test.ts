import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { AgyInputReads, agyOwnInputRules, watchAgyOwnInput, withAllowRules } from "./own-input.js";
import { runAgyWithPermissionContinuation } from "./permission-continuation.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)
function folder(...names: string[]): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "agy-own-input-")));
  roots.push(root);
  const path = join(root, ...names);
  mkdirSync(path, { recursive: true });
  return path;
}

describe("agy read rules for the run's own folder", () => {
  it.skipIf(process.platform === "win32")("names exactly that folder, spaces and all", () => {
    const context = folder("Мои запуски (копия)", "run-1", "context");
    expect(agyOwnInputRules(context)).toEqual([`read_file(${context})`]);
  });

  it.skipIf(process.platform === "win32")("names a folder behind a link as agy resolves it", () => {
    const real = folder("runs", "run-1", "context");
    const link = join(real, "..", "..", "..", "link");
    symlinkSync(join(real, "..", ".."), link);
    const given = join(link, "run-1", "context");
    expect(agyOwnInputRules(given)).toEqual([`read_file(${given})`, `read_file(${real})`]);
  });

  it
    .skipIf(process.platform === "win32")
    .each(["/srv/a*/context", "/srv/a (b/context", "/srv/a) (b/context"])(
    "names %s only by a spelling a rule holds exactly",
    (given) => {
      expect(agyOwnInputRules(given, () => "/srv/plain (1)/context")).toEqual([
        "read_file(/srv/plain (1)/context)",
      ]);
      expect(agyOwnInputRules(given, (path) => path)).toEqual([]);
    },
  );

  it("makes no rule without a folder", () => {
    expect(agyOwnInputRules(join(folder("run-1"), "missing"))).toEqual([]);
    expect(agyOwnInputRules(null)).toEqual([]);
  });

  it("adds the rules once and keeps every rule of the lists", () => {
    const lists = {
      allow: ["command(ls)", "read_file(/a)"],
      deny: ["read_file(/b)"],
      ask: ["mcp(*)"],
    };
    expect(withAllowRules(lists, ["read_file(/a)", "read_file(/c)"])).toEqual({
      ...lists,
      allow: ["command(ls)", "read_file(/a)", "read_file(/c)"],
    });
  });
});

describe("agy input reads over a whole conversation dispatch", () => {
  const names = ["instructions-001.txt", "task-001.txt", "task-002.txt"];
  const contents = ["Please follow these instructions.", "First task line.", "Last task line."];
  const leaf = "agy-input-" + "a".repeat(24) + "b".repeat(16) + "c".repeat(24);
  type Frame = Record<string, unknown>;
  const tool = (index: number | undefined, state: string, name: string, more: Frame) => ({
    event: "step_update",
    step_update: {
      step_index: index,
      state,
      step_type: "tool",
      tool_name: name,
      tool_info: { name, ...more },
    },
  });
  const read = (index: number | undefined, state: string, path: string, more: Frame = {}) =>
    tool(index, state, "read_file", { parameters: { Path: path }, ...more });
  const shown = (i: number) => read(i, "DONE", namesAt(i), { output: "1 line, 12 bytes" });
  const namesAt = (i: number) => join("elsewhere", leaf, names[i]!);
  const failure = { error: { type: "TOOL_ERROR", message: "read failed" } };
  const refused = (i: number) => read(i, "ERROR", namesAt(i), failure);
  const speaks = {
    event: "step_update",
    step_update: { step_type: "agent_response", text_delta: "Done." },
  };
  const ends = (action?: string, extra: Frame = {}) => ({
    event: "result",
    result: {
      status: "SUCCESS",
      response: "Everything is done.",
      denied_actions: action ? [{ action }] : [],
      usage: { input_tokens: 7, output_tokens: 3 },
      ...extra,
    },
  });

  async function run(
    turns: Frame[][],
    opts: {
      stderr?: string | string[];
      single?: boolean;
      access?: "workspace_write" | "full";
      inline?: boolean;
      invalidPath?: boolean;
      reads?: AgyInputReads;
    } = {},
  ) {
    const directory = folder(opts.invalidPath ? "broken(" : "run-1", "context", leaf);
    names.forEach((name, i) => writeFileSync(join(directory, name), contents[i]!));
    const parts = opts.inline ? null : { directory, names };
    const context = join(directory, "..");
    const ownInput = watchAgyOwnInput(
      parts,
      {
        profileId: "sample",
        access: opts.access ?? "readonly",
      },
      opts.reads,
    );
    const inputs: string[] = [];
    const stream = runAgyWithPermissionContinuation({
      args: [],
      input: "start",
      ownInput,
      spec: HarnessRunSpec.parse({
        session_id: "s",
        intent: "explain",
        cwd: context,
        prompt: "fixture",
        access: opts.access ?? "readonly",
        extra: { singleNativeDispatch: opts.single },
      }),
      launch: async function* (vendor) {
        const next = turns[inputs.length];
        if (!next) throw new Error("unexpected continuation");
        inputs.push(vendor.input);
        const parse = vendor.parseEvent;
        yield* parse({ event: "init", conversation_id: "thread" }, "s") ?? [];
        for (const frame of next) yield* parse(frame, "s") ?? [];
        const stderr = Array.isArray(opts.stderr) ? opts.stderr[inputs.length - 1] : opts.stderr;
        if (stderr) vendor.observeStderr(stderr);
        yield { type: "completed", session_id: "s", ts: new Date().toISOString() };
      },
    });
    const events: HarnessEvent[] = [];
    for await (const event of stream) events.push(event);
    return {
      directory,
      inputs,
      events,
      errors: events.filter((e) => e.type === "error"),
      finals: events.filter((e) => e.final),
    };
  }

  it("replaces a confident answer with one error and keeps both texts and the spend", async () => {
    const output = { done: true };
    const { events, errors, finals, directory } = await run([
      [refused(1), speaks, ends("read_file", { structured_output: output })],
    ]);
    expect(finals).toHaveLength(0);
    expect(errors).toMatchObject([
      {
        permission_denial: { permission: "read_file", source: "agy_result_denied_actions" },
        payload: {
          code: "agy_own_input_unread",
          own_input_unread: true,
          denied_actions: ["read_file"],
          unread_files: names,
          input_files: 3,
        },
      },
    ]);
    expect(errors[0]?.error).toContain(
      "agy (profile sample) confirmed reading 0 of 3 files that hold this run's task.",
    );
    expect(errors[0]?.error).toContain(`(${join(directory, "..")})`);
    expect(errors[0]?.error).toContain(
      "a file read refusal. Before restarting, check which commands ran and what changed.",
    );
    expect(events.filter((e) => e.payload?.non_success_result).map((e) => e.text)).toEqual([
      "Everything is done.",
      JSON.stringify(output),
    ]);
    expect(events.filter((e) => e.type === "usage")).toMatchObject([
      { usage: { input_tokens: 7, output_tokens: 3 } },
    ]);
    expect(events.some((e) => e.payload?.code === "agy_permission_refused_actions")).toBe(false);
  });

  it.each(["agy", "jetski"])(
    "sees a late %s denial before single native dispatch stops the turn",
    async (prefix) => {
      const stderr = `${prefix}: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.`;
      const { errors, finals } = await run([[read(1, "DONE", namesAt(0)), ends()]], {
        stderr,
        single: true,
      });
      expect(finals).toHaveLength(0);
      expect(errors).toMatchObject([
        {
          permission_denial: { source: "agy_native_stderr" },
          payload: { code: "agy_own_input_unread" },
        },
      ]);
    },
  );

  it.each(["ERROR", "DONE"])(
    "stops immediately after a read refusal with zero parts shown (%s)",
    async (state) => {
      const { errors } = await run([
        [read(1, state, namesAt(0)), ends("read_file", { response: "" })],
      ]);
      expect(errors).toMatchObject([
        { payload: { code: "agy_own_input_unread", unread_files: names } },
      ]);
    },
  );

  it.each(["read_file", "command"])(
    "continues a %s cut with exact paths of unread parts, retaining earlier reads",
    async (action) => {
      const { inputs, directory, finals } = await run([
        [shown(0), read(42, "DONE", namesAt(1)), ends(action, { response: "" })],
        [shown(1), shown(2), ends()],
      ]);
      expect(inputs).toHaveLength(2);
      expect(inputs[1]!.split(directory)).toHaveLength(2);
      expect(inputs[1]).toContain("task-001.txt to task-002.txt");
      expect(inputs[1]).not.toContain(names[0]);
      expect(finals).toHaveLength(1);
    },
  );

  it("continues a read cut before any part was requested, then requires all parts", async () => {
    const { inputs, errors } = await run([
      [read(8, "ERROR", "outside", failure), ends("read_file")],
      [shown(1), ends()],
    ]);
    expect(inputs).toHaveLength(2);
    expect(errors).toMatchObject([{ payload: { unread_files: [names[0], names[2]] } }]);
  });

  it.each([
    ["an ERROR", [shown(0), refused(1)]],
    [
      "a DONE carrying an error",
      [shown(0), read(1, "DONE", namesAt(1), { ...failure, output: "failed" })],
    ],
    ["a silent DONE", [shown(0), read(1, "DONE", namesAt(1))]],
    ["an unfinished call", [shown(0), read(1, "ACTIVE", namesAt(1))]],
    [
      "a write after a failed read",
      [
        shown(0),
        refused(1),
        tool(1, "DONE", "write_file", { parameters: { Path: namesAt(1) }, output: "ok" }),
      ],
    ],
  ] as const)("rejects %s without inventing a denial", async (_label, frames) => {
    const { errors, finals } = await run([[...frames, ends()]]);
    expect(finals).toHaveLength(0);
    expect(errors).toMatchObject([
      { payload: { code: "agy_own_input_unread", denied_actions: [] } },
    ]);
    expect(errors[0]?.permission_denial).toBeUndefined();
    expect(errors[0]?.error).toContain(
      "no file read refusal. Before restarting, check which commands ran and what changed.",
    );
  });

  it.each([undefined, 1.5, 1])(
    "never lets an unrelated read repair an earlier failure (index %s)",
    async (index) => {
      const { errors } = await run([
        [
          shown(0),
          read(index, "ACTIVE", namesAt(1)),
          read(index, "ERROR", namesAt(1), failure),
          read(index, "DONE", "README.md", { output: "ok" }),
          tool(index, "DONE", "read_file", { output: "ok" }),
          ends(),
        ],
      ]);
      expect(errors).toMatchObject([{ payload: { code: "agy_own_input_unread" } }]);
    },
  );

  it("shares an instruction read between copies only for identical numbered parts", () => {
    const reads = new AgyInputReads();
    const names = ["instructions-001.txt", "instructions-002.txt"];
    const offer = (directory: string, last: string) =>
      watchAgyOwnInput(
        {
          directory,
          names,
          instructionDigests: new Map([
            [names[0]!, "same"],
            [names[1]!, last],
          ]),
        },
        { access: "readonly" },
        reads,
      )!;
    const first = offer(leaf, "old").turn();
    first(read(1, "ERROR", join(leaf, names[0]!), failure));
    first(read(2, "DONE", join(leaf, names[1]!), { output: "prior instructions" }));
    const nextDir = "agy-input-" + "f".repeat(64);
    const next = offer(nextDir, "changed");
    expect(next.missingPaths()).toEqual(names.map((name) => join(nextDir, name)));
    const retry = next.turn();
    retry(read(3, "DONE", join(leaf, names[0]!), { output: "same instructions" }));
    retry(read(4, "DONE", join(leaf, names[1]!), { output: "prior instructions" }));
    expect(next.missingPaths()).toEqual([join(nextDir, names[1]!)]);
  });

  it("keeps the indexed path across a second ACTIVE without parameters", async () => {
    const { finals, errors } = await run([
      [
        read(4, "ACTIVE", namesAt(0)),
        tool(4, "ACTIVE", "read_file", {}),
        tool(4, "DONE", "read_file", { output: "1 line, 12 bytes" }),
        ends(),
      ],
    ]);
    expect(errors).toEqual([]);
    expect(finals).toHaveLength(1);
  });

  it("keeps the survived refusal before usage when the answer is empty", async () => {
    const { events } = await run([
      [
        shown(0),
        tool(4, "ERROR", "run_command", failure),
        speaks,
        ends("command", { response: "" }),
      ],
    ]);
    expect(events.slice(-4).map((e) => e.payload?.code ?? e.type)).toEqual([
      "agy_permission_refused_actions",
      "usage",
      "agy_empty_success",
      "completed",
    ]);
  });

  it("matches only the digest folder and filename, including a pathless indexed result and a view_file read", async () => {
    const { finals } = await run([
      [
        refused(0),
        refused(1),
        refused(2),
        read(4, "ACTIVE", pathToFileURL(namesAt(0)).href),
        tool(4, "DONE", "read_file", { output: "text" }),
        tool(5, "DONE", "view_file", {
          parameters: { TargetFile: `\\\\?\\C:\\data\\${leaf}\\${names[1]}` },
          output: "text",
        }),
        tool(6, "DONE", "view_file", { parameters: { AbsolutePath: namesAt(2) }, output: "text" }),
        speaks,
        ends("read_file"),
      ],
    ]);
    expect(finals).toHaveLength(1);
  });

  it.each([undefined, "unexpected", "command"])(
    "keeps a clean read with an unrequested part and no read refusal (%s)",
    async (action) => {
      const { finals } = await run([
        [shown(0), tool(4, "ERROR", "run_command", failure), speaks, ends(action)],
      ]);
      expect(finals).toHaveLength(1);
    },
  );

  it.skipIf(process.platform === "win32")("identifies an unusable folder name", async () => {
    const { errors } = await run([[refused(0), ends()]], { invalidPath: true });
    expect(errors[0]?.error).toContain("unmatched parenthesis");
  });

  it("does not blame a path in full access", async () => {
    const { errors } = await run([[refused(1), ends()]], { invalidPath: true, access: "full" });
    expect(errors[0]?.error).not.toContain("unmatched parenthesis");
  });

  it("keeps the vendor's own failure", async () => {
    const { errors } = await run([
      [refused(1), ends("read_file", { status: "ERROR", error: "overloaded" })],
    ]);
    expect(errors).toMatchObject([
      { error: "overloaded", payload: { vendor_failure: { code: "ERROR" } } },
    ]);
  });

  it.each(["read_file", "command"])(
    "passes through a late %s denial beside a vendor failure",
    async (permission) => {
      const frames = [refused(1), ends(undefined, { status: "ERROR", error: "overloaded" })];
      const stderr = `agy: no output produced — a tool required the "${permission}" permission that headless mode cannot prompt for, so it was auto-denied.`;
      for (const inline of [true, false]) {
        const { errors } = await run([frames], { stderr, inline, single: true });
        expect(errors).toMatchObject([
          { error: "overloaded", payload: { vendor_failure: { code: "ERROR" } } },
          {
            permission_denial: { permission, source: "agy_native_stderr" },
            payload: { code: "permission_denied" },
          },
        ]);
      }
    },
  );

  it("remembers a read refusal beside a vendor failure for the continued answer", async () => {
    const late =
      'agy: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.';
    const { inputs, errors, finals } = await run(
      [
        [
          read(8, "ERROR", "outside", failure),
          ends(undefined, { status: "ERROR", error: "overloaded" }),
        ],
        [speaks, ends()],
      ],
      { stderr: [late] },
    );
    expect(inputs).toHaveLength(2);
    expect(finals).toHaveLength(0);
    expect(errors.slice(-1)).toMatchObject([
      {
        permission_denial: { permission: "read_file", source: "agy_native_stderr" },
        payload: { code: "agy_own_input_unread", unread_files: names },
      },
    ]);
  });

  it("a full-access command cannot repair a failed file read", async () => {
    const command = tool(9, "DONE", "run_command", {
      parameters: { CommandLine: `cat ${namesAt(1)}` },
      output: contents.join("\n"),
    });
    const blocked = await run([[shown(0), refused(1), command, ends()]], { access: "full" });
    expect(blocked.errors).toMatchObject([{ payload: { code: "agy_own_input_unread" } }]);
  });

  it("keeps an answer without any observed file request or denial", async () => {
    expect((await run([[ends()]])).finals).toHaveLength(1);
  });

  const list = tool(7, "ACTIVE", "list_dir", {
    parameters: { DirectoryPath: `/somewhere/${leaf}/` },
  });
  const listFailure = tool(7, "ERROR", "list_dir", failure);
  it("rejects an unreported folder failure until at least one part is shown", async () => {
    const out = await run([[list, listFailure, speaks, ends()]]);
    expect(out.errors).toMatchObject([
      { payload: { code: "agy_own_input_unread", unread_files: names } },
    ]);
    expect(out.errors[0]?.permission_denial).toBeUndefined();
    expect((await run([[list, listFailure, shown(0), ends()]])).finals).toHaveLength(1);
    expect(
      (await run([[list, tool(7, "DONE", "list_dir", { output: "listing" }), ends()]])).finals,
    ).toHaveLength(1);
  });

  it("continues a cut at the directory with every part still named", async () => {
    const out = await run([
      [list, listFailure, ends("read_file")],
      [shown(0), shown(1), shown(2), ends()],
    ]);
    expect(out.inputs).toHaveLength(2);
    expect(out.inputs[1]!.split(out.directory)).toHaveLength(2);
    for (const name of names) expect(out.inputs[1]).toContain(name);
    expect(out.finals).toHaveLength(1);
  });

  it("treats an empty DONE on list_dir as a failed listing across a cut", async () => {
    const out = await run([[list, tool(7, "DONE", "list_dir", {}), ends("list_dir")], [ends()]]);
    expect(out.inputs).toHaveLength(2);
    expect(out.errors).toMatchObject([{ payload: { code: "agy_own_input_unread" } }]);
  });

  it("checks a failed folder across turns", async () => {
    const out = await run([[list, listFailure, ends("command")], [ends()]]);
    expect(out.errors).toMatchObject([{ payload: { code: "agy_own_input_unread" } }]);
  });

  const wrongFolder = leaf.slice(0, 34) + leaf.slice(50); // 16 digits missing from the middle
  const absent = { error: "file does not exist" };
  const wrongFile = read(2, "ERROR", join(wrongFolder, names[1]!), absent);
  it("counts a mistyped folder against the unread task with the same filename", async () => {
    const reads = new AgyInputReads();
    const directory = join("previous", "agy-input-" + "f".repeat(64));
    const previous = watchAgyOwnInput(
      { directory, names: [names[1]!] },
      { access: "readonly" },
      reads,
    );
    previous!.turn()(read(1, "DONE", join(directory, names[1]!), { output: "first task" }));
    const out = await run([[shown(0), shown(2), wrongFile, ends()]], { reads });
    expect(out.errors).toMatchObject([
      { payload: { code: "agy_own_input_unread", unread_files: [names[1]], input_files: 4 } },
    ]);
  });

  it.each([wrongFolder, leaf + "abc", "agy-input-" + "b".repeat(64)])(
    "counts a failed read of a known filename under %s",
    async (dir) => {
      const out = await run([
        [shown(0), shown(2), read(7, "ERROR", join(dir, names[1]!), absent), ends()],
      ]);
      expect(out.errors).toMatchObject([
        { payload: { code: "agy_own_input_unread", unread_files: [names[1]] } },
      ]);
    },
  );

  it("a refusal on an old input folder does not stop a turn before it tries the new parts", async () => {
    const out = await run([
      [wrongFile, ends("read_file")],
      [shown(0), shown(1), shown(2), ends()],
    ]);
    expect(out.inputs).toHaveLength(2);
    expect(out.inputs[1]).toContain(out.directory);
    expect(out.finals).toHaveLength(1);
  });

  it.each([
    [
      "the directory",
      [tool(1, "ERROR", "list_dir", { parameters: { DirectoryPath: wrongFolder }, ...absent })],
    ],
    ["a part later read at the correct path", [shown(0), wrongFile, shown(1)]],
  ] as const)("ignores an incorrect input digest when opening %s", async (_which, frames) => {
    const { finals, errors } = await run([[...frames, ends()]]);
    expect(errors).toEqual([]);
    expect(finals).toHaveLength(1);
  });
});
