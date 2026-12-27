import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ModelFamilyUnresolvedError, type HarnessAdapter } from "@claudexor/core";
import {
  ConformanceReport,
  CredentialProfile,
  HarnessManifest,
  type ProcessingReceipt,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { sha256 } from "@claudexor/util";
import { readThreadSummary, writeThreadSummary } from "@claudexor/workspace";
import { summarizeThreadPrefix } from "./continuity-summary.js";
import {
  continuitySummaryModel,
  resolveContinuitySummary,
  summaryRouteFacts,
} from "./continuity-facts.js";
import {
  buildContinuation,
  planContinuation,
  summaryKey,
  type ContinuityRequest,
  type ContinuityTurn,
} from "./continuity.js";

// W-h: reap every temp dir this suite creates so the gate stops leaking tmpdirs.
const reapDirs: string[] = [];
function reapMk(...args: Parameters<typeof mkdtempSync>): string {
  const dir = mkdtempSync(...args);
  reapDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of reapDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function manifestFor(id: string): HarnessAdapter {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: "openai",
        capabilities: { plan: true, review: true, read_files: true, web_policy: "none" },
        access_profiles_supported: ["readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["explain"],
      });
    },
    // eslint-disable-next-line require-yield
    async *run() {
      throw new Error("override run");
    },
  };
}

/** A harness that errors mid-run. */
function erroringLane(id: string, prompts: string[]): HarnessAdapter {
  return {
    ...manifestFor(id),
    async *run(spec) {
      const ts = new Date().toISOString();
      prompts.push(spec.prompt);
      yield { type: "started", session_id: spec.session_id, ts } as never;
      yield { type: "message", session_id: spec.session_id, ts, text: "partial summary" } as const;
      yield { type: "error", session_id: spec.session_id, ts, text: "boom" } as never;
    },
  };
}

/** A well-behaved harness that never answers until it is aborted (simulates a hang). */
function hangingLane(id: string): HarnessAdapter {
  return {
    ...manifestFor(id),
    async *run(spec) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: spec.session_id, ts } as never;
      const signal = spec.extra["abortSignal"] as AbortSignal | undefined;
      await new Promise<void>((resolve) => {
        if (!signal) return; // no signal → resolve never (guarded by test timeout)
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      // Aborted: end the stream with no answer (a cancelled process yields nothing).
    },
  };
}

const TURNS: ContinuityTurn[] = [
  { id: "t1", prompt: "MARKER-IN-PROMPT teach me widgets", outputText: "widgets are gadgets" },
  { id: "t2", prompt: "compare them", outputText: "gadget A beats gadget B" },
];

function params(
  adapter: HarnessAdapter,
  over: Partial<Parameters<typeof summarizeThreadPrefix>[0]> = {},
) {
  return {
    adapter,
    turns: TURNS,
    cwd: "/tmp",
    env: {},
    credentialProfile: null,
    authPreference: "auto" as const,
    envInheritance: "clean" as const,
    ...over,
  };
}

describe("summarizeThreadPrefix (INV-137, V9c)", () => {
  it("sends each transcript and returns only the typed final after narration", async () => {
    const prompts: string[] = [];
    expect(
      await summarizeThreadPrefix(params(answeringLane("lane-a", "WIDGET SUMMARY", prompts))),
    ).toBe("WIDGET SUMMARY");
    expect(
      await summarizeThreadPrefix(
        params(answeringLane("lane-a", "PLAIN SUMMARY", prompts), {
          turns: [{ id: "t1", prompt: "plain", outputText: "plain out" }],
        }),
      ),
    ).toBe("PLAIN SUMMARY");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(
      "Turn 1\nUser: MARKER-IN-PROMPT teach me widgets\nAssistant: widgets are gadgets\n\nTurn 2\nUser: compare them\nAssistant: gadget A beats gadget B",
    );
    expect(prompts[1]).toContain("Turn 1\nUser: plain\nAssistant: plain out");
    expect(prompts[1]).not.toContain("MARKER-IN-PROMPT");
  });

  it("still runs the summary pass for an Ultrafast lane whose route has no control for it", async () => {
    const prompts: string[] = [];
    const lane = answeringLane("lane-a", "SUMMARY OK", prompts);
    const unavailable: ProcessingReceipt = {
      requested: "ultrafast",
      submitted: null,
      submittedNative: null,
      observed: "unknown",
      observedNative: [],
      reason: "processing_control_unavailable",
      source: "fixture",
    };
    for (const preference of ["ultrafast", "fast"] as const) {
      const text = await summarizeThreadPrefix(
        params(lane, {
          processing: {
            processing_preference: preference,
            processing: { ...unavailable, requested: preference },
          },
        }),
      );
      expect(text).toBe("SUMMARY OK");
    }
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) expect(prompt).toContain("MARKER-IN-PROMPT");
  });

  it("returns null (mechanical fallback) when the harness errors", async () => {
    const prompts: string[] = [];
    const text = await summarizeThreadPrefix(params(erroringLane("lane-a", prompts)));
    expect(prompts).toHaveLength(1);
    expect(text).toBeNull();
  });

  it("returns null when the pass times out", async () => {
    const text = await summarizeThreadPrefix(params(hangingLane("lane-a"), { timeoutMs: 25 }));
    expect(text).toBeNull();
  });

  it("returns null when the caller's run signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const prompts: string[] = [];
    const text = await summarizeThreadPrefix(
      params(answeringLane("lane-a", "SHOULD NOT RUN", prompts), { signal: controller.signal }),
    );
    expect(prompts).toEqual([]);
    expect(text).toBeNull();
  });

  it("names the lane's own model only when it is given one (#395)", async () => {
    const seen: Array<string | null | undefined> = [];
    const lane: HarnessAdapter = {
      ...manifestFor("recording"),
      async *run(spec) {
        seen.push(spec.model_hint);
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts } as never;
        yield {
          type: "message",
          session_id: spec.session_id,
          ts,
          text: "ok",
          final: true,
        } as never;
        yield { type: "completed", session_id: spec.session_id, ts } as never;
      },
    };
    await summarizeThreadPrefix(params(lane, { model: "vendor/lane" }));
    await summarizeThreadPrefix(params(lane));
    expect(seen).toEqual(["vendor/lane", null]);
  });

  it("returns null for an empty prefix (nothing to summarise)", async () => {
    const prompts: string[] = [];
    const text = await summarizeThreadPrefix(
      params(answeringLane("lane-a", "x", prompts), { turns: [] }),
    );
    expect(prompts).toEqual([]);
    expect(text).toBeNull();
  });
});

/** A lane that records each prompt it is given and answers with `answer` as its typed final. */
function answeringLane(id: string, answer: string, prompts: string[]): HarnessAdapter {
  return {
    ...manifestFor(id),
    async *run(spec) {
      prompts.push(spec.prompt);
      const ts = new Date().toISOString();
      yield { type: "started", session_id: spec.session_id, ts } as never;
      yield {
        type: "message",
        session_id: spec.session_id,
        ts,
        text: "Working on the summary",
      } as const;
      yield {
        type: "message",
        session_id: spec.session_id,
        ts,
        text: answer,
        final: true,
      } as never;
      yield { type: "completed", session_id: spec.session_id, ts } as never;
    },
  };
}

/** Characters 2 (Cyrillic), 3 (CJK) and 4 (emoji, a UTF-16 surrogate pair) UTF-8 bytes wide. */
const WIDE_CHARS = ["Ж", "中", "😀"];
const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

/**
 * A text whose `limit`-byte cut falls `into` bytes inside one `char`, and the
 * whole-character prefix a correct cut keeps. ASCII padding shifts where the
 * characters start; with `into` 0, `kept` is exactly `limit` bytes. The
 * expectations come from this construction, not from the code under test.
 */
function cutInside(char: string, limit: number, into: number): { text: string; kept: string } {
  const room = limit - into;
  const width = utf8Bytes(char);
  const kept = "a".repeat(room % width) + char.repeat(Math.floor(room / width));
  return { text: `${kept}${char.repeat(4)}`, kept };
}

describe("summary pass byte bounds keep whole UTF-8 characters (INV-137, #577)", () => {
  it("cuts each transcript field at 2 KiB and the summary at 8 KiB on a character boundary, through the thread packet", async () => {
    // The summary cache lives under (config dir, project root, thread, summarized
    // turns). A fresh config dir and project root for each execution keep a
    // repeat, retry, restart or parallel worker from reading another
    // execution's cached summary, so every case below reaches the adapter.
    const configDir = reapMk(join(tmpdir(), "claudexor-577-summary-config-"));
    const projectRoot = reapMk(join(tmpdir(), "claudexor-577-summary-project-"));
    const previousConfigDir = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = configDir;
    try {
      // Long ASCII turns after the probe turn make the packet budget collapse
      // the probe turn, so the real summary consumer sends it to the pass.
      const filler = "f".repeat(5 * 1024);
      for (const char of WIDE_CHARS) {
        for (let into = 1; into < utf8Bytes(char); into += 1) {
          const prompt = cutInside(char, 2048, into);
          const output = cutInside(char, 2048, utf8Bytes(char) - into);
          const answer = cutInside(char, 8192, into);
          const priorTurns: ContinuityTurn[] = [
            { id: "t1", prompt: prompt.text, outputText: output.text },
            ...["t2", "t3", "t4"].map((id) => ({ id, prompt: filler, outputText: filler })),
          ];
          const unchanged = structuredClone(priorTurns);
          const req: ContinuityRequest = {
            lane: { harness: "lane-b", profileId: null },
            priorTurns,
            laneCheckpointTurnId: null,
            nativeResumeAvailable: false,
            priorHeadLane: { harness: "lane-a", profileId: null },
            activePlan: null,
            anchor: null,
          };
          const plan = planContinuation(req);
          expect(plan.collapsedPrefix[0]?.id).toBe("t1");
          const threadId = `th-577-${utf8Bytes(char)}-${into}`;
          const key = summaryKey(plan.collapsedPrefix);
          expect(readThreadSummary(projectRoot, threadId, key)).toBeNull();
          const prompts: string[] = [];
          const resolved = await resolveContinuitySummary({
            req,
            threadId,
            projectRoot,
            cwd: projectRoot,
            adapter: answeringLane("lane-b", answer.text, prompts),
            credentialProfile: null,
            authPreference: "auto",
            laneEnv: {},
            envInheritance: "clean",
          });
          const summary = `${answer.kept}…`;
          expect(prompts).toHaveLength(1);
          expect(prompts[0]).toContain(
            `Turn 1\nUser: ${prompt.kept}…\nAssistant: ${output.kept}…\n`,
          );
          expect(resolved?.text).toBe(summary);
          expect(readThreadSummary(projectRoot, threadId, key)).toBe(summary);
          const packet = buildContinuation({ ...req, cachedSummary: resolved }).packetMarkdown;
          expect(packet).toContain(`## Earlier conversation (summary)\n\n${summary}\n`);
          for (const text of [prompts[0], packet])
            expect(text).not.toMatch(/\uFFFD|\p{Surrogate}/u);
          expect(priorTurns).toEqual(unchanged);
        }
      }
    } finally {
      if (previousConfigDir === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
      else process.env.CLAUDEXOR_CONFIG_DIR = previousConfigDir;
    }
  });

  it("gives the summariser the end of an unfinished turn's output, where its newest text is (#405)", async () => {
    const latest = "LATEST-STATE: the deadline check belongs in retry.ts";
    for (const char of WIDE_CHARS) {
      const output = `${"step: nothing new.\n".repeat(200)}${char.repeat(700)}${latest}`;
      const prompts: string[] = [];
      await summarizeThreadPrefix(
        params(answeringLane("lane-a", "S", prompts), {
          turns: [{ id: "t1", prompt: "p", outputText: output, noFinalAnswer: "ended" }],
        }),
      );
      const said = "Assistant (ended without a final answer): …";
      const kept = prompts[0]!.slice(prompts[0]!.indexOf(said) + said.length);
      expect(prompts[0]).toContain(said);
      expect(output.endsWith(kept)).toBe(true);
      expect(kept).toContain(latest);
      expect(utf8Bytes(kept)).toBeLessThanOrEqual(2048);
      expect(utf8Bytes(kept)).toBeGreaterThan(2048 - utf8Bytes(char));
      expect(kept).not.toMatch(/\p{Surrogate}/u);
    }
  });

  it("gives the summariser a long plan's open questions and the plan a turn implemented", async () => {
    const asked = "## Open Questions\n\n- [text] Which store?";
    const outputText = `PLAN-START ${"z".repeat(5000)}\n\n${asked}`;
    const prompts: string[] = [];
    await summarizeThreadPrefix(
      params(answeringLane("lane-a", "S", prompts), {
        turns: [
          { id: "t1", prompt: "plan it", outputText },
          {
            id: "t2",
            prompt: "Implement",
            outputText: "ok",
            implementedPlan: "/r/context/PLAN.md",
          },
        ],
      }),
    );
    expect(prompts[0]).toMatch(/\nAssistant: PLAN-START z+…\n\n## Open Questions\n\n- \[text\]/);
    expect(prompts[0]).toContain(
      "User: Implement\n(The turn implements the plan in /r/context/PLAN.md)\nAssistant: ok",
    );
  });

  it("sends the same transcript whether or not a turn has clarifications", async () => {
    const prompts: string[] = [];
    const lane = answeringLane("lane-a", "SUMMARY", prompts);
    const items = [{ attempt: "a01", asked: "Which port?", answer: "8080" }];
    const asked = { ...TURNS[0]!, exchanges: { log: "/runs/r1/events.jsonl", items } };
    await summarizeThreadPrefix(params(lane));
    expect(await summarizeThreadPrefix(params(lane, { turns: [asked, TURNS[1]!] }))).toBe(
      "SUMMARY",
    );
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe(prompts[0]);
  });

  it("leaves exactly fitting fields and summary unchanged and marks a one-byte cut", async () => {
    for (const char of WIDE_CHARS) {
      const fits = cutInside(char, 2048, 0).kept;
      const summary = cutInside(char, 8192, 0).kept;
      const prompts: string[] = [];
      const text = await summarizeThreadPrefix(
        params(answeringLane("lane-a", summary, prompts), {
          turns: [{ id: "t1", prompt: fits, outputText: `${fits}x` }],
        }),
      );
      expect(prompts[0]).toContain(`\nUser: ${fits}\nAssistant: ${fits}…`);
      expect(text).toBe(summary);
    }
  });
});

describe("clarifications neither withhold nor add a summary send (INV-137)", () => {
  const turns = (count: number, bytes: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `t${i + 1}`,
      prompt: "p".repeat(bytes),
      outputText: "o".repeat(bytes),
    }));
  const clarified = (turn: ContinuityTurn): ContinuityTurn => {
    const asked = "Which port?";
    const answer = `REPLY-${turn.id} `.padEnd(1200 - asked.length, "x");
    const items = [{ attempt: "a01", asked, answer }];
    return { ...turn, exchanges: { log: `/runs/${turn.id}/events.jsonl`, items } };
  };

  function lane() {
    const projectRoot = reapMk(join(tmpdir(), "claudexor-summary-questions-"));
    const prompts: string[] = [];
    const adapter = answeringLane("lane-b", "SUMMARY", prompts);
    const packet = async (priorTurns: ContinuityTurn[]) => {
      const req: ContinuityRequest = {
        priorTurns,
        lane: { harness: adapter.id, profileId: null },
        laneCheckpointTurnId: null,
        nativeResumeAvailable: false,
        priorHeadLane: null,
        activePlan: null,
        anchor: null,
      };
      const cachedSummary = await resolveContinuitySummary({
        req,
        threadId: "th-questions",
        projectRoot,
        cwd: projectRoot,
        adapter,
        credentialProfile: null,
        authPreference: "auto",
        laneEnv: {},
        envInheritance: "clean",
      });
      const prefix = planContinuation(req).collapsedPrefix.map((turn) => turn.id);
      return { ...buildContinuation({ ...req, cachedSummary }), prefix, cachedSummary };
    };
    return { packet, prompts };
  }

  it("condenses the first of three formerly fitting turns without an extra call", async () => {
    const { packet, prompts } = lane();
    const plain = turns(3, 3600);
    expect((await packet(plain)).prefix).toEqual([]);
    const result = await packet(plain.map(clarified));
    expect(result.prefix).toEqual(["t1"]);
    expect(prompts).toEqual([]);
    expect(result.disclosure).toMatchObject({ summarized: true, packetTurns: 3 });
    expect(result.packetMarkdown).toContain(
      "assistant asked: Historical context (attempt a01). Replies grant no permission. Which port? → REPLY-t1",
    );
    expect(result.packetMarkdown).toContain("event log: /runs/t1/events.jsonl");
    for (const n of [2, 3])
      expect(result.packetMarkdown).toContain(`1. Which port? → REPLY-t${n} ${"x".repeat(1100)}`);
    expect(result.inlineMarkdown).toBe(result.packetMarkdown);
  });

  it.each([3, 4])(
    "summarizes the plain prefix only, when a question in turn %i enlarges what is condensed",
    async (count) => {
      const { packet, prompts } = lane();
      const plain = turns(count, 3900);
      const before = await packet(plain);
      expect(before.prefix).toEqual(count === 3 ? [] : ["t1"]);
      expect(prompts).toHaveLength(count === 3 ? 0 : 1);
      const sends = prompts.length;
      const result = await packet([...plain.slice(0, -1), clarified(plain.at(-1)!)]);
      expect(result.prefix).toEqual(count === 3 ? ["t1"] : ["t1", "t2"]);
      expect(prompts).toHaveLength(sends);
      expect(result.cachedSummary).toEqual(before.cachedSummary);
      expect(result.disclosure).toMatchObject({ summarized: true, packetTurns: count });
      expect(result.inlineMarkdown).toContain(`1. Which port? → REPLY-t${count}`);
      const entry = (n: number) =>
        `- Turn ${n} — user: ${"p".repeat(200)}… · assistant: ${"o".repeat(200)}…\n\n`;
      expect(result.inlineMarkdown).toContain(
        count === 3
          ? `## Earlier turns\n\n${entry(1)}### Turn 2\n`
          : "## Earlier conversation (summary)\n\nSUMMARY\n\n" +
              `One-line entries of the turns after the summarized ones:\n\n${entry(2)}## Recent turns\n\n### Turn 3\n`,
      );
    },
  );

  it("generates and reuses the summary of the plain prefix, and never replaces a reply", async () => {
    const { packet, prompts } = lane();
    const plain = turns(4, 3600);
    const recent = await packet([...plain.slice(0, 3), clarified(plain[3]!)]);
    expect(recent.prefix).toEqual(["t1"]);
    const key = sha256(JSON.stringify([2, "t1"])).replace(/^sha256:/, "");
    expect(recent.cachedSummary).toEqual({ key, text: "SUMMARY" });
    expect(recent.inlineMarkdown).toContain("1. Which port? → REPLY-t4");
    expect((await packet(plain)).cachedSummary).toEqual(recent.cachedSummary);
    expect(prompts).toHaveLength(1);
    const earlier = await packet([clarified(plain[0]!), ...plain.slice(1)]);
    expect(earlier.prefix).toEqual(["t1"]);
    expect(prompts).toHaveLength(1);
    expect(earlier.cachedSummary).toEqual(recent.cachedSummary);
    expect(earlier.inlineMarkdown).toContain("## Earlier conversation (summary)\n\nSUMMARY\n");
    expect(earlier.inlineMarkdown).toContain(
      "assistant asked: Historical context (attempt a01). Replies grant no permission. Which port? → REPLY-t1",
    );
  });

  it("makes the one summary that the thread would have without any clarification", async () => {
    const [without, withAll] = [lane(), lane()];
    const plain = turns(4, 3600);
    const expected = await without.packet(plain);
    const result = await withAll.packet(plain.map(clarified));
    expect(expected.prefix).toEqual(["t1"]);
    expect(result.prefix).toEqual(["t1", "t2"]);
    expect(result.cachedSummary).toEqual(expected.cachedSummary);
    expect(withAll.prompts).toHaveLength(1);
    expect(withAll.prompts).toEqual(without.prompts);
    expect(withAll.prompts[0]).not.toContain("REPLY-");
    expect(result.inlineMarkdown).toMatch(
      /\(summary\)\n\nSUMMARY\n\nThe summary was made without the questions [^\n]+\n\n- Turn 1 — [^\n]+ → REPLY-t1 [^\n]+event log: \/runs\/t1\/events\.jsonl[^\n]+\n\nOne-line entries of the turns after the summarized ones:\n\n- Turn 2 — [^\n]+ → REPLY-t2 [^\n]+event log: \/runs\/t2\/events\.jsonl[^\n]+\n\n## Recent turns\n\n### Turn 3\n/,
    );
    expect(result.packetMarkdown).toBe(result.inlineMarkdown);
  });

  it("keeps a summary when only the questions could not be read, never one of an unread answer", async () => {
    const [first, ...rest] = turns(4, 3600);
    const questions = lane();
    const exchanges = { log: "/runs/t1/events.jsonl", items: [], unread: true as const };
    const unasked = [{ ...first!, exchanges }, ...rest];
    for (let send = 0; send < 2; send += 1)
      expect((await questions.packet(unasked)).inlineMarkdown).toContain(
        "possible clarifications: (could not be read; event log: /runs/t1/events.jsonl)",
      );
    expect(questions.prompts).toHaveLength(1);
    const answer = lane();
    const unread = [{ ...first!, incomplete: true as const }, ...rest];
    for (let send = 0; send < 2; send += 1)
      expect((await answer.packet(unread)).cachedSummary?.text).toBe("SUMMARY");
    expect(answer.prompts).toHaveLength(2);
  });
});

describe("a cached summary serves exactly the turns it was made from (INV-137, #839)", () => {
  it("a lane told only what it missed and one told the whole thread each get their own", async () => {
    const projectRoot = reapMk(join(tmpdir(), "claudexor-summary-turns-"));
    const threadId = "th-turns";
    const decision = "DECISION: keep the retry loop";
    const turn = (id: string, prompt: string) => ({ id, prompt, outputText: "ok" });
    const thread = [
      turn("t1", decision),
      ...["t2", "t3", "t4", "t5", "t6", "t7"].map((id) => turn(id, "x".repeat(4096))),
      turn("t8", "back"),
    ];
    // Told turns 2–7 (its own session holds turn 1) or all eight: both collapse up to turn 2.
    const missed: ContinuityRequest = {
      lane: { harness: "lane-b", profileId: null },
      priorTurns: thread.slice(0, 7),
      laneCheckpointTurnId: "t1",
      nativeResumeAvailable: true,
      priorHeadLane: null,
      activePlan: null,
      anchor: null,
    };
    const whole = { ...missed, priorTurns: thread, nativeResumeAvailable: false };
    const prompts: string[] = [];
    const summaryOf = async (req: ContinuityRequest, answer: string) =>
      (
        await resolveContinuitySummary({
          req,
          threadId,
          projectRoot,
          cwd: projectRoot,
          adapter: answeringLane("lane-b", answer, prompts),
          credentialProfile: null,
          authPreference: "auto",
          laneEnv: {},
          envInheritance: "clean",
        })
      )?.text;
    // An entry named by its last turn does not tell which turns it covers: never used.
    writeThreadSummary(projectRoot, threadId, "t2", "NAMED-BY-LAST-TURN");
    // Nor one that 6.11.0 made of the same turns: it says nothing of a Deep Scan's report or a plan.
    const before = sha256(JSON.stringify(["t2"])).replace(/^sha256:/, "");
    writeThreadSummary(projectRoot, threadId, before, "MADE-BY-6.11.0");
    expect(await summaryOf(missed, "OF-MISSED")).toBe("OF-MISSED");
    expect(await summaryOf(whole, "OF-WHOLE")).toBe("OF-WHOLE");
    expect(prompts.map((prompt) => prompt.includes(decision))).toEqual([false, true]);
    // From here each is served from its own entry, without another send.
    expect(await summaryOf(missed, "SENT-AGAIN")).toBe("OF-MISSED");
    expect(await summaryOf(whole, "SENT-AGAIN")).toBe("OF-WHOLE");
    expect(prompts).toHaveLength(2);
  });
});

describe("a withheld $0 Ask's continuity summary send", () => {
  it("is priced by its own strict spec and the lane's pin, never by the lane's receipt", async () => {
    const projectRoot = reapMk(join(tmpdir(), "claudexor-withheld-summary-"));
    const filler = "f".repeat(5 * 1024);
    const turn = (id: string) => ({ id, prompt: filler, outputText: filler });
    // Four long turns overflow the packet budget, so the real consumer sends the summary pass.
    const req: ContinuityRequest = {
      lane: { harness: "lane-b", profileId: null },
      priorTurns: ["t1", "t2", "t3", "t4"].map(turn),
      laneCheckpointTurnId: null,
      nativeResumeAvailable: false,
      priorHeadLane: { harness: "lane-a", profileId: null },
      activePlan: null,
      anchor: null,
    };
    const seen: unknown[] = [];
    for (const authPreference of ["subscription", "auto"] as const)
      await resolveContinuitySummary({
        req,
        threadId: `th-withheld-${authPreference}`,
        projectRoot,
        cwd: projectRoot,
        adapter: answeringLane("lane-b", "S", []),
        credentialProfile: null,
        authPreference,
        laneEnv: {},
        envInheritance: "clean",
        processing: { processing_cost_basis: { nativeMode: null, kind: "included", source: "x" } },
        processingAdmission: (spec) => {
          seen.push([spec.extra["routeBillingKnowledge"], spec.processing_cost_basis?.kind]);
        },
        diagnosticGeneration: "forbidden",
        quotaAdmission: { profile: null, pinnedNative: true },
      });
    // Only the pinned login's strict subscription spawn is included: "auto" may reach a key.
    expect(seen).toEqual([
      ["subscription_entitlement", "included"],
      ["unknown", "unknown"],
    ]);
  });
});

/**
 * A `family/<key>` lane keeps its family, effort and paid choice on the summary
 * send: the summary's own account resolves the member only when a summary is
 * really sent (cache miss), an unresolvable family keeps the mechanical
 * collapse without any send, and a cache hit prepares and sends nothing.
 */
describe("a family/<key> lane's continuity summary send", () => {
  const filler = "f".repeat(5 * 1024);
  const turn = (id: string) => ({ id, prompt: filler, outputText: filler });
  const req = (): ContinuityRequest => ({
    lane: { harness: "carrier", profileId: null },
    priorTurns: ["t1", "t2", "t3", "t4"].map(turn),
    laneCheckpointTurnId: null,
    nativeResumeAvailable: false,
    priorHeadLane: { harness: "lane-a", profileId: null },
    activePlan: null,
    anchor: null,
  });
  /** A model-id effort carrier (no modelRequirement) with a recordable catalog. */
  const carrier = (listed: boolean) => {
    const prepared: Array<{
      model: string | null;
      effort: string | null;
      allowPaid?: boolean;
      profile?: string;
      diagnosticGeneration?: string;
    }> = [];
    const sent: Array<{
      model: string | null;
      native: string | null | undefined;
      profile?: string;
    }> = [];
    const adapter: HarnessAdapter = {
      ...manifestFor("carrier"),
      effortParameter: "--model",
      prepareProcessing: async (spec) => {
        const profile = spec.credentialProfile?.profile_id;
        prepared.push({
          model: spec.model,
          effort: spec.effort,
          allowPaid: spec.allowPaid,
          ...(profile ? { profile } : {}),
          ...(spec.diagnosticGeneration ? { diagnosticGeneration: spec.diagnosticGeneration } : {}),
        });
        if (!listed)
          throw new ModelFamilyUnresolvedError(
            `model family selector "${spec.model}" was refused before the task was sent: the account listed no models`,
          );
        // Account "b" lists no High: its own list places "high" on Medium.
        const level = profile === "b" ? "grok-4.7-medium" : "grok-4.7-high";
        const native = spec.allowPaid === false ? level : `${level}-fast`;
        return {
          model: native,
          receipt: {
            requested: spec.preference ?? null,
            submitted: spec.allowPaid === false ? "standard" : "fast",
            submittedNative: native,
            observed: "unknown",
            observedNative: [],
            reason: null,
            source: "fixture",
          } satisfies ProcessingReceipt,
          costBasis: { nativeMode: native, kind: "unknown", source: "fixture" },
        };
      },
      async *run(spec) {
        const profile = spec.credential_profile?.profile_id;
        sent.push({
          model: spec.model_hint,
          native: spec.processing?.submittedNative,
          ...(profile ? { profile } : {}),
        });
        const ts = new Date().toISOString();
        yield { type: "message", session_id: spec.session_id, ts, text: "S", final: true } as never;
        yield { type: "completed", session_id: spec.session_id, ts } as never;
      },
    };
    return { adapter, prepared, sent };
  };
  const inputs = (adapter: HarnessAdapter, projectRoot: string, threadId: string) => ({
    req: req(),
    threadId,
    projectRoot,
    cwd: projectRoot,
    adapter,
    model: "family/grok-4.7",
    effort: "high",
    credentialProfile: null,
    authPreference: "auto" as const,
    laneEnv: {},
    envInheritance: "clean" as const,
    processing: { processing_preference: "fast" as const, processing_allow_paid: false },
  });

  it("cache miss, unread family: no default send, the mechanical collapse stays", async () => {
    const projectRoot = reapMk(join(tmpdir(), "claudexor-family-summary-"));
    const lane = carrier(false);
    const resolved = await resolveContinuitySummary(inputs(lane.adapter, projectRoot, "th-unread"));
    expect(resolved).toBeNull();
    expect(lane.prepared).toEqual([{ model: "family/grok-4.7", effort: "high", allowPaid: false }]);
    expect(lane.sent).toEqual([]);
  });

  it("a run that forbids diagnostic generation keeps it on the member's catalog read", async () => {
    const projectRoot = reapMk(join(tmpdir(), "claudexor-family-summary-"));
    const lane = carrier(true);
    const resolved = await resolveContinuitySummary({
      ...inputs(lane.adapter, projectRoot, "th-forbidden"),
      diagnosticGeneration: "forbidden",
    });
    expect(resolved?.text).toBe("S");
    expect(lane.prepared).toEqual([
      {
        model: "family/grok-4.7",
        effort: "high",
        allowPaid: false,
        diagnosticGeneration: "forbidden",
      },
    ]);
    expect(lane.sent).toEqual([{ model: "family/grok-4.7", native: "grok-4.7-high" }]);
  });

  it("cache hit: no extra preparation and no send", async () => {
    const projectRoot = reapMk(join(tmpdir(), "claudexor-family-summary-"));
    const first = carrier(true);
    const resolved = await resolveContinuitySummary(inputs(first.adapter, projectRoot, "th-hit"));
    expect(resolved?.text).toBe("S");
    expect(first.prepared).toEqual([
      { model: "family/grok-4.7", effort: "high", allowPaid: false },
    ]);
    expect(first.sent).toEqual([{ model: "family/grok-4.7", native: "grok-4.7-high" }]);
    const lane = carrier(true);
    const again = await resolveContinuitySummary(inputs(lane.adapter, projectRoot, "th-hit"));
    expect(again?.text).toBe("S");
    expect(lane.prepared).toEqual([]);
    expect(lane.sent).toEqual([]);
  });

  /** Account b, the account a summary send runs on in the receipt cases below. */
  const accountB = CredentialProfile.parse({
    profile_id: "b",
    harness_id: "carrier",
    display_name: "b",
    credential_kind: "config_dir_login",
    isolation_locator: join(tmpdir(), "claudexor-family-summary-b"),
  });
  /** A routing-time receipt handed by the caller, prepared on ANOTHER account (a). */
  const receiptFromA: ProcessingReceipt = {
    requested: null,
    submitted: null,
    submittedNative: "grok-4.7-high",
    observed: "unknown",
    observedNative: [],
    reason: null,
    source: "fixture",
  };
  const spentOnB = (models: string[]): QuotaSnapshot =>
    ({
      subject: {
        harness: "carrier",
        credential_route: "vendor_native",
        subject_id: "b",
        plan_label: null,
      },
      constraints: [
        {
          id: "cooldown-b",
          label: "model cooldown",
          used_ratio: null,
          window_seconds: null,
          resets_at: null,
          cooldown_until: "2099-01-01T00:00:00.000Z",
          applies_to_models: models,
        },
      ],
      source: "cursor_rate_limit",
      observed_at: new Date().toISOString(),
      freshness: "fresh",
    }) as QuotaSnapshot;

  it.each([
    { name: "no quota source", spent: null, allowed: true },
    { name: "spent own member", spent: "grok-4.7-medium", allowed: false },
    { name: "spent previous member", spent: "grok-4.7-high", allowed: true },
  ])(
    "prepares the family on account b and checks its own member ($name)",
    async ({ spent, allowed }) => {
      const projectRoot = reapMk(join(tmpdir(), "claudexor-family-summary-"));
      const lane = carrier(true);
      const resolved = await resolveContinuitySummary({
        ...inputs(lane.adapter, projectRoot, "th-foreign"),
        credentialProfile: accountB,
        processing: { processing: receiptFromA, processing_allow_paid: false },
        ...(spent ? { quotaSnapshots: () => [spentOnB([spent])] } : {}),
      });
      expect(lane.prepared).toEqual([
        { model: "family/grok-4.7", effort: "high", allowPaid: false, profile: "b" },
      ]);
      if (!allowed) {
        expect(resolved).toBeNull();
        expect(lane.sent).toEqual([]);
        return;
      }
      expect(resolved?.text).toBe("S");
      expect(lane.sent).toEqual([
        { model: "family/grok-4.7", native: "grok-4.7-medium", profile: "b" },
      ]);
    },
  );

  it("keys the default subject's member by the lane's declared route, never hiding its own limit (#121)", async () => {
    const projectRoot = reapMk(join(tmpdir(), "claudexor-family-summary-"));
    const cooled = (route: "vendor_native" | "managed_api_key") =>
      ({
        ...spentOnB(["grok-4.7-high"]),
        subject: {
          harness: "carrier",
          credential_route: route,
          subject_id: null,
          plan_label: null,
        },
      }) as QuotaSnapshot;
    const send = async (
      thread: string,
      route: "vendor_native" | "managed_api_key",
      lane: Parameters<typeof summaryRouteFacts>[0],
    ) => {
      const fixture = carrier(true);
      const resolved = await resolveContinuitySummary({
        ...inputs(fixture.adapter, projectRoot, thread),
        authPreference: "api_key",
        ...summaryRouteFacts(lane, () => [cooled(route)]),
      });
      return { resolved, sent: fixture.sent };
    };
    const lane = (authModes?: Array<"local_session" | "api_key">) =>
      ({ authRouteEstimate: null, authModes, quotaAdmission: { profile: null } }) as never;
    // Positive: an explicit api_key send on a lane that declares keys is not held by the session's cooldown.
    const keyed = await send("th-keyed", "vendor_native", lane(["local_session", "api_key"]));
    expect(keyed.resolved?.text).toBe("S");
    expect(keyed.sent).toEqual([{ model: "family/grok-4.7", native: "grok-4.7-high" }]);
    // Negative: the key's own cooldown refuses it; an unknown declaration or a native-only lane
    // (where api_key names no route) keeps every route's limit.
    for (const [thread, route, modes] of [
      ["th-key-spent", "managed_api_key", ["local_session", "api_key"]],
      ["th-unknown", "vendor_native", undefined],
      ["th-native-only", "vendor_native", ["local_session"]],
    ] as const) {
      const refused = await send(thread, route, lane(modes && [...modes]));
      expect(refused.resolved).toBeNull();
      expect(refused.sent).toEqual([]);
    }
  });

  it("a native id is prepared here at the attempt's level, never sent on a caller's receipt", async () => {
    const native = carrier(true);
    await summarizeThreadPrefix({
      ...params(native.adapter, { model: "grok-4.7-high", effort: "low" }),
      processing: { processing: receiptFromA },
    });
    expect(native.prepared).toEqual([{ model: "grok-4.7-high", effort: "low" }]);
    // The fixture's own preparation for this send, not the caller's receipt (a's).
    expect(native.sent).toEqual([{ model: "grok-4.7-high", native: "grok-4.7-high-fast" }]);
  });

  it("cancelled during the member's catalog read: that read is told, nothing is admitted or sent", async () => {
    const projectRoot = reapMk(join(tmpdir(), "claudexor-family-summary-"));
    const lane = carrier(true);
    const controller = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    const prepare = lane.adapter.prepareProcessing!;
    lane.adapter.prepareProcessing = async (spec) => {
      signals.push(spec.abortSignal);
      controller.abort();
      return prepare(spec);
    };
    const steps: string[] = [];
    const resolved = await resolveContinuitySummary({
      ...inputs(lane.adapter, projectRoot, "th-cancel"),
      signal: controller.signal,
      processingAdmission: () => {
        steps.push("admission");
      },
      physicalDispatchStarted: () => {
        steps.push("dispatch");
      },
    });
    expect(resolved).toBeNull();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(lane.sent).toEqual([]);
    expect(steps).toEqual([]);
  });
});

describe("the summary send names the current attempt's model and effort (W2 item 7)", () => {
  const family = { ...manifestFor("carrier"), effortParameter: "--model" } as HarnessAdapter;
  const run = { models: { carrier: "grok-4.7-high" }, effort: "high" };

  it("a fallback from the run's native id to a family names the family at the attempt's level", () => {
    expect(
      continuitySummaryModel(family, run, "carrier", {
        model_hint: "family/grok-4.7",
        effort_hint: "low",
      }),
    ).toEqual({ model: "family/grok-4.7", effort: "low" });
  });

  it("a fallback from the run's family to a native id names that id at the attempt's level", () => {
    const familyRun = { models: { carrier: "family/grok-4.7" }, effort: "high" };
    expect(
      continuitySummaryModel(family, familyRun, "carrier", {
        model_hint: "grok-4.7-low",
        effort_hint: "high",
      }),
    ).toEqual({ model: "grok-4.7-low", effort: "high" });
    // Without the attempt's own facts the run's request still stands.
    expect(continuitySummaryModel(family, familyRun, "carrier")).toEqual({
      model: "family/grok-4.7",
      effort: "high",
    });
  });
});

describe("continuity summary enforces singleNativeDispatch through admitCurrentProfileDispatch", () => {
  it("sets spec.extra.singleNativeDispatch = true on the summary adapter call", async () => {
    const seen: boolean[] = [];
    const adapter: HarnessAdapter = {
      ...manifestFor("agy"),
      async *run(spec) {
        seen.push(spec.extra["singleNativeDispatch"] === true);
        const ts = new Date().toISOString();
        yield {
          type: "message",
          session_id: spec.session_id,
          ts,
          text: "Summary.",
          final: true,
        } as never;
        yield { type: "completed", session_id: spec.session_id, ts } as never;
      },
    };
    const out = await summarizeThreadPrefix(params(adapter));
    expect(out).toBe("Summary.");
    expect(seen).toEqual([true]);
  });
});
