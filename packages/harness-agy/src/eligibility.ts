/**
 * Google's per-account location refusal (#793). The issue reports two lines
 * from agy's own log for one refused probe; no `/model` output of a refused
 * account was captured. The fixed sentence is the only vendor text a status
 * carries for it.
 */
export const AGY_UNSUPPORTED_LOCATION =
  "Your current account is not eligible for Antigravity, because it is not currently available in your location.";

/** The verdict words of the two lines #793 quotes, after their Go source headers. */
const QUOTED_VERDICTS = [
  "Account ineligible: ",
  "Print mode: eligibility check failed: Eligibility check failed: ",
] as const;
const QUOTED_FORMS: readonly string[] = QUOTED_VERDICTS.map(
  (verdict) => verdict + AGY_UNSUPPORTED_LOCATION,
);

/** What the envelope's own error may also say: the sentence alone, or the
 * second quoted line without its `Print mode: ` prefix or with only its
 * inner verdict. */
const STATED_FORMS: readonly string[] = [
  ...QUOTED_FORMS,
  AGY_UNSUPPORTED_LOCATION,
  `eligibility check failed: Eligibility check failed: ${AGY_UNSUPPORTED_LOCATION}`,
  `Eligibility check failed: ${AGY_UNSUPPORTED_LOCATION}`,
];

/** The opening of any eligibility verdict, whatever its reason, in any case. */
const VERDICT = /account ineligible:|eligibility check failed:/i;

/** A Go log line's source header (`server_oauth.go:133] `), optionally after
 * glog's level, date, time and thread id. */
const LOG_HEADER = /^(?:[IWEF]\d{4} \d{2}:\d{2}:\d{2}\.\d+ +\d+ +)?[\w.-]+\.go:\d+\] /;

/** Whether the text holds an eligibility verdict that, from its first opening
 * to the end, is not the end of a quoted line: another reason, or the
 * sentence after another verdict. Only the verdict words may differ in case
 * here; this never makes a variant proof by itself. */
function otherVerdict(text: string): boolean {
  const at = text.search(VERDICT);
  if (at < 0) return false;
  const rest = text.slice(at);
  if (!rest.endsWith(AGY_UNSUPPORTED_LOCATION)) return true;
  const verdict = rest.slice(0, -AGY_UNSUPPORTED_LOCATION.length).toLowerCase();
  return !QUOTED_VERDICTS.some((quoted) => quoted.toLowerCase().endsWith(verdict));
}

/**
 * Whether one print probe whose envelope said ERROR proves the refusal by its
 * own words. `error` is the envelope's error: null when it names none,
 * undefined when it has one this reader cannot read (never proof).
 * - The error alone proves it as exactly a stated form, at any exit, as an
 *   authentication rejection does: it is the vendor's own answer.
 * - Otherwise stderr proves it only as exactly a quoted line (a Go log header
 *   allowed), read to its end, when agy exited 1 as #793 reports. That is
 *   circumstantial: exit 0 beside ERROR contradicts it, a missing code does
 *   not show a normal end, and no other code was reported.
 * - Another verdict or a phrase the caller gives a meaning, as the error or on
 *   any captured line, even of a cut stream, refutes it.
 * Other text is neither evidence nor shown.
 */
export function provesUnsupportedLocation(
  probe: { code: number | null; stderr: string; stderrComplete?: true },
  error: string | null | undefined,
  conflicts: (line: string) => boolean,
): boolean {
  if (error === undefined) return false;
  const stated = error === null ? null : error.trim();
  const logged = probe.stderr
    .split(/\r?\n/)
    .map((raw) => raw.trim().replace(LOG_HEADER, "").trim());
  const refutes = (text: string) => otherVerdict(text) || (text !== "" && conflicts(text));
  if ((stated !== null && refutes(stated)) || logged.some(refutes)) return false;
  if (stated !== null && STATED_FORMS.includes(stated)) return true;
  return (
    probe.code === 1 &&
    probe.stderrComplete === true &&
    logged.some((line) => QUOTED_FORMS.includes(line))
  );
}
