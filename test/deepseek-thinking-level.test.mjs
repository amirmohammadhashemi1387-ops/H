import test from "node:test";
import assert from "node:assert/strict";
import { checkCustomProviderAndDiscoverModels } from "../src/providers.ts";
import { inferCapabilities } from "../src/model-capabilities.ts";
import { generateTextReply, resolveReasoningEffort } from "../src/chat.ts";

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

/** Real dl.new /v1/models shape (2026-12-26): booleans instead of supported_parameters. */
function dlNewCatalogue(extra = {}) {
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
      access: "free",
      ...extra
    }]
  };
}

test("deepseek v4.1 flash infers the reasoning feature from its name", () => {
  for (const id of [
    "deepseek/deepseek-v4.1-flash-1214",
    "deepseek-v4.1-flash",
    "deepseek_v4.1_flash",
    "DeepSeek V4.1 Flash 1214"
  ]) {
    const caps = inferCapabilities("custom", id, id);
    assert.ok(caps.features.includes("reasoning"), id);
    assert.ok(caps.categories.includes("reasoning"), id);
    assert.ok(caps.useCases.includes("reasoning"), id);
    assert.equal(caps.canChat, true, id);
  }
});

test("deepseek-chat and deepseek-v3 keep no reasoning feature without metadata", async () => {
  for (const id of ["deepseek/deepseek-chat", "deepseek-v3"]) {
    const caps = inferCapabilities("deepseek", id, id);
    assert.equal(caps.features.includes("reasoning"), false, id);
  }
  globalThis.fetch = async () => Response.json({
    object: "list",
    data: [
      { id: "deepseek/deepseek-chat", object: "model", name: "DeepSeek Chat" },
      { id: "deepseek-v3", object: "model", name: "DeepSeek V3" }
    ]
  });
  const result = await checkCustomProviderAndDiscoverModels("https://api.example.com/v1", "key");
  assert.equal(result.ok, true);
  for (const model of result.models) {
    assert.equal(model.capabilities.features.includes("reasoning"), false, model.id);
    assert.equal(model.capabilities.supportedParameters.includes("reasoning_effort"), false, model.id);
  }
});

test("dl.new deepseek-v4.1-flash resolves with reasoning + reasoning_effort", async () => {
  globalThis.fetch = async () => Response.json(dlNewCatalogue());
  const result = await checkCustomProviderAndDiscoverModels("https://api.dl.new/v1", "key");
  assert.equal(result.ok, true);
  const model = result.models.find((item) => item.id === "deepseek/deepseek-v4.1-flash-1214");
  assert.ok(model, "dl.new model must be discovered");
  const caps = model.capabilities;
  assert.ok(caps.features.includes("reasoning"));
  assert.ok(caps.categories.includes("reasoning"));
  assert.ok(caps.useCases.includes("reasoning"));
  assert.ok(caps.supportedParameters.includes("reasoning_effort"));
  assert.equal(caps.canChat, true);
});

test("metadata reasoning flag adds reasoning_effort for a text chat model", async () => {
  for (const flag of [
    { reasoning: true },
    { supports_reasoning: true },
    { supportsReasoning: true },
    { thinking: true },
    { capabilities: { reasoning: true } },
    { capabilities: { thinking: true } }
  ]) {
    globalThis.fetch = async () => Response.json({
      object: "list",
      data: [{ id: "acme/chat-x", object: "model", name: "Acme Chat X", ...flag }]
    });
    const result = await checkCustomProviderAndDiscoverModels("https://api.example.com/v1", "key");
    assert.equal(result.ok, true, JSON.stringify(flag));
    const caps = result.models[0].capabilities;
    assert.ok(caps.features.includes("reasoning"), JSON.stringify(flag));
    assert.ok(caps.supportedParameters.includes("reasoning_effort"), JSON.stringify(flag));
  }
});

test("reasoning flag does not add reasoning_effort to non-chat outputs", async () => {
  globalThis.fetch = async () => Response.json({
    object: "list",
    data: [
      {
        id: "acme/text-embedding-3",
        object: "model",
        name: "Acme Text Embedding 3",
        reasoning: true,
        output_modalities: ["embeddings"]
      },
      {
        id: "acme/flux-pro",
        object: "model",
        name: "Acme Flux Pro",
        reasoning: true,
        output_modalities: ["image"]
      }
    ]
  });
  const result = await checkCustomProviderAndDiscoverModels("https://api.example.com/v1", "key");
  assert.equal(result.ok, true);
  for (const model of result.models) {
    assert.equal(model.capabilities.canChat, false, model.id);
    assert.equal(model.capabilities.supportedParameters.includes("reasoning_effort"), false, model.id);
  }
});

test("reasoning models keep reasoning_effort without a name change (gpt-oss, o3)", async () => {
  globalThis.fetch = async () => Response.json({
    object: "list",
    data: [
      { id: "openai/gpt-oss-120b", object: "model", name: "GPT-OSS 120B" },
      { id: "o3-mini", object: "model", name: "o3-mini" }
    ]
  });
  const result = await checkCustomProviderAndDiscoverModels("https://api.example.com/v1", "key");
  assert.equal(result.ok, true);
  for (const model of result.models) {
    assert.ok(model.capabilities.features.includes("reasoning"), model.id);
    assert.ok(model.capabilities.supportedParameters.includes("reasoning_effort"), model.id);
  }
});

test("thinking_level maps cleanly to reasoning_effort", () => {
  assert.equal(resolveReasoningEffort(null), undefined);
  assert.equal(resolveReasoningEffort(undefined), undefined);
  assert.equal(resolveReasoningEffort("off"), undefined);
  assert.equal(resolveReasoningEffort("low"), "low");
  assert.equal(resolveReasoningEffort("normal"), "medium");
  assert.equal(resolveReasoningEffort("high"), "high");
});

test("generateTextReply sends reasoning_effort only for an explicit thinking level", async () => {
  const bodies = [];
  globalThis.fetch = async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    return Response.json({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 2 }
    });
  };
  const args = (effort) => [
    "custom",
    "https://api.dl.new/v1",
    "key",
    "deepseek/deepseek-v4.1-flash-1214",
    [{ role: "user", content: "hi" }],
    "en",
    4096,
    5000,
    effort
  ];
  await generateTextReply(...args(resolveReasoningEffort(null)));
  await generateTextReply(...args(resolveReasoningEffort("low")));
  await generateTextReply(...args(resolveReasoningEffort("normal")));
  await generateTextReply(...args(resolveReasoningEffort("high")));
  assert.equal("reasoning_effort" in bodies[0], false);
  assert.equal(bodies[1].reasoning_effort, "low");
  assert.equal(bodies[2].reasoning_effort, "medium");
  assert.equal(bodies[3].reasoning_effort, "high");
});
