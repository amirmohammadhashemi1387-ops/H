/**
 * Chat file attachments: any Telegram file kind is accepted at the door,
 * then checked against the selected model's declared input modalities and
 * the provider's content-part format. Unsupported kinds get a clear message
 * instead of being silently dropped. Plain-text files are inlined as text
 * so even text-only models can read them. Nothing is ever executed.
 */

export type AttachmentKind = "image" | "video" | "audio" | "file";

/** Telegram bot download ceiling is 20 MB; stay safely below it. */
export const TELEGRAM_DOWNLOAD_MAX_BYTES = 19 * 1024 * 1024;
/**
 * CPU-safe ceiling for one attachment forwarded to a model. The file is
 * base64-encoded (+33%) and JSON-serialized inside the Worker; near 19 MB
 * that alone can trip the CPU limit and kill the invocation
 * (exceededCpu), losing the user's message.
 */
export const ATTACHMENT_CPU_MAX_BYTES = 10 * 1024 * 1024;
/** Plain-text files larger than this are truncated before inlining. */
export const TEXT_FILE_MAX_BYTES = 256 * 1024;
export const TEXT_FILE_MAX_CHARS = 60000;

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "xml", "yaml", "yml",
  "toml", "ini", "cfg", "log", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py",
  "java", "c", "h", "cpp", "hpp", "cs", "go", "rs", "php", "rb", "sh", "bash",
  "sql", "html", "css", "scss", "kt", "swift", "lua", "pl", "r", "env.example"
]);

export function fileExtension(fileName: string | undefined): string {
  const name = (fileName ?? "").toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : "";
}

export function isPlainTextFile(mimeType: string, fileName?: string): boolean {
  const mime = mimeType.toLowerCase();
  if (mime.startsWith("text/")) return true;
  if (["application/json", "application/xml", "application/javascript",
       "application/x-yaml", "application/yaml"].includes(mime)) return true;
  return TEXT_EXTENSIONS.has(fileExtension(fileName));
}

export function attachmentKindForMime(mimeType: string, fileName?: string): AttachmentKind {
  const mime = mimeType.toLowerCase();
  if (mime.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(fileName ?? "")) return "image";
  if (mime.startsWith("video/") || /\.(mp4|mov|webm|mkv|avi)$/i.test(fileName ?? "")) return "video";
  if (mime.startsWith("audio/") || /\.(mp3|wav|ogg|oga|m4a|flac|aac)$/i.test(fileName ?? "")) return "audio";
  return "file";
}

/** Input modalities that satisfy each attachment kind. */
const REQUIRED_MODALITIES: Record<AttachmentKind, string[]> = {
  image: ["image"],
  video: ["video"],
  audio: ["audio"],
  file: ["file", "document", "pdf"]
};

export function modelSupportsAttachment(kind: AttachmentKind, inputModalities: string[]): boolean {
  const inputs = new Set(inputModalities.map((m) => m.toLowerCase()));
  return REQUIRED_MODALITIES[kind].some((m) => inputs.has(m));
}

/**
 * Whether the provider's chat format has a content part for this kind.
 * Cloudflare Workers AI chat here is text-only; Anthropic takes images and
 * PDF documents; OpenAI-compatible providers take the standard parts.
 */
export function providerSupportsAttachment(
  provider: string, kind: AttachmentKind, mimeType: string
): boolean {
  if (provider === "cloudflare") return false;
  if (provider === "anthropic") {
    return kind === "image" || (kind === "file" && mimeType.toLowerCase() === "application/pdf");
  }
  return ["openai", "gemini", "deepseek", "openrouter", "groq", "custom", "litellm"].includes(provider);
}

export interface AttachmentDecision {
  ok: boolean;
  /** Persian/English user message when not ok. */
  errorFa?: string;
  errorEn?: string;
}

const KIND_LABEL_FA: Record<AttachmentKind, string> = {
  image: "تصویر", video: "ویدیو", audio: "صدا", file: "فایل/سند"
};
const KIND_LABEL_EN: Record<AttachmentKind, string> = {
  image: "image", video: "video", audio: "audio", file: "file/document"
};

/**
 * Decide whether an attachment may be forwarded to the selected model.
 * Plain-text files bypass modality checks (they are inlined as text).
 */
export function evaluateAttachment(options: {
  kind: AttachmentKind;
  mimeType: string;
  fileName?: string;
  provider: string;
  inputModalities: string[];
  declaredSize?: number;
  maxBytes?: number;
}): AttachmentDecision {
  const { kind, mimeType, provider, inputModalities } = options;
  const maxBytes = Math.min(options.maxBytes ?? TELEGRAM_DOWNLOAD_MAX_BYTES, TELEGRAM_DOWNLOAD_MAX_BYTES);
  if (typeof options.declaredSize === "number" && options.declaredSize > maxBytes) {
    const mb = Math.floor(maxBytes / (1024 * 1024));
    return {
      ok: false,
      errorFa: `حجم ${KIND_LABEL_FA[kind]} از حد مجاز (${mb} مگابایت) بیشتر است.`,
      errorEn: `The ${KIND_LABEL_EN[kind]} exceeds the ${mb} MB limit.`
    };
  }
  if (kind === "file" && isPlainTextFile(mimeType, options.fileName)) return { ok: true };
  if (!modelSupportsAttachment(kind, inputModalities)) {
    return {
      ok: false,
      errorFa: `این مدل ورودی ${KIND_LABEL_FA[kind]} را پشتیبانی نمی‌کند. یک مدل با قابلیت ${KIND_LABEL_FA[kind]} انتخاب کن.`,
      errorEn: `This model does not support ${KIND_LABEL_EN[kind]} input. Choose a model with ${KIND_LABEL_EN[kind]} capability.`
    };
  }
  if (!providerSupportsAttachment(provider, kind, mimeType)) {
    return {
      ok: false,
      errorFa: `پروایدر این مدل فرمت ارسال ${KIND_LABEL_FA[kind]} را ندارد، پس فایل ارسال نشد.`,
      errorEn: `This model's provider has no format for sending ${KIND_LABEL_EN[kind]}, so the file was not sent.`
    };
  }
  return { ok: true };
}

export interface AttachmentPartInput {
  kind: AttachmentKind;
  mimeType: string;
  dataBase64: string;
  fileName?: string;
}

/** OpenAI-compatible content part for an attachment. */
export function openAiAttachmentPart(attachment: AttachmentPartInput): Record<string, unknown> {
  const dataUrl = "data:" + attachment.mimeType + ";base64," + attachment.dataBase64;
  switch (attachment.kind) {
    case "image":
      return { type: "image_url", image_url: { url: dataUrl } };
    case "video":
      return { type: "video_url", video_url: { url: dataUrl } };
    case "audio": {
      const format = attachment.mimeType.split("/")[1]?.split(";")[0] || "mp3";
      return { type: "input_audio", input_audio: { data: attachment.dataBase64, format } };
    }
    case "file":
      return {
        type: "file",
        file: { filename: attachment.fileName || "file", file_data: dataUrl }
      };
  }
}

/** Anthropic content part (image / PDF document only). */
export function anthropicAttachmentPart(attachment: AttachmentPartInput): Record<string, unknown> {
  if (attachment.kind === "image") {
    return {
      type: "image",
      source: { type: "base64", media_type: attachment.mimeType, data: attachment.dataBase64 }
    };
  }
  return {
    type: "document",
    source: { type: "base64", media_type: attachment.mimeType, data: attachment.dataBase64 }
  };
}

/** Decode base64 file bytes as UTF-8 text, truncated safely. */
export function decodeTextFile(dataBase64: string): { text: string; truncated: boolean } {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (decoded.length <= TEXT_FILE_MAX_CHARS) return { text: decoded, truncated: false };
  return { text: decoded.slice(0, TEXT_FILE_MAX_CHARS), truncated: true };
}

/** OpenAI Responses API content part for an attachment. */
export function responsesAttachmentPart(attachment: AttachmentPartInput): Record<string, unknown> {
  const dataUrl = "data:" + attachment.mimeType + ";base64," + attachment.dataBase64;
  switch (attachment.kind) {
    case "image":
      return { type: "input_image", image_url: dataUrl };
    case "file":
      return {
        type: "input_file",
        filename: attachment.fileName || "file",
        file_data: dataUrl
      };
    case "audio": {
      const format = attachment.mimeType.split("/")[1]?.split(";")[0] || "mp3";
      return { type: "input_audio", input_audio: { data: attachment.dataBase64, format } };
    }
    case "video":
      return { type: "video_url", video_url: { url: dataUrl } };
  }
}
