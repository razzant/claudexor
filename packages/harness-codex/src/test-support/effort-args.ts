import { expect } from "vitest";

/** An absent effort and a malformed config token must not look the same. */
export function emittedEffort(args: string[]): string | null {
  const positions = args.flatMap((arg, i) => (arg.includes("model_reasoning_effort") ? [i] : []));
  if (!positions.length) return null;
  expect(positions).toHaveLength(1);
  const position = positions[0]!;
  expect(args[position - 1]).toBe("-c");
  const value = /^model_reasoning_effort="([^"]+)"$/.exec(args[position]!);
  expect(value).not.toBeNull();
  return value![1]!;
}
