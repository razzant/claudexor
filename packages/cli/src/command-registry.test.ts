import { describe, expect, it, vi } from "vitest";
import { Orchestrator } from "@claudexor/orchestrator";
import {
  BOOLEAN_FLAGS,
  CLI_COMMANDS,
  CLI_FLAGS,
  type CliCommandSpec,
  KNOWN_FLAGS,
  REPL_COMMANDS,
  VALUE_FLAGS,
  helpJson,
  hostFallbackExamples,
  recoveryVerbs,
  renderHelp,
  renderReplHelp,
} from "./command-registry.js";
import {
  commandFlagScopeError,
  commandPositionalError,
  runModeFlagScopeError,
  subcommandFlagScopeError,
} from "./command-scope.js";
import { commandHelpJson, findCommand, renderCommandHelp } from "./command-help.js";
import { reviewCommand } from "./review-command.js";
import { parseArgs, requiredStringFlagError, type ParsedArgs } from "./args.js";
import { captureText } from "./test-support/command-output.js";

function displayedFlags(text: string, heading: "Flags" | "Options") {
  const section = text.split(`\n${heading}:\n`)[1];
  expect(section).toBeDefined();
  return [...section!.matchAll(/^[ \t]+--([\w-]+)(?=\s|$)/gm)].map((match) => match[1]).sort();
}

async function reviewRefusal(args: ParsedArgs) {
  const { code, text } = await captureText(() => reviewCommand(args, true));
  expect(code).toBe(2);
  return JSON.parse(text) as { code?: string; error?: string };
}

describe("command registry — the one owner of the CLI surface", () => {
  it("flag kinds partition KNOWN_FLAGS exactly (no orphan or double-classified flag)", () => {
    const names = CLI_FLAGS.map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
    expect(KNOWN_FLAGS).toEqual(new Set(names));
    expect(new Set(VALUE_FLAGS).size).toBe(VALUE_FLAGS.length);
    for (const { name, kind, retired } of CLI_FLAGS) {
      expect(BOOLEAN_FLAGS.has(name), name).toBe(kind === "boolean");
      expect(VALUE_FLAGS.includes(name), name).toBe(kind === "value" && !retired);
    }
    const retiredValues = CLI_FLAGS.filter((f) => f.kind === "value" && f.retired);
    expect(BOOLEAN_FLAGS.size + VALUE_FLAGS.length + retiredValues.length).toBe(names.length);
  });

  it("every command references only declared flags and every flag has a consumer", () => {
    const consumed = new Set(["help", "version"]);
    for (const cmd of CLI_COMMANDS) {
      for (const flag of cmd.flags) {
        expect(KNOWN_FLAGS.has(flag), `${cmd.id} -> --${flag}`).toBe(true);
        consumed.add(flag);
      }
    }
    expect(consumed).toEqual(KNOWN_FLAGS);
  });

  it("every command owns at least one declarative positional shape", () => {
    for (const command of CLI_COMMANDS) {
      expect(command.positionalPatterns.length, command.id).toBeGreaterThan(0);
      for (const pattern of command.positionalPatterns) {
        expect(pattern.min).toBeGreaterThanOrEqual(pattern.prefix?.length ?? 0);
        if (pattern.max !== null) expect(pattern.max).toBeGreaterThanOrEqual(pattern.min);
      }
    }
  });

  it("documents every operand-bearing remote machine action", () => {
    const remote = CLI_COMMANDS.find((command) => command.id === "remote");
    expect(remote?.usageArgs).toContain("stop <expectedVersion> <expectedBuildSha>");
    expect(remote?.usageArgs).toContain("activate <expectedTarget|-> <nextTarget|->");
    expect(remote?.usageArgs).toContain("rollback <expectedTarget|-> <nextTarget|->");
    expect(remote?.usageArgs).toContain("preflight <ssh-destination>");
    expect(remote?.usageArgs).toContain("install <ssh-destination> --digest <sha256> --json");
  });

  it("rendered help advertises every command verb and every documented flag", () => {
    const help = renderHelp("0.0.0-test");
    expect(help).toContain("v0.0.0-test");
    const usage = help.split("\nUsage:\n")[1]?.split("\nOptions:\n")[0];
    const commands = [
      // Subcommand examples are indented under their top-level row.
      ...(usage ?? "").matchAll(/^  claudexor[ \t]+([\w-]+(?:\s+\|\s+[\w-]+)*)/gm),
    ].flatMap((match) => match[1]!.split(/\s+\|\s+/));
    expect(commands.sort()).toEqual(
      CLI_COMMANDS.flatMap((cmd) => [cmd.id, ...(cmd.aliases ?? [])]).sort(),
    );
    expect(displayedFlags(help, "Options")).toEqual(
      CLI_FLAGS.filter((f) => f.help !== null)
        .map((f) => f.name)
        .sort(),
    );
  });

  it("help --json is a complete machine catalog (commands, flags, repl)", () => {
    const j = helpJson("1.2.3");
    expect(j.ok).toBe(true);
    expect(j.version).toBe("1.2.3");
    expect(j.commands.map((c) => c.id)).toEqual(CLI_COMMANDS.map((c) => c.id));
    expect(j.flags.map((f) => f.name).sort()).toEqual(CLI_FLAGS.map((f) => f.name).sort());
    const outputSchema = j.flags.find((flag) => flag.name === "output-schema");
    expect(outputSchema?.description).toContain("http://json-schema.org/draft-07/schema#");
    expect(outputSchema?.description).toContain("https://json-schema.org/draft/2020-12/schema");
    expect(j.repl_commands.map((c) => c.name).sort()).toEqual(
      REPL_COMMANDS.map((c) => c.name).sort(),
    );
    expect(j.commands.find((command) => command.id === "acp")?.stability).toBe("experimental");
    expect(j.commands.find((command) => command.id === "inspect")?.positional_patterns).toEqual([
      { prefix: [], min: 1, max: 1 },
    ]);
    // Descriptions with help-layout newlines are flattened for machines.
    for (const f of j.flags) if (f.description !== null) expect(f.description).not.toContain("\n");
    // Mutability vocabulary is closed.
    for (const c of j.commands)
      expect(["read", "write", "delivery", "ops"]).toContain(c.mutability);
  });

  it("rejects each out-of-scope flag and defers unknown verbs to dispatch", () => {
    // A known flag outside the command's declared set fails loudly.
    expect(commandFlagScopeError("plugin", ["harness"])).toContain("--harness");
    const refusal = commandFlagScopeError("review", ["model", "attach"]);
    expect(refusal).toMatch(/--model\b/);
    expect(refusal).toMatch(/--attach\b/);
    expect(commandFlagScopeError("ask", ["force"])).toContain("--force");
    expect(
      CLI_COMMANDS.filter((command) => command.flags.includes("discard")).map(
        (command) => command.id,
      ),
    ).toEqual(["decision"]);
    expect(commandFlagScopeError("decision", ["discard"])).toBeNull();
    expect(commandFlagScopeError("ask", ["discard"])).toContain("--discard");
    // Declared flags plus the global affordances pass.
    expect(commandFlagScopeError("plugin", ["dry-run", "force", "json"])).toBeNull();
    expect(commandFlagScopeError("quota", ["refresh", "json"])).toBeNull();
    expect(findCommand("map")).toBeUndefined();
    expect(commandFlagScopeError("map", ["swarm"])).toBeNull();
    // Unknown/renamed verbs (incl. the retired `spec`) are dispatch's problem,
    // not the scope check's.
    expect(commandFlagScopeError("run", ["harness"])).toBeNull();
    expect(commandFlagScopeError("spec", ["model"])).toBeNull();
  });

  it("subcommand flag ownership declares only flags the command itself owns", () => {
    for (const cmd of CLI_COMMANDS) {
      for (const [sub, owned] of Object.entries(cmd.subcommandFlags ?? {})) {
        for (const flag of owned)
          expect(cmd.flags.includes(flag), `${cmd.id} ${sub} -> --${flag}`).toBe(true);
      }
    }
    // The verb's own flags plus the global affordances still pass.
    expect(subcommandFlagScopeError("harness", "list", ["all", "json"])).toBeNull();
    const vendor = ["vendor-version", "dry-run", "yes", "accept-installer-effects", "json"];
    for (const verb of ["install", "update"])
      expect(subcommandFlagScopeError("harness", verb, vendor)).toBeNull();
    expect(subcommandFlagScopeError("project", "list", ["json"])).toBeNull();
    // An absent ownership map and an unknown subcommand both defer to dispatch.
    expect(subcommandFlagScopeError("inspect", "run-1", ["json"])).toBeNull();
    expect(subcommandFlagScopeError("harness", "bogus", ["yes"])).toBeNull();
  });

  const common = [
    "harness",
    "primary-harness",
    "max-usd",
    "max-seconds",
    "time-limit-mode",
    "max-turns",
    "prompt-file",
    "task-group-id",
    "thread",
    "resume",
    "json-stream",
    "access",
    "web",
    "model",
    "effort",
    "processing",
    "prompt-cache-ttl",
    "workspace-kind",
    "scope-path",
    "portfolio",
    "routing-goal",
    "profile",
    "instructions",
    "instructions-file",
    "attach",
    "attach-resource",
    "image",
    "json",
  ];
  const agentMode = [
    "n",
    "attempts",
    "until-clean",
    "create",
    "delegate",
    "synthesis",
    "test",
    "allow-protected-path",
    "deny-path",
    "output-schema",
    "review",
    "no-review",
    "reviewer-panel",
    "reviewer-panel-json",
    "reviewer-model",
    "reviewer-effort",
    "in-place",
    "auxiliary-writable-root",
  ];
  const askMode = ["n", "deep-scan", "output-schema", "no-project", "new-thread"];
  const planMode = ["n", "council"];
  const matrix: Record<string, string[]> = {
    ask: [...common, ...askMode],
    agent: [...new Set([...common, ...agentMode, ...askMode, ...planMode]), "mode"],
    "best-of": [...common, ...agentMode],
    plan: [...common, ...planMode],
    create: [...common, ...agentMode],
  };
  const allRunFlags = new Set([...common, ...agentMode, ...askMode, ...planMode, "mode"]);
  it("projects the complete dedicated run-verb flag matrix into scoped help", () => {
    for (const [command, expected] of Object.entries(matrix)) {
      const spec = findCommand(command) as CliCommandSpec;
      expect(new Set(spec.flags), command).toEqual(new Set(expected));
      const text = renderCommandHelp(spec);
      expect(displayedFlags(text, "Flags"), command).toEqual([...expected, "help"].sort());
      const machine = commandHelpJson("0.0.0-test", spec);
      expect(new Set(machine.command.flags), command).toEqual(new Set(expected));
      expect(new Set(machine.flags.map((entry) => entry.name)), command).toEqual(
        new Set([...expected, "help"]),
      );
      for (const flag of allRunFlags) {
        if (expected.includes(flag)) continue;
        expect(text, `${command} --${flag}`).not.toMatch(new RegExp(`--${flag}(?=\\s|$)`));
        expect(commandFlagScopeError(command, [flag]), `${command} --${flag}`).toContain(
          `--${flag}`,
        );
      }
    }

    expect(commandFlagScopeError("agent", ["auxiliary-writable-root"])).toBeNull();
    expect(
      parseArgs([
        "agent",
        "go",
        "--auxiliary-writable-root",
        "/srv/a",
        "--auxiliary-writable-root",
        "/srv/b",
      ]).flags["auxiliary-writable-root"],
    ).toEqual(["/srv/a", "/srv/b"]);

    // The cross-mode data controls that motivated the audit stay explicit.
    expect(findCommand("ask")?.flags).toEqual(expect.arrayContaining(["deep-scan", "n", "attach"]));
    expect(findCommand("plan")?.flags).toEqual(expect.arrayContaining(["council", "n", "attach"]));
  });

  it("applies the same matrix to the dynamic agent --mode entrypoint", () => {
    for (const mode of ["agent", "ask", "plan"] as const) {
      const allowed = mode === "agent" ? matrix["best-of"]! : matrix[mode]!;
      for (const flag of allRunFlags) {
        const error = runModeFlagScopeError(mode, [flag]);
        if (flag === "mode" || allowed.includes(flag))
          expect(error, `${mode} --${flag}`).toBeNull();
        else expect(error, mode).toContain(`--${flag}`);
      }
    }
    expect(runModeFlagScopeError("agent", ["attempts", "reviewer-panel", "in-place"])).toBeNull();
    expect(runModeFlagScopeError("agent", ["deep-scan", "council"])).toContain("--deep-scan");
    expect(runModeFlagScopeError("ask", ["deep-scan", "n", "output-schema"])).toBeNull();
    expect(runModeFlagScopeError("ask", ["attempts", "council", "test"])).toContain("--attempts");
    expect(runModeFlagScopeError("plan", ["council", "n", "attach"])).toBeNull();
    expect(runModeFlagScopeError("plan", ["deep-scan", "output-schema", "in-place"])).toContain(
      "--deep-scan",
    );
  });

  it("rejects every confirmed surplus read operand before dispatch", () => {
    const confirmed: Array<[string, string[]]> = [
      ["about", ["unexpected"]],
      ["help", ["unexpected"]],
      ["daemon", ["status", "unexpected"]],
      ["quota", ["unexpected"]],
      ["settings", ["show", "unexpected"]],
      ["harness", ["list", "unexpected"]],
      ["inspect", ["run-1", "unexpected"]],
      ["run-again", ["run-1", "unexpected"]],
      ["follow", ["run-1", "unexpected"]],
    ];
    for (const [command, values] of confirmed) {
      expect(commandPositionalError(command, values), command).toContain(
        "invalid positional arguments",
      );
    }
    expect(commandPositionalError("inspect", ["run-1"])).toBeNull();
    expect(commandPositionalError("settings", ["show"])).toBeNull();
    expect(commandPositionalError("remote", [])).toBeNull();
    expect(commandPositionalError("remote", ["probe"])).toBeNull();
    expect(commandPositionalError("project", ["list", "unexpected"])).toContain("usage:");
  });

  it("admits and advertises the profiles migration rollback, still refusing invalid shapes (#570)", () => {
    expect(commandPositionalError("profiles", ["rollback-migration"])).toBeNull();
    expect(commandPositionalError("profiles", ["rollback-migration", "codex"])).toBeNull();
    // One optional harness only; the refusal names the reachable spelling.
    expect(commandPositionalError("profiles", ["rollback-migration", "codex", "claude"])).toContain(
      "rollback-migration [harness]",
    );
    expect(commandPositionalError("profiles", ["migration-rollback"])).toContain(
      "invalid positional arguments",
    );
    // `--harness` is not a profiles flag, so it cannot silently widen a
    // one-harness rollback to every migrated harness.
    expect(commandFlagScopeError("profiles", ["harness"])).toContain("--harness");
    expect(findCommand("accounts-migration-rollback")).toBeUndefined();
    const profiles = findCommand("profiles") as CliCommandSpec;
    expect(renderCommandHelp(profiles)).toContain("rollback-migration [harness]");
    expect(renderHelp("0.0.0-test")).toContain("rollback-migration [harness]");
  });

  it("scopes --display-name to `profiles add` across every verb profiles dispatches (#570)", () => {
    const profiles = findCommand("profiles") as CliCommandSpec;
    // The scope check passes an undeclared verb, so a missing verb (or alias)
    // would silently keep ignoring the flag.
    const verbs = profiles.positionalPatterns.flatMap((pattern) => pattern.prefix ?? []);
    expect(Object.keys(profiles.subcommandFlags ?? {}).sort()).toEqual([...verbs].sort());
    expect([...verbs].sort()).toEqual([
      "add",
      "disable",
      "enable",
      "list",
      "login",
      "remove",
      "rm",
      "rollback-migration",
    ]);
    expect(commandPositionalError("profiles", ["add", "codex", "work"])).toBeNull();
    expect(KNOWN_FLAGS.has("display-name")).toBe(true);
    expect(profiles.flags).toContain("display-name");
    for (const verb of verbs) {
      const error = subcommandFlagScopeError("profiles", verb, ["display-name"]);
      if (verb === "add") expect(error).toBeNull();
      else expect(error, verb).toContain("--display-name");
      expect(subcommandFlagScopeError("profiles", verb, ["json"]), verb).toBeNull();
    }
    // The preflight union keeps it, so the add form reaches its handler.
    expect(commandFlagScopeError("profiles", ["display-name"])).toBeNull();
  });

  it("host fallback examples and recovery verbs project the registry, not hand lists", () => {
    expect(hostFallbackExamples()).toEqual([
      'claudexor ask "..."',
      'claudexor plan "..."',
      'claudexor agent "..."',
      'claudexor best-of "..." --n 4',
    ]);
    expect(recoveryVerbs()).toEqual([
      "inspect",
      "follow",
      "retry",
      "run-again",
      "apply",
      "decision",
    ]);
  });

  it("advertises the complete frozen review packet contract and rejects partial or mixed input", async () => {
    const review = CLI_COMMANDS.find((command) => command.id === "review");
    expect(review?.flags).toEqual(
      expect.arrayContaining([
        "evidence-dir",
        "artifacts-dir",
        "candidate-sha",
        "candidate-tree",
        "packet-manifest-digest",
      ]),
    );
    const partial = await reviewRefusal({
      _: ["review"],
      flags: { "evidence-dir": "/tmp/packet" },
    });
    expect(partial.error).toContain("usage: claudexor review");
    const mixed = await reviewRefusal({
      _: ["review"],
      flags: {
        diff: "/tmp/diff",
        "evidence-dir": "/tmp/packet",
        "artifacts-dir": "/tmp/artifacts",
        "candidate-sha": "a".repeat(40),
        "candidate-tree": "b".repeat(40),
        "packet-manifest-digest": "c".repeat(64),
      },
    });
    expect(mixed.error).toContain("cannot be combined");
  });

  it("refuses the retired --delta-scope before any review work, naming the replacement (#257)", async () => {
    const reviewDiff = vi
      .spyOn(Orchestrator.prototype, "reviewDiff")
      .mockRejectedValue(new Error("a retired invocation must not reach the review engine"));
    const sealedPacket = [
      ...["--evidence-dir", "/nonexistent/packet", "--artifacts-dir", "/nonexistent/artifacts"],
      ...["--candidate-sha", "a".repeat(40), "--candidate-tree", "b".repeat(40)],
      ...["--packet-manifest-digest", "c".repeat(64)],
    ];
    const retiredInvocations = [
      ["review", ...sealedPacket, "--delta-scope", "d".repeat(40)],
      ["review", "--diff", "/nonexistent/delta.patch", "--delta-scope", "d".repeat(40)],
      ["review", ...sealedPacket, "--delta-scope"],
      ["review", "--delta-scope", "--json"],
      ["review", "--delta-scope="],
    ];
    try {
      for (const argv of retiredInvocations) {
        const args = parseArgs(argv);
        // The generic value preflight leaves the retired flag to `review`, value or not.
        expect(requiredStringFlagError(args, VALUE_FLAGS)).toBeNull();
        const refusal = await reviewRefusal(args);
        expect(refusal.code).toBe("invalid_argument");
        expect(refusal.error).toContain("--delta-scope was retired");
        expect(refusal.error).toContain("claudexor review --diff delta.patch");
      }
      expect(reviewDiff).not.toHaveBeenCalled();
    } finally {
      reviewDiff.mockRestore();
    }
    const help = renderCommandHelp(findCommand("review") as CliCommandSpec);
    expect(help).toMatch(/--delta-scope <baseSha>\s+Retired; always errors/);
  });

  it("REPL help lists every slash command", () => {
    const help = renderReplHelp();
    const names = [...help.matchAll(/^[ \t]+(\/[\w-]+)(?=\s|$)/gm)].map((match) => match[1]);
    expect(names.sort()).toEqual(REPL_COMMANDS.map((c) => c.name).sort());
  });
});

describe("scoped command help + registry completeness (GH #28 / QA-057/057b/059)", () => {
  it("renderCommandHelp prints ONLY the resolved command's scoped usage, not the global list", () => {
    const inspect = findCommand("inspect");
    expect(inspect?.id).toBe("inspect");
    expect(findCommand("definitely-not-a-verb")).toBeUndefined();
    const help = renderCommandHelp(inspect as CliCommandSpec);
    expect(
      help.split("\n").filter((line) => /^(?:Usage: )?claudexor /.test(line.trimStart())),
    ).toEqual(["Usage: claudexor inspect <run_id>"]);
    expect(help).toContain(inspect?.summary as string);
    // Scoped help must not dump every other verb (that is the QA-057 defect).
    expect(help).not.toContain("claudexor daemon");
    expect(help).not.toContain("claudexor release");
  });

  it("commandHelpJson is a scoped machine catalog including the global affordances", () => {
    const profiles = findCommand("profiles");
    const j = commandHelpJson("9.9.9", profiles as CliCommandSpec);
    expect(j.ok).toBe(true);
    expect(j.version).toBe("9.9.9");
    expect(j.command.id).toBe("profiles");
    expect(j.flags.map((f) => f.name).sort()).toEqual(["display-name", "help", "json"]);
    const mcp = commandHelpJson("9.9.9", findCommand("mcp")!);
    expect(mcp.flags.map((f) => f.name).sort()).toEqual(["help", "json"]);
  });

  it("project help advertises the outputs sub-verb (QA-057b)", () => {
    const project = findCommand("project");
    expect(project?.usageArgs).toContain("outputs");
    const help = renderHelp("0.0.0-test");
    expect(help).toContain("outputs");
  });

  it("documents the optional release check-name argument and its default-compatible arity", () => {
    const release = findCommand("release");
    expect(release?.usageArgs).toContain("check-name [name]");
    expect(release?.positionalPatterns).toContainEqual({
      prefix: ["check-name"],
      min: 1,
      max: 2,
    });
  });
});
