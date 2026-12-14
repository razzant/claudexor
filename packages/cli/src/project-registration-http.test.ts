import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DaemonControlApiServer, type DaemonFacadeClient } from "@claudexor/control-api";
import { createSqlDaemonServices, EngineStore } from "@claudexor/daemon";
import { describe, expect, it } from "vitest";
import { projectRegistryServices } from "./project-registry-services.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";

// The paired-custody probe end to end: the real SQL registry, the daemon's
// project services and the real control route over loopback HTTP. Every folder
// is synthetic and lives in this test's own temporary directory.

const cleanups: Array<() => void | Promise<void>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  for (const close of cleanups.splice(0).reverse()) await close();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "reg-http-")));
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  const store = await EngineStore.open({
    daemonDir: join(root, "daemon"),
    workerEntry: resolve(import.meta.dirname, "../../daemon/dist/store/flusher-worker.js"),
  });
  cleanups.push(() => store.close());
  store.transaction(() => {
    store
      .prepare(
        "INSERT INTO partition(id,name,epoch,status,next_seq,created_at) VALUES(1,'global','fixture','ready',1,?)",
      )
      .run(new Date().toISOString());
    store.prepare("INSERT INTO meta(key,value) VALUES('global_pid','1')").run();
  });
  const graph = createSqlDaemonServices(store, { purgeFiles: async () => [root] });
  cleanups.push(() => graph.close());
  const control = new DaemonControlApiServer({
    token: "fixture",
    daemon: {} as unknown as DaemonFacadeClient,
    storeId: () => store.storeId,
    services: projectRegistryServices(() => graph.projects),
  });
  const { host, port } = await control.start();
  cleanups.push(() => control.stop());
  const base = `http://${host}:${port}/v2/projects`;
  const headers = { authorization: "Bearer fixture", "X-Claudexor-Protocol-Major": "3" };
  const folder = join(root, "work");
  mkdirSync(folder);
  const registered = await fetch(base, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      "Idempotency-Key": "pair-1",
      "X-Claudexor-Store-Identity": "1",
    },
    body: JSON.stringify({ root: folder }),
  });
  expect(registered.status).toBe(200);
  const receipt = (await registered.json()) as { id: string; root: string; storeId: string };
  const pair = new URLSearchParams({
    expectedStoreId: receipt.storeId,
    expectedRoot: receipt.root,
  });
  return {
    root,
    receipt,
    bound: { projectId: receipt.id, storeId: receipt.storeId, root: receipt.root },
    probe: async (extra: Record<string, string> = {}, binding = pair) => {
      const query = new URLSearchParams(binding);
      for (const [name, value] of Object.entries(extra)) query.append(name, value);
      const response = await fetch(`${base}/${receipt.id}/registration?${query}`, { headers });
      return { status: response.status, body: await response.json(), response };
    },
    release: () =>
      fetch(`${base}/${receipt.id}/release`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ expectedStoreId: receipt.storeId, expectedRoot: receipt.root }),
      }),
  };
}

describe("registration folder states through the real store and HTTP", () => {
  it("answers each side only on the opt-in and keeps the legacy shape otherwise", async () => {
    const f = await fixture();
    const legacy = await f.probe();
    expect(legacy.status).toBe(200);
    expect(legacy.response.headers.get("cache-control")).toBe("private, no-store");
    expect(legacy.body).toEqual({ ...f.bound, state: "present" });
    expect((await f.probe({ candidate: f.receipt.root })).body).toEqual({
      ...f.bound,
      state: "present",
      candidateMatch: "same",
    });
    expect((await f.probe({ folderState: "include" })).body).toEqual({
      ...f.bound,
      state: "present",
      rootFolder: "directory",
    });
    const vanished = join(f.root, "vanished");
    expect((await f.probe({ candidate: vanished, folderState: "include" })).body).toEqual({
      ...f.bound,
      state: "present",
      candidateMatch: "unknown",
      rootFolder: "directory",
      candidateFolder: "missing",
    });
    // The recorded root deleted: missing now, its own spelling still the same folder.
    rmSync(f.receipt.root, { recursive: true });
    expect((await f.probe({ candidate: f.receipt.root, folderState: "include" })).body).toEqual({
      ...f.bound,
      state: "present",
      candidateMatch: "same",
      rootFolder: "missing",
      candidateFolder: "missing",
    });
  });

  it("answers raw repeated separators from the nearest real parent, never through a dangling junction (#821)", async () => {
    const f = await fixture();
    // A junction: Windows creates it without the symlink privilege, POSIX ignores the type.
    const dangling = join(f.root, "dangling");
    symlinkSync(join(f.root, "nowhere"), dangling, "junction");
    const file = join(f.root, "plain.txt");
    writeFileSync(file, "not a folder\n");
    // Sent exactly as written: the query carries each separator to the route.
    const cases: Array<[string, string]> = [
      [`${dangling}//inside`, "unknown"],
      [`${dangling}///nested//inside`, "unknown"],
      [`${f.receipt.root}//inside`, "missing"],
      [`${file}//inside`, "not_directory"],
    ];
    for (const [candidate, candidateFolder] of cases) {
      const answer = await f.probe({ candidate, folderState: "include" });
      expect([answer.status, answer.body], candidate).toEqual([
        200,
        {
          ...f.bound,
          state: "present",
          candidateMatch: "unknown",
          rootFolder: "directory",
          candidateFolder,
        },
      ]);
    }
  });

  it("refuses malformed and unbound probes, and answers an archived record alone", async () => {
    const f = await fixture();
    const malformed: Array<Record<string, string>> = [
      { folderState: "yes" },
      { folderState: "" },
      { folders: "include" },
    ];
    for (const extra of malformed) {
      expect((await f.probe(extra)).status, JSON.stringify(extra)).toBe(400);
    }
    expect((await f.probe({ candidate: "relative/path", folderState: "include" })).status).toBe(
      400,
    );
    // An unbound probe learns nothing about any folder: the binding refuses first.
    const otherStore = await f.probe(
      { candidate: f.receipt.root, folderState: "include" },
      new URLSearchParams({ expectedStoreId: "0000", expectedRoot: f.receipt.root }),
    );
    expect(otherStore.status).toBe(409);
    expect(otherStore.body).toMatchObject({ code: "store_mismatch" });
    expect(otherStore.body).not.toHaveProperty("rootFolder");
    const otherRoot = await f.probe(
      { candidate: f.receipt.root, folderState: "include" },
      new URLSearchParams({ expectedStoreId: f.receipt.storeId, expectedRoot: f.root }),
    );
    expect(otherRoot.status).toBe(409);
    expect(otherRoot.body).toMatchObject({ code: "project_root_mismatch" });
    expect(otherRoot.body).not.toHaveProperty("candidateFolder");
    expect(
      (
        await f.probe(
          { folderState: "include" },
          new URLSearchParams({ expectedRoot: f.receipt.root }),
        )
      ).status,
    ).toBe(400);
    const released = await f.release();
    expect(released.status).toBe(200);
    expect(await released.json()).toEqual({ ...f.bound, state: "released" });
    expect((await f.probe({ candidate: f.receipt.root, folderState: "include" })).body).toEqual({
      ...f.bound,
      state: "absent",
    });
  });
});
