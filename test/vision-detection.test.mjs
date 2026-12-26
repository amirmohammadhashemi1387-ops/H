import test from "node:test";
import assert from "node:assert/strict";
import { checkCustomProviderAndDiscoverModels } from "../src/providers.ts";
import { inferCapabilities } from "../src/model-capabilities.ts";
import { generateTextReply } from "../src/chat.ts";

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

/** Real dl.new /v1/models entry (2026-12-26): vision is declared as a boolean. */
function dlNewCatalogue() {
  return {
    object: "list",
    data: [{
      id: "deepseek/deepseek-v4.1-flash-1214",
      object: "model",
      owned_by: "luminal",
      name: "DeepSeek V4.1 Flash 1214",
      context_window: 1048576,
      max_output_tokens: 65536,
      vision: true,
      access: "free"
    }]
  };
}

test("dl.new deepseek-v4.1-flash (vision: true) resolves to image input", async () => {
  globalThis.fetch = async () => Response.json(dlNewCatalogue());
  const result = await checkCustomProviderAndDiscoverModels("https://api.dl.new/v1", "key");
  assert.equal(result.ok, true);
  const model = result.models.find((item) => item.id === "deepseek/deepseek-v4.1-flash-1214");
  assert.ok(model, "dl.new model must be discovered");
  const caps = model.capabilities;
  assert.equal(caps.canChat, true);
  assert.deepEqual(caps.inputModalities, ["text", "image"]);
  assert.deepEqual(caps.outputModalities, ["text"]);
  assert.ok(caps.features.includes("vision"));
  assert.ok(caps.categories.includes("image-understanding"));
  assert.equal(caps.confidence, "provider");
});

test("provider metadata vision flags mark chat models as image-capable only", async () => {
  globalThis.fetch = async () => Response.json({
    object: "list",
    data: [
      { id: "deepseek/deepseek-v4.1-flash-1214", object: "model", name: "DeepSeek V4.1 Flash 1214", vision: true },
      { id: "acme/supports-vision-model", object: "model", supports_vision: true },
      { id: "acme/nested-vision-model", object: "model", capabilities: { vision: true } },
      { id: "acme/plain-text-model", object: "model" },
      // A non-text-output model with a stray vision flag keeps its own modalities.
      { id: "acme/flux-pro", object: "model", vision: true }
    ]
  });
  const result = await checkCustomProviderAndDiscoverModels("https://api.example.com/v1", "key");
  assert.equal(result.ok, true);
  const byId = new Map(result.models.map((model) => [model.id, model.capabilities]));

  for (const id of [
    "deepseek/deepseek-v4.1-flash-1214",
    "acme/supports-vision-model",
    "acme/nested-vision-model"
  ]) {
    const caps = byId.get(id);
    assert.deepEqual(caps.inputModalities, ["text", "image"], id);
    assert.ok(caps.features.includes("vision"), id);
    assert.equal(caps.canChat, true, id);
  }

  const plain = byId.get("acme/plain-text-model");
  assert.deepEqual(plain.inputModalities, ["text"]);
  assert.equal(plain.features.includes("vision"), false);

  const imageModel = byId.get("acme/flux-pro");
  assert.deepEqual(imageModel.outputModalities, ["image"]);
  assert.equal(imageModel.inputModalities.includes("image"), false);
  assert.equal(imageModel.canChat, false);
});

test("inferCapabilities recognizes DeepSeek V4.1 Flash by name but not other DeepSeek models", () => {
  const flash = inferCapabilities("custom", "deepseek/deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214");
  assert.equal(flash.canChat, true);
  assert.deepEqual(flash.inputModalities, ["text", "image"]);
  assert.ok(flash.features.includes("vision"));

  const spaced = inferCapabilities("custom", "deepseek/deepseek-v4.1-flash:free", "DeepSeek V4.1 Flash");
  assert.deepEqual(spaced.inputModalities, ["text", "image"]);

  for (const id of ["deepseek/deepseek-chat", "deepseek/deepseek-reasoner", "deepseek/deepseek-v3"]) {
    const caps = inferCapabilities("custom", id, id);
    assert.deepEqual(caps.inputModalities, ["text"], id);
    assert.equal(caps.features.includes("vision"), false, id);
  }
});

async function captureSystemPrompt(supportsImageInput, probe = false) {
  let seenBody;
  globalThis.fetch = async (_url, options) => {
    seenBody = JSON.parse(options.body);
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  };
  const args = [
    "openai", "https://api.openai.com/v1", "key", "gpt-5",
    [{ role: "user", content: "hi" }], "en", 64, 5000
  ];
  if (probe) {
    await generateTextReply(...args, undefined, true);
  } else if (supportsImageInput === undefined) {
    await generateTextReply(...args);
  } else {
    await generateTextReply(...args, undefined, false, supportsImageInput);
  }
  return seenBody.messages[0].content;
}

test("system prompt lets vision-enabled models inspect attached images", async () => {
  const prompt = await captureSystemPrompt(true);
  assert.match(prompt, /Inspect attached images and answer based on their actual content/);
  assert.doesNotMatch(prompt, /text-only/);
  assert.doesNotMatch(prompt, /do NOT have image input/i);
});

test("system prompt tells text-only models they cannot receive images", async () => {
  const prompt = await captureSystemPrompt(false);
  assert.match(prompt, /You do NOT have image input on this model or connection/);
  assert.match(prompt, /text-only and cannot receive images/);
  assert.doesNotMatch(prompt, /Inspect attached images/);
});

test("system prompt stays neutral when image support is unknown and tiny for probes", async () => {
  const neutral = await captureSystemPrompt(undefined);
  assert.doesNotMatch(neutral, /Inspect attached images/);
  assert.doesNotMatch(neutral, /text-only/);

  const probe = await captureSystemPrompt(true, true);
  assert.equal(probe, "Reply with exactly: OK");
});
