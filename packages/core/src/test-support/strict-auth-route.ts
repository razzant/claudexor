import { expect } from "vitest";
import type { selectStrictAuthRoute } from "../auth-readiness.js";

export function expectStrictAuthRoute(select: typeof selectStrictAuthRoute) {
  const attempts: string[] = [];
  const attempt = (route: string, ready: boolean) => () => {
    attempts.push(route);
    return ready;
  };
  const sub = attempt("subscription", false);
  const key = attempt("api_key", true);

  expect(select("subscription", sub, key)).toBeNull();
  expect(attempts).toEqual(["subscription"]);
  attempts.length = 0;
  expect(select("auto", sub, key)).toBe("api_key");
  expect(attempts).toEqual(["subscription", "api_key"]);
  attempts.length = 0;
  expect(select("api_key", attempt("subscription", true), attempt("api_key", false))).toBeNull();
  expect(attempts).toEqual(["api_key"]);
}
