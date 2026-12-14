// QA helper inserted by a one-use workflow; it is not part of the product.
// The agy program and the profile listing are synthetic. Everything that
// answers is the build: the agy probe parser, the status composition and the
// control API route from packages/*/dist, served over local HTTP. Each body is
// checked against the JSON Schema of the base commit, the contract that
// existing clients were generated from.
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DaemonControlApiServer } from "@claudexor/control-api";
import { composeCredentialProfileEvidence } from "@claudexor/orchestrator";
import { claudexorOwnedRoot } from "@claudexor/util";
import Ajv from "ajv";
import { expect, it } from "vitest";
import { runAgyPrintCommand } from "../../packages/harness-agy/dist/print-command.js";
import {
  classifyAgyModelProbeResult,
  probeAgyCredentialProfile,
} from "../../packages/harness-agy/dist/profile.js";

const sentence =
  "Your current account is not eligible for Antigravity, because it is not currently available in your location.";
const base = process.env.QA_BASE ?? "";
const candidateTree = process.env.QA_PRODUCT_TREE ?? "";
const output = process.env.QA_WIRE_OUTPUT ?? "";

const baseSchema = (name: string) =>
  new Ajv({ strict: false, validateFormats: false }).compile(
    JSON.parse(
      execFileSync("git", ["show", `${base}:packages/schema/generated/${name}.schema.json`], {
        encoding: "utf8",
      }),
    ),
  );

type Outcome = "location" | "ok" | "logged-out" | "unknown";
type Status = Record<string, unknown>;

it("sends the typed location refusal only to clients that ask for it", async () => {
  expect(base).toMatch(/^[0-9a-f]{40}$/);
  expect(candidateTree).toMatch(/^[0-9a-f]{40}$/);
  expect(output).not.toBe("");
  // vitest.setup.ts points the Claudexor config dir at a fresh directory under TMPDIR.
  const temp = realpathSync(tmpdir());
  const root = realpathSync(claudexorOwnedRoot());
  expect(root.startsWith(temp + sep)).toBe(true);
  // Neither the fake vendor account nor a path on the runner may reach a body.
  const leaks = ["fixture-user", root, temp, homedir(), process.cwd()].filter((s) => s.length > 1);

  const quota = { snapshots: [], absences: [], refreshed_at: null };
  const row = async (id: string, outcome: Outcome) => {
    const home = join(root, "profiles", id);
    mkdirSync(home, { recursive: true });
    const program = join(home, `fixture-${outcome}`);
    const stdout =
      outcome === "ok"
        ? { status: "SUCCESS", command: { data: { id: "fixture" } } }
        : outcome === "logged-out"
          ? { status: "ERROR", error: "authentication required" }
          : { status: "ERROR" };
    const stderr =
      outcome === "location"
        ? [
            "printmode.go:494] Print mode: authenticated as fixture-user",
            `server_oauth.go:133] Account ineligible: ${sentence}`,
            `printmode.go:298] Print mode: eligibility check failed: Eligibility check failed: ${sentence}`,
          ].join("\n")
        : "unrelated fixture-user";
    writeFileSync(
      program,
      [
        "#!/bin/sh",
        `printf '%s\\n' '${stderr}' >&2`,
        `printf '%s\\n' '${JSON.stringify(stdout)}'`,
        `exit ${outcome === "ok" ? 0 : 1}`,
        "",
      ].join("\n"),
      { mode: 0o700, flag: "wx" },
    );
    const profile = {
      harness_id: "agy",
      profile_id: id,
      display_name: `Agy ${id}`,
      credential_kind: "config_dir_login",
      isolation_locator: home,
      secret_ref: null,
      enabled: true,
      created_at: null,
    };
    const raw = await probeAgyCredentialProfile(profile, {
      runModelProbe: async (env) =>
        classifyAgyModelProbeResult(await runAgyPrintCommand(program, "/model", env)),
    });
    const status = composeCredentialProfileEvidence(raw, {
      quota,
      unusable: [],
      model: null,
      route: "vendor_native",
    });
    // The listing names a fixture location instead of the runner's path.
    return {
      profile: { ...profile, isolation_locator: `/fixture/profiles/${id}` },
      status,
      identity: null,
    };
  };

  const refused = await row("abroad", "location");
  const neighbor = await row("home", "ok");
  const expired = await row("expired", "logged-out");
  const unknown = await row("unknown", "unknown");
  const recovered = await row("abroad", "ok");
  let profiles = [refused, neighbor, expired, unknown];
  const listing = () => ({ profiles, harnessAccounts: [], accountPools: [] });
  const server = new DaemonControlApiServer({
    host: "127.0.0.1",
    token: "fixture",
    daemon: {},
    services: {
      credentialProfiles: async (input) =>
        input?.snapshot
          ? {
              ...listing(),
              harnesses: [],
              git: {
                status: "available",
                version: "git version test",
                detail: null,
                remediation: null,
              },
              quota: input.view === "resources" ? { ...quota, resources: [] } : quota,
              quotaEventCursor: "fixture-cursor",
            }
          : listing(),
    },
  });

  const { host, port } = await server.start();
  const captures: unknown[] = [];
  try {
    expect(host).toBe("127.0.0.1");
    for (const phase of ["refusal", "recovery"]) {
      if (phase === "recovery") profiles = [recovered, neighbor, expired, unknown];
      for (const [query, schema] of [
        ["", "ControlCredentialProfilesResponse"],
        ["?snapshot=true", "ControlCredentialProfilesSnapshotResponse"],
        ["?snapshot=true&view=resources", "ControlCredentialProfilesResourcesResponse"],
      ]) {
        const validate = baseSchema(schema);
        for (const optIn of [false, true]) {
          const path = `/v2/credential-profiles${query}`;
          const response = await fetch(`http://${host}:${port}${path}`, {
            redirect: "error",
            headers: {
              Authorization: "Bearer fixture",
              "X-Claudexor-Protocol-Major": "3",
              "X-Claudexor-Quota-Sources": "1",
              ...(optIn ? { "X-Claudexor-Profile-Reasons": "1" } : {}),
            },
          });
          expect(response.status).toBe(200);
          const vary = response.headers.get("vary");
          expect(vary?.toLowerCase()).toContain("x-claudexor-profile-reasons");
          const body = (await response.json()) as { profiles: { status: Status }[] };
          const text = JSON.stringify(body);
          for (const leak of leaks) expect(text).not.toContain(leak);
          const statuses = body.profiles.map((entry) => entry.status);
          expect(statuses.map((s) => s.verification)).toEqual([
            phase === "refusal" ? "failed" : "passed",
            "passed",
            "failed",
            "not_run",
          ]);
          expect(statuses.map((s) => s.availability)).toEqual([
            "available",
            "available",
            "unavailable",
            "unknown",
          ]);
          const typed = phase === "refusal" && optIn;
          expect(statuses.map((s) => s.verification_reason ?? null)).toEqual([
            typed ? "unsupported_location" : null,
            null,
            null,
            null,
          ]);
          if (phase === "refusal") expect(statuses[0].detail).toBe(sentence);
          else expect(statuses[0].detail).not.toContain("location");
          // Existing strict clients accept every body except the opted-in refusal.
          const acceptedByBaseSchema = validate(body);
          if (typed) {
            expect(
              validate.errors?.some((e) => e.params.additionalProperty === "verification_reason"),
            ).toBe(true);
          }
          expect(acceptedByBaseSchema, JSON.stringify(validate.errors)).toBe(!typed);
          captures.push({ phase, path, optIn, vary, acceptedByBaseSchema, body });
        }
      }
    }
  } finally {
    await server.stop();
  }
  expect(captures).toHaveLength(12);
  const evidence = {
    base,
    candidateTree,
    kind: "Synthetic agy program and profile listing; built agy probe parser, status composition and control API route",
    captures,
  };
  writeFileSync(output, `${JSON.stringify(evidence, null, 2)}\n`, { flag: "wx" });
});
