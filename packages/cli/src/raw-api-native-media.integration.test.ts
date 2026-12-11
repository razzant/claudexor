/**
 * Native media through the production path: the real Orchestrator, admission
 * and raw adapter talk to a LOCAL OpenRouter-shaped endpoint, so what was sent
 * is read from the wire. The built-CLI canary covers native part byte fidelity;
 * this suite distinguishes transport outcomes, retries and continuation.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRawApiAdapter, type RawApiMediaWire } from "@claudexor/harness-raw-api";
import { ArtifactStore } from "@claudexor/artifact-store";
import { Orchestrator, type ThreadContinuityContext } from "@claudexor/orchestrator";
import { RunFailure, type Attachment, type HarnessEvent } from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import { attachmentTypeFor } from "./local-attachment.js";
import {
  KEY_ENV,
  attemptRecord,
  committed,
  ownedDir,
  removeOwnedDirs,
  startLoopback,
  telemetryRecord,
  type Loopback,
} from "./test-support/raw-api-loopback.js";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

let provider: Loopback;
beforeAll(async () => {
  provider = await startLoopback();
});
afterAll(async () => {
  await provider.stop();
});
beforeEach(() => {
  provider.reset();
  process.env[KEY_ENV] = "sk-contract";
});
afterEach(() => {
  delete process.env[KEY_ENV];
  removeOwnedDirs();
});

const openrouter = (mediaWire?: RawApiMediaWire) =>
  createRawApiAdapter({
    id: "openrouter",
    providerFamily: "unknown",
    baseUrl: provider.baseUrl,
    keyEnv: KEY_ENV,
    defaultModel: "vendor/big",
    ...(mediaWire ? { mediaWire } : {}),
  });

/** An immutable resource as the daemon resolves it, typed by the CLI's table. */
function resource(name: string, bytes: Buffer): Attachment {
  const dir = ownedDir("claudexor-native-media-");
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return {
    resource_id: `res-${name}`,
    kind: "file",
    mime: attachmentTypeFor(name).mime,
    name,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    size_bytes: bytes.length,
    path,
  };
}

const ask = (
  adapter: ReturnType<typeof openrouter>,
  attachments: Attachment[],
  signal?: AbortSignal,
  onHarnessEvent?: (event: HarnessEvent) => void,
) => {
  const root = noProjectRepoRoot();
  mkdirSync(root, { recursive: true });
  return new Orchestrator({ registry: new Map([[adapter.id, adapter]]), reviewers: [] }).run({
    repoRoot: root,
    prompt: "What plays when the cut happens?",
    mode: "ask",
    contextMode: "off",
    harnesses: [adapter.id],
    attachments,
    ...(signal ? { signal } : {}),
    ...(onHarnessEvent ? { onHarnessEvent } : {}),
  });
};

const MP4 = Buffer.from([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0xff, 0x80,
]);
describe("native media on an explicitly chosen OpenRouter lane", () => {
  it("does not re-send a media request whose connection dropped after the POST began", async () => {
    provider.answers = [{ drop: true }, { text: "a second paid answer" }];
    const result = await ask(openrouter("openrouter"), [resource("clip.mp4", MP4)]);
    expect(result.lifecycle).toBe("failed");
    // One POST: no transient retry on the same key and no move to another account.
    expect(provider.posts).toHaveLength(1);
    const failure = RunFailure.parse(
      new ArtifactStore(result.runDir).readYaml(join(result.runDir, "final", "failure.yaml")),
    );
    expect(failure.code).toBe("delivery_unknown");
    expect(failure.requestRefusal).toEqual({
      kind: "delivery_unknown",
      source: "raw_api_post",
      reason: "network",
    });
  });

  it.each([307, 421])("prohibits internal fetch replay after HTTP %i", async (status) => {
    provider.answers = [{ status, location: "/api/v1/replayed" }, { text: "a replay" }];
    const result = await ask(openrouter("openrouter"), [resource("clip.mp4", MP4)]);
    expect(result.lifecycle).toBe("failed");
    expect(provider.posts).toHaveLength(1);
    const failure = RunFailure.parse(
      new ArtifactStore(result.runDir).readYaml(join(result.runDir, "final/failure.yaml")),
    );
    expect(failure.requestRefusal).toMatchObject({ kind: "delivery_unknown", http_status: status });
  });

  it("a stop while consuming the prepared receipt sends zero POSTs and carries no billing warning", async () => {
    const stop = new AbortController();
    const result = await ask(
      openrouter("openrouter"),
      [resource("clip.mp4", MP4)],
      stop.signal,
      (ev) => {
        if (ev.payload?.["native_media_prepared"]) stop.abort();
      },
    );
    expect(provider.posts).toHaveLength(0);
    expect(result.lifecycle).toBe("cancelled");
    expect(result.summary).not.toContain("may have been processed and billed");
    expect(existsSync(join(result.runDir, "final/failure.yaml"))).toBe(false);
  });

  it.each(["user_cancelled", "wall_clock_exceeded", "run_deadline_expired"] as const)(
    "%s after the complete upload keeps cancellation and says to check billing before retrying",
    async (reason) => {
      const stop = new AbortController();
      provider.answers = [{ hold: () => stop.abort(reason) }];
      const result = await ask(openrouter("openrouter"), [resource("clip.mp4", MP4)], stop.signal);
      expect(provider.posts).toHaveLength(1);
      expect(result).toMatchObject({ lifecycle: "cancelled", facts: { reason } });
      expect(result.summary).toContain("may have been processed and billed");
      const failure = RunFailure.parse(
        new ArtifactStore(result.runDir).readYaml(join(result.runDir, "final/failure.yaml")),
      );
      expect(failure).toMatchObject({ category: "cancelled", code: "delivery_unknown" });
      expect(failure.nextActions.join(" ")).toContain(
        "Check the provider's activity log before running it again",
      );
    },
  );

  it.each([false, true])(
    "Agent convergence keeps the deadline and warns only after dispatch (dispatched: %s)",
    async (dispatched) => {
      const adapter = openrouter("openrouter");
      const stop = new AbortController();
      const deadline = () => stop.abort("wall_clock_exceeded");
      provider.answers = [{ hold: deadline }];
      const result = await new Orchestrator({
        registry: new Map([[adapter.id, adapter]]),
        reviewers: [],
      }).run({
        repoRoot: committed(),
        prompt: "Update the heading based on the attached clip",
        mode: "agent",
        attempts: 2,
        review: false,
        harnesses: [adapter.id],
        attachments: [resource("clip.mp4", MP4)],
        signal: stop.signal,
        onHarnessEvent: (ev) => {
          if (!dispatched && ev.payload?.["native_media_prepared"]) deadline();
        },
      });
      expect(provider.posts).toHaveLength(dispatched ? 1 : 0);
      expect(result).toMatchObject({
        lifecycle: "cancelled",
        facts: { reason: "wall_clock_exceeded" },
      });
      const failure = RunFailure.parse(
        new ArtifactStore(result.runDir).readYaml(join(result.runDir, "final/failure.yaml")),
      );
      expect(failure.category).toBe("cancelled");
      if (dispatched) {
        expect(failure).toMatchObject({
          code: "delivery_unknown",
          requestRefusal: { kind: "delivery_unknown", reason: "aborted" },
          safeMessage: expect.stringContaining("wall_clock_exceeded"),
        });
        expect(failure.nextActions.join(" ")).toContain("Check the provider's activity log");
        expect(failure.nextActions.join(" ")).not.toContain("Increase --max-seconds");
        expect(readFileSync(join(result.runDir, "final/summary.md"), "utf8")).toContain(
          "may have been processed and billed",
        );
      } else {
        expect(failure.requestRefusal).toBeUndefined();
        expect(failure.nextActions.join(" ")).not.toContain("Check the provider's activity log");
      }
    },
  );

  it("does not re-send a media request answered 502 after its upload, while a text request still retries", async () => {
    provider.answers = [{ status: 502 }, { text: "a second paid answer" }];
    const media = await ask(openrouter("openrouter"), [resource("clip.mp4", MP4)]);
    expect(media.lifecycle).toBe("failed");
    expect(provider.posts).toHaveLength(1);
    const failure = RunFailure.parse(
      new ArtifactStore(media.runDir).readYaml(join(media.runDir, "final", "failure.yaml")),
    );
    expect(failure.requestRefusal).toMatchObject({ reason: "http_status", http_status: 502 });

    provider.reset();
    provider.answers = [{ status: 502 }, { text: "answered on retry" }];
    const text = await ask(openrouter("openrouter"), []);
    expect(text.lifecycle).not.toBe("failed");
    expect(provider.posts).toHaveLength(2);
  });

  it("does not re-send a media request whose HTTP 200 answer carried a provider error, while a text request still retries", async () => {
    provider.answers = [
      { providerErrorType: "timeout", cost: 0.42 },
      { text: "a second paid answer" },
    ];
    const media = await ask(openrouter("openrouter"), [resource("clip.mp4", MP4)]);
    expect(media.lifecycle).toBe("failed");
    expect(provider.posts).toHaveLength(1);
    const failure = RunFailure.parse(
      new ArtifactStore(media.runDir).readYaml(join(media.runDir, "final", "failure.yaml")),
    );
    expect(failure.requestRefusal).toMatchObject({ reason: "provider_error" });

    provider.reset();
    provider.answers = [{ providerErrorType: "timeout" }, { text: "answered on retry" }];
    const text = await ask(openrouter("openrouter"), []);
    expect(text.lifecycle).not.toBe("failed");
    expect(provider.posts).toHaveLength(2);
  });

  it("refuses media on a connection without the media wire and sends nothing", async () => {
    const result = await ask(openrouter(), [resource("clip.mp4", MP4)]);
    expect(result.lifecycle).toBe("failed");
    expect(provider.posts).toEqual([]);
  });
});

describe("a second question about an attached file in the same conversation (INV-137)", () => {
  it("carries the first turn's text record inline on a lane that opens no files, without re-attaching the file", async () => {
    const adapter = openrouter("openrouter");
    const root = noProjectRepoRoot();
    mkdirSync(root, { recursive: true });
    const priorTurns: ThreadContinuityContext["priorTurns"] = [];
    const checkpoints: ThreadContinuityContext["laneCheckpoints"] = [];
    const kinds: Record<string, string> = {};
    // The daemon's per-turn wiring (packages/cli/src/thread-continuity-context.ts).
    const turn = async (turnId: string, prompt: string, attachments: Attachment[]) => {
      const result = await new Orchestrator({
        registry: new Map([[adapter.id, adapter]]),
        reviewers: [],
      }).run({
        repoRoot: root,
        prompt,
        mode: "ask",
        contextMode: "off",
        harnesses: [adapter.id],
        attachments,
        threadId: "th-media",
        threadContinuity: {
          turnId,
          profileId: null,
          priorTurns: [...priorTurns],
          laneCheckpoints: checkpoints.map((c) => ({ ...c })),
        },
        onContinuityResolved: (id, disclosure) => {
          kinds[id] = disclosure.kind;
        },
      });
      expect(result.lifecycle).not.toBe("failed");
      priorTurns.push({ id: turnId, prompt, runId: result.runId });
      return result;
    };

    provider.answers = [{ text: "FIRST-ANSWER: the music starts at 4.5 s, after the cut" }];
    await turn("t1", "QUESTION-ONE: what plays when the cut happens?", [resource("clip.mp4", MP4)]);
    const second = await turn("t2", "QUESTION-TWO: and how long after the flash?", []);

    expect(provider.posts).toHaveLength(2);
    expect(kinds).toEqual({ t1: "fresh", t2: "packet" });
    const content = provider.posts[1]!.body.messages.at(-1).content;
    // Text only: the video's bytes are not sent again.
    expect(typeof content).toBe("string");
    expect(content).not.toContain(MP4.toString("base64"));
    // The record first, the new question last and named as the one to answer.
    expect(
      content.endsWith(
        "## The question to answer now\n\nQUESTION-TWO: and how long after the flash?",
      ),
    ).toBe(true);
    expect(content.indexOf("QUESTION-ONE: what plays when the cut happens?")).toBeLessThan(
      content.indexOf("FIRST-ANSWER: the music starts at 4.5 s, after the cut"),
    );
    expect(content.indexOf("FIRST-ANSWER: the music starts at 4.5 s, after the cut")).toBeLessThan(
      content.indexOf("QUESTION-TWO"),
    );
    expect(content).toContain("Files attached to earlier turns are not attached again");
    // No pointer to a file this lane cannot open; the record itself is kept.
    expect(content).not.toContain("THREAD.md");
    expect(existsSync(join(second.runDir, "context", "THREAD.md"))).toBe(true);
    expect(readFileSync(join(second.runDir, "context", "THREAD.md"), "utf8")).toContain(
      "FIRST-ANSWER",
    );
  });
});

describe("a provider's explicit refusal ends the request where it was answered", () => {
  const PATCH =
    "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# repo\n+# raw\n";
  const BAD =
    "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# not the content\n+# raw\n";
  const WORDS = "I can't help with editing this file.";
  // A raw lane has one API-key route: saved API-key rows are pin targets, never
  // rotation candidates (account-pool.ts, INV-061), so what could repeat the
  // request here is another convergence round or a transient retry. Account
  // rotation is covered on a two-subscription pool in the orchestrator suite.
  const lane = () =>
    createRawApiAdapter({
      id: "openrouter",
      providerFamily: "unknown",
      baseUrl: provider.baseUrl,
      keyEnv: KEY_ENV,
      defaultModel: "vendor/big",
      providerUsageCostUnit: "usd",
    });

  const agent = (adapter: ReturnType<typeof lane>) =>
    new Orchestrator({ registry: new Map([[adapter.id, adapter]]), reviewers: [] }).run({
      repoRoot: committed(),
      prompt: "Update the heading",
      mode: "agent",
      attempts: 2,
      review: false,
      harnesses: [adapter.id],
    });

  it("control: a patch that does not apply gets the second round, a second POST", async () => {
    provider.answers = [
      { patch: BAD, cost: 0.002 },
      { patch: PATCH, cost: 0.002 },
    ];
    const result = await agent(lane());
    expect(result.lifecycle, result.summary).toBe("succeeded");
    expect(provider.posts).toHaveLength(2);
  });

  it("a refused patch request is sent once: no second round or retry, with its words and cost kept", async () => {
    provider.answers = [
      { refusal: WORDS, cost: 0.0042 },
      { patch: PATCH, cost: 0.002 },
      { patch: PATCH, cost: 0.002 },
    ];
    const result = await agent(lane());
    // One POST: a refusal is the provider's answer, not a correctable proposal
    // or a transient failure.
    expect(provider.posts).toHaveLength(1);
    expect(result.lifecycle).toBe("failed");
    const failure = RunFailure.parse(
      new ArtifactStore(result.runDir).readYaml(join(result.runDir, "final/failure.yaml")),
    );
    expect(failure).toMatchObject({
      category: "harness_error",
      code: "provider_refused",
      requestRefusal: {
        kind: "provider_refused",
        source: "raw_api_answer",
        cause: "explicit_refusal",
      },
    });
    // The bounded diagnostic states the outcome; the provider's words are the
    // retained answer, stored apart from it.
    expect(failure.safeMessage).not.toContain(WORDS);
    expect(failure.nextActions.join(" ")).toContain("final/retained-output.md");
    expect(readFileSync(join(result.runDir, "final/retained-output.md"), "utf8")).toContain(WORDS);
    // The answered request's usage and declared cost are the run's.
    expect(result.spendUsd).toBeCloseTo(0.0042);
    expect(attemptRecord(result.runDir)).toContain("cost_usd: 0.0042");
    const usage = telemetryRecord(result.runDir).attempts.find((a) => a.attempt_id === "a01");
    expect(usage?.usage).toMatchObject({ input_tokens: 10, output_tokens: 10 });
  });

  it("an Ask answered by a refusal succeeds with the refusal as its answer, sent once", async () => {
    provider.answers = [{ refusal: WORDS, cost: 0.0042 }, { text: "a second paid answer" }];
    const adapter = lane();
    const root = noProjectRepoRoot();
    mkdirSync(root, { recursive: true });
    const result = await new Orchestrator({
      registry: new Map([[adapter.id, adapter]]),
      reviewers: [],
    }).run({
      repoRoot: root,
      prompt: "What is in the file?",
      mode: "ask",
      contextMode: "off",
      harnesses: [adapter.id],
    });
    expect(result.lifecycle, result.summary).toBe("succeeded");
    expect(provider.posts).toHaveLength(1);
    expect(readFileSync(join(result.runDir, "final/answer.md"), "utf8")).toContain(WORDS);
  });
});
