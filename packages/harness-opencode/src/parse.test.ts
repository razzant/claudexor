import { describe, expect, it } from "vitest";
import { HarnessEvent } from "@claudexor/schema";
import { parseOpenCodeEvent } from "./parse.js";

describe("parseOpenCodeEvent", () => {
  it("maps message/tool/error shapes", () => {
    const msg = parseOpenCodeEvent({ type: "message", text: "hi there" }, "s1") ?? [];
    expect(msg[0]?.type).toBe("message");
    expect(msg[0]?.text).toBe("hi there");

    const edit = parseOpenCodeEvent({ type: "tool", tool: "edit", path: "a.ts" }, "s1") ?? [];
    expect(edit[0]?.type).toBe("file_change");
    expect(edit[0]?.payload?.["path"]).toBe("a.ts");

    const tool = parseOpenCodeEvent({ type: "tool", tool: "bash" }, "s1") ?? [];
    expect(tool[0]?.type).toBe("tool_call");

    const err = parseOpenCodeEvent({ type: "error", error: "boom" }, "s1") ?? [];
    expect(err[0]?.type).toBe("error");

    for (const e of [...msg, ...edit, ...tool, ...err])
      expect(() => HarnessEvent.parse(e)).not.toThrow();
  });
});

describe("tool targets are the agent's own actions, kept exact (INV-146)", () => {
  it("keeps a credential-shaped command in the tool target", () => {
    const token = ["ghp", "q7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0Yc2Ae9U"].join("_");
    const out = parseOpenCodeEvent(
      { type: "tool", tool: "bash", args: { command: `export KEY=${token}` } },
      "s1",
    );
    expect(out?.[0]?.tool?.target).toBe(`export KEY=${token}`);
  });
});
