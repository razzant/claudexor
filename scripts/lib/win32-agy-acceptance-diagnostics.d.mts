export interface JsonSidecarRead {
  exists: boolean;
  value: unknown;
}

export interface LoginSidecarPaths {
  disclosure: string;
  input: string;
  state: string;
  receipt: string;
}

export type LoginSidecarReads = Record<keyof LoginSidecarPaths, JsonSidecarRead>;

export interface LoginSidecarVocabulary {
  errorCodes: readonly string[];
  flows: readonly string[];
  stages: readonly string[];
}

export interface LoginSidecarFacts {
  disclosure: {
    exists: boolean;
    readable: boolean;
    flow: string | null;
    url: "complete" | "truncated" | "other" | null;
    userCodeEmpty: boolean | null;
  };
  input: { exists: boolean; readable: boolean; consumed: boolean; valueRetained: boolean };
  state: { exists: boolean; readable: boolean; stage: string | null };
  receipt: {
    exists: boolean;
    readable: boolean;
    commandStarted: boolean | null;
    exitCode: number | null;
    signal: string | null;
    errorCode: string | null;
    decoded?: boolean;
  };
}

export const FIXTURE_SIGN_IN_URL: string;
export function openResultFile(path: string): {
  update(record: object): void;
  close(record: object): void;
};
export function loginSidecarPaths(jobDir: string): LoginSidecarPaths;
export function readLoginSidecars(paths: LoginSidecarPaths): LoginSidecarReads;
export function loginSidecarFacts(
  reads: LoginSidecarReads,
  vocabulary: LoginSidecarVocabulary,
): LoginSidecarFacts;
export function signInUrlFacts(
  stdout: string,
  loginUrl: {
    extractOAuthUrl: (text: string) => string | null;
    stripLoginControls: (text: string) => string;
  },
): {
  urlEndingObserved: boolean;
  stdoutUrl: LoginSidecarFacts["disclosure"]["url"];
};
export function settleInAppOutcome<
  Exit extends { code: number | null; signal: string | null },
  Receipt,
>(options: {
  finished: Promise<Exit>;
  diagnostics: {
    runnerExit?: { code: number | null; signal: string | null };
    sidecars?: LoginSidecarFacts;
  };
  paths: LoginSidecarPaths;
  decodeReceipt: (path: string) => Receipt | null;
  vocabulary: LoginSidecarVocabulary;
  persist: () => void;
}): Promise<{ exit: Exit; receipt: Receipt | null }>;
export function preferCapturedSidecars(
  captured: Partial<LoginSidecarFacts> | undefined,
  late: LoginSidecarFacts,
): {
  [Name in keyof LoginSidecarFacts]: LoginSidecarFacts[Name] & { source: "worker" | "test" };
};
