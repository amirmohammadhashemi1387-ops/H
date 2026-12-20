export interface GeneratedImage {
  bytes: Uint8Array;
  contentType: string;
}

export type ImageRoute =
  | "cloudflare"
  | "gemini"
  | "imagen"
  | "openrouter"
  | "openai-compatible"
  | "unsupported";

export type ImageGenerationErrorCode = "billing" | "unsupported" | "provider";

export class ImageGenerationError extends Error {
  readonly code: ImageGenerationErrorCode;
  constructor(code: ImageGenerationErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export const GOOGLE_IMAGE_HOST = "generativelanguage.googleapis.com";

/** Picks the image-generation API route for a stored provider connection. */
export function selectImageRoute(provider: string, baseUrl: string, modelId: string): ImageRoute {
  const name = modelId.toLowerCase().replace(/^models\//, "");
  const base = (baseUrl ?? "").toLowerCase();
  const isGoogle = provider === "gemini" || base.includes(GOOGLE_IMAGE_HOST);

  if (provider === "cloudflare" || base.includes("api.cloudflare.com")) return "cloudflare";
  if (isGoogle) {
    if (/imagen/.test(name)) return "imagen";
    if (/gemini.*image|nano-banana/.test(name)) return "gemini";
    return "unsupported";
  }
  if (provider === "openrouter" || base.includes("openrouter.ai")) return "openrouter";
  // These providers expose no image-generation API.
  if (provider === "anthropic" || provider === "deepseek" || provider === "groq") {
    return "unsupported";
  }
  if (!baseUrl) return "unsupported";
  return "openai-compatible";
}

function decodeBase64(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function getObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Extracts the first inline image from a Gemini generateContent response. */
export function parseGeminiImageResponse(payload: unknown): GeneratedImage | undefined {
  const candidates = getObject(payload)?.candidates;
  if (!Array.isArray(candidates)) return undefined;
  for (const candidate of candidates) {
    const parts = getObject(getObject(candidate)?.content)?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      const inline = getObject(getObject(part)?.inlineData) ?? getObject(getObject(part)?.inline_data);
      const data = inline?.data;
      if (typeof data === "string" && data) {
        const mime = typeof inline?.mimeType === "string" ? inline.mimeType
          : typeof inline?.mime_type === "string" ? inline.mime_type : "image/png";
        return { bytes: decodeBase64(data), contentType: mime };
      }
    }
  }
  return undefined;
}

/** Extracts the first image from an Imagen :predict response. */
export function parseImagenResponse(payload: unknown): GeneratedImage | undefined {
  const predictions = getObject(payload)?.predictions;
  if (!Array.isArray(predictions)) return undefined;
  for (const prediction of predictions) {
    const item = getObject(prediction);
    const encoded = item?.bytesBase64Encoded ?? item?.bytes_base64_encoded;
    if (typeof encoded === "string" && encoded) {
      const mime = typeof item?.mimeType === "string" ? item.mimeType : "image/png";
      return { bytes: decodeBase64(encoded), contentType: mime };
    }
  }
  return undefined;
}

/** Extracts base64 data or a URL from an OpenAI-style /images/generations response. */
export function parseOpenAiImageResponse(
  payload: unknown
): { bytes: Uint8Array; contentType: string } | { url: string } | undefined {
  const data = getObject(payload)?.data;
  if (!Array.isArray(data)) return undefined;
  for (const entry of data) {
    const item = getObject(entry);
    if (typeof item?.b64_json === "string" && item.b64_json) {
      return { bytes: decodeBase64(item.b64_json), contentType: "image/png" };
    }
    if (typeof item?.url === "string" && item.url) return { url: item.url };
  }
  return undefined;
}

/** Extracts a data-URI image from an OpenRouter chat-completions image response. */
export function parseOpenRouterImageResponse(payload: unknown): GeneratedImage | undefined {
  const choices = getObject(payload)?.choices;
  if (!Array.isArray(choices)) return undefined;
  for (const choice of choices) {
    const images = getObject(getObject(choice)?.message)?.images;
    if (!Array.isArray(images)) continue;
    for (const image of images) {
      const url = getObject(getObject(image)?.image_url)?.url;
      if (typeof url !== "string") continue;
      const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
      if (match) return { bytes: decodeBase64(match[2]!), contentType: match[1]! };
    }
  }
  return undefined;
}


/**
 * Detects image-generation models from their id/display name across providers.
 * Vision/understanding models that merely mention images are excluded.
 */
export function isImageGenerationModelName(modelId: string, displayName = ""): boolean {
  const name = (modelId + " " + displayName).toLowerCase();
  if (/image-(understanding|classification|caption|recognition|ocr)|vision|image-to-text/.test(name)) {
    // Still allow explicit generation/editing markers to win.
    if (!/image-(generation|gen|edit)|nano-banana|imagen|dall-e|gpt-image/.test(name)) return false;
  }
  return /dall-e|imagen|gpt-image|nano-banana|gemini[^ ]*-image|image-generation|image-gen|image-edit|inpaint|outpaint|stable-diffusion|sdxl|seedream|qwen-image|hidream|recraft|ideogram|midjourney|flux\b|(?:^|[/_ -])image(?:$|[/_.-])|[-/]image[-/]/.test(name);
}
