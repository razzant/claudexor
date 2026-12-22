import type {
  HarnessModel,
  HarnessRunSpec,
  ModelRoutingVariant,
  RawContextBudget,
} from "@claudexor/schema";
import type { RawRequestCapacity } from "@claudexor/core";
import { catalogRowFor, readVerifiedAttachmentBytes } from "@claudexor/core";

/** Tokens kept free for the answer when the catalog declares no completion
 * limit (#147). No `max_tokens` is sent: this only reserves room in the window. */
export const RAW_API_DEFAULT_OUTPUT_ALLOWANCE_TOKENS = 16_384;
/** Estimated tokens per inline image part. Images are not chars/4 text; this
 * is an approximate, disclosed figure, never a provider's tokenizer count. */
export const RAW_API_IMAGE_TOKEN_ESTIMATE = 1_600;

type Content = string | Array<Record<string, unknown>>;
type Message = { role: "system" | "user"; content: Content };
type RawAttachment = HarnessRunSpec["attachments"][number];

/** Image MIME types every raw-api instance sends as `image_url`. */
const RAW_API_IMAGE_MIMES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];
/** File MIME types every raw-api instance inlines as UTF-8 text. */
const RAW_API_TEXT_MIMES: readonly string[] = ["text/plain", "text/markdown", "application/json"];

/**
 * Native input dialect at the effective Chat Completions endpoint. The
 * inline audio/PDF parts are shared; video and the PDF engine selector are
 * specific to OpenRouter.
 */
export type RawApiMediaWire = "openrouter" | "openai";

// MIME tables are Maps: a caller's MIME string is only ever a key of its own
// entries, never an inherited object property such as `constructor`.
/** MIME → the data-URL type OpenRouter documents for `video_url`. */
const OPENROUTER_VIDEO: ReadonlyMap<string, string> = new Map([
  ["video/mp4", "video/mp4"],
  ["video/mpeg", "video/mpeg"],
  ["video/webm", "video/webm"],
  // macOS names a .mov file video/quicktime; OpenRouter lists it as video/mov.
  ["video/quicktime", "video/mov"],
  ["video/mov", "video/mov"],
]);
/** MIME → OpenRouter `input_audio.format`; aliases cover the names macOS and
 * common tools give the same container (e.g. .wav is audio/vnd.wave on macOS). */
const OPENROUTER_AUDIO: ReadonlyMap<string, string> = new Map([
  ["audio/wav", "wav"],
  ["audio/wave", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/vnd.wave", "wav"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  // Ogg voice notes (Opus in Ogg, e.g. Telegram) keep their container name.
  ["audio/ogg", "ogg"],
  ["audio/flac", "flac"],
  ["audio/x-flac", "flac"],
  ["audio/aac", "aac"],
  ["audio/aiff", "aiff"],
  ["audio/x-aiff", "aiff"],
  ["audio/mp4", "m4a"],
  ["audio/m4a", "m4a"],
  ["audio/x-m4a", "m4a"],
]);
const PDF_MIME = "application/pdf";
const OPENAI_PDF_MAX_TOTAL_BYTES = 50_000_000;
const OPENAI_AUDIO = new Map(
  [...OPENROUTER_AUDIO].filter(([, format]) => format === "wav" || format === "mp3"),
);
const audioWire = (wire: RawApiMediaWire | undefined) =>
  wire === "openrouter" ? OPENROUTER_AUDIO : wire === "openai" ? OPENAI_AUDIO : undefined;

/** Claudexor's declared per-file ceiling for inline media: a finite admission
 * limit (INV-065), not a provider fact. Base64 grows the request by about 4/3;
 * the provider may still refuse a request it finds too large, and that HTTP
 * error reaches the run unchanged. */
const RAW_API_MEDIA_MAX_BYTES = 20 * 1024 * 1024;

type RawApiMediaClass = "video" | "audio" | "pdf";

/** Exact catalog label for each media class when the provider declares it. */
const MEDIA_MODALITY: Readonly<Record<RawApiMediaClass, string>> = {
  video: "video",
  audio: "audio",
  pdf: "file",
};

function rawApiMediaClass(mime: string): RawApiMediaClass | null {
  if (OPENROUTER_VIDEO.has(mime)) return "video";
  if (OPENROUTER_AUDIO.has(mime)) return "audio";
  return mime === PDF_MIME ? "pdf" : null;
}

type RawApiAttachmentWire = "image" | "text" | RawApiMediaClass;

/** How one attachment travels on this instance's wire, or null when it cannot:
 * the one classification the refusal, the request body and the disclosures read. */
function attachmentWire(
  a: Pick<RawAttachment, "kind" | "mime">,
  mediaWire: RawApiMediaWire | undefined,
): RawApiAttachmentWire | null {
  if (a.kind === "image") return RAW_API_IMAGE_MIMES.includes(a.mime) ? "image" : null;
  if (RAW_API_TEXT_MIMES.includes(a.mime)) return "text";
  if (audioWire(mediaWire)?.has(a.mime)) return "audio";
  if (mediaWire === "openrouter" && OPENROUTER_VIDEO.has(a.mime)) return "video";
  return mediaWire && a.mime === PDF_MIME ? "pdf" : null;
}

const isMediaClass = (wire: RawApiAttachmentWire | null): wire is RawApiMediaClass =>
  wire === "video" || wire === "audio" || wire === "pdf";

/** The finite attachment classes an instance declares (INV-065). Media is
 * declared only by an instance whose wire carries it natively. */
export function rawApiAttachmentInputs(mediaWire: RawApiMediaWire | undefined) {
  const audio = audioWire(mediaWire);
  return [
    {
      kind: "image" as const,
      mime_types: [...RAW_API_IMAGE_MIMES],
      max_bytes: 20 * 1024 * 1024,
      max_count: 20,
      transport: "base64_inline" as const,
    },
    {
      kind: "file" as const,
      mime_types: [...RAW_API_TEXT_MIMES],
      max_bytes: 1024 * 1024,
      max_count: 10,
      transport: "text_inline" as const,
    },
    ...(mediaWire === "openrouter" ? [mediaInput(OPENROUTER_VIDEO.keys(), 2)] : []),
    ...(audio
      ? [
          mediaInput(audio.keys(), 4),
          {
            ...mediaInput([PDF_MIME], 4),
            ...(mediaWire === "openai" ? { max_total_bytes: OPENAI_PDF_MAX_TOTAL_BYTES } : {}),
          },
        ]
      : []),
  ];
}

function mediaInput(mimes: Iterable<string>, max_count: number) {
  return {
    kind: "file" as const,
    mime_types: [...mimes],
    max_bytes: RAW_API_MEDIA_MAX_BYTES,
    max_count,
    transport: "base64_inline" as const,
  };
}

/**
 * Why an attachment cannot travel on this instance's wire, or null. Admission
 * already refuses undeclared classes; this is the adapter's own fail-closed
 * check before any request, so binary bytes are never decoded as text and no
 * media is ever replaced by a description of it.
 */
export function unsupportedRawApiAttachment(
  spec: Pick<HarnessRunSpec, "attachments">,
  mediaWire: RawApiMediaWire | undefined,
  instanceId: string,
): string | null {
  const attachments = spec.attachments ?? [];
  const a = attachments.find((x) => attachmentWire(x, mediaWire) === null);
  if (!a) {
    if (mediaWire !== "openai") return null;
    // Keep the adapter's backstop aligned with the manifest's decoded-size cap.
    const pdfBytes = attachments.reduce((n, x) => n + (x.mime === PDF_MIME ? x.size_bytes : 0), 0);
    return pdfBytes > OPENAI_PDF_MAX_TOTAL_BYTES
      ? `${instanceId} cannot send ${pdfBytes} bytes of PDFs together (50 MB limit); nothing was sent`
      : null;
  }
  const name = a.name || a.resource_id;
  if (a.kind === "image")
    return `${instanceId} cannot send ${name} as an image: ${a.mime} is not an image type it accepts; nothing was sent`;
  const media = rawApiMediaClass(a.mime);
  return media
    ? `${instanceId} cannot send ${name} (${a.mime}) natively: this connection does not declare this ${media} format; nothing was sent and no text or frame substitute is made`
    : `${instanceId} cannot send ${name} (${a.mime}): only images, ${RAW_API_TEXT_MIMES.join(", ")}${mediaWire === "openrouter" ? ", supported video/audio and PDF" : mediaWire === "openai" ? ", WAV/MP3 and PDF" : ""} are accepted; nothing was sent`;
}

/** The content part one attachment becomes on its wire. */
function attachmentPart(
  a: RawAttachment,
  wire: RawApiAttachmentWire,
  bytes: Buffer,
  mediaWire: RawApiMediaWire | undefined,
): Record<string, unknown> {
  const data = () => bytes.toString("base64");
  switch (wire) {
    case "image":
      return { type: "image_url", image_url: { url: `data:${a.mime};base64,${data()}` } };
    case "text":
      return { type: "text", text: `${attachmentHeader(a)}${bytes.toString("utf8")}` };
    case "video":
      return {
        type: "video_url",
        video_url: { url: `data:${OPENROUTER_VIDEO.get(a.mime)};base64,${data()}` },
      };
    case "audio":
      return {
        type: "input_audio",
        input_audio: { data: data(), format: audioWire(mediaWire)?.get(a.mime) },
      };
    case "pdf":
      return {
        type: "file",
        file: {
          filename: a.name || `${a.resource_id}.pdf`,
          file_data: `data:${PDF_MIME};base64,${data()}`,
        },
      };
  }
}

/** Whether the request carries native media (video, audio or PDF parts). */
export function carriesNativeMedia(
  spec: Pick<HarnessRunSpec, "attachments">,
  mediaWire: RawApiMediaWire | undefined,
): boolean {
  return (spec.attachments ?? []).some((a) => isMediaClass(attachmentWire(a, mediaWire)));
}

/** Request fields the media wire adds beside `model` and `messages`. */
export function rawApiRequestExtras(
  spec: Pick<HarnessRunSpec, "attachments">,
  mediaWire: RawApiMediaWire | undefined,
): Record<string, unknown> {
  if (mediaWire !== "openrouter") return {};
  const pdf = (spec.attachments ?? []).some((a) => attachmentWire(a, mediaWire) === "pdf");
  // OpenRouter documents that without an engine a model lacking native file
  // input may get its paid OCR parser; the request asks for `native`, the
  // model's own reading. How OpenRouter answers that for such a model is the
  // provider's behaviour, not something this request proves.
  return pdf ? { plugins: [{ id: "file-parser", pdf: { engine: "native" } }] } : {};
}

export function patchIntent(spec: Pick<HarnessRunSpec, "intent">): boolean {
  return spec.intent === "implement" || spec.intent === "synthesize";
}

/** The patch protocol around the packet; `packetJson` is the packet as sent. */
function patchPrompt(prompt: string, packetJson: string): string {
  return [
    prompt,
    "",
    'Produce the requested change only by returning one JSON object: {"patch":"<complete textual git unified diff>"}.',
    "The patch applies to readable_files exactly as given here: they are the candidate as it stands now, including any earlier revision.",
    "Touch existing files only from editable_paths. New paths are allowed only below creatable_roots.",
    "Do not calculate hashes or preimage evidence; the trusted local adapter derives them. Do not use Markdown fences or add prose. Binary patches are unsupported.",
    "RAW_CONTEXT_PACKET:",
    packetJson,
  ].join("\n");
}

function attachmentHeader(a: RawAttachment): string {
  return `Attached file ${a.name || a.resource_id} (${a.mime}, ${a.sha256}):\n`;
}

/** Build the chat-completions content from digest-bound immutable resources.
 * `run()` refused what `unsupportedRawApiAttachment` names before any request;
 * an attachment without a wire class is never decoded or sent here. */
function rawApiUserContent(spec: HarnessRunSpec, mediaWire: RawApiMediaWire | undefined): Content {
  const prompt =
    patchIntent(spec) && spec.raw_context_packet
      ? patchPrompt(spec.prompt, JSON.stringify(spec.raw_context_packet))
      : spec.prompt;
  const attachments = spec.attachments ?? [];
  if (attachments.length === 0) return prompt;
  const parts: Array<Record<string, unknown>> = [{ type: "text", text: prompt }];
  for (const a of attachments) {
    const wire = attachmentWire(a, mediaWire);
    if (!wire) throw new Error(`raw-api has no wire for ${a.mime}; nothing was sent`);
    parts.push(attachmentPart(a, wire, readVerifiedAttachmentBytes(a), mediaWire));
  }
  return parts;
}

/** The exact messages the request sends: one renderer for POST and estimates. */
export function rawApiMessages(spec: HarnessRunSpec, mediaWire?: RawApiMediaWire): Message[] {
  return [
    // Per-run instructions ride the OpenAI-style `system` role (the engine
    // already withheld them from synthesis/reviewers).
    ...(spec.instructions && spec.instructions.trim()
      ? [{ role: "system" as const, content: spec.instructions }]
      : []),
    { role: "user", content: rawApiUserContent(spec, mediaWire) },
  ];
}

function estimate(chars: number, images: number): number {
  return Math.ceil(chars / 4) + images * RAW_API_IMAGE_TOKEN_ESTIMATE;
}

/** Content parts whose token cost the request cannot estimate from bytes:
 * audio and video are priced by duration, a PDF by its pages, all decided by
 * the provider. They are left out of the estimate, never guessed into it. */
const MEDIA_PART_TYPES = new Set(["input_audio", "video_url", "file"]);

/** Estimated tokens of the text the model receives (chars/4) plus images;
 * native media parts are excluded (see `rawApiMediaDisclosure`). */
export function estimateMessageTokens(messages: readonly Message[]): number {
  let chars = 0;
  let images = 0;
  for (const { content } of messages) {
    if (typeof content === "string") chars += content.length;
    else
      for (const part of content) {
        if (typeof part["text"] === "string") chars += part["text"].length;
        else if (!MEDIA_PART_TYPES.has(String(part["type"]))) images += 1;
      }
  }
  return estimate(chars, images);
}

/** Estimated tokens the request spends outside its packet, read from the spec
 * without the packet or attachment bytes: a text attachment's byte length bounds
 * its decoded characters, so this never undercounts the final rendering. Native
 * media is excluded like `estimateMessageTokens` excludes it. */
export function estimateFramingTokens(spec: HarnessRunSpec): number {
  const instructions = spec.instructions?.trim() ? spec.instructions.length : 0;
  const prompt = patchIntent(spec) ? patchPrompt(spec.prompt, "").length : spec.prompt.length;
  let chars = instructions + prompt;
  let images = 0;
  for (const a of spec.attachments ?? []) {
    if (a.kind === "image") images += 1;
    else if (!rawApiMediaClass(a.mime)) chars += attachmentHeader(a).length + a.size_bytes;
  }
  return estimate(chars, images);
}

/** One status line, emitted before the POST, for a request carrying native
 * media: what the request was prepared with, its size, that its tokens are
 * excluded from the chars/4 estimate, and each class the model's successful
 * catalog row lists no modality for (an advisory hint: the request is still
 * sent unchanged and the provider decides, as for images). It never says the
 * provider received or accepted anything; later events of the run do. */
function rawApiMediaDisclosure(
  spec: Pick<HarnessRunSpec, "attachments">,
  model: string,
  row: HarnessModel | null,
  mediaWire: RawApiMediaWire,
): { text: string; media: Array<Record<string, unknown>> } | null {
  const media = (spec.attachments ?? []).flatMap((a) => {
    const kind = attachmentWire(a, mediaWire);
    return isMediaClass(kind) ? [{ a, kind }] : [];
  });
  if (media.length === 0) return null;
  const listed = row?.input_modalities;
  const catalogLists = (kind: RawApiMediaClass) => {
    const matches = listed?.includes(MEDIA_MODALITY[kind]);
    // OpenAI's model listing may say nothing about PDF; image input cannot prove it.
    return kind === "pdf" && mediaWire === "openai" ? matches || null : (matches ?? null);
  };
  const unlisted = [...new Set(media.map((m) => m.kind))].filter(
    (kind) => catalogLists(kind) === false,
  );
  const items = media.map(
    ({ a, kind }) => `${a.name || a.resource_id} (${a.mime}, ${a.size_bytes} bytes, ${kind})`,
  );
  const hint =
    unlisted.length > 0 && listed
      ? `; the model catalog lists no ${unlisted.map((kind) => MEDIA_MODALITY[kind]).join("/")} input for "${model}" (input modalities: ${listed.join(", ")}), the provider decides`
      : "";
  return {
    text: `native media prepared for this request before sending (digest-verified, base64, unchanged): ${items.join(", ")}; their tokens depend on duration or pages, are priced by the provider and are excluded from the chars/4 estimate${hint}`,
    media: media.map(({ a, kind }) => ({
      resource_id: a.resource_id,
      mime: a.mime,
      size_bytes: a.size_bytes,
      sha256: a.sha256,
      media_class: kind,
      catalog_lists_modality: catalogLists(kind),
    })),
  };
}

/** #147 output allowance: the catalog's declared completion limit when known,
 * else the documented default, and never more than half a known window — a
 * catalog that declares a completion limit equal to the window would otherwise
 * leave no room for any input. */
export function rawApiOutputAllowance(
  row: HarnessModel | null,
  contextWindow: number | null,
): { tokens: number; source: "catalog" | "default" } {
  const declared = row?.max_output_tokens ?? null;
  const wanted = declared ?? RAW_API_DEFAULT_OUTPUT_ALLOWANCE_TOKENS;
  return {
    tokens: contextWindow === null ? wanted : Math.min(wanted, Math.floor(contextWindow / 2)),
    source: declared === null ? "default" : "catalog",
  };
}

/** Capacity of `spec`'s request from `catalog`, the rows the dispatch gate
 * read under the credential identity `run()` uses. A failed read ([]) or a
 * missing row leaves the window unknown; it never refuses anything by itself. */
export function rawApiRequestCapacity(
  spec: HarnessRunSpec,
  model: string,
  routingVariants: readonly ModelRoutingVariant[],
  catalog: readonly HarnessModel[],
): RawRequestCapacity {
  const row = catalogRowFor(model, catalog, routingVariants);
  const contextWindow = row?.context_window ?? null;
  const allowance = rawApiOutputAllowance(row, contextWindow);
  return {
    model,
    contextWindow,
    outputAllowance: allowance.tokens,
    outputAllowanceSource: allowance.source,
    framingTokens: estimateFramingTokens(spec),
  };
}

/**
 * Catalog input modalities are declared metadata that refuse no request,
 * consistent with the #435 rule for model-operation catalogs (#146). When a
 * successful catalog lists this model's modalities without "image" and an
 * image is attached, the run says so once and the provider decides; unknown
 * modalities say nothing. Refusing on an explicitly listed exclusion would be
 * a change of this one function's verdict and its call site in `run()`.
 */
export function imageInputDisclosure(model: string, row: HarnessModel | null): string | null {
  const modalities = row?.input_modalities;
  if (!modalities || modalities.includes("image")) return null;
  return `the model catalog does not list image input for "${model}" (input modalities: ${modalities.join(", ")}); the image is sent unchanged and the provider decides`;
}

/** Whether the request's attachments call for the model's catalog row. */
export function attachmentsNeedCatalog(
  spec: Pick<HarnessRunSpec, "attachments">,
  mediaWire: RawApiMediaWire | undefined,
): boolean {
  return (spec.attachments ?? []).some((a) => {
    const wire = attachmentWire(a, mediaWire);
    return wire === "image" || isMediaClass(wire);
  });
}

/** The status lines an attachment-bearing request emits before its POST. */
export function attachmentDisclosures(
  spec: Pick<HarnessRunSpec, "attachments">,
  model: string,
  row: HarnessModel | null,
  mediaWire: RawApiMediaWire | undefined,
): Array<{ text: string; payload?: Record<string, unknown> }> {
  const out: Array<{ text: string; payload?: Record<string, unknown> }> = [];
  const image = (spec.attachments ?? []).some((a) => a.kind === "image")
    ? imageInputDisclosure(model, row)
    : null;
  if (image) out.push({ text: image });
  const media = mediaWire ? rawApiMediaDisclosure(spec, model, row, mediaWire) : null;
  if (media) out.push({ text: media.text, payload: { native_media_prepared: media.media } });
  return out;
}

/** The pre-POST window check against the budget the packet was sized under:
 * a refusal text when the final rendering cannot fit that KNOWN window. */
export function finalWindowRefusal(
  budget: RawContextBudget | undefined,
  model: string,
  estimatedTokens: number,
): string | null {
  if (budget?.basis !== "model_context_window" || budget.model !== model) return null;
  const window = budget.context_window;
  const allowance = budget.output_allowance_tokens;
  if (window === null || allowance === null || estimatedTokens + allowance <= window) return null;
  return `raw_context_exceeds_window: the request for "${model}" is estimated at ${estimatedTokens} tokens (chars/4) and ${allowance} more are reserved for the answer, over its ${window}-token context window; this request was not sent`;
}

/** One status line saying how the packet was sized (estimates disclosed). */
export function rawContextDisclosure(
  budget: RawContextBudget,
  model: string,
  estimatedTokens: number,
): string {
  const omitted =
    budget.omitted_for_budget > 0
      ? `; ${budget.omitted_for_budget} optional file(s) omitted for the budget are listed in the packet omissions`
      : "";
  const mandatory =
    budget.mandatory_paths.length > 0
      ? `; mandatory files included complete: ${budget.mandatory_paths.join(", ")}`
      : "";
  if (budget.basis === "model_context_window" && budget.model !== model)
    return `raw context was sized for "${budget.model}" (${budget.context_window}-token window), but this request names "${model}", whose window was not checked; request estimated at ${estimatedTokens} tokens (chars/4)${omitted}${mandatory}`;
  return budget.basis === "model_context_window"
    ? `raw context sized for "${budget.model}": request estimated at ${estimatedTokens} tokens (chars/4) with ${budget.output_allowance_tokens} reserved for the answer, within its ${budget.context_window}-token context window${omitted}${mandatory}`
    : `raw context: no context window is known for ${budget.model ? `"${budget.model}"` : "this request"}, so optional file contents were selected under an assumed ${budget.selection_limit_tokens}-token ceiling that is not a model fact; request estimated at ${estimatedTokens} tokens (chars/4)${omitted}${mandatory}`;
}
