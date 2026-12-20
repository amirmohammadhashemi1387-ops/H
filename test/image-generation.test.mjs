import { test } from "node:test";
import assert from "node:assert/strict";
import { isImageGenerationModelName } from "../src/image-models.ts";
import { generateImage } from "../src/image-generation.ts";
import {
  selectImageRoute,
  parseGeminiImageResponse,
  parseImagenResponse,
  parseOpenAiImageResponse,
  parseOpenRouterImageResponse
} from "../src/image-models.ts";

const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");

test("detects image-generation models across providers", () => {
  for (const id of [
    "gemini-2.5-flash-image",
    "gemini-3-pro-image-preview",
    "nano-banana-pro",
    "imagen-4.0-generate-001",
    "dall-e-3",
    "gpt-image-1",
    "@cf/black-forest-labs/flux-1-schnell",
    "stable-diffusion-xl-base-1.0",
    "sdxl-turbo",
    "seedream-4.0",
    "qwen-image",
    "hidream-i1-full",
    "recraft-v3",
    "ideogram-v2",
    "midjourney-v6",
    "google/gemini-2.5-flash-image",
    "some-provider/image-01"
  ]) {
    assert.equal(isImageGenerationModelName(id), true, id);
  }
  assert.equal(isImageGenerationModelName("models/x", "Gemini 2.5 Flash Image"), true);
});

test("does not misclassify vision/chat models as image generators", () => {
  for (const id of [
    "gemini-2.5-flash",
    "gemini-2.5-pro",
    "gpt-4o",
    "llava-v1.6-vision",
    "image-understanding-v2",
    "image-classification-model",
    "claude-sonnet-4",
    "llama-4-scout"
  ]) {
    assert.equal(isImageGenerationModelName(id), false, id);
  }
});

test("selects the right generation route per provider", () => {
  assert.equal(selectImageRoute("cloudflare", "https://api.cloudflare.com/client/v4/accounts/abc", "@cf/black-forest-labs/flux-1-schnell"), "cloudflare");
  assert.equal(selectImageRoute("gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-2.5-flash-image"), "gemini");
  assert.equal(selectImageRoute("gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "imagen-4.0-generate-001"), "imagen");
  assert.equal(selectImageRoute("gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-2.5-flash"), "unsupported");
  assert.equal(selectImageRoute("openai", "https://api.openai.com/v1", "gpt-image-1"), "openai-compatible");
  assert.equal(selectImageRoute("custom", "https://api.example.dev/v1", "flux-pro"), "openai-compatible");
  assert.equal(selectImageRoute("openrouter", "https://openrouter.ai/api/v1", "google/gemini-2.5-flash-image"), "openrouter");
  assert.equal(selectImageRoute("anthropic", "", "claude-sonnet-4"), "unsupported");
  assert.equal(selectImageRoute("groq", "", "llama-4-scout"), "unsupported");
  // Aggregator-resold Nano Banana: custom base URL must not route to Google.
  assert.equal(selectImageRoute("custom", "https://api.aggregator.dev/v1", "nano-banana-3"), "openai-compatible");
  assert.equal(selectImageRoute("gemini", "https://api.aggregator.dev/v1", "nano-banana-3"), "openai-compatible");
});

test("parses Gemini inline image parts", () => {
  const image = parseGeminiImageResponse({
    candidates: [{ content: { parts: [{ text: "here" }, { inlineData: { mimeType: "image/png", data: PNG_B64 } }] } }]
  });
  assert.equal(image.contentType, "image/png");
  assert.equal(image.bytes[0], 0x89);
  assert.equal(parseGeminiImageResponse({ candidates: [] }), undefined);
});

test("parses Imagen predictions", () => {
  const image = parseImagenResponse({ predictions: [{ bytesBase64Encoded: PNG_B64, mimeType: "image/jpeg" }] });
  assert.equal(image.contentType, "image/jpeg");
  assert.equal(image.bytes.length, 4);
});

test("parses OpenAI b64_json and url responses", () => {
  const b64 = parseOpenAiImageResponse({ data: [{ b64_json: PNG_B64 }] });
  assert.equal(b64.bytes[1], 0x50);
  const url = parseOpenAiImageResponse({ data: [{ url: "https://cdn.example.com/x.png" }] });
  assert.equal(url.url, "https://cdn.example.com/x.png");
  assert.equal(parseOpenAiImageResponse({ data: [] }), undefined);
});

test("parses OpenRouter data-URI images", () => {
  const image = parseOpenRouterImageResponse({
    choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${PNG_B64}` } }] } }]
  });
  assert.equal(image.contentType, "image/png");
  assert.equal(image.bytes[0], 0x89);
});

test("generic provider falls back to chat-completions image modality", async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith("/images/generations")) {
      return new Response(JSON.stringify({ error: { message: "route not found" } }), { status: 404 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${PNG_B64}` } }] } }]
    }), { status: 200 });
  };
  try {
    const image = await generateImage({
      provider: "custom",
      baseUrl: "https://api.aggregator.dev/v1",
      apiKey: "test-key",
      modelId: "nano-banana-3",
      prompt: "snow"
    });
    assert.equal(image.bytes[0], 0x89);
    assert.deepEqual(calls, [
      "https://api.aggregator.dev/v1/images/generations",
      "https://api.aggregator.dev/v1/chat/completions"
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("generic provider billing error surfaces without fallback", async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ error: { message: "billing required: free tier does not cover image generation" } }), { status: 403 });
  };
  try {
    await assert.rejects(
      generateImage({
        provider: "custom",
        baseUrl: "https://api.aggregator.dev/v1",
        apiKey: "test-key",
        modelId: "nano-banana-3",
        prompt: "snow"
      }),
      (error) => error.code === "billing"
    );
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
