#!/usr/bin/env node
// Release gate for the publication scanner a package actually ships (INV-146,
// #810): each named `native/` tree (the signed app and the update closure)
// carries the same scanner bytes per platform, every bundled copy is accepted by
// the runtime locator, and this host's copy, found by `locateScanner` exactly as
// the engine finds it, passes `scanPublication` on fresh local repositories:
// an ordinary range is clean, and inert generated credentials are reported by
// their expected rule and place, one input lane each (a deleted file in the
// outgoing history, a commit message, the tracked tree, the PR body). Nothing
// is sent anywhere; validation is off; output names rules and places only.
//
//   node scripts/verify-packaged-publication-scanner.mjs \
//     --native <app>/Contents/Resources/native --native <closure>/native \
//     [--require-host darwin-arm64] [--evidence <file.json>]
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeFindings, scanPublication } from "../packages/delivery/src/publication-scan.ts";
import {
  BETTERLEAKS_RELEASES,
  BETTERLEAKS_VERSION,
  bundledScannerLayout,
  locateScanner,
  scannerReleaseKey,
} from "../packages/delivery/src/publication-scanner-pin.ts";

const values = (name) =>
  process.argv.flatMap((arg, index) => (arg === name ? [process.argv[index + 1]] : []));
const natives = values("--native");
const requiredHost = values("--require-host")[0];
const evidencePath = values("--evidence")[0];
if (!natives.length || natives.some((dir) => !dir)) {
  console.error("usage: verify-packaged-publication-scanner.mjs --native <dir> [--native <dir>…]");
  process.exit(2);
}

const failures = [];
const fail = (message) => failures.push(message);
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const host = scannerReleaseKey();
if (requiredHost && host !== requiredHost)
  fail(`this gate must run on ${requiredHost}; the host is ${host}`);

// 1. Identity: the same bundled platforms, byte-identical across packages, and
// each accepted by the runtime locator as the pinned build or its signed copy.
const evidence = {
  scanner: `betterleaks ${BETTERLEAKS_VERSION}`,
  host,
  packages: [],
  cases: [],
};
const platformsOf = (native) =>
  Object.keys(BETTERLEAKS_RELEASES).filter((key) =>
    existsSync(bundledScannerLayout(native, key).binary),
  );
const reference = platformsOf(natives[0]);
if (!reference.includes(host)) fail(`${natives[0]} bundles no scanner for this host (${host})`);
for (const native of natives) {
  const platforms = platformsOf(native);
  if (platforms.join(",") !== reference.join(","))
    fail(`${native} bundles ${platforms.join(", ") || "no scanner"}, not ${reference.join(", ")}`);
  const digests = {};
  for (const key of platforms) {
    const layout = bundledScannerLayout(native, key);
    const located = locateScanner({
      env: {},
      configDir: null,
      release: BETTERLEAKS_RELEASES[key],
      bundledNativeDir: native,
    });
    if (!located.ok || located.path !== layout.binary)
      fail(`${native}: the locator does not accept the bundled ${key} scanner`);
    digests[key] = { binary: sha256(layout.binary), provenance: sha256(layout.provenance) };
  }
  evidence.packages.push({ native, digests });
}
const [first, ...rest] = evidence.packages;
for (const other of rest)
  if (JSON.stringify(other.digests) !== JSON.stringify(first.digests))
    fail(`${other.native} and ${first.native} carry different scanner bytes`);

// 2. Behaviour of this host's packaged copy, as `pr` delivery locates and runs it.
const pick = (alphabet, count) =>
  Array.from({ length: count }, () => alphabet[randomInt(alphabet.length)]).join("");
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const DIGITS = "0123456789";
// Freshly generated, never issued, never validated: shapes of four default rules.
const inert = {
  "github-pat": () => ["gh", "p_"].join("") + pick(ALNUM, 36),
  "npm-access-token": () => ["np", "m_"].join("") + pick(ALNUM, 36),
  "gitlab-pat": () => ["glp", "at-"].join("") + pick(ALNUM, 20),
  "slack-bot-token": () =>
    ["xo", "xb-"].join("") + `${pick(DIGITS, 12)}-${pick(DIGITS, 12)}-${pick(ALNUM, 24)}`,
};

function fixtureRepo(work) {
  const root = join(work, "repo");
  const home = join(work, "home");
  mkdirSync(home);
  writeFileSync(join(home, "gitconfig"), "");
  // A private Git identity: no user, system or credential configuration applies.
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: work,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (...args) =>
    execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", root], { env, stdio: "ignore" });
  const write = (path, text) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const commit = (message) => {
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  write("README.md", "fixture\n");
  const base = commit("base");
  return { root, env, git, write, commit, base };
}

const cases = [
  {
    name: "clean control: ordinary commits, a merge, tree and PR text",
    build(r) {
      r.git("checkout", "-qb", "side");
      r.write("src/side.txt", "side change\n");
      r.commit("side change");
      r.git("checkout", "-q", "main");
      r.write("src/main.txt", "main change\n");
      r.commit("main change");
      r.git("merge", "-q", "--no-ff", "--no-edit", "side");
      return {
        logOpts: `HEAD --not ${r.base}`,
        treeish: "HEAD",
        metadata: [
          { label: "branch name", text: "fixture/clean\n" },
          { label: "pull request title", text: "Ordinary change\n" },
          { label: "pull request body", text: "Explains an ordinary change.\n" },
        ],
        expect: [],
      };
    },
  },
  {
    name: "history: a credential added, then deleted before the push",
    build(r, value) {
      r.write("history/added.txt", `token = "${value}"\n`);
      const added = r.commit("add file");
      r.git("rm", "-q", "history/added.txt");
      r.commit("remove file");
      return {
        logOpts: `HEAD --not ${r.base}`,
        metadata: [],
        expect: [{ ruleId: "github-pat", location: "history/added.txt", commit: added }],
      };
    },
    rule: "github-pat",
  },
  {
    name: "commit message of the outgoing range",
    build(r, value) {
      r.write("notes.txt", "ordinary\n");
      r.git("add", "-A");
      r.git("commit", "-qm", `rotate ${value}`);
      const sha = r.git("rev-parse", "HEAD");
      return {
        logOpts: `HEAD --not ${r.base}`,
        metadata: [],
        expect: [{ ruleId: "npm-access-token", location: `commit message ${sha.slice(0, 12)}` }],
      };
    },
    rule: "npm-access-token",
  },
  {
    name: "tracked tree only (the outgoing range is empty)",
    build(r, value) {
      r.write("tree/config.txt", `token = "${value}"\n`);
      r.commit("tracked file");
      return {
        logOpts: "HEAD --not HEAD",
        treeish: "HEAD",
        metadata: [],
        expect: [{ ruleId: "gitlab-pat", location: "tree/config.txt", commit: null }],
      };
    },
    rule: "gitlab-pat",
  },
  {
    name: "pull request body only (no history, no tree)",
    build(_r, value) {
      return {
        logOpts: "HEAD --not HEAD",
        metadata: [
          { label: "pull request title", text: "Ordinary title\n" },
          { label: "pull request body", text: `Configure with ${value} here.\n` },
        ],
        expect: [{ ruleId: "slack-bot-token", location: "pull request body" }],
      };
    },
    rule: "slack-bot-token",
  },
];

const scanRoot = mkdtempSync(join(tmpdir(), "claudexor-scanner-gate-"));
let keep = false;
for (const native of natives) {
  const located = locateScanner({ env: {}, configDir: null, bundledNativeDir: native });
  if (!located.ok || located.path !== bundledScannerLayout(native, host).binary) {
    fail(`${native}: this host's packaged scanner is not what the engine would run`);
    continue;
  }
  for (const [index, entry] of cases.entries()) {
    const work = join(
      scanRoot,
      `${evidence.packages.findIndex((p) => p.native === native)}-${index}`,
    );
    mkdirSync(work);
    const value = entry.rule ? inert[entry.rule]() : "";
    // Never echo a generated value: fixture errors carry Git argv and stderr,
    // and a scanner that leaked it would carry it in its result.
    const record = { native, case: entry.name };
    evidence.cases.push(record);
    const failCase = (got) => {
      keep = true;
      fail(`${native}: ${entry.name}: ${got} (fixture kept at ${work})`);
    };
    let plan;
    let repo;
    try {
      repo = fixtureRepo(work);
      plan = entry.build(repo, value);
    } catch (error) {
      record.status = "fixture_failed";
      failCase(`fixture setup failed (exit ${error?.status ?? "unknown"}); nothing scanned`);
      continue;
    }
    // The adapter's own launch hook: record which regex backend each scanner run used.
    const engines = [];
    let result;
    try {
      result = await scanPublication({
        launch: (command, args, options) => {
          if (command === located.path) {
            const at = args.indexOf("--regex-engine");
            engines.push(at < 0 ? "default" : args[at + 1]);
          }
          return spawn(command, args, options);
        },
        scanner: located.path,
        repoRoot: repo.root,
        logOpts: plan.logOpts,
        ...(plan.treeish ? { treeish: plan.treeish } : {}),
        metadata: plan.metadata,
        env: repo.env,
      });
    } catch {
      record.status = "threw";
      failCase("scanPublication threw; error withheld");
      continue;
    }
    const leaked = Boolean(value) && JSON.stringify(result).includes(value);
    Object.assign(record, {
      status: result.status,
      scannerRuns: engines.length,
      regexEngines: [...new Set(engines)],
    });
    if (leaked) {
      // Withhold every result detail: only the fact of the leak is evidence.
      record.valueInResult = true;
      failCase("the generated value appeared in the scan result; details withheld");
      continue;
    }
    if (result.status === "findings") record.findings = describeFindings(result.findings, 50);
    if (result.status === "failed") record.reason = result.reason;
    let ok;
    // #810: on Apple silicon every scanner run uses the standard-library backend.
    if (!engines.length || (host === "darwin-arm64" && engines.some((e) => e !== "stdlib")))
      ok = false;
    else if (!plan.expect.length) ok = result.status === "clean";
    else
      ok =
        result.status === "findings" &&
        result.findings.length === plan.expect.length &&
        plan.expect.every((want) =>
          result.findings.some(
            (got) =>
              got.ruleId === want.ruleId &&
              got.location === want.location &&
              (want.commit === undefined || got.commit === want.commit),
          ),
        );
    if (!ok)
      failCase(
        `expected ${plan.expect.length ? plan.expect.map((e) => `${e.ruleId} in ${e.location}`).join("; ") : "clean"} with stdlib, got ${record.findings ?? record.reason ?? record.status} via ${record.regexEngines.join(", ") || "no scanner run"}`,
      );
  }
}
if (!keep) rmSync(scanRoot, { recursive: true, force: true });

const summary = JSON.stringify({ ok: failures.length === 0, failures, ...evidence }, null, 2);
if (evidencePath) writeFileSync(evidencePath, `${summary}\n`, { mode: 0o600 });
console.log(summary);
if (failures.length) {
  for (const message of failures)
    console.error(`::error::packaged publication scanner: ${message}`);
  process.exit(1);
}
