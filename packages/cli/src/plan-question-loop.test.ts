import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTROL_PROTOCOL_MAJOR, PlanQuestion } from "@claudexor/schema";
import {
  collectPlanAnswers,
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
const detail = {
  planReadiness: { state: "needs_answers", questionCount: 1 },
  planQuestions: [single],
};

/** A scripted IO answering each prompt in sequence. */
function scriptedIo(answers: string[]): PlanAnswerIo {
  let i = 0;
  return { question: () => Promise.resolve(answers[i++] ?? "") };
}

describe("collectPlanAnswers", () => {
  it.each([
    [
      ["1", "2,3", "fast"],
      "1. Which database?\n   → Postgres\n2. Which features?\n   → Billing, Search\n3. Any constraints?\n   → fast",
    ],
    [
      ["2", "1,3", "must run offline"],
      "1. Which database?\n   → SQLite\n2. Which features?\n   → Auth, Search\n3. Any constraints?\n   → must run offline",
    ],
    [["02", "", "offline"], "1. Which database?\n   → SQLite\n2. Any constraints?\n   → offline"],
    [["1,2", "", ""], "1. Which database?\n   → 1,2"],
    [["whatever is cheapest", "", ""], "1. Which database?\n   → whatever is cheapest"],
    [["1Password is required", "", ""], "1. Which database?\n   → 1Password is required"],
    [["9", "", ""], "1. Which database?\n   → 9"],
  ] as const)("pairs each displayed plan question with its answer %#", async (answers, body) => {
    let shown = "";
    const prompts: string[][] = [];
    const output = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      shown += String(chunk);
      return true;
    });
    try {
      const prompt = await collectPlanAnswers([single, multi, text], {
        question: async () => {
          prompts.push(shown.split("\n").filter((line) => line.startsWith("? ")));
          shown = "";
          return answers[prompts.length - 1] ?? "";
        },
      });
      expect(prompts).toEqual([
        ["? Which database?"],
        ["? Which features?  (choose one or more)"],
        ["? Any constraints?  (free text)"],
      ]);
      expect(prompt).toBe(
        `Here are my answers to the plan's open questions:\n\n${body}\n\nPlease revise the plan with these answers and re-list any questions that remain open.`,
      );
    } finally {
      output.mockRestore();
    }
  });
  it.each(["", "   "])(
    "skipping EVERY question returns null (nothing to submit) %#",
    async (blank) => {
      expect(await collectPlanAnswers([single, text], scriptedIo([blank, ""]))).toBeNull();
    },
  );

  it("partial answers: skipped questions are omitted, answered ones kept", async () => {
    const prompt = await collectPlanAnswers([single, multi, text], scriptedIo(["", "1", ""]));
    expect(prompt).not.toBeNull();
    expect(prompt).toContain("→ Auth");
    expect(prompt).not.toContain("Which database?");
    expect(prompt).not.toContain("Any constraints?");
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
      if (path === "/v2/operations") {
        return Response.json({ protocolMajor: CONTROL_PROTOCOL_MAJOR, operations: [] });
      }
      if (path === "/v2/threads/thread-a/turns" && init.method === "POST") {
        return Response.json({ jobId: "job", runId: null, runDir: null }, { status: 202 });
      }
      throw new Error(`Unexpected fixture address ${path}`);
    });
    vi.stubGlobal("fetch", fetchFixture);
    const client = { status: vi.fn().mockResolvedValue({ id: "job", state: "failed" }) };
    const printed = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const result = await runPlanQuestionLoop({
      client: client as never,
      addr,
      threadId: "thread-a",
      runId: "plan-a",
      detail,
      paidBudget: { kind: "finite", maxUsd },
    });
    const text = printed.mock.calls.flat().join("");
    expect(text).toContain("job: job");
    expect(text).not.toContain("claudexor inspect");
    expect(result?.out).toMatchObject({ jobId: "job", status: "failed" });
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

it("a broken follow-up detail directs the reader to the accepted answer turn", async () => {
  vi.spyOn(process, "stdin", "get").mockReturnValue({ isTTY: true } as typeof process.stdin);
  const fetch = vi.fn(async (url: string) => {
    switch (new URL(url).pathname) {
      case "/v2/threads/thread-a/turns":
        return Response.json(
          { jobId: "job-b", runId: "plan-b", runDir: "/fixture/plan-b" },
          { status: 202 },
        );
      case "/v2/runs/plan-b/events":
        return new Response(
          'data: {"run_id":"plan-b","type":"run.completed","payload":{"lifecycle":"succeeded"}}\n\nevent: end\ndata: {}\n\n',
        );
      case "/v2/runs/plan-b":
        return Response.json(
          {
            code: "store_busy",
            message: "busy",
            retryable: true,
            requiredActions: ["Check storage."],
          },
          { status: 503 },
        );
      default:
        throw new Error("unexpected request");
    }
  });
  vi.stubGlobal("fetch", fetch);
  await expect(
    runPlanQuestionLoop({
      client: { status: async () => ({ state: "running" }) } as never,
      addr: { baseUrl: "http://fixture.invalid", token: "synthetic" },
      threadId: "thread-a",
      runId: "plan-a",
      detail,
      paidBudget: { kind: "finite", maxUsd: 0 },
    }),
  ).rejects.toMatchObject({
    code: "store_busy",
    retryable: false,
    context: { jobId: "job-b", runId: "plan-b" },
    requiredActions: [expect.stringContaining("claudexor follow plan-b"), "Check storage."],
  });
  expect(fetch.mock.calls.filter(([url]) => url.endsWith("/turns"))).toHaveLength(1);
});
