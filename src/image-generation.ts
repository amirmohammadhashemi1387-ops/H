import { generateCloudflareImage } from "./providers.ts";
import { validateBaseUrl } from "./security.ts";
import {
  GOOGLE_IMAGE_HOST,
  getObject,
  ImageGenerationError,
  parseGeminiImageResponse,
  parseImagenResponse,
  parseOpenAiImageResponse,
  parseOpenRouterImageResponse,
  selectImageRoute,
  type GeneratedImage
} from "./image-models.ts";

export {
  ImageGenerationError,
  parseGeminiImageResponse,
  parseImagenResponse,
  parseOpenAiImageResponse,
  parseOpenRouterImageResponse,
  selectImageRoute,
  type GeneratedImage,
  type ImageGenerationErrorCode,
  type ImageRoute
} from "./image-models.ts";

function providerErrorMessage(payload: unknown, status: number): string {
  const error = getObject(getObject(payload)?.error);
  const message = typeof error?.message === "string" ? error.message
    : typeof getObject(payload)?.message === "string" ? getObject(payload)!.message as string
    : undefined;
  return (message ?? `Provider returned HTTP ${status}.`).slice(0, 300);
}

function toImageError(status: number, payload: unknown): ImageGenerationError {
  const message = providerErrorMessage(payload, status);
  const billing = status === 402 ||
    /billing|paid tier|free tier|quota|RESOURCE_EXHAUSTED|PERMISSION_DENIED/i.test(message) &&
    (status === 403 || status === 429 || status === 400);
  return new ImageGenerationError(billing ? "billing" : "provider", message);
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...headers },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(120000)
    });
  } catch {
    throw new ImageGenerationError("provider", "Could not reach the image provider.");
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  if (!response.ok) throw toImageError(response.status, payload);
  return payload;
}

async function fetchImageUrl(url: string): Promise<GeneratedImage> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ImageGenerationError("provider", "The provider returned an invalid image URL.");
  }
  // SSRF hardening: only public HTTPS hosts, validated with the same policy
  // as user-supplied base URLs (query strings on signed URLs stay allowed).
  try {
    validateBaseUrl(parsed.origin);
  } catch {
    throw new ImageGenerationError("provider", "The provider returned an image URL on a disallowed host.");
  }
  let response: Response;
  try {
    response = await fetch(parsed.toString(), {
      redirect: "manual",
      signal: AbortSignal.timeout(60000)
    });
  } catch {
    throw new ImageGenerationError("provider", "Could not download the generated image.");
  }
  if (!response.ok) {
    throw new ImageGenerationError("provider", `Downloading the generated image failed (HTTP ${response.status}).`);
  }
  const contentType = (response.headers.get("content-type") ?? "image/png").split(";")[0]!.trim();
  if (!contentType.startsWith("image/")) {
    throw new ImageGenerationError("provider", "The provider returned a non-image download.");
  }
  return { bytes: new Uint8Array(await response.arrayBuffer()), contentType };
}

export interface ImageGenerationRequest {
  provider: string;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  prompt: string;
}

/** Generates an image through whichever route the selected model/provider supports. */
export async function generateImage(request: ImageGenerationRequest): Promise<GeneratedImage> {
  const { provider, baseUrl, apiKey, modelId, prompt } = request;
  const route = selectImageRoute(provider, baseUrl, modelId);
  const bareModel = modelId.trim().replace(/^models\//i, "");

  switch (route) {
    case "cloudflare":
      return generateCloudflareImage(baseUrl, apiKey, modelId, prompt);

    case "gemini": {
      const payload = await postJson(
        `https://${GOOGLE_IMAGE_HOST}/v1beta/models/${encodeURIComponent(bareModel)}:generateContent`,
        { "x-goog-api-key": apiKey },
        {
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ["TEXT", "IMAGE"] }
        }
      );
      const image = parseGeminiImageResponse(payload);
      if (!image) throw new ImageGenerationError("provider", "Gemini returned no image data.");
      return image;
    }

    case "imagen": {
      const payload = await postJson(
        `https://${GOOGLE_IMAGE_HOST}/v1beta/models/${encodeURIComponent(bareModel)}:predict`,
        { "x-goog-api-key": apiKey },
        {
          instances: [{ prompt }],
          parameters: { sampleCount: 1 }
        }
      );
      const image = parseImagenResponse(payload);
      if (!image) throw new ImageGenerationError("provider", "Imagen returned no image data.");
      return image;
    }

    case "openrouter": {
      const base = validateBaseUrl(baseUrl || "https://openrouter.ai/api/v1");
      const payload = await postJson(
        base + "/chat/completions",
        { authorization: "Bearer " + apiKey },
        {
          model: bareModel,
          messages: [{ role: "user", content: prompt }],
          modalities: ["image", "text"]
        }
      );
      const image = parseOpenRouterImageResponse(payload);
      if (!image) throw new ImageGenerationError("provider", "OpenRouter returned no image data.");
      return "url" in image ? fetchImageUrl(image.url) : image;
    }

    case "openai-compatible": {
      let base: string;
      try {
        base = validateBaseUrl(baseUrl);
      } catch {
        throw new ImageGenerationError("unsupported", "The saved provider base URL is not usable for image generation.");
      }
      const headers = { authorization: "Bearer " + apiKey };
      const body: Record<string, unknown> = { model: bareModel, prompt, n: 1 };
      // dall-e models default to URL output; gpt-image rejects response_format.
      if (/dall-e/i.test(bareModel)) body.response_format = "b64_json";
      try {
        const payload = await postJson(base + "/images/generations", headers, body);
        const parsed = parseOpenAiImageResponse(payload);
        if (parsed) return "url" in parsed ? fetchImageUrl(parsed.url) : parsed;
        throw new ImageGenerationError("provider", "The provider returned no image data.");
      } catch (firstError) {
        // Aggregators often expose image models only through chat/completions
        // with an image modality (OpenRouter-style). Billing/auth failures
        // would fail there too, so surface those directly.
        if (firstError instanceof ImageGenerationError && firstError.code === "billing") {
          throw firstError;
        }
        console.error("Image generation fallback to chat/completions:", {
          model: bareModel,
          error: firstError instanceof Error ? firstError.message.slice(0, 300) : "unknown error"
        });
        try {
          const payload = await postJson(base + "/chat/completions", headers, {
            model: bareModel,
            messages: [{ role: "user", content: prompt }],
            modalities: ["image", "text"]
          });
          const image = parseOpenRouterImageResponse(payload);
          if (!image) throw new ImageGenerationError("provider", "The provider returned no image data.");
          return "url" in image ? fetchImageUrl(image.url) : image;
        } catch (fallbackError) {
          if (fallbackError instanceof ImageGenerationError && fallbackError.code === "billing") {
            throw fallbackError;
          }
          throw firstError;
        }
      }
    }

    default:
      throw new ImageGenerationError(
        "unsupported",
        "This provider/model has no supported image-generation route. Connect Cloudflare Workers AI, Gemini/Imagen, OpenAI, OpenRouter, or an OpenAI-compatible provider with an image model."
      );
  }
}
