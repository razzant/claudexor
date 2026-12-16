import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { terminateAppServerChild } from "./setup-login-runner.js";
import { boundedTail, createTailBuffer } from "./setup-login-io.js";

describe("device-login output tail redaction (X224 ring path)", () => {
  it("a secret split by the 4096-byte ring boundary does not survive as a prefix-less fragment", () => {
    const buf = createTailBuffer();
    // The boundary cuts the leading text attached to the token.
    buf.push(Buffer.from("A".repeat(4090)));
    const secret = ["sk", "ant", "DEADBEEFCAFEBABE0123456789"].join("-"); // runtime-assembled: never a literal token at rest
    buf.push(Buffer.from(secret + " trailing\n"));
    const out = buf.text();
    // The full token is redacted; the boundary fragment must not leak either.
    expect.soft(out).not.toContain("DEADBEEFCAFEBABE0123456789");
    expect(out).toContain("trailing");
    // Now the ring itself cuts precisely the seven-byte prefix.
    const cut = createTailBuffer();
    const raw = (secret + " trailing").padEnd(4096 + 7);
    expect(raw.slice(-4096).startsWith("DEADBEEF")).toBe(true);
    cut.push(Buffer.from(raw));
    expect(cut.text()).toBe("trailing");
  });

  it("untruncated short output keeps its first token whole", () => {
    const buf = createTailBuffer();
    buf.push(Buffer.from("device code rejected by server\n"));
    expect(buf.text()).toBe("device code rejected by server");
  });

  it("boundedTail leaves a whole non-truncated string's leading word intact", () => {
    expect(boundedTail("firstword then rest", false)).toBe("firstword then rest");
  });

  it("redacts before selecting a direct-string tail boundary", () => {
    const secret = ["sk", "or", "v1", "BOUNDARYSECRETVALUE1234567890"].join("-");
    const raw = (secret + " trailing").padEnd(4096 + 9);
    expect(raw.slice(-4096).startsWith("BOUNDARY")).toBe(true);
    expect(boundedTail(raw)).toBe("[redacted] trailing");
  });

  it.each([4096, 4097])("clamps %i-byte multibyte input on a UTF-8 boundary", (size) => {
    const suffix = "a".repeat(size - 4);
    const text = `€ ${suffix}`;
    expect(Buffer.byteLength(text)).toBe(size);
    const expected = size === 4096 ? text : suffix;
    expect(boundedTail(text)).toBe(expected);
    // Split inside the euro sign without relying on child writes to stay separate.
    const bytes = Buffer.from(text);
    const tail = createTailBuffer();
    tail.push(bytes.subarray(0, 1));
    tail.push(bytes.subarray(1));
    expect(tail.text()).toBe(expected);
  });

  it("an OAuth authorization URL's query never enters a durable tail (transient-only contract)", () => {
    const out = boundedTail(
      "Visit https://auth.openai.com/oauth/authorize?client_id=app_x&state=Zx9kQ2mP41Ns&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM and approve.",
    );
    expect(out).not.toContain("state=");
    expect(out).not.toContain("code_challenge");
    expect(out).toContain("https://auth.openai.com/oauth/authorize?[redacted]");
    expect(out).toContain("and approve.");
  });

  it("a device verification URL keeps host+path for diagnosis but drops its query", () => {
    const out = boundedTail(
      "First, visit https://github.com/login/device?user_code=ABCD-EFGH to continue.",
    );
    expect(out).toContain("https://github.com/login/device?[redacted]");
    expect(out).not.toContain("ABCD-EFGH");
  });

  it("a query-less URL survives whole", () => {
    expect(boundedTail("see https://example.com/docs/errors for details")).toBe(
      "see https://example.com/docs/errors for details",
    );
  });
});

describe("device-login app-server termination", () => {
  function childThatClosesOn(
    signalToClose: NodeJS.Signals,
    delayMs: number,
    failTerm: "none" | "sync" | "late" = "none",
  ) {
    const child = new EventEmitter() as ChildProcess;
    child.on("error", () => {});
    Object.assign(child, {
      exitCode: null,
      signalCode: null,
      kill: vi.fn((signal: NodeJS.Signals) => {
        if (signal === "SIGTERM" && failTerm !== "none") {
          const fail = () => child.emit("error", new Error("TERM delivery failed"));
          if (failTerm === "sync") fail();
          else queueMicrotask(fail);
        }
        if (signal === signalToClose) {
          setTimeout(() => {
            Object.assign(child, { signalCode: signal });
            child.emit("close", null, signal);
          }, delayMs);
        }
        return true;
      }),
    });
    return child;
  }

  it("waits for a slow cooperative TERM before returning", async () => {
    const child = childThatClosesOn("SIGTERM", 10);
    const close = vi.fn();
    await terminateAppServerChild(child, { close }, { termGraceMs: 100, killGraceMs: 10 });
    expect(close).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(child.signalCode).toBe("SIGTERM");
  });

  it.each(["none", "sync", "late"] as const)(
    "waits for confirmed SIGKILL close after an ignored TERM (delivery error: %s)",
    async (failTerm) => {
      const child = childThatClosesOn("SIGKILL", 5, failTerm);
      await terminateAppServerChild(
        child,
        { close: vi.fn() },
        { termGraceMs: 1, killGraceMs: 100 },
      );
      expect(child.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
      expect(child.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
      expect(child.signalCode).toBe("SIGKILL");
    },
  );
});

/**
 * A tty-backed login ECHOES what the runner writes, so the pasted sign-in code
 * comes straight back out on the tee'd output and would otherwise ride a
 * failure receipt to disk (INV-146). The tail is told to forget the delivered
 * value — and must forget it in the shapes a terminal actually produces.
 */
describe("createTailBuffer().forget (tty echo of a delivered sign-in code)", () => {
  const echoed = (code: string): string => {
    const tail = createTailBuffer();
    tail.forget(code);
    // The line discipline turns a CR into a line break, so the code comes back
    // as the runner wrote it OR split across lines.
    tail.push(
      Buffer.from(`Sign in: https://vendor/auth\n${code.replaceAll("\r", "\n")}\nrejected`),
    );
    return tail.text();
  };

  it("forgets a short code, a padded one, and one a terminal split across lines", () => {
    for (const code of [
      "code-123456",
      "x",
      "a9x",
      "  spaced-code  ",
      "abcd1234\refgh5678",
      "AB\r\nCD",
    ]) {
      const out = echoed(code);
      expect(out).toContain("rejected");
      for (const part of code.split(/[\r\n]+/)) {
        if (part.trim()) expect(out).not.toContain(part.trim());
      }
    }
  });

  it("forgets a code the vendor re-prints IN COLOUR", () => {
    // Escapes inside the value defeat an exact-string match; stripping them
    // afterwards then reassembles the plaintext into a durable receipt.
    const code = "4/0AY0e-PASTEDCODE-xyz";
    const tail = createTailBuffer();
    tail.forget(code);
    tail.push(Buffer.from("rejected: \u001b[32m4/0AY0e-\u001b[0mPASTEDCODE-xyz\n"));
    const out = tail.text();
    expect(out).not.toContain("PASTEDCODE");
    expect(out).toContain("rejected");
  });
});
