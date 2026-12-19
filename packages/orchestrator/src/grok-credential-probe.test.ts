/** The credential-differential consumer of the REAL Grok login probe: a
 * scripted stand-in for `grok models` is captured exactly as in production.
 * No Grok binary, account, token or network is involved. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CredentialProfile, type CredentialProfileStatus } from "@claudexor/schema";
import { createGrokAdapter } from "../../harness-grok/src/index.js";
import { probeGrokLogin, type GrokLoginProbe } from "../../harness-grok/src/models.js";
import { differentialSubjectVerdict } from "./credential-differential.js";

const RECOGNIZED_AUTH = {
  "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": { key: "synthetic-placeholder" },
};
let bins = "";
let home = "";
let previousBin: string | undefined;

beforeEach(() => {
  previousBin = process.env.CLAUDEXOR_GROK_BIN;
  bins = mkdtempSync(join(tmpdir(), "grok-differential-bin-"));
  home = join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", "grok-differential");
  mkdirSync(join(home, ".grok"), { recursive: true });
  writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify(RECOGNIZED_AUTH));
});

afterEach(() => {
  if (previousBin === undefined) delete process.env.CLAUDEXOR_GROK_BIN;
  else process.env.CLAUDEXOR_GROK_BIN = previousBin;
  rmSync(bins, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

function fakeGrok(body: string): void {
  const path = join(bins, "grok");
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  process.env.CLAUDEXOR_GROK_BIN = path;
}

async function verdict(probeLogin: typeof probeGrokLogin) {
  const profile = CredentialProfile.parse({
    profile_id: "grok-differential",
    harness_id: "grok",
    display_name: "differential",
    credential_kind: "config_dir_login",
    isolation_locator: home,
  });
  const answers: GrokLoginProbe[] = [];
  const statuses: CredentialProfileStatus[] = [];
  const adapter = createGrokAdapter({
    probeLogin: async (env, signal) => {
      const answer = await probeLogin(env, signal);
      answers.push(answer);
      return answer;
    },
  });
  const result = await differentialSubjectVerdict({
    harnessId: "grok",
    profile,
    model: null,
    quota: { snapshots: [], absences: [] },
    transients: [],
    probe: async (candidate) => {
      const status = await adapter.probeCredentialProfile!(candidate);
      statuses.push(status);
      return status;
    },
  });
  return { result, answers, statuses };
}

describe.skipIf(process.platform === "win32")(
  "Grok probe evidence in the credential differential",
  () => {
    async function expectUnknown(body: string, detail: string, budgetMs?: number) {
      fakeGrok(body);
      const { result, answers, statuses } = await verdict((env, signal) =>
        probeGrokLogin(env, signal, budgetMs),
      );
      expect(answers).toMatchObject([
        { authenticated: false, failed: true, detail: expect.stringContaining(detail) },
      ]);
      expect(answers[0]!.timedOut === true).toBe(budgetMs !== undefined);
      expect(statuses).toMatchObject([
        { profile_id: "grok-differential", availability: "unknown", verification: "not_run" },
      ]);
      expect(result).toBeNull();
    }

    it(
      "keeps login unknown when the probe times out",
      () => expectUnknown("sleep 30", "did not answer", 300),
      40_000,
    );

    it.each([
      ["banner with failure", 'echo "You are logged in with grok.com."; exit 3', "exit 3"],
      ["login wording", 'echo "Error: not logged in. Run grok login." >&2; exit 1', "exit 1"],
      ["proxy response", 'echo "HTTP 401 Unauthorized" >&2; exit 1', "exit 1"],
      [
        "another issuer",
        'echo "You are logged in with Example SSO."',
        "did not confirm a grok.com login",
      ],
    ] as const)("keeps login unknown and records no refusal for %s", (_case, body, detail) =>
      expectUnknown(body, detail),
    );

    it("still records a definite refusal the probe reports (contract control)", async () => {
      const { result } = await verdict(async () => ({
        authenticated: false,
        models: [],
        detail: "refused",
      }));
      expect(result).toMatchObject({ code: "verification_failed", source: "local_probe" });
    });
  },
);
