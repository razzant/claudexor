import { git as runGit } from "./git.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Build a real Git tree in a private index, optionally over an existing tree.
 * Hash the supplied bytes in one process, without checkout filters. Only the
 * numbered scratch names use Git's line format. Tree paths are NUL-delimited. */
export function fixtureTree(
  repo: string,
  files: Record<string, string | Buffer | { link: string }>,
  base?: string,
): string {
  const dir = mkdtempSync(join(tmpdir(), "cx-fixture-tree-"));
  const env = { GIT_INDEX_FILE: join(dir, "index") };
  const git = (args: string[], input?: string) => runGit(repo, args, env, input);
  try {
    if (base) git(["read-tree", base]);
    const entries = Object.entries(files);
    const paths = entries.map(([, data], i) => {
      const path = join(dir, String(i));
      writeFileSync(path, typeof data === "object" && "link" in data ? data.link : data);
      return path;
    });
    if (paths.length) {
      const oids = git(
        ["hash-object", "-w", "--no-filters", "--stdin-paths"],
        paths.join("\n") + "\n",
      ).split("\n");
      if (oids.length !== entries.length) throw new Error("missing Git fixture object");
      const info = entries
        .map(
          ([path, data], i) =>
            `${typeof data === "object" && "link" in data ? "120000" : "100644"} ${oids[i]}\t${path}\0`,
        )
        .join("");
      git(["update-index", "--add", "-z", "--index-info"], info);
    }
    return git(["write-tree"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
