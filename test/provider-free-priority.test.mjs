import test from "node:test";
import assert from "node:assert/strict";
import { checkCustomProviderAndDiscoverModels } from "../src/providers.ts";

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

function mockModels(models) {
  globalThis.fetch = async () => Response.json({ object: "list", data: models });
}

const vaayaFreeIds = [
  "deepseek/deepseek-v4.1-flash:free",
  "google/gemma-4-26b-a4b-it:free",
  "openai/gpt-oss-120b:free",
  "openai/gpt-oss-20b:free",
  "vaaya/free"
];

test("custom provider discovery puts free models first from a Vaaya-style alphabetical list", async () => {
  const paidIds = Array.from({ length: 143 }, (_, index) =>
    `a-vendor-${String(index).padStart(3, "0")}/model-${index}`);
  const inventory = [...vaayaFreeIds, ...paidIds]
    .sort((a, b) => a.localeCompare(b))
    .map((id) => ({
      id,
      pricing: vaayaFreeIds.includes(id)
        ? { prompt: "0", completion: "0", request: "0" }
        : { prompt: "0.000001", completion: "0.000002", request: "0" }
    }));
  mockModels(inventory);

  const result = await checkCustomProviderAndDiscoverModels("https://vaaya.ai/api/llm/v1", "key");
  assert.equal(result.ok, true);
  assert.equal(result.models.length, 148);
  const ids = result.models.map((model) => model.id);
  assert.deepEqual([...ids.slice(0, vaayaFreeIds.length)].sort(), [...vaayaFreeIds].sort());
  assert.equal(ids.slice(0, vaayaFreeIds.length).includes(ids[vaayaFreeIds.length]), false);
  // Provider order is preserved inside the non-free group.
  const paidReturned = ids.slice(vaayaFreeIds.length);
  assert.deepEqual(paidReturned, paidIds);
});

test("discovery keeps a free model even when it sorts past the 150-model cap", async () => {
  const paidIds = Array.from({ length: 159 }, (_, index) =>
    `a-vendor-${String(index).padStart(3, "0")}/model-${index}`);
  mockModels([
    ...paidIds.map((id) => ({ id, pricing: { prompt: "0.000001", completion: "0.000002" } })),
    { id: "zzz/free", pricing: { prompt: "0", completion: "0" } }
  ]);

  const result = await checkCustomProviderAndDiscoverModels("https://vaaya.ai/api/llm/v1", "key");
  assert.equal(result.ok, true);
  assert.equal(result.models.length, 150);
  assert.equal(result.models[0].id, "zzz/free");
  assert.equal(result.models[1].id, paidIds[0]);
});

test("providers without free hints keep their original discovery order and cap", async () => {
  const ids = Array.from({ length: 160 }, (_, index) => `vendor-${String(index).padStart(3, "0")}/model-${index}`);
  mockModels(ids.map((id) => ({ id })));

  const result = await checkCustomProviderAndDiscoverModels("https://example.com/v1", "key");
  assert.equal(result.ok, true);
  assert.deepEqual(result.models.map((model) => model.id), ids.slice(0, 150));
});
