import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";

/** Failure facts the Win32 agy acceptance worker and its test keep, the file
 * that carries them, and the worker's in-app outcome check that records them
 * first. Every fact is allowlisted and typed: raw output, the OAuth URL and the
 * one-shot input never enter them. */

/** What the fake vendor prints, in two pieces, as its sign-in link. */
export const FIXTURE_SIGN_IN_URL =
  "https://accounts.google.com/o/oauth2/auth?state=claudexor-conpty-fixture";

/** The worker's result file. Its first outcome closes it: the runner events and
 * errors that the end of a run causes come later and must not replace it, not
 * even when storing it failed at first. */
export function openResultFile(path) {
  let outcome;
  const write = (text) => {
    writeFileSync(`${path}.tmp`, `${text}\n`, "utf8");
    renameSync(`${path}.tmp`, path);
  };
  return {
    update(record) {
      if (outcome === undefined) write(JSON.stringify(record));
    },
    close(record) {
      outcome ??= JSON.stringify(record);
      write(outcome);
    },
  };
}

/** The sidecars of one login job, by the names its manifest gives the runner. */
export function loginSidecarPaths(jobDir) {
  return {
    disclosure: join(jobDir, "runner-devicecode.json"),
    input: join(jobDir, "runner-input.json"),
    state: join(jobDir, "runner-state.json"),
    receipt: join(jobDir, "runner-result.json"),
  };
}

/** Those sidecars, read without throwing. */
export function readLoginSidecars(paths) {
  return {
    disclosure: readJsonSidecar(paths.disclosure),
    input: readJsonSidecar(paths.input),
    state: readJsonSidecar(paths.state),
    receipt: readJsonSidecar(paths.receipt),
  };
}

/** Allowlisted facts of those sidecars. The closed vocabularies come from the
 * schema (`errorCodes` for the receipt, `flows` for the disclosure, `stages` for
 * the runner state); any other value reads as "unrecognized". */
export function loginSidecarFacts(
  { disclosure, input, state, receipt },
  { errorCodes, flows, stages },
) {
  const disclosureValue = jsonObject(disclosure.value);
  const inputValue = jsonObject(input.value);
  const stateValue = jsonObject(state.value);
  const receiptValue = jsonObject(receipt.value);
  return {
    disclosure: {
      exists: disclosure.exists,
      readable: disclosureValue !== null,
      flow: disclosureValue === null ? null : closed(disclosureValue.flow, flows),
      url: disclosureValue === null ? null : signInUrlFact(disclosureValue.verificationUrl),
      userCodeEmpty: disclosureValue === null ? null : disclosureValue.userCode === "",
    },
    input: {
      exists: input.exists,
      readable: inputValue !== null,
      consumed: inputValue?.consumed === true,
      valueRetained: inputValue !== null && Object.hasOwn(inputValue, "value"),
    },
    state: {
      exists: state.exists,
      readable: stateValue !== null,
      stage: stateValue === null ? null : closed(stateValue.stage, stages),
    },
    receipt: {
      exists: receipt.exists,
      readable: receiptValue !== null,
      commandStarted:
        typeof receiptValue?.commandStarted === "boolean" ? receiptValue.commandStarted : null,
      exitCode: Number.isSafeInteger(receiptValue?.exitCode) ? receiptValue.exitCode : null,
      signal:
        typeof receiptValue?.signal === "string"
          ? closed(receiptValue.signal, Object.keys(constants.signals))
          : null,
      errorCode:
        receiptValue === null || receiptValue.errorCode === undefined
          ? null
          : closed(receiptValue.errorCode, errorCodes),
    },
  };
}

/** The outer pipe can chunk output differently from the login worker. Describe only
 * what this pipe received, without inferring which URL the worker tried to write. */
export function signInUrlFacts(stdout, { extractOAuthUrl, stripLoginControls }) {
  const url = extractOAuthUrl(stdout);
  return {
    urlEndingObserved: stripLoginControls(stdout).includes(FIXTURE_SIGN_IN_URL.split("/").at(-1)),
    stdoutUrl: url === null ? null : signInUrlFact(url),
  };
}

/** The worker's in-app outcome check. It awaits the runner itself, so the
 * worker never holds the exit before its facts are kept: exit facts first, then
 * sidecar facts and whether the strict decoder accepted the receipt, then
 * `persist`, and only then the checks. Returns the exit and decoded receipt. */
export async function settleInAppOutcome({
  finished,
  diagnostics,
  paths,
  decodeReceipt,
  vocabulary,
  persist,
}) {
  const exit = await finished;
  diagnostics.runnerExit = { code: exit.code, signal: exit.signal };
  diagnostics.sidecars = loginSidecarFacts(readLoginSidecars(paths), vocabulary);
  const receipt = decodeReceipt(paths.receipt);
  diagnostics.sidecars.receipt.decoded = receipt !== null;
  persist();
  check(exit.code === 0, `in-app runner exited ${String(exit.code)}`);
  check(exit.signal === null, "in-app runner exited by signal");
  check(receipt?.commandStarted === true, "in-app receipt did not validate helper start");
  check(receipt?.exitCode === 0, "in-app receipt did not preserve native exit 0");
  check(receipt?.signal === null, "in-app receipt recorded a signal");
  check(receipt?.errorCode === undefined, "in-app receipt recorded a transport error");
  check(receipt?.outputTail === undefined, "successful in-app receipt retained output");
  return { exit, receipt };
}

/** Sidecar facts for a failure message. The worker's capture wins over the
 * test's later read: it was taken at the runner's exit or at the first failure,
 * before the worker's own cleanup removed any sidecar. */
export function preferCapturedSidecars(captured, late) {
  return Object.fromEntries(
    Object.entries(late).map(([name, facts]) => [
      name,
      captured?.[name] ? { source: "worker", ...captured[name] } : { source: "test", ...facts },
    ]),
  );
}

function readJsonSidecar(path) {
  try {
    return { exists: true, value: JSON.parse(readFileSync(path, "utf8")) };
  } catch {
    return { exists: existsSync(path), value: null };
  }
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function jsonObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function closed(value, vocabulary) {
  return vocabulary.includes(value) ? value : "unrecognized";
}

/** How much of the link arrived, never the link itself. */
function signInUrlFact(url) {
  if (url === FIXTURE_SIGN_IN_URL) return "complete";
  const partial = typeof url === "string" && url !== "" && FIXTURE_SIGN_IN_URL.startsWith(url);
  return partial ? "truncated" : "other";
}
