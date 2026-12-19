/** Historical replay/file contract against the sealed legacy reference.
 * SQL serving behavior is covered by store/thread-contract.test.ts. */
import { threadJournal } from "./store/test-support/thread-journal.js";
import { describe, expect, it, vi } from "vitest";
import { ThreadHeadPingEmitter } from "./store/test-support/fixtures/legacy/daemon/thread-head-ping.js";
describe("ThreadHeadPingEmitter", () => {
  it("selects only head pings from mixed history without changing revisions", () => {
    const { journal } = threadJournal();
    const first = new ThreadHeadPingEmitter(journal);
    first.ping({ threadId: "th-a", projectId: null });
    journal.append("unknown.future.history", { text: "unrelated ".repeat(2048) });
    first.ping({ threadId: "th-a", projectId: null });
    const records = vi.spyOn(journal, "records");
    const replay = new ThreadHeadPingEmitter(journal);
    expect(records).toHaveBeenCalledWith(0, ["thread.head.updated"]);
    expect(replay.revision("th-a")).toBe(2);
    records.mockRestore();
    expect(journal.records().map((record) => record.seq)).toEqual([1, 2, 3]);
    journal.close();
  });

  it("emits monotonic per-thread revisions as content-free journal records", () => {
    const { journal } = threadJournal();
    const emitter = new ThreadHeadPingEmitter(journal);

    emitter.ping({ threadId: "th-a", projectId: "proj-1" });
    emitter.ping({ threadId: "th-a", projectId: "proj-1" });
    emitter.ping({ threadId: "th-b", projectId: null });

    const records = journal.records().filter((record) => record.type === "thread.head.updated");
    expect(records.map((record) => record.payload)).toEqual([
      { thread_id: "th-a", project_id: "proj-1", revision: 1 },
      { thread_id: "th-a", project_id: "proj-1", revision: 2 },
      { thread_id: "th-b", project_id: null, revision: 1 },
    ]);
    expect(emitter.revision("th-a")).toBe(2);
    expect(emitter.revision("th-b")).toBe(1);
    expect(emitter.revision("th-unknown")).toBe(0);
  });

  it("resumes the revision counter across a restart (journal-backed)", () => {
    const { root, journal: first } = threadJournal();
    new ThreadHeadPingEmitter(first).ping({ threadId: "th-a", projectId: null });
    first.close();

    const { journal: reopened } = threadJournal({ root });
    const emitter = new ThreadHeadPingEmitter(reopened);
    expect(emitter.revision("th-a")).toBe(1);
    emitter.ping({ threadId: "th-a", projectId: null });
    const last = reopened.records().at(-1);
    expect(last?.payload).toEqual({ thread_id: "th-a", project_id: null, revision: 2 });
  });
});
