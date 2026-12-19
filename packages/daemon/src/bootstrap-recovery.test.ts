import { InteractionStore } from "./store/test-support/fixtures/legacy/daemon/interactions.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableJournal } from "./store/test-support/fixtures/legacy/journal/index.js";
import { afterEach, describe, expect, it } from "vitest";
import { CommandStore } from "./store/test-support/fixtures/legacy/daemon/command-store.js";
import type { InteractionContext } from "./interactions.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function journalRoot(name: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `claudexor-${name}-`)));
  roots.push(root);
  return join(root, "journal");
}

function pendingInteraction(): InteractionContext {
  return {
    runId: "run-restart",
    taskId: "task-restart",
    attemptId: "a01",
    harnessId: "claude",
    request: {
      interaction_id: "question",
      source_tool: "AskUserQuestion",
      delivery: "blocking",
      questions: [],
    },
    requestedAt: "2026-08-13T00:00:00.000Z",
    timeoutAt: null,
  };
}

describe("bootstrap replay and deferred recovery", () => {
  it("constructs CommandStore by replay only, then interrupts active commands explicitly", () => {
    const root = journalRoot("command-prepare");
    const writer = new DurableJournal({ rootDir: root, partition: "global" });
    const first = new CommandStore(writer);
    first.accept({
      id: "job-queued",
      params: { prompt: "keep queued during preparation" },
      idempotencyKey: "queued",
      clientId: "test",
    });
    writer.close();

    const replay = new DurableJournal({ rootDir: root, partition: "global" });
    const before = replay.records().length;
    const prepared = new CommandStore(replay);
    expect(prepared.get("job-queued")?.state).toBe("queued");
    expect(replay.records()).toHaveLength(before);

    prepared.recoverAfterStartup();
    expect(prepared.get("job-queued")?.state).toBe("interrupted");
    expect(replay.records()).toHaveLength(before + 1);
    prepared.recoverAfterStartup();
    expect(replay.records()).toHaveLength(before + 1);
    replay.close();
  });

  it.each(["disabled", "finite"] as const)(
    "replays pending questions and interrupts them only at activation (%s timeout)",
    (kind) => {
      const root = journalRoot("interaction-prepare");
      const writer = new DurableJournal({ rootDir: root, partition: "global" });
      const first = new InteractionStore(writer);
      const timeoutAt = kind === "finite" ? new Date(Date.now() + 60_000).toISOString() : null;
      first.request(
        timeoutAt === null
          ? pendingInteraction()
          : {
              runId: "run-restart",
              taskId: "task",
              attemptId: "a01",
              harnessId: "test",
              request: {
                interaction_id: "question",
                source_tool: "AskUserQuestion",
                questions: [],
              },
              requestedAt: new Date().toISOString(),
              timeoutAt,
            },
      );
      writer.close();

      const replay = new DurableJournal({ rootDir: root, partition: "global" });
      const before = replay.records().length;
      const prepared = new InteractionStore(replay);
      expect(prepared.pendingForRun("run-restart")).toMatchObject([
        { interactionId: "question", timeoutAt },
      ]);
      expect(replay.records()).toHaveLength(before);

      prepared.recoverAfterStartup();
      expect(prepared.pendingForRun("run-restart")).toEqual([]);
      expect(prepared.status("run-restart", "question")).toBe("resolved");
      expect(replay.records()).toHaveLength(before + 1);
      expect(replay.records().at(-1)).toMatchObject({
        type: "interaction.resolved",
        payload: { runId: "run-restart", interactionIds: ["question"], terminal: "interrupted" },
      });
      prepared.recoverAfterStartup();
      expect(replay.records()).toHaveLength(before + 1);
      replay.close();
    },
  );
});
