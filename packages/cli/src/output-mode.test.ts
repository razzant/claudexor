import { describe, expect, it } from "vitest";
import { cliOutputMode } from "./output-mode.js";

describe("CLI output mode", () => {
  it("parses the full mode before dispatch", () => {
    expect(cliOutputMode({ _: [], flags: {} })).toBe("human");
    expect(cliOutputMode({ _: [], flags: { json: true } })).toBe("json");
    expect(cliOutputMode({ _: [], flags: { "json-stream": true } })).toBe("json-stream");
    expect(cliOutputMode({ _: [], flags: { json: true, "json-stream": true } })).toBe("conflict");
  });
});
