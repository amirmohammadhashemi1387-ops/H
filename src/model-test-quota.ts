// Quota-aware model testing: a provider quota/rate-limit error during a
// smoke test or image probe means "stop and retry later", not "this model
// is broken". Testing must never burn a whole free daily allocation (e.g.
// Cloudflare Workers AI's 10,000 neurons/day) in one connection re-test.

/** Hard cap on model checks per connection (re-)test session. */
export const MAX_MODEL_TESTS_PER_RUN = 12;

/**
 * True for quota-exhaustion / rate-limit failures: Cloudflare Workers AI
 * HTTP 429 code 4006 ("used up your daily free allocation of 10,000
 * neurons"), generic HTTP 429, and quota wording from other providers.
 */
export function isQuotaExhaustedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\[4006\]|\b4006\b|daily free allocation|used up your .*allocation|quota|RESOURCE_EXHAUSTED|HTTP 429|rate.?limit|too many requests/i
    .test(message);
}

export function quotaExhaustedMessage(fa: boolean, pending: number): string {
  return fa
    ? `⚠️ سهمیه رایگان روزانه ارائه‌دهنده تمام شده است (برای Cloudflare ساعت ۰۰:۰۰ UTC ریست می‌شود). تست مدل‌ها متوقف شد؛ ${pending} مدل در صف ماندند و ناموفق حساب نمی‌شوند. بعد از ریست سهمیه، اتصال را دوباره تست کن.`
    : `⚠️ The provider's daily free quota is exhausted (Cloudflare resets at 00:00 UTC). Model testing stopped; ${pending} model(s) remain pending and are not counted as failed. Re-test the connection after the quota resets.`;
}

export function testCapMessage(fa: boolean, pending: number): string {
  return fa
    ? `برای جلوگیری از تمام‌شدن سهمیه، در هر تست اتصال حداکثر ${MAX_MODEL_TESTS_PER_RUN} مدل بررسی می‌شود؛ ${pending} مدل در صف ماندند. برای ادامه، اتصال را دوباره تست کن.`
    : `To protect your quota, at most ${MAX_MODEL_TESTS_PER_RUN} models are checked per connection test; ${pending} model(s) remain pending. Re-test the connection to continue.`;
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

export function sortImageModelsForProbe<T extends { model_id: string }>(models: T[]): T[] {
  return [...models].sort((a, b) =>
    imageModelPriority(a.model_id) - imageModelPriority(b.model_id) ||
    a.model_id.localeCompare(b.model_id));
}

/** Smaller/cheaper chat models first so a capped run verifies the most. */
export function chatModelPriority(modelId: string): number {
  const id = modelId.toLowerCase();
  const size = id.match(/(\d+(?:\.\d+)?)\s*b\b/);
  let score = size ? Number(size[1]) : 32;
  if (/flash|lite|mini|small|tiny|nano/.test(id)) score -= 16;
  if (/reasoning|thinking|o1|o3|o4|r1\b/.test(id)) score += 24;
  return score;
}

export function sortChatModelsForTest<T extends { model_id: string }>(models: T[]): T[] {
  return [...models].sort((a, b) =>
    chatModelPriority(a.model_id) - chatModelPriority(b.model_id) ||
    a.model_id.localeCompare(b.model_id));
}
