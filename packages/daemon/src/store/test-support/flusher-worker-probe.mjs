// Observe calls inside this worker only, before loading the built flusher.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { workerData } from "node:worker_threads";

const { wal, directory, gate } = workerData.hooks.probe;
const sync = fs.fsyncSync;
function matches(file, path) {
  const disk = fs.statSync(path, { bigint: true, throwIfNoEntry: false });
  return disk && file.dev === disk.dev && file.ino === disk.ino;
}

fs.fsyncSync = (fd) => {
  const file = fs.fstatSync(fd, { bigint: true });
  if (file.isFile() && matches(file, workerData.dbPath + "-wal")) {
    if (wal) Atomics.add(wal, 0, 1);
    // 0 = free, 1 = armed, 2 = in the pass just before the WAL sync.
    if (gate && Atomics.compareExchange(gate, 0, 1, 2) === 1) {
      if (Atomics.wait(gate, 0, 2, 15000) === "timed-out")
        throw new Error("WAL sync was not released");
    }
  }
  if (directory && file.isDirectory() && matches(file, directory.path))
    Atomics.add(directory.calls, 0, 1);
  return sync(fd);
};
syncBuiltinESMExports();
await import("../../../dist/store/flusher-worker.js");
