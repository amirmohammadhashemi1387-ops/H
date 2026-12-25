// Quota-aware model testing: a provider quota/rate-limit error during a
// smoke test or image probe means "stop and retry later", not "this model
// is broken". Testing must never burn a whole free daily allocation (e.g.
// Cloudflare Workers AI's 10,000 neurons/day) in one connection re-test.
//
// Every discovered model is eventually checked (free, paid, or otherwise).
// Each Worker invocation only runs a small sequential batch of
// MODEL_TEST_BATCH_SIZE checks to stay far below Cloudflare's per-invocation
// subrequest and CPU budgets; the end of each batch self-schedules the next
// invocation until the queue is empty. Free models are ordered ahead of paid
// ones so working free models are verified first.

import { readCapabilities } from "./model-labels.ts";

/** Maximum model checks executed inside one Worker invocation. */
export const MODEL_TEST_BATCH_SIZE = 3;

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
