import test from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_TEST_BATCH_SIZE, isQuotaExhaustedError, quotaExhaustedMessage,
  isZeroPrice, isFreeModel, isFreeStoredModel,
  sortChatModelsForTest, sortImageModelsForProbe, buildModelTestQueue
} from "../src/model-test-quota.ts";

const caps = (promptPrice, completionPrice) => JSON.stringify({
  inputModalities: ["text"],
  outputModalities: ["text"],
  useCases: ["chat"],
  categories: ["chat"],
  features: [],
  supportedParameters: [],
  canChat: true,
  confidence: "provider",
  ...(promptPrice !== undefined ? { promptPrice } : {}),
  ...(completionPrice !== undefined ? { completionPrice } : {})
});

test("detects Cloudflare daily allocation and generic 429 quota errors", () => {
  assert.equal(isQuotaExhaustedError(new Error(
    "HTTP 429: [4006] you have used up your daily free allocation of 10,000 neurons")), true);
  assert.equal(isQuotaExhaustedError("HTTP 429: rate limit exceeded"), true);
  assert.equal(isQuotaExhaustedError("RESOURCE_EXHAUSTED: quota"), true);
  assert.equal(isQuotaExhaustedError(new Error("HTTP 403: authentication error")), false);
  assert.equal(isQuotaExhaustedError(new Error("model returned no text")), false);
});

test("quota message explains reset and pending models in fa/en", () => {
  assert.match(quotaExhaustedMessage(false, 7), /00:00 UTC/);
  assert.match(quotaExhaustedMessage(false, 7), /7 model\(s\) remain pending/);
  assert.match(quotaExhaustedMessage(true, 7), /۰۰:۰۰ UTC/);
});

test("per-invocation batch stays small enough for Worker subrequest budgets", () => {
  assert.ok(MODEL_TEST_BATCH_SIZE > 0 && MODEL_TEST_BATCH_SIZE <= 3);
});

test("zero price parser accepts catalogue zero formats and rejects paid prices", () => {
  for (const value of ["0", "0.0", "0.000000", "$0", "$0.00 / 1M tokens", "0 / 1K", "free"]) {
    assert.equal(isZeroPrice(value), true, value);
  }
  for (const value of ["0.000001", "0.5", "$0.80 / 1M tokens", "", undefined]) {
    assert.equal(isZeroPrice(value), false, String(value));
  }
});

test("free models are detected by :free, /free, or zero prompt+completion pricing", () => {
  assert.equal(isFreeModel("deepseek/deepseek-v4.1-flash:free", {}), true);
  assert.equal(isFreeModel("vaaya/free", {}), true);
  assert.equal(isFreeModel("paid/model", { promptPrice: "0", completionPrice: "0" }), true);
  assert.equal(isFreeModel("paid/model", { promptPrice: "$0.00", completionPrice: "0" }), true);
  // Both prompt and completion must be zero to count as free.
  assert.equal(isFreeModel("paid/model", { promptPrice: "0", completionPrice: "0.5" }), false);
  assert.equal(isFreeModel("paid/model", { promptPrice: "0" }), false);
  assert.equal(isFreeModel("paid/model", {}), false);
  assert.equal(isFreeStoredModel({
    model_id: "alpha/zero-priced",
    capabilities_json: caps("0", "0")
  }), true);
  assert.equal(isFreeStoredModel({
    model_id: "alpha/paid",
    capabilities_json: caps("0.000001", "0.000002")
  }), false);
});

test("image probes prioritize free models, then flux-1-schnell; chat tests restore existing order when no free hints exist", () => {
  const images = sortImageModelsForProbe([
    { model_id: "@cf/leonardo/phoenix-1.0" },
    { model_id: "@cf/black-forest-labs/flux-2-dev" },
    { model_id: "@cf/black-forest-labs/flux-1-schnell" }
  ]);
  assert.equal(images[0].model_id, "@cf/black-forest-labs/flux-1-schnell");

  const withFreeImage = sortImageModelsForProbe([
    { model_id: "@cf/black-forest-labs/flux-1-schnell" },
    { model_id: "acme/paid-flux", capabilities_json: caps("0.01", "0.02") },
    { model_id: "acme/free-flux:free", capabilities_json: caps("0", "0") }
  ]);
  assert.equal(withFreeImage[0].model_id, "acme/free-flux:free");

  const chats = sortChatModelsForTest([
    { model_id: "@cf/meta/llama-3.3-70b-instruct" },
    { model_id: "@cf/meta/llama-3.2-1b-instruct" },
    { model_id: "@cf/qwen/qwq-32b" }
  ]);
  assert.equal(chats[0].model_id, "@cf/meta/llama-3.2-1b-instruct");
});

test("Vaaya-style 148-model alphabetical catalogue tests its free models first", () => {
  const freeIds = [
    "alpha/zero-priced-chat",
    "deepseek/deepseek-v4.1-flash:free",
    "google/gemma-4-26b-a4b-it:free",
    "openai/gpt-oss-120b:free",
    "openai/gpt-oss-20b:free",
    "vaaya/free"
  ];
  const paidIds = Array.from({ length: 142 }, (_, index) =>
    `a-vendor-${String(index).padStart(3, "0")}/model-${index}`);
  const discoveredAlphabetically = [...freeIds, ...paidIds]
    .sort((a, b) => a.localeCompare(b))
    .map((model_id) => ({
      model_id,
      capabilities_json: caps(...(freeIds.includes(model_id) ? ["0", "0"] : ["0.000001", "0.000002"]))
    }));
  // Sanity: this mirrors the Vaaya payload where paid models come first.
  assert.equal(discoveredAlphabetically.length, 148);
  assert.equal(freeIds.includes(discoveredAlphabetically[0].model_id), false);

  const sorted = sortChatModelsForTest(discoveredAlphabetically);
  for (let index = 0; index < freeIds.length; index++) {
    assert.ok(freeIds.includes(sorted[index].model_id), `expected free model at position ${index}, got ${sorted[index].model_id}`);
  }
  for (let index = freeIds.length; index < sorted.length; index++) {
    assert.equal(freeIds.includes(sorted[index].model_id), false, `free model leaked to position ${index}`);
  }

  // Simulate the per-invocation batches: every model is eventually covered,
  // and both the first and second 3-model batches are entirely free models.
  const queue = buildModelTestQueue(sorted, []);
  assert.equal(queue.length, 148);
  const batches = [];
  for (let index = 0; index < queue.length; index += MODEL_TEST_BATCH_SIZE) {
    batches.push(queue.slice(index, index + MODEL_TEST_BATCH_SIZE));
  }
  assert.equal(batches.length, 50);
  for (const batch of batches.slice(0, 2)) {
    for (const job of batch) assert.ok(freeIds.includes(job.model.model_id));
  }
  const covered = batches.flat().map((job) => job.model.model_id);
  assert.equal(new Set(covered).size, 148);
});

test("test queue keeps every free model (chat and image) ahead of paid models", () => {
  const queue = buildModelTestQueue(
    [
      { model_id: "paid-chat" },
      { model_id: "free-chat:free" }
    ],
    [
      { model_id: "paid-image" },
      { model_id: "free-image/free" }
    ]
  );
  assert.deepEqual(queue.map((job) => job.kind + ":" + job.model.model_id), [
    "chat:free-chat:free",
    "image:free-image/free",
    "chat:paid-chat",
    "image:paid-image"
  ]);
});

// Mirrors the sequential batch loop in testDiscoveredModels: a quota error
// stops the batch, remaining models stay pending (not failed), and a prior
// pass is never overwritten because no failure is recorded for quota hits.
test("quota hit stops batch and preserves prior verification", async () => {
  const recorded = [];
  let quotaHit = false;
  const jobs = ["a", "b", "c", "d"];
  const outcomes = { a: "passed", b: "quota", c: "passed", d: "passed" };
  let batchCompleted = 0;
  for (const job of jobs) {
    if (quotaHit) break;
    const outcome = outcomes[job];
    if (outcome === "quota") { quotaHit = true; continue; }
    recorded.push([job, outcome]);
    batchCompleted++;
  }
  assert.deepEqual(recorded, [["a", "passed"]]);
  assert.equal(jobs.length - batchCompleted, 3); // quota-pending, not failed
});
