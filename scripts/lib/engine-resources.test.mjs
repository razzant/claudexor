import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { copyTreeMaterialized } from "./remote-runtime-archive.mjs";

const source = fileURLToPath(new URL("../build-engine-resources.sh", import.meta.url));
const bundles = [
  ["cli/dist/claudexord.js", "claudexord.bundle.cjs", true],
  ["cli/dist/cli.js", "claudexor.bundle.cjs", true],
  ["cli/dist/setup-login-runner.js", "setup-login-runner.cjs", false],
  ["daemon/dist/run-deadline-warden-main.js", "run-deadline-warden.cjs", false],
];
const roots = [];
const shellTest = existsSync("/bin/bash") ? test : test.skip;
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

/** Stand-in for scripts/provision-betterleaks.mjs: logs its argv; `--stage`
 * writes a scanner answering `version` with `version`, and
 * `--refresh-provenance` logs how many signatures each staged copy carries. */
function provisionerStub(log, { fail = false, partial = false, version = "1.10.1" } = {}) {
  return `import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
if (${fail}) process.exit(1);
if (args[0] === "--stage") {
  for (const key of args[args.indexOf("--platforms") + 1].split(",")) {
    mkdirSync(join(args[1], "betterleaks", key), { recursive: true });
    writeFileSync(join(args[1], "betterleaks", key, "betterleaks"), "#!/bin/sh\\necho ${version}\\n", { mode: 0o755 });
    if(${partial}) {
      appendFileSync(${JSON.stringify(log)},key+"\\n");
      process.exit(1);
    }
  }
} else {
  const root = join(args[1], "betterleaks");
  args.push(readdirSync(root).sort().map((key) =>
    (readFileSync(join(root, key, "betterleaks"), "utf8").match(/# signature/g) ?? []).length));
}
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
`;
}

function fixture({ darwin = false, scanner = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "engine-resource-stage-"));
  roots.push(root);
  const repo = join(root, "repo");
  const script = join(repo, "scripts/build-engine-resources.sh");
  const bin = join(root, "bin");
  const native = join(repo, "packages/core/dist/native/claudexor-process-identity");
  mkdirSync(dirname(script), { recursive: true });
  mkdirSync(bin);
  copyFileSync(source, script);
  symlinkSync(process.execPath, join(bin, "node"));
  symlinkSync(fileURLToPath(import.meta.resolve("esbuild/bin/esbuild")), join(bin, "esbuild"));
  for (const [entry] of bundles) {
    const path = join(repo, "packages", entry);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `console.log(JSON.stringify({entry:${JSON.stringify(entry)},sha:process.env.CLAUDEXOR_BUILD_SHA}));`,
    );
  }
  if (darwin) {
    mkdirSync(dirname(native), { recursive: true });
    writeFileSync(
      native,
      "#!/bin/sh\nprintf 'claudexor-process-identity-v2\\t%s\\t1\\t1\\t000001\\n' \"$2\"\n",
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "uname"),
      "#!/bin/sh\nif [ \"$1\" = -m ]; then printf 'arm64\\n'; else printf 'Darwin\\n'; fi\n",
      { mode: 0o755 },
    );
  }
  const scannerLog = join(root, "provision.log");
  if (scanner) {
    writeFileSync(
      join(repo, "scripts/provision-betterleaks.mjs"),
      provisionerStub(scannerLog, scanner),
    );
  }
  writeFileSync(
    join(bin, "pnpm"),
    `#!/bin/bash
set -eu
if [ "$1" = "-w" ]; then exit 0; fi
if [ "$1" = "exec" ]; then shift; exec "$@"; fi
printf '%s\\n' "$@" >> "$DEPLOY_LOG"
if [ -n "$DEPLOY_PATH" ]; then PATH="$DEPLOY_PATH" exec pnpm --offline "$@"; fi
for dest in "$@"; do :; done
mkdir -p "$dest/dist/native" "$dest/node_modules/.pnpm/node_modules/@claudexor"
if [ -f "$PWD/packages/core/dist/native/claudexor-process-identity" ]; then
  cp "$PWD/packages/core/dist/native/claudexor-process-identity" "$dest/dist/native/"
fi
printf 'browser\\n' > "$dest/dist/browser-mcp-launcher.js"
ln -s "$PWD/packages/core" "$dest/node_modules/.pnpm/node_modules/@claudexor/core"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "codesign"),
    `#!/bin/bash
set -eu
if [ "$1" = "--verify" ]; then exit 0; fi
for target in "$@"; do :; done
[ -f "$target" ] && [[ " $* " == *" --sign fixture "* ]] || exit 1
printf '# signature\\n' >> "$target"
`,
    { mode: 0o755 },
  );
  const out = join(root, "resources");
  const env = {
    ...process.env,
    PATH: `${bin}:/usr/bin:/bin`,
    CLAUDEXOR_BUILD_SHA: "0123456789abcdef0123456789abcdef01234567",
    DEPLOY_LOG: join(root, "deploy.args"),
    DEPLOY_PATH: "",
    CLAUDEXOR_WIN32_CONPTY_HELPER: "",
    CLAUDEXOR_WIN32_CONPTY_SHA256: "",
    CLAUDEXOR_REQUIRE_WIN32_CONPTY_HELPER: "0",
    SIGN_IDENTITY: darwin ? "fixture" : "",
    CLAUDEXOR_REQUIRE_BETTERLEAKS: "0",
  };
  return { root, repo, script, native, out, env, scannerLog };
}

shellTest(
  "Darwin engine resources build without Swift/app packaging and sign native bytes once",
  () => {
    const f = fixture({ darwin: true, scanner: { fail: true } });
    const original = readFileSync(f.native, "utf8");
    const result = spawnSync("/bin/bash", [f.script, f.out], { env: f.env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    for (const [entry, name, stamped] of bundles) {
      // Prove the packaged program carries the stamp without inheriting it.
      const probe = execFileSync(process.execPath, [join(f.out, name)], {
        env: {},
        encoding: "utf8",
      });
      expect(JSON.parse(probe), name).toMatchObject({
        entry,
        ...(stamped ? { sha: f.env.CLAUDEXOR_BUILD_SHA } : {}),
      });
    }
    const deploy = readFileSync(f.env.DEPLOY_LOG, "utf8").trimEnd().split("\n");
    expect(deploy).toEqual(
      expect.arrayContaining([
        "--filter",
        "@claudexor/core",
        "deploy",
        "--prod",
        "--config.inject-workspace-packages=true",
        "--config.node-linker=hoisted",
        join(realpathSync(f.out), "browser-mcp-runtime"),
      ]),
    );
    expect(result.stderr).toMatch(/publication scanner not bundled/);
    expect(existsSync(join(f.out, "native/betterleaks"))).toBe(false);
    expect(existsSync(join(f.out, "node"))).toBe(false);
    for (const name of [
      "native/claudexor-process-identity",
      "browser-mcp-runtime/dist/native/claudexor-process-identity",
    ]) {
      expect(readFileSync(join(f.out, name), "utf8"), name).toBe(original + "# signature\n");
    }
    expect(
      existsSync(
        join(f.out, "browser-mcp-runtime/node_modules/.pnpm/node_modules/@claudexor/core"),
      ),
    ).toBe(false);
  },
);

(process.platform === "linux" ? shellTest : test.skip)(
  "Linux builds resources without any Darwin helper",
  () => {
    const f = fixture();
    expect(existsSync(f.native)).toBe(false);
    const result = spawnSync("/bin/bash", [f.script, f.out], { env: f.env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    for (const name of [
      "claudexord.bundle.cjs",
      "claudexor.bundle.cjs",
      "setup-login-runner.cjs",
      "run-deadline-warden.cjs",
      "browser-mcp-runtime/dist/browser-mcp-launcher.js",
    ]) {
      expect(existsSync(join(f.out, name))).toBe(true);
    }
    expect(existsSync(join(f.out, "native"))).toBe(false);
  },
);

shellTest(
  "Darwin bundles the pinned scanner for both macOS architectures, signed before provenance",
  () => {
    const f = fixture({ darwin: true, scanner: {} });
    const result = spawnSync("/bin/bash", [f.script, f.out], { env: f.env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const native = join(realpathSync(f.out), "native");
    expect(
      readFileSync(f.scannerLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      ["--stage", native, "--platforms", "darwin-arm64,darwin-x64"],
      // Provenance is refreshed after each staged copy was signed exactly once.
      ["--refresh-provenance", native, [1, 1]],
    ]);
  },
);

shellTest.each([
  { name: "a required build without a stageable scanner", stub: { fail: true }, require: "1" },
  { name: "a scanner that fails its version probe", stub: { version: "1.8.0" }, require: "0" },
])("Darwin refuses $name", ({ stub, require }) => {
  const f = fixture({ darwin: true, scanner: stub });
  const result = spawnSync("/bin/bash", [f.script, f.out], {
    env: { ...f.env, CLAUDEXOR_REQUIRE_BETTERLEAKS: require },
    encoding: "utf8",
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toMatch(
    stub.fail ? /requires the pinned publication scanner/ : /failed its offline version probe/,
  );
});

shellTest("Darwin development builds remove a partially staged scanner and warn", () => {
  const f = fixture({ darwin: true, scanner: { partial: true } });
  const result = spawnSync("/bin/bash", [f.script, f.out], { env: f.env, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toMatch(/publication scanner not bundled/);
  expect(existsSync(join(f.out, "native/betterleaks"))).toBe(false);
  expect(readFileSync(f.scannerLog, "utf8")).toBe("darwin-arm64\n");
  expect(
    readFileSync(join(f.out, "native/claudexor-process-identity"), "utf8").match(/# signature/g),
  ).toHaveLength(1);
});

shellTest.each(["missing", "failed_probe"])("Darwin refuses a %s native helper", (failure) => {
  const f = fixture({ darwin: true });
  if (failure === "missing") rmSync(f.native);
  else writeFileSync(f.native, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const result = spawnSync("/bin/bash", [f.script, f.out], { env: f.env, encoding: "utf8" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toMatch(
    failure === "missing" ? /claudexor-process-identity/ : /failed its offline probe/,
  );
});

shellTest(
  "shared-lockfile hoisted deploy preserves transitive requires after materialization",
  () => {
    const f = fixture({ darwin: true, scanner: { fail: true } });
    const { root, repo } = f;
    for (const [name, dependencies, code] of [
      ["core", { middle: "workspace:*" }, "module.exports = require('middle');"],
      ["middle", { leaf: "workspace:*" }, "module.exports = require('leaf');"],
      ["leaf", {}, "module.exports = 'exact leaf bytes';"],
    ]) {
      const dir = join(repo, "packages", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: name === "core" ? "@claudexor/core" : name,
          version: "1.0.0",
          main: "index.cjs",
          dependencies,
        }),
      );
      writeFileSync(join(dir, "index.cjs"), code);
    }
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({
        private: true,
        packageManager: JSON.parse(
          readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
        ).packageManager,
      }),
    );
    writeFileSync(join(repo, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');
    execFileSync("pnpm", ["install", "--lockfile-only", "--offline", "--ignore-scripts"], {
      cwd: repo,
      timeout: 15000,
      stdio: "pipe",
    });
    const lock = readFileSync(join(repo, "pnpm-lock.yaml"));
    // Forward the builder's actual deploy command to the offline package manager.
    const build = spawnSync("/bin/bash", [f.script, f.out], {
      env: { ...f.env, DEPLOY_PATH: process.env.PATH },
      encoding: "utf8",
      timeout: 30000,
    });
    expect(build.status, build.stderr).toBe(0);
    const deployed = join(f.out, "browser-mcp-runtime");
    const materialized = join(root, "materialized");
    copyTreeMaterialized(deployed, materialized);
    expect(
      execFileSync(process.execPath, ["-p", "require('./index.cjs')"], {
        cwd: materialized,
        encoding: "utf8",
      }).trim(),
    ).toBe("exact leaf bytes");
    expect(readFileSync(join(repo, "pnpm-lock.yaml"))).toEqual(lock);
  },
);

shellTest("a previous resource tree is never overwritten", () => {
  const f = fixture({ darwin: true, scanner: {} });
  mkdirSync(f.out);
  writeFileSync(join(f.out, "sentinel"), "old bytes");
  writeFileSync(join(f.out, "claudexord.bundle.cjs"), "old daemon");
  const result = spawnSync("/bin/bash", [f.script, f.out], { env: f.env, encoding: "utf8" });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.status).toBeGreaterThan(0);
  expect(result.stderr).toContain(f.out);
  expect(readdirSync(f.out).sort()).toEqual(["claudexord.bundle.cjs", "sentinel"]);
  expect(readFileSync(join(f.out, "claudexord.bundle.cjs"), "utf8")).toBe("old daemon");
  expect(readFileSync(join(f.out, "sentinel"), "utf8")).toBe("old bytes");
});
