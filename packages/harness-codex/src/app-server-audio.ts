import { CodexAudioRefusal, hasCodexAudio } from "./attachments.js";
import { codexAppServerModelEntry } from "./app-server-model-entry.js";
import { codexAudioWireAvailable } from "./capability-profile.js";
import {
  asObject,
  CodexMalformedReply,
  CodexRpcError,
  CodexServerRequestRefusal,
  type CodexAppServerRunInput,
  type JsonObject,
} from "./app-server-protocol.js";
import { ownsNotification } from "./app-server-threads.js";

// rust-v0.145.0 introduced `audio.url` in v2/UserInput; v0.144.0 lacks it.
// The actual peer must also advertise this specific model's modalities.
export function assertCodexAudioVersion(
  spec: CodexAppServerRunInput["spec"],
  version: string | undefined,
) {
  if (hasCodexAudio(spec.attachments) && !codexAudioWireAvailable(version))
    throw new CodexAudioRefusal(
      "version",
      "Native audio requires a serving Codex app-server with the audio input wire (stable Codex 0.145.0 or later)",
    );
}

type CatalogRequest = (method: string, params: JsonObject, taint?: boolean) => Promise<JsonObject>;

/** Media belongs to the first turn/start, not thread startup or a later
 * authorization/text retry. A correlated error can prove no turn started,
 * but only when the drained root stream contains no evidence to the contrary. */
export class CodexAudioDelivery {
  settled = false;
  private rejectedFirstStart = false;
  constructor(private readonly enabled: boolean) {}

  readonly observeStartRefusal = (error: Error): void => {
    this.rejectedFirstStart =
      (error instanceof CodexRpcError && error.code !== null) ||
      error instanceof CodexServerRequestRefusal;
  };

  uncertain(
    from: number | undefined,
    frames: readonly JsonObject[],
    threadId: string | null,
    truncated: boolean,
  ): boolean {
    if (!this.enabled || this.settled || from === undefined) return false;
    return (
      !this.rejectedFirstStart ||
      truncated ||
      frames.some((frame, i) => {
        if (i < from) return false;
        const params = asObject(frame["params"]);
        return (
          ownsNotification(params, threadId) &&
          (frame["method"] === "turn/started" ||
            frame["method"] === "turn/completed" ||
            typeof params?.["turnId"] === "string")
        );
      })
    );
  }
}

/** Require affirmative evidence of the model the thread will actually use. No earlier
 * attempt, portable catalog, or returned reasoning preset is a substitute. */
export async function admitCodexAudioModel(
  spec: CodexAppServerRunInput["spec"],
  threadResult: JsonObject,
  request: CatalogRequest,
  exactEntry: JsonObject | null,
) {
  if (!hasCodexAudio(spec.attachments)) return;
  const model = threadResult["model"];
  if (typeof model !== "string" || !model.trim() || (spec.model_hint && spec.model_hint !== model))
    throw new CodexAudioRefusal(
      "model",
      "Codex did not confirm the selected model for native audio",
    );
  const refuse = (message: string) => new CodexAudioRefusal("catalog", message);
  let timer: NodeJS.Timeout | undefined;
  try {
    const expiry = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(refuse("The Codex native audio model catalog timed out")),
        5_000,
      );
    });
    const entry =
      exactEntry ??
      (await Promise.race([
        codexAppServerModelEntry(model, (params) => request("model/list", params, false), refuse),
        expiry,
      ]));
    const modalities = entry["inputModalities"];
    const images = spec.attachments.some((attachment) => attachment.kind === "image");
    if (
      entry["model"] !== model ||
      !Array.isArray(modalities) ||
      modalities.some((value) => typeof value !== "string" || !value) ||
      !modalities.includes("audio") ||
      (images && !modalities.includes("image"))
    )
      throw new CodexAudioRefusal(
        "model",
        images
          ? `The serving Codex catalog does not confirm both audio and image input for ${model}`
          : `The serving Codex catalog does not confirm audio input for ${model}`,
      );
  } catch (error) {
    if (
      error instanceof CodexMalformedReply ||
      (error instanceof CodexRpcError && (error.code === -32601 || error.code === -32602))
    )
      throw refuse("Codex could not read the serving model catalog for native audio");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
