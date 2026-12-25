// Quota-aware model testing: a provider quota/rate-limit error during a
// smoke test or image probe means "stop and retry later", not "this model
// is broken". Testing must never burn a whole free daily allocation (e.g.
// Cloudflare Workers AI's 10,000 neurons/day) in one connection re-test.
//
// Every discovered model is eventually checked (free, paid, or otherwise).
// Each Worker invocation runs at most MODEL_TEST_BATCH_SIZE checks with a
// gentle, bounded concurrency (MODEL_TEST_CONCURRENCY simultaneous provider
// requests, well inside the Workers Free plan's 6-connection limit and gentle
// enough not to trigger a provider's HTTP 429 rate limit) so a single
// invocation stays inside the Free-plan subrequest (50) and waitUntil (30 s)
// budgets; the end of each batch continues the queue:
//   - up to MAX_SELF_CONTINUATION_HOPS chained `env.SELF.fetch` hops per
//     chain (Cloudflare errors 1019 when a worker calls itself 16 times, so
//     the chain stops at 8 hops / depth 9), then
//   - a D1-persisted `paused` run row that the every-minute Cron Trigger
//     resumes with a fresh chain (hop 0). Image probes (slow, 45 s timeout)
//     always run in the cron invocation, which has a 15-minute wall budget,
//     never inside a 30-second waitUntil continuation.
// Free models are ordered ahead of paid ones so working free models are
// verified first.
//
// Quota vs rate limit: Cloudflare Workers AI's daily neuron allocation (HTTP
// 429 code 4006) is a hard daily stop. Any other provider's HTTP 429 / rate
// limit is temporary: the run pauses and the every-minute cron tick retries it
// a bounded number of times (MAX_MODEL_TEST_RATE_LIMIT_RETRIES) before giving
// up with a provider-specific message that never mentions Cloudflare.

import { readCapabilities } from "./model-labels.ts";

/** Maximum model checks executed inside one Worker invocation. */
export const MODEL_TEST_BATCH_SIZE = 4;

/** Maximum simultaneous provider requests from one invocation (Free plan: 6). */
export const MODEL_TEST_CONCURRENCY = 2;

/** Wall-clock budget of one chat smoke test (must match the timeout race in index.ts). */
export const MODEL_TEST_CHAT_TIMEOUT_MS = 11000;

/**
 * With MODEL_TEST_CONCURRENCY parallel requests, a batch takes at most
 * ceil(MODEL_TEST_BATCH_SIZE / MODEL_TEST_CONCURRENCY) waves of
 * MODEL_TEST_CHAT_TIMEOUT_MS, which must stay inside the 30 s waitUntil
 * budget of an HTTP continuation / self-fetch hop.
 */
export function estimateModelTestBatchMs(chatTests: number, imageTests = 0): number {
  // Image probes only run in the cron invocation (15-minute wall budget).
  if (imageTests > 0) return 0;
  const waves = Math.ceil(chatTests / Math.max(1, MODEL_TEST_CONCURRENCY));
  return waves * MODEL_TEST_CHAT_TIMEOUT_MS;
}

/**
 * How many times the cron tick retries a paused run after a provider HTTP 429
 * rate limit before stopping and leaving the remaining models pending.
 */
export const MAX_MODEL_TEST_RATE_LIMIT_RETRIES = 3;

/** At most one slow (45 s) image probe per batch. */
export const MAX_MODEL_TEST_IMAGE_PROBES_PER_BATCH = 1;

/**
 * Maximum chained `env.SELF.fetch` hops per continuation chain. Cloudflare
 * Workers reject the 16th invocation of a self-call chain with error 1019
 * (the webhook or cron invocation that starts the chain also counts), so a
 * chain stays at depth <= 1 + 8 = 9 and then hands off to the cron trigger.
 */
export const MAX_SELF_CONTINUATION_HOPS = 8;

/** A run row untouched this long is treated as abandoned and resumed by cron. */
export const MODEL_TEST_STALE_RUN_MS = 2 * 60 * 1000;

/** How many paused/abandoned runs one cron tick resumes (keeps cron < 50 subrequests). */
export const MAX_CRON_RESUMED_RUNS_PER_TICK = 2;

/** Which platform owns a quota/rate-limit stop, for the user-facing message. */
export type ModelTestQuotaScope = "cloudflare" | "provider";

/**
 * True only for Cloudflare Workers AI's daily free neuron allocation: HTTP 429
 * with error code 4006 / "daily free allocation" wording, or any 429 from a
 * connection that is actually Cloudflare Workers AI. Other providers'
 * generic HTTP 429 must not be labelled as a Cloudflare limit.
 */
export function isCloudflareDailyQuotaError(error: unknown, provider = ""): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/\[4006\]|\b4006\b|daily free allocation|used up your .*allocation|10,000 neurons/i.test(message)) return true;
  return provider.trim().toLowerCase() === "cloudflare" && /HTTP 429|rate.?limit|too many requests/i.test(message);
}

/**
 * True for any other provider's temporary rate limit / own quota wording:
 * generic HTTP 429, rate limit, too many requests, RESOURCE_EXHAUSTED, quota.
 */
export function isProviderRateLimitError(error: unknown, provider = ""): boolean {
  if (isCloudflareDailyQuotaError(error, provider)) return false;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /quota|RESOURCE_EXHAUSTED|HTTP 429|rate.?limit|too many requests/i.test(message);
}

/** Any quota-exhaustion / rate-limit failure (Cloudflare daily or provider-side). */
export function isQuotaExhaustedError(error: unknown, provider = ""): boolean {
  return isCloudflareDailyQuotaError(error, provider) || isProviderRateLimitError(error, provider);
}

/**
 * User-facing stop message. Only the "cloudflare" scope mentions Cloudflare
 * Workers AI's 00:00 UTC reset; the "provider" scope states clearly that the
 * limit belongs to the provider itself.
 */
export function quotaExhaustedMessage(fa: boolean, pending: number, scope: ModelTestQuotaScope = "provider"): string {
  if (scope === "cloudflare") {
    return fa
      ? `⚠️ سهمیه رایگان روزانه Cloudflare Workers AI تمام شده است (ساعت ۰۰:۰۰ UTC ریست می‌شود). تست مدل‌ها متوقف شد؛ ${pending} مدل در صف ماندند و ناموفق حساب نمی‌شوند. بعد از ریست سهمیه، اتصال را دوباره تست کن.`
      : `⚠️ Cloudflare Workers AI's daily free allocation is exhausted (it resets at 00:00 UTC). Model testing stopped; ${pending} model(s) remain pending and are not counted as failed. Re-test the connection after the quota resets.`;
  }
  return fa
    ? `⚠️ خود ارائه‌دهنده موقتاً محدودیت نرخ درخواست اعمال کرده است (خطای HTTP 429 یا سهمیهٔ خودش). تست مدل‌ها متوقف شد؛ ${pending} مدل در صف ماندند و ناموفق حساب نمی‌شوند. این محدودیت از طرف خود ارائه‌دهنده است، نه سهمیهٔ روزانهٔ Workers AI. بعداً اتصال را دوباره تست کن.`
    : `⚠️ The provider itself rate-limited requests (HTTP 429 or its own quota). Model testing stopped; ${pending} model(s) remain pending and are not counted as failed. This is the provider's own temporary limit, not the Workers AI daily allocation. Re-test the connection later.`;
}

/** Progress message while a rate-limited run waits for the next cron retry. */
export function rateLimitPausedMessage(fa: boolean, pending: number, attempt: number, maxAttempts: number): string {
  return fa
    ? `⏳ خود ارائه‌دهنده موقتاً محدودیت نرخ درخواست اعمال کرد (خطای HTTP 429). تست مدل‌ها حدوداً یک دقیقهٔ دیگر به‌صورت خودکار دوباره امتحان می‌شود (تلاش ${attempt} از ${maxAttempts})؛ ${pending} مدل در صف ماندند و ناموفق حساب نمی‌شوند.`
    : `⏳ The provider temporarily rate-limited requests (HTTP 429). Model testing will retry automatically in about a minute (attempt ${attempt} of ${maxAttempts}); ${pending} model(s) remain pending and are not counted as failed.`;
}

/**
 * True when the provider answers with a billing/payment refusal: HTTP 402
 * Payment Required, insufficient credit/balance, or an account-level lock
 * such as Vaaya's `free_tier_not_activated` (HTTP 403). Every further model
 * would fail the same way, so the run stops early and keeps the remaining
 * models pending instead of burning requests (and crashing).
 */
export function isPaymentRequiredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/\bHTTP\s*402\b/i.test(message)) return true;
  return /insufficient[ _-]?(?:credits?|balance|funds)|payment[ _-]?required|credit balance|not enough (?:credits?|balance|funds)|out of credits|billing (?:hard )?limit|requires? (?:a )?(?:paid|pro)\b|(?:paid|pro) (?:plan|tier|subscription) (?:is )?required|upgrade (?:your )?plan|free[ _-]tier[ _-]not[ _-]activated|free tier (?:is )?not activated/i
    .test(message);
}

export function paymentRequiredMessage(fa: boolean, pending: number): string {
  return fa
    ? `⚠️ حساب ارائه‌دهنده اعتبار کافی ندارد یا به پلن/دسترسی لازم (مثلاً فعال‌سازی طرح رایگان) وصل نیست. تست مدل‌ها متوقف شد؛ ${pending} مدل در صف ماندند و ناموفق حساب نمی‌شوند. بعد از شارژ حساب یا فعال‌شدن دسترسی، اتصال را دوباره تست کن.`
    : `⚠️ The provider account has no remaining credit or lacks the required plan/access (for example free-tier activation). Model testing stopped; ${pending} model(s) remain pending and are not counted as failed. Re-test the connection after topping up or activating access.`;
}

/** A catalogue price that is zero ("0", "$0.00 / 1M tokens", "0.000000", "free"). */
export function isZeroPrice(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^free$/i.test(trimmed)) return true;
  const match = trimmed.match(/[0-9]+(?:\.[0-9]+)?/);
  return match ? Number(match[0]) === 0 : false;
}

export interface ModelPricingLike {
  promptPrice?: string;
  completionPrice?: string;
}

/** Both prompt and completion prices are explicitly zero. */
export function isZeroPricedModel(pricing: ModelPricingLike): boolean {
  return isZeroPrice(pricing.promptPrice) && isZeroPrice(pricing.completionPrice);
}

/** Explicit free marker in the model id, e.g. "provider/model:free" or "provider/free". */
export function hasFreeModelIdSuffix(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  return id.endsWith(":free") || id.endsWith("/free");
}

/** Free = explicit ":free" / "/free" id suffix or zero prompt+completion prices. */
export function isFreeModel(modelId: string, pricing: ModelPricingLike): boolean {
  return hasFreeModelIdSuffix(modelId) || isZeroPricedModel(pricing);
}

/** Same free check for a stored model row with its serialized capabilities. */
export function isFreeStoredModel(model: { model_id: string; capabilities_json?: string | null }): boolean {
  return isFreeModel(model.model_id, readCapabilities(model.capabilities_json ?? null));
}

/** Cheapest/most-likely-working image models first (FLUX schnell etc.). */
export function imageModelPriority(modelId: string): number {
  const id = modelId.toLowerCase();
  if (/flux-1-schnell|flux\.1-schnell|flux-schnell/.test(id)) return 0;
  if (/flux-2-klein|z-image-turbo|sd-?xl-lightning|stable-diffusion-xl-lightning/.test(id)) return 1;
  if (/dreamshaper|flux-2-dev|leonardo/.test(id)) return 2;
  if (/flux|stable-diffusion|sdxl/.test(id)) return 3;
  return 4;
}

export interface TestOrderModel {
  model_id: string;
  capabilities_json?: string | null;
}

function freeRank(model: TestOrderModel): number {
  return isFreeStoredModel(model) ? 0 : 1;
}

export function sortImageModelsForProbe<T extends TestOrderModel>(models: T[]): T[] {
  return [...models].sort((a, b) =>
    freeRank(a) - freeRank(b) ||
    imageModelPriority(a.model_id) - imageModelPriority(b.model_id) ||
    a.model_id.localeCompare(b.model_id));
}

/** Smaller/cheaper chat models first so the earliest batches cover the most models. */
export function chatModelPriority(modelId: string): number {
  const id = modelId.toLowerCase();
  const size = id.match(/(\d+(?:\.\d+)?)\s*b\b/);
  let score = size ? Number(size[1]) : 32;
  if (/flash|lite|mini|small|tiny|nano/.test(id)) score -= 16;
  if (/reasoning|thinking|o1|o3|o4|r1\b/.test(id)) score += 24;
  return score;
}

export function sortChatModelsForTest<T extends TestOrderModel>(models: T[]): T[] {
  return [...models].sort((a, b) =>
    freeRank(a) - freeRank(b) ||
    chatModelPriority(a.model_id) - chatModelPriority(b.model_id) ||
    a.model_id.localeCompare(b.model_id));
}

export interface ModelTestJob<T> {
  model: T;
  kind: "chat" | "image";
}

/**
 * Picks the next batch from an ordered queue: up to `limit` jobs with at most
 * MAX_MODEL_TEST_IMAGE_PROBES_PER_BATCH slow image probes, so one invocation
 * never runs several 45-second probes at once.
 */
export function planModelTestBatch<T>(
  queue: Array<ModelTestJob<T>>,
  limit = MODEL_TEST_BATCH_SIZE
): Array<ModelTestJob<T>> {
  const batch: Array<ModelTestJob<T>> = [];
  let images = 0;
  for (const job of queue) {
    if (batch.length >= limit) break;
    if (job.kind === "image") {
      if (images >= MAX_MODEL_TEST_IMAGE_PROBES_PER_BATCH) continue;
      images++;
    }
    batch.push(job);
  }
  return batch;
}

/** Workers Free plan: subrequests allowed per Worker invocation. */
export const MODEL_TEST_FREE_SUBREQUEST_LIMIT = 50;

/**
 * Conservative subrequest estimate for one invocation running this batch on
 * the Workers Free plan (50 subrequests per invocation). Counts every D1
 * statement as a subrequest, which is stricter than the platform's split
 * between 50 external and 1,000 Cloudflare-service subrequests.
 *   baseline: key SELECT, models SELECT, run-row write, 2 Telegram edits,
 *             1 continuation (self-fetch or cron/pause path)
 *   chat test: 1 provider fetch + 2 D1 statements (UPDATE + INSERT)
 *   image probe: 1 provider fetch + 2 D1 statements (INSERT + UPDATE)
 */
export function estimateModelTestSubrequests(chatTests: number, imageTests: number): number {
  const baseline = 6;
  return baseline + (chatTests + imageTests) * 3;
}

/**
 * How the invocation that just finished a batch should continue the queue:
 *   "self" - one more `env.SELF.fetch` hop (safe depth, chat-only next batch)
 *   "cron" - persist as paused in D1; the next cron minute resumes with hop 0
 *   "done" - nothing left to test (finalize or stopped by quota/payment)
 * A next batch containing an image probe always goes to cron because a 45 s
 * probe cannot finish inside the 30 s waitUntil window of an HTTP chain.
 */
export function nextContinuationMode(input: {
  remaining: number;
  hop: number;
  nextBatchHasImage: boolean;
}): "self" | "cron" | "done" {
  if (input.remaining <= 0) return "done";
  if (input.hop >= MAX_SELF_CONTINUATION_HOPS) return "cron";
  if (input.nextBatchHasImage) return "cron";
  return "self";
}

/**
 * Builds the ordered test queue: every free model (chat and image) comes
 * before any paid model. Within each group the 2-chat/1-image interleave is
 * kept so image models are probed early instead of waiting behind the whole
 * chat queue.
 */
export function buildModelTestQueue<T extends TestOrderModel>(
  chatModels: T[],
  imageModels: T[]
): Array<ModelTestJob<T>> {
  const interleave = (chats: T[], images: T[]): Array<ModelTestJob<T>> => {
    const jobs: Array<ModelTestJob<T>> = [];
    let ci = 0;
    let ii = 0;
    while (ci < chats.length || ii < images.length) {
      if (ci < chats.length) jobs.push({ model: chats[ci++]!, kind: "chat" });
      if (ci < chats.length) jobs.push({ model: chats[ci++]!, kind: "chat" });
      if (ii < images.length) jobs.push({ model: images[ii++]!, kind: "image" });
    }
    return jobs;
  };
  const freeChats = chatModels.filter((model) => isFreeStoredModel(model));
  const paidChats = chatModels.filter((model) => !isFreeStoredModel(model));
  const freeImages = imageModels.filter((model) => isFreeStoredModel(model));
  const paidImages = imageModels.filter((model) => !isFreeStoredModel(model));
  return [...interleave(freeChats, freeImages), ...interleave(paidChats, paidImages)];
}
