import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Where a worker thread starts: `file` beside its module in `dist`, the built one when the module
 * runs from source, and in a single-file bundle the bundle itself, whose embedded worker modules
 * start on their `workerData`. */
export function workerEntry(moduleUrl: string, file: string): string {
  const adjacent = new URL(`./${file}`, moduleUrl);
  if (existsSync(adjacent)) return fileURLToPath(adjacent);
  if (moduleUrl.endsWith(".ts")) return fileURLToPath(new URL(`../dist/${file}`, moduleUrl));
  return fileURLToPath(moduleUrl);
}
