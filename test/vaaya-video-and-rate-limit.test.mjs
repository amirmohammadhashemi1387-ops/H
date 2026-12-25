import test from "node:test";
import assert from "node:assert/strict";
import { checkCustomProviderAndDiscoverModels } from "../src/providers.ts";
import { isImageGenerationModelName, isVideoGenerationModelName } from "../src/image-models.ts";
import {
  sortChatModelsForTest, sortImageModelsForProbe, buildModelTestQueue, planModelTestBatch,
  MODEL_TEST_BATCH_SIZE, isProviderRateLimitError, isCloudflareDailyQuotaError,
  quotaExhaustedMessage
} from "../src/model-test-quota.ts";

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

/** Real Vaaya /api/llm/v1/models item shape (no architecture/display_name). */
function vaayaItem(id, prompt = "0.000001", completion = "0.000002") {
  return {
    id,
    object: "model",
    created: 1796860800,
    owned_by: id.split("/")[0],
    pricing: { prompt, completion, request: "0" },
    context_length: 131072
  };
}

const vaayaFreeChatIds = [
  "vaaya/free",
  "deepseek/deepseek-v4.1-flash:free",
  "openai/gpt-oss-120b:free",
  "google/gemma-4-26b-a4b-it:free",
  "openai/gpt-oss-20b:free"
];

// Video models as reported by the user from the Vaaya catalogue (plus the
// image-to-video variants that were misclassified as image models, and the
// double-hyphen catalogue spelling).
const vaayaVideoIds = [
  "gemini-omni-flash-1-1-reference-to-video",
  "gemini-omni-flash-1-1-text-to-video",
  "gemini-omni-flash-1-1-video-to-video",
  "gemini-omni-flash-1-1-image-to-video",
  "grok-imagine-1-5-lite-text-to-video",
  "minimax-h3-max-text-to-video",
  "seedance-2-0-mini-reference-to-video-basic",
  "seedance-2-0-mini-text-to-video-basic",
  "seedance-2-0-mini-image-to-video-basic",
  "seedance-2-5-flash-edit-video-basic",
  "kling-video-v3-pro-image-to-video",
  "veo3-1-lite-image-to-video",
  "google--gemini-omni-flash--v1-1--image-to-video"
];

const vaayaImageIds = [
  "google/gemini-3.1-flash-image",
  "google/gemini-nano-banana-3",
  "openai/gpt-5.4-image-2",
  "google/gemini-3-pro-image-preview"
];

const vaayaPaidChatIds = [
  "vaaya/cheap",
  "vaaya/mid",
  "vaaya/best",
  "anthropic/claude-opus-5.6",
  "google/gemini-4-neon",
  "qwen/qwen4-max"
];

function vaayaCatalogue() {
  return {
    object: "list",
    data: [
      ...vaayaFreeChatIds.map((id) => vaayaItem(id, "0", "0")),
      // Free non-chat utility models (TTS, STT, embeddings).
      vaayaItem("hexgrad/kokoro-82m:free", "0", "0"),
      vaayaItem("openai/whisper-large-v3-turbo:free", "0", "0"),
      vaayaItem("qwen/qwen3-embedding-8b:free", "0", "0"),
      ...vaayaPaidChatIds.map((id) => vaayaItem(id)),
      ...vaayaImageIds.map((id) => vaayaItem(id, "0.000002", "0.00001")),
      ...vaayaVideoIds.map((id) => vaayaItem(id, "0.001", "0.001"))
    ]
  };
}

test("Vaaya video models are classified as video, never chat or image", () => {
  for (const id of vaayaVideoIds) {
    assert.equal(isVideoGenerationModelName(id), true, id);
    assert.equal(isImageGenerationModelName(id), false, id);
  }
  // Chat models must not be mistaken for video ("inkling" is not "kling"), and
  // video-understanding models (video input -> text) stay chat.
  for (const id of ["thinkingmachines/inkling-2-mini", "qwen/qwen3-vl-video", "acme/video-understanding-v2", "deepseek/deepseek-v4.1-flash:free"]) {
    assert.equal(isVideoGenerationModelName(id), false, id);
    assert.equal(isImageGenerationModelName(id), false, id);
  }
});

test("Vaaya discovery: video models are non-chat/non-image and never queued for probing", async () => {
  globalThis.fetch = async () => Response.json(vaayaCatalogue());
  const result = await checkCustomProviderAndDiscoverModels("https://vaaya.ai/api/llm/v1", "key");
  assert.equal(result.ok, true);

  const byId = new Map(result.models.map((model) => [model.id, model]));

  // Video models: video output only, not chat, not image, not vision/chat categories.
  for (const id of vaayaVideoIds) {
    const caps = byId.get(id).capabilities;
    assert.equal(caps.canChat, false, id);
    assert.deepEqual(caps.outputModalities, ["video"], id);
    assert.ok(caps.categories.includes("video-generation"), id);
    assert.equal(caps.categories.includes("chat"), false, id);
    assert.equal(caps.categories.includes("image-generation"), false, id);
    assert.equal(caps.categories.includes("image-understanding"), false, id);
    assert.equal(caps.outputModalities.includes("image"), false, id);
  }

  // Real image models stay image-only.
  for (const id of vaayaImageIds) {
    const caps = byId.get(id).capabilities;
    assert.equal(caps.canChat, false, id);
    assert.deepEqual(caps.outputModalities, ["image"], id);
  }

  // Free chat models are chat and are prioritized to the front of discovery.
  const discoveredIds = result.models.map((model) => model.id);
  assert.deepEqual(
    [...discoveredIds.slice(0, vaayaFreeChatIds.length)].sort(),
    [...vaayaFreeChatIds].sort()
  );
  for (const id of vaayaFreeChatIds) {
    const caps = byId.get(id).capabilities;
    assert.equal(caps.canChat, true, id);
    assert.deepEqual(caps.outputModalities, ["text"], id);
    assert.ok(caps.categories.includes("chat"), id);
  }

  // Build the smoke-test queues exactly like testDiscoveredModels does (rows
  // as stored in D1: model_id + serialized capabilities).
  const storedRows = result.models.map((model, index) => ({
    id: index + 1,
    model_id: model.id,
    display_name: model.displayName,
    status: "untested",
    capabilities_json: JSON.stringify(model.capabilities)
  }));
  const chatQueue = sortChatModelsForTest(storedRows.filter((row) => JSON.parse(row.capabilities_json).canChat));
  const imageQueue = sortImageModelsForProbe(storedRows.filter((row) =>
    JSON.parse(row.capabilities_json).outputModalities.includes("image")));
  const queue = buildModelTestQueue(chatQueue, imageQueue);
  const probedIds = queue.map((job) => job.model.model_id);

  // No video model is ever probed as chat or image.
  for (const id of vaayaVideoIds) {
    assert.equal(probedIds.includes(id), false, `${id} must be skipped from chat & image probing`);
  }
  // Image probes are only the real image models.
  const probedImageIds = queue.filter((job) => job.kind === "image").map((job) => job.model.model_id);
  assert.deepEqual([...probedImageIds].sort(), [...vaayaImageIds].sort());

  // The 5 working free chat models are tested FIRST (in the earliest batches).
  for (let index = 0; index < vaayaFreeChatIds.length; index++) {
    assert.equal(queue[index].kind, "chat");
    assert.ok(vaayaFreeChatIds.includes(queue[index].model.model_id),
      `expected free chat model at position ${index}, got ${queue[index].model.model_id}`);
  }
  // First batch is gentle: MODEL_TEST_BATCH_SIZE checks, free chats lead.
  const firstBatch = planModelTestBatch(queue);
  assert.equal(firstBatch.length, MODEL_TEST_BATCH_SIZE);
  assert.ok(firstBatch.every((job) => vaayaFreeChatIds.includes(job.model.model_id)));
});

test("Vaaya HTTP 429 is a provider rate limit, not Cloudflare's daily quota", () => {
  const vaaya429 = new Error("Provider returned HTTP 429.");
  assert.equal(isProviderRateLimitError(vaaya429, "custom"), true);
  assert.equal(isCloudflareDailyQuotaError(vaaya429, "custom"), false);
  // Every message produced for a non-Cloudflare 429 stays free of Cloudflare wording.
  const en = quotaExhaustedMessage(false, 141, "provider");
  const fa = quotaExhaustedMessage(true, 141, "provider");
  assert.doesNotMatch(en, /cloudflare/i);
  assert.doesNotMatch(fa, /cloudflare/i);
});
