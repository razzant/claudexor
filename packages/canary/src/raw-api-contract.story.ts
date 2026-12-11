/** Golden contract for a Raw API route through the built CLI, its own daemon and
 * the real registry: a route that reads no files plans no project, a request names
 * only a model somebody chose, and convergence rounds accumulate on one delivery
 * base. Offline: OpenRouter's base URL is a loopback server in its own process
 * (`cli` runs synchronously), and what it received is read back from its log. */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { daemonApi } from "./mcp-controller-support.js";
import { type Sandbox, cli, makeSandbox, readRunFile } from "./support.js";

let sb: Sandbox;
let stopRouter: () => void = () => {};
beforeEach(() => {
  sb = makeSandbox();
});
afterEach(() => {
  stopRouter();
  sb.dispose();
});

interface Received {
  model: string;
  /** The last message's content: its text, or its parts when attachments ride along. */
  prompt: string | Array<Record<string, any>>;
  plugins?: unknown;
}

/** A catalog listing `vendor/m` and scripted answers (a patch, or `{ text }`), in its own process. */
async function router(answers: Array<string | { text: string }>): Promise<{
  env: NodeJS.ProcessEnv;
  received: () => Received[];
}> {
  const log = join(sb.home, "router-posts.jsonl");
  const script = `
    import { appendFileSync } from "node:fs";
    import { createServer } from "node:http";
    const answers = ${JSON.stringify(answers)};
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.method === "GET") {
          res.end(JSON.stringify({ data: [{ id: "vendor/m", context_length: 1000000 }] }));
          return;
        }
        const body = JSON.parse(raw);
        const messages = body.messages;
        appendFileSync(${JSON.stringify(log)}, JSON.stringify({ model: body.model, prompt: messages.at(-1).content, plugins: body.plugins }) + "\\n");
        const next = answers.shift() ?? "";
        const content = typeof next === "object" ? next.text : next ? JSON.stringify({ patch: next }) : "done";
        res.end(JSON.stringify({
          model: body.model,
          choices: [{ message: { content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }));
      });
    });
    server.listen(0, "127.0.0.1", () => console.log(server.address().port));`;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  stopRouter = () => child.kill();
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim())));
    child.once("exit", (code) => reject(new Error(`router exited (${code})`)));
  });
  return {
    env: {
      OPENROUTER_API_KEY: "canary-placeholder-credential",
      CLAUDEXOR_OPENROUTER_BASE_URL: `http://127.0.0.1:${port}/api/v1`,
    },
    received: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Received)
        : [],
  };
}

const edit = (path: string, from: string, to: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const create = (path: string, line: string) =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`;

const failureCode = (runDir: string) =>
  /^code: (.+)$/m.exec(readRunFile(runDir, "final/failure.yaml"))?.[1];

describe("raw API canary golden stories", () => {
  it("[INV-104:raw-model-required] no chosen model sends nothing; saving one once is enough", async () => {
    const { env, received } = await router([edit("README.md", "# canary fixture", "# raw")]);
    const refused = cli(sb, ["agent", "Update the heading", "--harness", "openrouter", "--json"], {
      env,
    });
    expect(refused.code, refused.stdout + refused.stderr).not.toBe(0);
    expect(received()).toEqual([]);
    const { runDir: refusedDir } = refused.json() as { runDir: string };
    expect(failureCode(refusedDir)).toBe("model_selection_required");
    expect(readRunFile(refusedDir, "final/failure.yaml")).toContain(
      "claudexor settings set harness.openrouter.default_model",
    );

    const saved = cli(sb, ["settings", "set", "harness.openrouter.default_model", "vendor/m"], {
      env,
    });
    expect(saved.code, saved.stderr).toBe(0);
    const ran = cli(
      sb,
      ["agent", "Update the heading", "--harness", "openrouter", "--no-review", "--json"],
      { env },
    );
    expect(ran.code, ran.stdout + ran.stderr).toBe(0);
    expect(received().map((post) => post.model)).toEqual(["vendor/m"]);
  });

  it("[INV-104:raw-instance-model] each instance reads its own variable, judged like any explicit model", async () => {
    const { env, received } = await router([edit("README.md", "# canary fixture", "# raw")]);
    sb.env.CLAUDEXOR_RAWAPI_MODEL = "vendor/generic-only";
    sb.env.CLAUDEXOR_OPENROUTER_MODEL = "vendor/absent";
    const absent = cli(sb, ["agent", "Update the heading", "--harness", "openrouter", "--json"], {
      env,
    });
    expect(absent.code).not.toBe(0);
    expect(absent.stdout + absent.stderr).toContain("refused model 'vendor/absent'");
    expect(received()).toEqual([]);
  });

  it("[INV-042:raw-plan-review-refused] a route that reads no files plans no project and reviews no change", async () => {
    const { env, received } = await router([]);
    const plan = cli(
      sb,
      ["plan", "Plan the change", "--harness", "openrouter", "--model", "vendor/m", "--json"],
      { env },
    );
    expect(plan.code, plan.stdout + plan.stderr).not.toBe(0);
    expect(plan.stdout + plan.stderr).toContain("cannot read project files");
    const council = cli(
      sb,
      [
        "plan",
        "Plan the change",
        "--council",
        "--n",
        "2",
        "--harness",
        "openrouter",
        "--harness",
        "fake-success",
        "--primary-harness",
        "openrouter",
        "--model",
        "vendor/m",
        "--json",
      ],
      { env },
    );
    expect(council.code, council.stdout + council.stderr).not.toBe(0);
    expect(council.stdout + council.stderr).toContain("cannot read project files");
    expect(received()).toEqual([]);
  });

  it("[INV-071:cli-no-project-media] an Ask without a project sends a video, a voice note and a PDF byte for byte; its thread's second turn carries the first as text from any folder; from the project it still refuses", async () => {
    const firstAnswer = `FIRST-ANSWER-${randomBytes(6).toString("hex")}: the music starts at the cut`;
    const { env, received } = await router(["", { text: firstAnswer }]);
    // Disposable files with random payloads: only an unchanged copy decodes to them.
    const files: Record<string, Buffer> = {
      "clip.mp4": Buffer.concat([Buffer.from("\0\0\0\x18ftypmp42", "latin1"), randomBytes(4096)]),
      "voice.ogg": Buffer.concat([Buffer.from("OggS\0\x02", "latin1"), randomBytes(2048)]),
      "scan.pdf": Buffer.concat([
        Buffer.from("%PDF-1.7\n"),
        randomBytes(1024),
        Buffer.from("%%EOF\n"),
      ]),
    };
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(sb.home, name), bytes);
    const attach = Object.keys(files).flatMap((name) => ["--attach", join(sb.home, name)]);
    const lane = ["--harness", "openrouter", "--model", "vendor/m"];
    const route = [...lane, ...attach, "--json"];
    const ask = (...scope: string[]) =>
      cli(sb, ["ask", ...scope, "What plays when the cut happens?", ...route], { env });

    const run = ask("--no-project");
    expect(run.code, run.stdout + run.stderr).toBe(0);
    expect(received()).toHaveLength(1);
    const post = received()[0]!;
    expect(post.model).toBe("vendor/m");
    const parts = post.prompt as Array<Record<string, any>>;
    expect(parts.map((part) => part.type)).toEqual(["text", "video_url", "input_audio", "file"]);
    const dataUrl = (url: string, mime: string) => {
      expect(url.startsWith(`data:${mime};base64,`)).toBe(true);
      return Buffer.from(url.slice(`data:${mime};base64,`.length), "base64");
    };
    expect(dataUrl(parts[1]!.video_url.url, "video/mp4").equals(files["clip.mp4"]!)).toBe(true);
    expect(parts[2]!.input_audio.format).toBe("ogg");
    const voice = Buffer.from(parts[2]!.input_audio.data, "base64");
    expect(voice.equals(files["voice.ogg"]!)).toBe(true);
    expect(parts[3]!.file.filename).toBe("scan.pdf");
    const pdf = dataUrl(parts[3]!.file.file_data, "application/pdf");
    expect(pdf.equals(files["scan.pdf"]!)).toBe(true);
    expect(post.plugins).toEqual([{ id: "file-parser", pdf: { engine: "native" } }]);

    // A plain Ask stays one-shot: no conversation is created for it.
    expect(run.json()).not.toHaveProperty("threadId");
    const { runId, runDir } = run.json() as { runId: string; runDir: string };
    const api = daemonApi(sb);
    const detail = await api(`/runs/${encodeURIComponent(runId)}`);
    expect(detail.summary.project).toMatchObject({ kind: "none", root: null, context: "off" });
    expect((await api("/projects")).projects).toEqual([]);
    const events = readRunFile(runDir, "events.jsonl");
    expect(events).toContain("prepared for this request before sending");
    expect(events).not.toContain("sent natively");
    for (const bytes of Object.values(files))
      expect(events).toContain(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);

    // A conversation without a project, started explicitly by the CLI: its first
    // turn attaches the files, its second asks again from another folder by the
    // printed thread id, in the thread's own scope.
    const elsewhere = join(sb.home, "elsewhere");
    const another = join(sb.home, "another");
    for (const dir of [elsewhere, another]) mkdirSync(dir, { recursive: true });
    const opened = cli(
      sb,
      [
        "ask",
        "FIRST-QUESTION: what plays at the cut?",
        "--no-project",
        "--new-thread",
        ...lane,
        ...attach,
      ],
      { env, cwd: elsewhere },
    );
    expect(opened.code, opened.stdout + opened.stderr).toBe(0);
    const resume =
      /\(continue: claudexor ask --thread (\S+) --harness "(openrouter)" --model "([^"]+)" "\.\.\."\)/.exec(
        opened.stdout,
      );
    expect(resume).not.toBeNull();
    const [, threadId, harness, model] = resume!;
    expect((await api(`/threads/${threadId!}`)).thread).toMatchObject({
      mode: "ask",
      eligibleHarnesses: ["openrouter"],
    });
    const firstRun = /^run (\S+) \[succeeded\]/m.exec(opened.stdout);
    expect(firstRun, opened.stdout + opened.stderr).not.toBeNull();
    const first = firstRun![1]!;
    const next = cli(
      sb,
      [
        "ask",
        "--thread",
        threadId!,
        "--harness",
        harness!,
        "--model",
        model!,
        "SECOND-QUESTION: and after it?",
        "--json",
      ],
      { env, cwd: another },
    );
    expect(next.code, next.stdout + next.stderr).toBe(0);
    const continued = next.json() as { runId: string; threadId: string };
    expect(continued.threadId).toBe(threadId);
    const second = continued.runId;
    for (const turnRun of [first, second])
      expect((await api(`/runs/${encodeURIComponent(turnRun)}`)).summary.project).toMatchObject({
        kind: "none",
        root: null,
      });
    expect((await api("/projects")).projects).toEqual([]);
    expect(received()).toHaveLength(3);
    expect(received().map((post) => post.model)).toEqual(["vendor/m", "vendor/m", "vendor/m"]);
    expect((received()[1]!.prompt as Array<Record<string, any>>).map((p) => p.type)).toEqual([
      "text",
      "video_url",
      "input_audio",
      "file",
    ]);
    // The second POST carries the first turn's text record, never its files again,
    // and asks the new question last.
    const followUp = received()[2]!.prompt;
    expect(typeof followUp).toBe("string");
    expect(
      String(followUp).endsWith("## The question to answer now\n\nSECOND-QUESTION: and after it?"),
    ).toBe(true);
    expect(followUp).toContain("FIRST-QUESTION: what plays at the cut?");
    // The retained answer may have its own Markdown heading. Require the exact
    // provider reply between the history heading and the current question.
    expect(followUp).toContain("**The assistant answered:**");
    const priorAnswer = String(followUp)
      .split("**The assistant answered:**")[1]!
      .split("## The question to answer now")[0]!;
    expect(priorAnswer.split("\n")).toContain(firstAnswer);
    expect(followUp).toContain("Files attached to earlier turns are not attached again");
    expect(followUp).not.toContain("THREAD.md");
    for (const bytes of Object.values(files))
      expect(followUp).not.toContain(bytes.toString("base64"));

    // The invoking directory stays the project without the flag: refused, nothing sent.
    const project = ask();
    expect(project.code, project.stdout + project.stderr).not.toBe(0);
    expect(project.stdout + project.stderr).toContain("cannot read project files");
    for (const [argv, refusal] of [
      [["ask", "--no-project", "--resume", "x"], "omit --thread/--resume"],
      [["ask", "--new-thread", "--thread", threadId!, "x"], "omit --thread/--resume"],
      [["agent", "--no-project", "x"], "--no-project is an Ask scope"],
    ] as const) {
      const usage = cli(sb, [...argv, "--json"], { env });
      expect(usage.code, usage.stdout + usage.stderr).not.toBe(0);
      expect(usage.stdout + usage.stderr).toContain(refusal);
    }
    const before = (await api("/threads")).threads;
    const grouped = cli(
      sb,
      [
        "ask",
        "--new-thread",
        "--no-project",
        "--task-group-id",
        "d89d6b5e-aadc-4c06-822c-5798568a12cb",
        "--attach",
        join(sb.home, "this-file-is-absent.mp4"),
        "x",
        "--json",
      ],
      { env },
    );
    expect(grouped.code).toBe(2);
    expect(grouped.stdout + grouped.stderr).toContain(
      "--task-group-id is not supported with --new-thread",
    );
    expect((await api("/threads")).threads).toEqual(before);
    expect(received()).toHaveLength(3);
  });

  it("returns the already created thread after a rejected first turn in text and both machine modes", async () => {
    const { env, received } = await router([]);
    const files = [1, 2, 3].flatMap((i) => {
      const path = join(sb.home, `limit-${i}.mp4`);
      writeFileSync(
        path,
        Buffer.concat([Buffer.from("\0\0\0\x18ftypmp42", "latin1"), randomBytes(20)]),
      );
      return ["--attach", path];
    });
    const launch = cli(sb, ["daemon", "start"], { env });
    expect(launch.code, launch.stdout + launch.stderr).toBe(0);
    const api = daemonApi(sb);
    const threadIds = new Set<string>();
    for (const output of [[], ["--json"], ["--json-stream"]]) {
      const result = cli(
        sb,
        [
          "ask",
          "--no-project",
          "--new-thread",
          "--harness",
          "openrouter",
          "--model",
          "vendor/m",
          ...files,
          ...output,
          "Can I use these clips?",
        ],
        { env },
      );
      expect(result.code, result.stdout + result.stderr).not.toBe(0);
      let id: string;
      if (output[0] === "--json-stream") {
        const lines = result.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ frame: "run.terminal", threadId: expect.any(String) });
        id = lines[0].threadId;
      } else if (output[0] === "--json") {
        const envelope = result.json() as Record<string, string>;
        expect(envelope).toMatchObject({ threadId: expect.any(String) });
        id = envelope["threadId"]!;
      } else {
        id = /thread: (th-[a-z0-9]+)/.exec(result.stdout + result.stderr)?.[1] ?? "";
        expect(id).not.toBe("");
      }
      expect((await api(`/threads/${id}`)).thread).toMatchObject({ id, mode: "ask" });
      threadIds.add(id);
    }
    expect(threadIds.size).toBe(3);
    expect(received()).toHaveLength(0);
  });

  it("continues an existing Auto thread using the printed per-turn route", async () => {
    const { env, received } = await router([{ text: "answer one" }, { text: "answer two" }]);
    const launch = cli(sb, ["daemon", "start"], { env });
    expect(launch.code, launch.stdout + launch.stderr).toBe(0);
    const api = daemonApi(sb);
    const { id } = await api("/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ scope: { kind: "none" }, mode: "ask" }),
    });
    const path = join(sb.home, "on-auto.mp4");
    writeFileSync(path, Buffer.from("\0\0\0\x18ftypmp42", "latin1"));
    const first = cli(
      sb,
      [
        "ask",
        "--thread",
        id,
        "--harness",
        "openrouter",
        "--primary-harness",
        "openrouter",
        "--model",
        "vendor/m",
        "--attach",
        path,
        "first",
      ],
      { env },
    );
    expect(first.code, first.stdout + first.stderr).toBe(0);
    const hint = /\(continue: claudexor (.+) "\.\.\."\)/.exec(first.stdout)?.[1] ?? "";
    const argv = hint.split(" ").map((token) => token.replace(/^"(.*)"$/, "$1"));
    expect(argv).toEqual([
      "ask",
      "--thread",
      id,
      "--harness",
      "openrouter",
      "--primary-harness",
      "openrouter",
      "--model",
      "vendor/m",
    ]);
    const second = cli(sb, [...argv, "second", "--json"], { env });
    expect(second.code, second.stdout + second.stderr).toBe(0);
    expect(second.json()).toMatchObject({ threadId: id });
    expect(received().map((post) => post.model)).toEqual(["vendor/m", "vendor/m"]);
    expect(received()[1]?.prompt).toEqual(expect.stringContaining("answer one"));
  });

  it("[INV-041:raw-rounds-cumulative] a second round edits what the first created; the result holds both", async () => {
    const { env, received } = await router([
      edit("README.md", "# canary fixture", "# raw") + create("new.txt", "round one"),
      edit("new.txt", "round one", "round two"),
    ]);
    const gate = join(sb.home, "gate.mjs");
    writeFileSync(
      gate,
      'import { readFileSync } from "node:fs";\nprocess.exit(readFileSync("new.txt", "utf8").includes("round two") ? 0 : 1);\n',
    );
    const run = cli(
      sb,
      [
        "agent",
        "Build it",
        "--harness",
        "openrouter",
        "--model",
        "vendor/m",
        "--attempts",
        "2",
        "--no-review",
        "--test",
        JSON.stringify([process.execPath, gate]),
        "--json",
      ],
      { env },
    );
    expect(run.code, run.stdout + run.stderr).toBe(0);
    expect(received()).toHaveLength(2);
    const second = received()[1]!.prompt;
    expect(second).toContain("RAW_CONTEXT_PACKET:");
    expect(second).toContain("round one");
    const { runDir } = run.json() as { runDir: string };
    const patch = readRunFile(runDir, "final/patch.diff");
    expect(patch).toContain("+# raw");
    expect(patch).toContain("+round two");
    expect(patch).not.toContain("round one");
    expect(readFileSync(join(sb.repo, "README.md"), "utf8")).toBe("# canary fixture\n");
  });
});
