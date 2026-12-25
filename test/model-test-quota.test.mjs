import test from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_TEST_BATCH_SIZE, MODEL_TEST_CONCURRENCY, MAX_MODEL_TEST_IMAGE_PROBES_PER_BATCH,
  MAX_SELF_CONTINUATION_HOPS, MODEL_TEST_FREE_SUBREQUEST_LIMIT,
  isQuotaExhaustedError, isPaymentRequiredError, quotaExhaustedMessage, paymentRequiredMessage,
  isZeroPrice, isFreeModel, isFreeStoredModel,
  sortChatModelsForTest, sortImageModelsForProbe, buildModelTestQueue,
  planModelTestBatch, nextContinuationMode, estimateModelTestSubrequests,
  MODEL_TEST_CHAT_TIMEOUT_MS, MAX_MODEL_TEST_RATE_LIMIT_RETRIES,
  estimateModelTestBatchMs, isCloudflareDailyQuotaError, isProviderRateLimitError,
  rateLimitPausedMessage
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
  assert.match(quotaExhaustedMessage(false, 7, "cloudflare"), /00:00 UTC/);
  assert.match(quotaExhaustedMessage(false, 7, "cloudflare"), /7 model\(s\) remain pending/);
  assert.match(quotaExhaustedMessage(true, 7, "cloudflare"), /۰۰:۰۰ UTC/);
});

test("provider HTTP 429 message never mentions Cloudflare or its 00:00 UTC reset", () => {
  // Generic provider 429 (Vaaya, OpenRouter, …) belongs to the provider, not Cloudflare.
  for (const scope of ["provider", undefined]) {
    const en = quotaExhaustedMessage(false, 141, scope);
    const fa = quotaExhaustedMessage(true, 141, scope);
    assert.doesNotMatch(en, /cloudflare/i);
    assert.doesNotMatch(fa, /cloudflare/i);
    assert.doesNotMatch(en, /00:00 UTC/);
    assert.doesNotMatch(fa, /۰۰:۰۰ UTC/);
    assert.match(en, /provider/i);
    assert.match(en, /141 model\(s\) remain pending/);
    assert.match(fa, /ارائه‌دهنده/);
    assert.match(fa, /141 مدل در صف ماندند/);
  }
});

test("Cloudflare daily allocation (4006) is separated from generic provider rate limits", () => {
  assert.equal(isCloudflareDailyQuotaError(new Error(
    "HTTP 429: [4006] you have used up your daily free allocation of 10,000 neurons")), true);
  assert.equal(isCloudflareDailyQuotaError(new Error("HTTP 429: rate limit exceeded"), "cloudflare"), true);
  assert.equal(isCloudflareDailyQuotaError(new Error("HTTP 429: rate limit exceeded"), "custom"), false);
  assert.equal(isCloudflareDailyQuotaError(new Error("HTTP 429: rate limit exceeded"), "openrouter"), false);
  assert.equal(isCloudflareDailyQuotaError(new Error("HTTP 500: internal error"), "custom"), false);

  assert.equal(isProviderRateLimitError(new Error("HTTP 429: rate limit exceeded"), "custom"), true);
  assert.equal(isProviderRateLimitError(new Error("Provider returned HTTP 429."), "openrouter"), true);
  assert.equal(isProviderRateLimitError(new Error("RESOURCE_EXHAUSTED: quota"), "gemini"), true);
  assert.equal(isProviderRateLimitError(new Error(
    "HTTP 429: [4006] you have used up your daily free allocation of 10,000 neurons"), "cloudflare"), false);
  assert.equal(isProviderRateLimitError(new Error("HTTP 403: authentication error"), "custom"), false);
  assert.equal(isProviderRateLimitError(new Error("model returned no text"), "custom"), false);
});

test("rate-limit pause message describes a bounded automatic retry without blaming Cloudflare", () => {
  assert.ok(MAX_MODEL_TEST_RATE_LIMIT_RETRIES >= 1 && MAX_MODEL_TEST_RATE_LIMIT_RETRIES <= 5);
  const en = rateLimitPausedMessage(false, 141, 2, MAX_MODEL_TEST_RATE_LIMIT_RETRIES);
  const fa = rateLimitPausedMessage(true, 141, 2, MAX_MODEL_TEST_RATE_LIMIT_RETRIES);
  assert.doesNotMatch(en, /cloudflare/i);
  assert.doesNotMatch(fa, /cloudflare/i);
  assert.match(en, /HTTP 429/);
  assert.match(en, new RegExp(`attempt 2 of ${MAX_MODEL_TEST_RATE_LIMIT_RETRIES}`));
  assert.match(en, /141 model\(s\) remain pending/);
});

test("batch size, concurrency and hop cap stay inside Workers Free plan limits", () => {
  // Free plan: 50 subrequests per invocation, 6 simultaneous outbound connections,
  // and the 16-invocation self-call loop limit (error 1019).
  assert.ok(MODEL_TEST_BATCH_SIZE > 3, "batch must be larger than the old 3-model batch");
  assert.ok(estimateModelTestSubrequests(MODEL_TEST_BATCH_SIZE, 0) <= MODEL_TEST_FREE_SUBREQUEST_LIMIT);
  assert.ok(estimateModelTestSubrequests(MODEL_TEST_BATCH_SIZE - 1, 1) <= MODEL_TEST_FREE_SUBREQUEST_LIMIT);
  assert.ok(MODEL_TEST_CONCURRENCY <= 6);
  // Gentle concurrency: a provider like Vaaya rate-limited 5 simultaneous
  // smoke tests with HTTP 429; 2 keeps the burst small.
  assert.ok(MODEL_TEST_CONCURRENCY <= 2, "model smoke tests must stay gentle on providers");
  // With an image probe in the batch, chats run with concurrency - 1 so
  // chats + 1 image probe stays <= 6 simultaneous connections.
  assert.ok(MODEL_TEST_CONCURRENCY - 1 + 1 <= 6);
  assert.ok(MAX_MODEL_TEST_IMAGE_PROBES_PER_BATCH === 1);
  assert.ok(MAX_SELF_CONTINUATION_HOPS <= 10 && MAX_SELF_CONTINUATION_HOPS < 16);
  // Worst-case chat batch must fit inside the 30 s waitUntil window of an
  // HTTP self-continuation hop (2 waves x 11 s = 22 s).
  assert.ok(estimateModelTestBatchMs(MODEL_TEST_BATCH_SIZE) <= 30000,
    `batch worst case ${estimateModelTestBatchMs(MODEL_TEST_BATCH_SIZE)} ms exceeds 30 s waitUntil`);
  assert.equal(estimateModelTestBatchMs(MODEL_TEST_BATCH_SIZE), Math.ceil(MODEL_TEST_BATCH_SIZE / MODEL_TEST_CONCURRENCY) * MODEL_TEST_CHAT_TIMEOUT_MS);
});

test("payment/credit refusals are detected without stopping on ordinary auth errors", () => {
  assert.equal(isPaymentRequiredError(new Error("HTTP 402: Insufficient credits")), true);
  assert.equal(isPaymentRequiredError(new Error("Provider returned HTTP 402.")), true);
  assert.equal(isPaymentRequiredError(new Error(
    "HTTP 403: free_tier_not_activated. Free models need a one-time GitHub check.")), true);
  assert.equal(isPaymentRequiredError(new Error("HTTP 402: payment required")), true);
  assert.equal(isPaymentRequiredError(new Error("HTTP 401: invalid_api_key")), false);
  assert.equal(isPaymentRequiredError(new Error("HTTP 403: authentication error")), false);
  assert.equal(isPaymentRequiredError(new Error("HTTP 404: model not found")), false);
  assert.equal(isPaymentRequiredError(new Error("HTTP 500: internal error")), false);
  assert.equal(isPaymentRequiredError(new Error("model returned no text")), false);
  assert.match(paymentRequiredMessage(false, 141), /141 model\(s\) remain pending/);
  assert.match(paymentRequiredMessage(true, 141), /141 مدل در صف ماندند/);
});

test("planModelTestBatch fills to the limit and keeps at most one slow image probe", () => {
  const queue = [
    { kind: "image", model: { id: 1 } },
    { kind: "image", model: { id: 2 } },
    ...Array.from({ length: 15 }, (_, index) => ({ kind: "chat", model: { id: 10 + index } }))
  ];
  const batch = planModelTestBatch(queue);
  assert.equal(batch.length, MODEL_TEST_BATCH_SIZE);
  assert.equal(batch.filter((job) => job.kind === "image").length, 1);
  assert.equal(batch.filter((job) => job.kind === "chat").length, MODEL_TEST_BATCH_SIZE - 1);
  const rest = queue.filter((job) => !batch.includes(job));
  const second = planModelTestBatch(rest);
  assert.equal(second.filter((job) => job.kind === "image").length, 1);
  assert.equal(second[0].model.id, 2);
  assert.equal(planModelTestBatch(queue, 4).length, 4);
});

test("continuation mode never chains past the hop cap and hands off to cron instead", () => {
  assert.equal(nextContinuationMode({ remaining: 5, hop: 1, nextBatchHasImage: false }), "self");
  assert.equal(nextContinuationMode({ remaining: 5, hop: MAX_SELF_CONTINUATION_HOPS, nextBatchHasImage: false }), "cron");
  assert.equal(nextContinuationMode({ remaining: 5, hop: MAX_SELF_CONTINUATION_HOPS + 1, nextBatchHasImage: false }), "cron");
  assert.equal(nextContinuationMode({ remaining: 5, hop: 1, nextBatchHasImage: true }), "cron");
  assert.equal(nextContinuationMode({ remaining: 0, hop: 3, nextBatchHasImage: false }), "done");
  assert.equal(nextContinuationMode({ remaining: 0, hop: 0, nextBatchHasImage: true }), "done");
});

/**
 * Simulates the full scheduler (runModelTestContinuation + every-minute cron)
 * for a catalog of `chatCount` chat models and `imageCount` image models:
 *   - http invocations run chat-only batches (hop 1..MAX_SELF_CONTINUATION_HOPS)
 *   - a paused run is resumed by the next cron tick (fresh chain, hop 0, 15-min
 *     budget) which may run one image probe plus chats
 *   - every batch respects the Free-plan subrequest and connection budgets
 * Returns the observed chain depth and batch accounting.
 */
function simulateModelTestRun(chatCount, imageCount = 0) {
  const chatModels = Array.from({ length: chatCount }, (_, index) => ({
    model_id: `vendor-${String(index).padStart(3, "0")}/chat-${index}`, id: index + 1
  }));
  const imageModels = Array.from({ length: imageCount }, (_, index) => ({
    model_id: `vendor/image-${index}`, id: 100000 + index
  }));
  const sortedChats = sortChatModelsForTest(chatModels);
  const sortedImages = sortImageModelsForProbe(imageModels);
  let queue = buildModelTestQueue(sortedChats, sortedImages);
  const total = queue.length;

  let mode = "http";        // invocation kind: "http" (30 s waitUntil) or "cron" (15 min)
  let hop = 1;              // self-fetch depth in the current chain (0 = cron root)
  let batches = 0;
  let cronTicks = 0;
  let deferredInvocations = 0;
  let maxChainSelfHops = 0;
  let maxChainDepthIncludingRoot = 1;
  let chainSelfHops = mode === "http" ? 1 : 0;
  const tested = [];

  while (queue.length) {
    const batch = planModelTestBatch(queue);
    const hasImage = batch.some((job) => job.kind === "image");
    if (mode === "http" && hasImage) {
      // Image probe cannot finish inside the 30 s waitUntil window: the
      // invocation defers the batch and pauses the run for the cron trigger.
      deferredInvocations++;
      cronTicks++;
      mode = "cron";
      hop = 0;
      chainSelfHops = 0;
      continue;
    }
    const chatJobs = batch.filter((job) => job.kind === "chat").length;
    const imageJobs = batch.filter((job) => job.kind === "image").length;
    // Free-plan budgets for this invocation.
    assert.ok(imageJobs <= MAX_MODEL_TEST_IMAGE_PROBES_PER_BATCH);
    assert.ok(estimateModelTestSubrequests(chatJobs, imageJobs) <= MODEL_TEST_FREE_SUBREQUEST_LIMIT,
      `subrequests ${estimateModelTestSubrequests(chatJobs, imageJobs)} exceed 50`);
    const chatConcurrency = imageJobs ? Math.max(1, MODEL_TEST_CONCURRENCY - 1) : MODEL_TEST_CONCURRENCY;
    assert.ok(chatConcurrency + imageJobs <= 6, "simultaneous connections exceed 6");
    if (mode === "http") {
      assert.ok(hop >= 1 && hop <= MAX_SELF_CONTINUATION_HOPS, `illegal hop ${hop}`);
      maxChainSelfHops = Math.max(maxChainSelfHops, chainSelfHops);
      maxChainDepthIncludingRoot = Math.max(maxChainDepthIncludingRoot, chainSelfHops + 1);
    }

    batches++;
    tested.push(...batch.map((job) => job.model.model_id));
    const testedIds = new Set(batch.map((job) => job.model.model_id));
    queue = queue.filter((job) => !testedIds.has(job.model.model_id));

    const nextPlan = planModelTestBatch(queue);
    const decision = nextContinuationMode({
      remaining: queue.length,
      hop,
      nextBatchHasImage: nextPlan.some((job) => job.kind === "image")
    });
    if (decision === "self") {
      hop += 1;
      chainSelfHops += 1;
      mode = "http";
    } else if (decision === "cron") {
      // Paused in D1 -> the next cron tick resumes with a fresh chain (hop 0).
      cronTicks++;
      mode = "cron";
      hop = 0;
      chainSelfHops = 0;
    }
  }

  return {
    total, batches, cronTicks, deferredInvocations, tested,
    maxChainSelfHops, maxChainDepthIncludingRoot
  };
}

test("148-model Vaaya catalog finishes with a chain of at most 8 hops and respects Free-plan budgets", () => {
  const run = simulateModelTestRun(148, 0);
  assert.equal(run.total, 148);
  assert.equal(new Set(run.tested).size, 148);
  assert.equal(run.batches, Math.ceil(148 / MODEL_TEST_BATCH_SIZE));
  assert.ok(run.maxChainSelfHops <= MAX_SELF_CONTINUATION_HOPS);
  assert.ok(run.maxChainSelfHops <= 10);
  assert.ok(run.maxChainDepthIncludingRoot <= 10, `chain depth ${run.maxChainDepthIncludingRoot} must stay well below 16`);
  assert.ok(run.maxChainDepthIncludingRoot < 16);
  // Small gentle batches mean the whole catalog spans several cron resumes
  // (each cron tick continues with a fresh hop chain).
  assert.ok(run.cronTicks >= 1, "catalog continues via cron handoffs");
  assert.ok(run.cronTicks <= 10, `too many cron handoffs: ${run.cronTicks}`);
});

test("300+ model catalog (Telegram closed) never exceeds the hop cap and always hands off to cron", () => {
  const run = simulateModelTestRun(320, 0);
  assert.equal(run.total, 320);
  assert.equal(new Set(run.tested).size, 320);
  assert.equal(run.batches, Math.ceil(320 / MODEL_TEST_BATCH_SIZE));
  assert.ok(run.maxChainSelfHops <= MAX_SELF_CONTINUATION_HOPS);
  assert.ok(run.maxChainDepthIncludingRoot <= 10);
  assert.ok(run.cronTicks >= 3, "cron resumes the paused run after each 8-hop burst");
});

test("image probes only run in cron batches, one per batch, and still cover the whole catalog", () => {
  const run = simulateModelTestRun(40, 6);
  assert.equal(run.total, 46);
  assert.equal(new Set(run.tested).size, 46);
  assert.ok(run.cronTicks >= 6, "each image batch pauses for the next cron minute");
  assert.ok(run.maxChainDepthIncludingRoot <= 10);
});

test("a catalog where the very first batch contains an image defers to cron instead of failing", () => {
  const run = simulateModelTestRun(0, 3);
  assert.equal(run.total, 3);
  assert.equal(new Set(run.tested).size, 3);
  assert.equal(run.deferredInvocations, 1);
  assert.ok(run.cronTicks >= 3);
});

test("per-invocation batches stay within Worker subrequest budgets", () => {
  assert.ok(MODEL_TEST_BATCH_SIZE > 0 && estimateModelTestSubrequests(MODEL_TEST_BATCH_SIZE, 0) <= 50);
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
  // and the free models are the first jobs run (across the first batches,
  // because each batch is small and gentle).
  const queue = buildModelTestQueue(sorted, []);
  assert.equal(queue.length, 148);
  const batches = [];
  let rest = queue;
  while (rest.length) {
    const batch = planModelTestBatch(rest);
    batches.push(batch);
    const ids = new Set(batch.map((job) => job.model.model_id));
    rest = rest.filter((job) => !ids.has(job.model.model_id));
  }
  assert.equal(batches.length, Math.ceil(148 / MODEL_TEST_BATCH_SIZE));
  const runOrder = batches.flat().map((job) => job.model.model_id);
  for (let index = 0; index < freeIds.length; index++) {
    assert.ok(freeIds.includes(runOrder[index]), `expected free model at run position ${index}, got ${runOrder[index]}`);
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
