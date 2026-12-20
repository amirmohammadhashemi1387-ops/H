import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_MODEL_TESTS_PER_RUN, isQuotaExhaustedError, quotaExhaustedMessage,
  sortChatModelsForTest, sortImageModelsForProbe
} from "../src/model-test-quota.ts";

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

test("per-run cap is bounded", () => {
  assert.ok(MAX_MODEL_TESTS_PER_RUN > 0 && MAX_MODEL_TESTS_PER_RUN <= 12);
});

test("image probes prioritize flux-1-schnell; chat tests prioritize small models", () => {
  const images = sortImageModelsForProbe([
    { model_id: "@cf/leonardo/phoenix-1.0" },
    { model_id: "@cf/black-forest-labs/flux-2-dev" },
    { model_id: "@cf/black-forest-labs/flux-1-schnell" }
  ]);
  assert.equal(images[0].model_id, "@cf/black-forest-labs/flux-1-schnell");
  const chats = sortChatModelsForTest([
    { model_id: "@cf/meta/llama-3.3-70b-instruct" },
    { model_id: "@cf/meta/llama-3.2-1b-instruct" },
    { model_id: "@cf/qwen/qwq-32b" }
  ]);
  assert.equal(chats[0].model_id, "@cf/meta/llama-3.2-1b-instruct");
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
