import { vi } from "vitest";

/** The entire output of one command, including any bytes before its result. */
export async function captureText(fn: () => Promise<number>) {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    const code = await fn();
    const bytes = stdout.mock.calls.map(([chunk]) =>
      typeof chunk === "string" ? Buffer.from(chunk) : chunk,
    );
    return { code, text: Buffer.concat(bytes).toString("utf8") };
  } finally {
    stdout.mockRestore();
  }
}
