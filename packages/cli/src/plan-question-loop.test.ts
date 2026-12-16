import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTROL_PROTOCOL_MAJOR, PlanQuestion } from "@claudexor/schema";
import {
  collectPlanAnswers,
  composePlanAnswerPrompt,
  resolvePlanAnswer,
  runPlanQuestionLoop,
  type PlanAnswerIo,
} from "./plan-question-loop.js";

vi.mock("node:readline/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:readline/promises")>()),
  createInterface: () => ({ question: async () => "1", close: () => undefined }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const q = (
  over: Partial<PlanQuestion> & { id: string; kind: PlanQuestion["kind"] },
): PlanQuestion =>
  PlanQuestion.parse({ prompt: `Q ${over.id}`, options: [], allow_text: false, ...over });

const single = q({
  id: "db",
  kind: "single",
  prompt: "Which database?",
  options: [
    { id: "pg", label: "Postgres" },
    { id: "sqlite", label: "SQLite" },
  ],
});
const multi = q({
  id: "features",
  kind: "multi",
  prompt: "Which features?",
  options: [
    { id: "auth", label: "Auth" },
    { id: "billing", label: "Billing" },
    { id: "search", label: "Search" },
  ],
});
const text = q({ id: "notes", kind: "text", prompt: "Any constraints?", allow_text: true });

describe("resolvePlanAnswer", () => {
  it("single: a numeric pick resolves to ONE option label", () => {
    expect(resolvePlanAnswer(single, "2")).toBe("SQLite");
    expect(resolvePlanAnswer(single, "02")).toBe("SQLite");
  });

  it("single: multiple picks remain honest free text", () => {
    expect(resolvePlanAnswer(single, "1,2")).toBe("1,2");
  });

  it("multi: comma-separated picks resolve to all labels", () => {
    expect(resolvePlanAnswer(multi, "1,3")).toBe("Auth, Search");
  });

  it("text: takes the line verbatim", () => {
    expect(resolvePlanAnswer(text, "must run offline")).toBe("must run offline");
  });

  it("choice question with prose falls back to honest free text", () => {
    expect(resolvePlanAnswer(single, "whatever is cheapest")).toBe("whatever is cheapest");
    expect(resolvePlanAnswer(single, "1Password is required")).toBe("1Password is required");
  });

  it("blank input skips the question (null)", () => {
    expect(resolvePlanAnswer(single, "")).toBeNull();
    expect(resolvePlanAnswer(single, "   ")).toBeNull();
    expect(resolvePlanAnswer(text, "")).toBeNull();
  });

  it("out-of-range numeric is treated as free text, not a crash", () => {
    expect(resolvePlanAnswer(single, "9")).toBe("9");
  });
});

describe("composePlanAnswerPrompt", () => {
  it("numbers each answered question with its resolved answer", () => {
    const prompt = composePlanAnswerPrompt([
      { prompt: "Which database?", answer: "SQLite" },
      { prompt: "Any constraints?", answer: "offline" },
    ]);
    expect(prompt).toContain("1. Which database?");
    expect(prompt).toContain("→ SQLite");
    expect(prompt).toContain("2. Any constraints?");
    expect(prompt).toContain("→ offline");
  });
});

/** A scripted IO answering each prompt in sequence. */
function scriptedIo(answers: string[]): PlanAnswerIo {
  let i = 0;
  return { question: () => Promise.resolve(answers[i++] ?? "") };
}

describe("collectPlanAnswers", () => {
  it("single + multi + text: composes a follow-up prompt with every answer", async () => {
    const prompt = await collectPlanAnswers(
      [single, multi, text],
      scriptedIo(["1", "2,3", "fast"]),
    );
    expect(prompt).not.toBeNull();
    expect(prompt).toContain("→ Postgres");
    expect(prompt).toContain("→ Billing, Search");
    expect(prompt).toContain("→ fast");
  });

  it("skipping EVERY question returns null (nothing to submit)", async () => {
    const prompt = await collectPlanAnswers([single, text], scriptedIo(["", ""]));
    expect(prompt).toBeNull();
  });

  it("partial answers: skipped questions are omitted, answered ones kept", async () => {
    const prompt = await collectPlanAnswers([single, multi, text], scriptedIo(["", "1", ""]));
    expect(prompt).not.toBeNull();
    expect(prompt).toContain("→ Auth");
    expect(prompt).not.toContain("Which database?");
    expect(prompt).not.toContain("Any constraints?");
  });

  it("prompts each question exactly once, in order", async () => {
    const question = vi.fn().mockResolvedValue("");
    await collectPlanAnswers([single, multi, text], { question });
    expect(question).toHaveBeenCalledTimes(3);
  });
});

it.each([0, 1.25])(
  "carries an explicit $%s cap to the follow-up POST without credits",
  async (maxUsd) => {
    const addr = { baseUrl: "http://fixture.invalid", token: "synthetic" };
    vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "standalone");
    vi.spyOn(process, "stdin", "get").mockReturnValue({ isTTY: true } as typeof process.stdin);
    const fetchFixture = vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/v2/runs/plan-a") {
        return Response.json({
          planReadiness: { state: "needs_answers", questionCount: 1 },
          planQuestions: [single],
        });
      }
      if (path === "/v2/operations") {
        return Response.json({ protocolMajor: CONTROL_PROTOCOL_MAJOR, operations: [] });
      }
      if (path === "/v2/threads/thread-a/turns" && init.method === "POST") {
        return Response.json({ jobId: "job", runId: null, runDir: null }, { status: 202 });
      }
      throw new Error(`Unexpected fixture address ${path}`);
    });
    vi.stubGlobal("fetch", fetchFixture);
    const client = { status: vi.fn().mockResolvedValue({ state: "failed" }) };
    await runPlanQuestionLoop({
      client: client as never,
      addr,
      threadId: "thread-a",
      runId: "plan-a",
      interactive: true,
      paidBudget: { kind: "finite", maxUsd },
    });
    const posts = fetchFixture.mock.calls.filter(([, init]) => init.method === "POST");
    expect(posts).toHaveLength(1);
    const body = JSON.parse(String(posts[0]?.[1].body));
    expect(body).toMatchObject({
      mode: "plan",
      answersPlanRunId: "plan-a",
      paidBudget: { kind: "finite", maxUsd },
      prompt: expect.stringContaining("Postgres"),
    });
    expect(body).not.toHaveProperty("creditApproval");
    expect(fetchFixture.mock.calls.filter(([url]) => url.endsWith("/v2/operations"))).toHaveLength(
      maxUsd === 0 ? 0 : 1,
    );
  },
);
