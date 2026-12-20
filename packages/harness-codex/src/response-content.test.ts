import { describe, expect, it } from "vitest";
import { ModelCallRequest } from "@claudexor/schema";
import { buildResponsesRequest, CODEX_CONTINUATION_FORMAT } from "./responses.js";
import { wav } from "./test-support/wav.js";

const block = (data: unknown) => ({ type: "input_audio", input_audio: { format: "wav", data } });
const user = (...content: unknown[]) => ({ role: "user", content });
const valid = wav(1).toString("base64");
const route = {
  source: "codex",
  model: "test-model",
  credentialProfileId: "work",
  accountFingerprint: "a",
};

function project(...messages: unknown[]) {
  return buildResponsesRequest(
    ModelCallRequest.parse({
      source: "codex",
      model: "test-model",
      account: { mode: "auto" },
      messages,
    }),
    route,
  );
}

describe("Codex caller-supplied audio", () => {
  it("preserves a single sample and resets the block budget for each request", () => {
    const message = user(block(valid));
    for (let i = 0; i < 2; i++) {
      expect(project(message).input).toEqual([
        {
          type: "message",
          role: "user",
          content: [{ type: "input_audio", audio_url: `data:audio/wav;base64,${valid}` }],
        },
      ]);
    }
  });

  it.each(["assistant", "system", "developer", "tool"])("does not translate %s audio", (role) => {
    expect(() =>
      project({
        role,
        content: [block(valid)],
        ...(role === "tool" ? { tool_call_id: "call" } : {}),
      }),
    ).toThrow(/only in user/);
  });

  it("refuses request audio in matched native replay or the canonical assistant content it replaces", () => {
    const replay = (item: unknown, content: unknown = null) => ({
      role: "assistant",
      content,
      nativeContinuation: { format: CODEX_CONTINUATION_FORMAT, route, payload: [item] },
    });
    const audio = { type: "input_audio", audio_url: `data:audio/wav;base64,${valid}` };
    const call = {
      type: "function_call",
      call_id: "c1",
      name: "describe",
      arguments: JSON.stringify(audio),
    };
    for (const message of [
      replay(audio),
      replay({ type: "message", role: "user", content: [audio] }),
      replay({ type: "function_call_output", call_id: "c1", output: [audio] }),
      replay(call, [block(valid)]),
    ])
      expect(() => project(message, user(block(valid)))).toThrow(/audio/i);
    // Opaque function arguments are not content parts.
    expect(project(replay(call)).input).toEqual([call]);
  });

  it("bounds the entire request, not just individual messages", () => {
    const audio = block(valid);
    expect(() => project(user(audio, audio))).toThrow(/only one audio/);
    expect(() => project(user(audio), user(audio))).toThrow(/only one audio/);
    expect(() => project(user(block(wav(16000 * 600 + 1).toString("base64"))))).toThrow(
      /600 seconds/,
    );
  });

  it("refuses noncanonical spelling, extra fields, alternate formats and remote references", () => {
    for (const bad of [
      block(""),
      block(1),
      block("AA=="),
      block(valid.slice(0, -1)),
      block(` ${valid}`),
      block(`data:audio/wav;base64,${valid}`),
      block("https://example.test/clip.wav"),
      { type: "input_audio", audio_url: `data:audio/wav;base64,${valid}` },
      { type: "input_audio", input_audio: { data: valid, format: "mp3" } },
      { type: "input_audio", input_audio: { data: valid, format: "wav", url: "extra" } },
      { ...block(valid), detail: "extra" },
    ])
      expect(() => project(user(bad))).toThrow(/canonical base64/);
  });

  it("checks every PCM and RIFF field and requires whole samples", () => {
    for (const offset of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
      const damaged = wav();
      damaged[offset] = damaged[offset]! ^ 1;
      expect(() => project(user(block(damaged.toString("base64"))))).toThrow(/canonical base64/);
    }
    const odd = wav().subarray(0, -1);
    odd.writeUInt32LE(odd.length - 8, 4);
    odd.writeUInt32LE(odd.length - 44, 40);
    for (const bad of [odd, wav(0)])
      expect(() => project(user(block(bad.toString("base64"))))).toThrow(/canonical base64/);
  });
});
