import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ControlRunApplicabilityResponse, type GitCapability } from "@claudexor/schema";
import { buildRunApplicabilityMatrix, projectRunApplicability } from "./run-applicability.js";

const roots: string[] = [];
const unavailable = {
  status: "developer_tools_stub",
  version: null,
  detail: "xcode-select: no developer tools",
  remediation: "Install Apple Command Line Tools with `xcode-select --install`, then retry.",
} satisfies GitCapability;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

describe("run Git applicability", () => {
  const independent = {
    applicable: true,
    requiresGit: false,
    code: null,
    reason: null,
    remediation: null,
  };
  const blocked = {
    applicable: false,
    requiresGit: true,
    code: "git_developer_tools_stub",
    reason: "Git is unavailable because Apple Command Line Tools are not installed.",
    remediation: unavailable.remediation,
  };
  it("keeps requirements visible while making every cell applicable when Git works", () => {
    const matrix = buildRunApplicabilityMatrix({
      repoRoot: "/repo",
      protectedPaths: [],
      git: { status: "available", version: "git version 2.50", detail: null, remediation: null },
    });
    const ready = { ...independent, requiresGit: true };
    expect(matrix).toEqual({
      in_place: { read_only: independent, agent_convergence: independent, agent_other: ready },
      isolated: { read_only: independent, agent_convergence: ready, agent_other: ready },
    });
  });

  it("keeps refusal codes closed and reason/remediation axes explicit", () => {
    const matrix = buildRunApplicabilityMatrix({
      repoRoot: "/repo",
      protectedPaths: [],
      git: unavailable,
    });
    const response = { repoRoot: "/repo", git: unavailable, matrix };
    expect(ControlRunApplicabilityResponse.safeParse(response).success).toBe(true);
    for (const [field, value] of [
      ["code", "git_maybe"],
      ["reason", undefined],
      ["remediation", undefined],
    ] as const) {
      const cell = { ...matrix.in_place.agent_other, [field]: value };
      const parsed = ControlRunApplicabilityResponse.safeParse({
        ...response,
        matrix: { ...matrix, in_place: { ...matrix.in_place, agent_other: cell } },
      });
      expect(parsed.success ? [] : parsed.error.issues.map((issue) => issue.path)).toEqual([
        ["matrix", "in_place", "agent_other", field],
      ]);
    }
  });

  it("validates the root and returns an exact root-scoped service response", async () => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-applicability-"));
    roots.push(root);
    await expect(
      projectRunApplicability(root, {
        gitCapability: async () => unavailable,
        protectedPaths: () => [],
      }),
    ).resolves.toEqual({
      repoRoot: root,
      git: unavailable,
      matrix: {
        in_place: { read_only: independent, agent_convergence: independent, agent_other: blocked },
        isolated: { read_only: independent, agent_convergence: blocked, agent_other: blocked },
      },
    });
    await expect(
      projectRunApplicability(".", {
        gitCapability: async () => unavailable,
        protectedPaths: () => [],
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: "project root must be an absolute path",
    });
  });

  it("loads real project protected paths instead of projecting a rootless default", async () => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-applicability-config-"));
    roots.push(root);
    mkdirSync(join(root, ".claudexor"));
    writeFileSync(
      join(root, ".claudexor", "config.yaml"),
      "version: 1\nconstraints:\n  protected_paths:\n    - migrations/**\n",
      "utf8",
    );
    const response = await projectRunApplicability(root, {
      gitCapability: async () => unavailable,
    });
    expect(response.matrix.in_place.agent_convergence).toEqual(blocked);
    expect(response.matrix.in_place.read_only).toEqual(independent);
  });
});
