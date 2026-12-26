import { describe, expect, it } from "vitest";
import { ModelCallRequest } from "@claudexor/schema";
import { decodeStrictBase64 } from "./response-content.js";
import {
  buildResponsesRequest,
  CODEX_CONTINUATION_FORMAT,
  type CodexModelError,
} from "./responses.js";
import { m4a, mp3, ogg, webm } from "./test-support/audio.js";
import { chunk, fmt, riff, wav } from "./test-support/wav.js";

const block = (data: unknown) => ({ type: "input_audio", input_audio: { format: "wav", data } });
const compressed = (format: string, data: string) => ({
  type: "input_audio",
  input_audio: { format, data },
});
const user = (...content: unknown[]) => ({ role: "user", content });
const tool = (...content: unknown[]) => ({ role: "tool", tool_call_id: "call", content });
const audioUrl = (data: string) => `data:audio/wav;base64,${data}`;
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

function problem(...messages: unknown[]) {
  try {
    project(...messages);
  } catch (error) {
    return (error as CodexModelError).problem;
  }
  throw new Error("The request was not refused.");
}

/** What an input refusal says before "Nothing was sent."; it never repeats the caller's media. */
function refusal(media: string, ...messages: unknown[]): string {
  const refused = problem(...messages);
  if (media.length >= 8) expect(JSON.stringify(refused)).not.toContain(media);
  expect(refused).toMatchObject({ code: "unsupported_input", retryable: false });
  expect(refused.message).toMatch(/ Nothing was sent\.$/);
  return refused.message.replace(/ Nothing was sent\.$/, "");
}

describe("Codex caller-supplied audio", () => {
  it("forwards WAV unchanged in user content and tool outputs, in order beside images", () => {
    const voice = wav(96_000, { rate: 48_000 }).toString("base64");
    const stereo = wav(4, { rate: 44_100, channels: 2 }).toString("base64");
    const tagged = riff([
      chunk("fmt ", fmt()),
      chunk("LIST", Buffer.from("INFOISFT\x05\x00\x00\x00Lavf\x00\x00", "latin1")),
      chunk("data", Buffer.alloc(4, 1)),
    ]).toString("base64");
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const remote = "https://example.test/a.png";
    const call = { id: "call", type: "function", function: { name: "record", arguments: "{}" } };
    expect(
      project(
        user(
          { type: "input_image", image_url: png },
          block(voice),
          { type: "image_url", image_url: { url: remote, detail: "low" } },
          block(stereo),
        ),
        { role: "assistant", content: null, tool_calls: [call] },
        tool({ type: "text", text: "clip" }, block(tagged), { type: "image_url", image_url: png }),
      ).input,
    ).toEqual([
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_image", image_url: png },
          { type: "input_audio", audio_url: audioUrl(voice) },
          { type: "input_image", image_url: remote, detail: "low" },
          { type: "input_audio", audio_url: audioUrl(stereo) },
        ],
      },
      { type: "function_call", call_id: "call", name: "record", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "call",
        output: [
          { type: "input_text", text: "clip" },
          { type: "input_audio", audio_url: audioUrl(tagged) },
          { type: "input_image", image_url: png },
        ],
      },
    ]);
  });

  it("counts 128 blocks across the whole request, history included, afresh for each request", () => {
    const history = Array.from({ length: 64 }, () => user(block(valid), block(valid)));
    for (let i = 0; i < 2; i++) expect(project(...history).input).toHaveLength(64);
    expect(refusal(valid, ...history, tool(block(valid)))).toMatch(
      /^Audio at messages\[64\]\.content\[0\] is block 129; Codex accepts at most 128 audio blocks per request, history included\.$/,
    );
  });

  it.each(["assistant", "system", "developer"])("does not translate %s audio", (role) => {
    expect(refusal(valid, { role, content: [block(valid)] })).toBe(
      "Audio at messages[0].content[0] is supported only in user and tool messages.",
    );
  });

  it("refuses request audio in matched native replay or the canonical assistant content it replaces", () => {
    const replay = (item: unknown, content: unknown = null) => ({
      role: "assistant",
      content,
      nativeContinuation: { format: CODEX_CONTINUATION_FORMAT, route, payload: [item] },
    });
    const audio = { type: "input_audio", audio_url: audioUrl(valid) };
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

  it("accepts only the Chat input_audio block naming one of the five containers", () => {
    for (const bad of [
      block(""),
      block(1),
      { type: "input_audio", audio_url: audioUrl(valid) },
      ...["flac", "aac", "WAV", "audio/wav", "pcm16"].map((format) => ({
        type: "input_audio",
        input_audio: { data: valid, format },
      })),
      { type: "input_audio", input_audio: { data: valid, format: "wav", url: "extra" } },
      { ...block(valid), detail: "extra" },
    ])
      expect(refusal(valid, user(bad))).toBe(
        'Audio at messages[0].content[0] must be { type: "input_audio", input_audio: { format: "wav" | "mp3" | "m4a" | "webm" | "ogg", data } }.',
      );
  });

  it("forwards M4A, Ogg, WebM and MP3 unchanged under their canonical types, in user and tool content", () => {
    const [aac, opus, webmOpus, mpeg, tagged] = [
      m4a(1),
      ogg(2),
      webm(3),
      mp3(4),
      mp3(5, { id3: true }),
    ].map((bytes) => bytes.toString("base64"));
    const call = { id: "call", type: "function", function: { name: "record", arguments: "{}" } };
    expect(
      project(
        user(
          { type: "text", text: "Count the tones in each clip." },
          compressed("m4a", aac!),
          compressed("ogg", opus!),
          compressed("webm", webmOpus!),
          compressed("mp3", mpeg!),
        ),
        { role: "assistant", content: null, tool_calls: [call] },
        tool(compressed("mp3", tagged!), block(valid)),
      ).input,
    ).toEqual([
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "Count the tones in each clip." },
          { type: "input_audio", audio_url: `data:audio/mp4;base64,${aac}` },
          { type: "input_audio", audio_url: `data:audio/ogg;base64,${opus}` },
          { type: "input_audio", audio_url: `data:audio/webm;base64,${webmOpus}` },
          { type: "input_audio", audio_url: `data:audio/mpeg;base64,${mpeg}` },
        ],
      },
      { type: "function_call", call_id: "call", name: "record", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "call",
        output: [
          { type: "input_audio", audio_url: `data:audio/mpeg;base64,${tagged}` },
          { type: "input_audio", audio_url: audioUrl(valid) },
        ],
      },
    ]);
  });

  it("refuses bytes that do not begin with the named container, without repeating them", () => {
    const mismatches: Array<[string, Buffer]> = [
      ["mp3", wav(400)],
      ["m4a", mp3(6)],
      ["ogg", webm(7)],
      ["webm", ogg(8)],
      ["mp3", Buffer.from([0xff, 0xf1, 0x50, 0x80, 0, 0, 0, 0, 0, 0, 0, 0])], // ADTS AAC
      ["m4a", Buffer.from("exact text bytes")],
    ];
    for (const [format, bytes] of mismatches) {
      const data = bytes.toString("base64");
      expect(refusal(data, user(block(valid)), user(compressed(format, data)))).toBe(
        `Audio at messages[1].content[0] does not begin with a valid ${format} container.`,
      );
    }
    // WAV keeps its stricter PCM16 proof whatever the bytes are.
    expect(refusal("", user(block(mp3(9).toString("base64"))))).toBe(
      "Audio at messages[0].content[0] is not a complete 16-bit PCM WAV.",
    );
  });

  it("applies one decoded-size and block budget to every container", () => {
    const history = Array.from({ length: 64 }, (_, index) =>
      user(compressed("ogg", ogg(index).toString("base64")), block(valid)),
    );
    expect(project(...history).input).toHaveLength(64);
    expect(refusal("", ...history, user(compressed("m4a", m4a(1).toString("base64"))))).toBe(
      "Audio at messages[64].content[0] is block 129; Codex accepts at most 128 audio blocks per request, history included.",
    );
    expect(refusal("", user(compressed("webm", "A".repeat(69_905_072))))).toBe(
      "Audio at messages[0].content[0] has 69905072 base64 characters; 52428800 decoded bytes allow at most 69905068.",
    );
  });

  it("requires canonical standard base64 within the declared decoded size", () => {
    // 110 bytes encode with one padding character, so its two unused bits exist.
    const padded = wav(33).toString("base64");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const unusedBits = `${padded.slice(0, -2)}${alphabet[alphabet.indexOf(padded.at(-2)!) ^ 1]}=`;
    expect(Buffer.from(unusedBits, "base64").equals(wav(33))).toBe(true);
    expect(project(user(block(padded))).input).toHaveLength(1);
    for (const bad of [
      padded.slice(0, -1),
      ` ${padded}`,
      `${padded.slice(0, 40)}\n${padded.slice(40)}`,
      unusedBits,
      wav(1).toString("base64url"),
      audioUrl(valid),
      "https://example.test/clip.wav",
    ])
      expect(refusal(bad, user(block(bad)))).toBe(
        "Audio at messages[0].content[0] is not canonical standard base64 of at most 52428800 decoded bytes.",
      );
    // The character bound refuses before any decoding.
    expect(refusal("", user(block("A".repeat(69_905_072))))).toBe(
      "Audio at messages[0].content[0] has 69905072 base64 characters; 52428800 decoded bytes allow at most 69905068.",
    );
  });

  it("bounds decoded bytes, not only characters", () => {
    expect(decodeStrictBase64("AAA=", 2)).toEqual(Buffer.alloc(2));
    for (const over of ["AAAA", "AAAAAAAA", ""]) expect(decodeStrictBase64(over, 2)).toBe(null);
  });

  it("requires one complete 16-bit PCM WAV and checks every header field", () => {
    for (const offset of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
      const damaged = wav();
      damaged[offset] = damaged[offset]! ^ 1;
      expect(refusal("", user(block(damaged.toString("base64"))))).toBe(
        "Audio at messages[0].content[0] is not a complete 16-bit PCM WAV.",
      );
    }
    const float = riff([chunk("fmt ", fmt({ bits: 32, tag: 3 })), chunk("data", Buffer.alloc(8))]);
    for (const bad of [wav().subarray(0, -1), wav(0), Buffer.alloc(1), float])
      expect(refusal("", user(block(bad.toString("base64"))))).toBe(
        "Audio at messages[0].content[0] is not a complete 16-bit PCM WAV.",
      );
  });

  it("forwards a 20-minute recording and refuses a longer one by its duration", () => {
    const limit = wav(1200 * 100, { rate: 100 }).toString("base64");
    expect(project(user(block(limit))).input).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_audio", audio_url: audioUrl(limit) }],
      },
    ]);
    const longer = wav(1200 * 100 + 1, { rate: 100 }).toString("base64");
    expect(refusal(longer, user(block(valid)), user(block(longer)))).toBe(
      "Audio at messages[1].content[0] lasts 1200.01 seconds; Codex accepts at most 1200 seconds (20 minutes) per recording.",
    );
  });
});

describe("Codex refusal of one caller-supplied input", () => {
  const pcm24 = riff([
    chunk("fmt ", fmt({ bits: 24 })),
    chunk("data", Buffer.alloc(6, 1)),
  ]).toString("base64");
  const image = (rest: object) => ({ type: "image_url", ...rest });
  const png = "data:image/png;base64,iVBORw0KGgo=";
  const long = wav(1200 * 100 + 1, { rate: 100 }).toString("base64");
  const text = { type: "text", text: "Compare the two takes." };

  it.each([
    ["the first", [text, block(pcm24), block(valid)], 1],
    ["the second", [text, block(valid), block(pcm24)], 2],
    ["the first of two", [text, block(pcm24), block(pcm24)], 1],
  ])("names %s 24-bit recording by its place", (_case, content, partIndex) => {
    const refused = problem(user(text), user(...content));
    expect(refused).toMatchObject({
      code: "unsupported_input",
      message: `Audio at messages[1].content[${partIndex}] is not a complete 16-bit PCM WAV. Nothing was sent.`,
      retryable: false,
    });
    expect(refused.context).toEqual({
      messageIndex: 1,
      partIndex,
      reason: "audio_type",
      modelInput: "encoding_invalid",
      mimeType: "audio/wav",
    });
  });

  it.each<[string, unknown, object]>([
    [
      "a damaged WAV header",
      user(block(wav().subarray(0, -1).toString("base64"))),
      { reason: "audio_type", modelInput: "encoding_invalid", mimeType: "audio/wav" },
    ],
    [
      "bytes of another container",
      user(compressed("mp3", valid)),
      { reason: "audio_type", modelInput: "encoding_invalid", mimeType: "audio/mpeg" },
    ],
    [
      "a format outside the five",
      user(compressed("flac", valid)),
      { reason: "audio_form", modelInput: "source_undeclared" },
    ],
    [
      "damaged base64",
      user(block(valid.slice(1))),
      { reason: "audio_encoding", modelInput: "encoding_invalid" },
    ],
    [
      "too many bytes",
      user(block("A".repeat(69_905_072))),
      { reason: "audio_too_large", modelInput: "limit_exceeded", maxBytes: 52_428_800 },
    ],
    [
      "too long a recording",
      user(block(long)),
      { reason: "audio_too_long", modelInput: "limit_exceeded" },
    ],
    [
      "audio in a system message",
      { role: "system", content: [block(valid)] },
      { reason: "audio_role", modelInput: "role_unsupported" },
    ],
    [
      "an image in an assistant message",
      { role: "assistant", content: [image({ image_url: png })] },
      { reason: "image_role", modelInput: "role_unsupported" },
    ],
    [
      "an image without a URL",
      user(image({ image_url: { detail: "high" } })),
      { reason: "image_form", modelInput: "source_undeclared" },
    ],
    [
      "an unknown image detail",
      user(image({ image_url: { url: png, detail: "huge" } })),
      { reason: "image_detail", modelInput: "source_undeclared" },
    ],
    [
      "a PDF, which this source does not take",
      user({ type: "input_file", file_data: "data:application/pdf;base64,JVBERi0=" }),
      { reason: "content_type", modelInput: "source_undeclared", blockType: "input_file" },
    ],
  ])("types %s as an input refusal", (_case, message, context) => {
    const refused = problem(message);
    expect(refused.code).toBe("unsupported_input");
    expect(refused.message).toMatch(/ Nothing was sent\.$/);
    expect(refused.context).toEqual({ messageIndex: 0, partIndex: 0, ...context });
  });

  it("counts the block over the limit as the one refused", () => {
    const history = Array.from({ length: 128 }, () => user(block(valid)));
    expect(problem(...history, user(text, block(valid))).context).toEqual({
      messageIndex: 128,
      partIndex: 1,
      reason: "too_many_audio",
      modelInput: "limit_exceeded",
      maxCount: 128,
    });
  });

  it("keeps a malformed request that no input caused as invalid_request", () => {
    for (const messages of [
      [user({ type: "text", text: 1 })],
      [user({ type: "refusal", refusal: "no" })],
      [{ role: "tool", content: "missing ID" }],
      // The recording here is accepted; the text part is at fault.
      [user(block(valid), { type: "text" })],
    ])
      expect(problem(...messages)).toMatchObject({ code: "invalid_request", context: {} });
  });
});
