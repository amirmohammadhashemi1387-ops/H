import { readCapabilities } from "./model-labels.ts";
import { modelSupportsAttachment, providerSupportsAttachment, type AttachmentKind } from "./attachments.ts";

export interface ChatModelRecord {
  id: number;
  model_id: string;
  display_name: string | null;
  provider_key_id: string;
  provider_name: string;
  base_url: string;
  key_status: string;
  capabilities_json: string | null;
  litellm_model_alias?: string | null;
  chat_api?: string | null;
  chat_api_direct?: number | null;
  chat_api_litellm?: number | null;
  litellm_key_ciphertext?: string | null;
  litellm_key_iv?: string | null;
}

export interface RankedChatModel extends ChatModelRecord {
  api_key_ciphertext: string;
  api_key_iv: string;
  litellm_key_ciphertext: string | null;
  litellm_key_iv: string | null;
  litellm_model_alias: string | null;
  avg_latency_ms: number | null;
  usage_reliability: number | null;
  test_latency_ms: number | null;
  test_reliability: number | null;
  route_score: number;
}

export function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Converts known provider catalogue prices to USD per million tokens.
 * OpenRouter publishes raw USD-per-token decimals; other formats must
 * explicitly state their 1K/1M unit before they are trusted.
 */
export function parseUsdPerMillion(price: string | undefined, provider: string): number | undefined {
  if (!price) return undefined;
  const match = price.match(/(?:USD\s*|\$\s*)?([0-9]+(?:\.[0-9]+)?)/i);
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return undefined;
  if (/1\s*m(?:illion)?/i.test(price)) return amount;
  if (/1\s*k|thousand/i.test(price)) return amount * 1000;
  if (provider === "openrouter" && /^\s*\$?\s*[0-9]*\.?[0-9]+\s*$/.test(price)) {
    return amount * 1_000_000;
  }
  return undefined;
}

export function getModelRates(capabilitiesJson: string | null, provider: string) {
  const caps = readCapabilities(capabilitiesJson);
  const input = parseUsdPerMillion(caps.promptPrice, provider);
  const output = parseUsdPerMillion(caps.completionPrice, provider);
  return input !== undefined && output !== undefined ? { input, output } : null;
}

export function estimateModelCost(
  capabilitiesJson: string | null,
  provider: string,
  inputTokens: number | undefined,
  outputTokens: number | undefined
): { cost: number; source: string } | null {
  if (inputTokens === undefined || outputTokens === undefined) return null;
  const rates = getModelRates(capabilitiesJson, provider);
  if (!rates) return null;
  const cost = (inputTokens * rates.input + outputTokens * rates.output) / 1_000_000;
  if (!Number.isFinite(cost) || cost < 0) return null;
  return { cost: Math.round(cost * 1_000_000_000) / 1_000_000_000, source: "provider_catalog" };
}

export function scoreChatModel(row: Omit<RankedChatModel, "route_score">): number {
  const caps = readCapabilities(row.capabilities_json);
  const reliability = clamp01(
    row.usage_reliability ?? row.test_reliability ?? 0.82
  );
  const contextScore = clamp01((caps.contextWindow ?? 8192) / 131072);
  const metadataScore =
    (caps.confidence === "provider" ? 1 : caps.confidence === "inferred" ? 0.72 : 0.45) * 0.5 +
    contextScore * 0.25 +
    (caps.features.includes("reasoning") ? 1 : 0.45) * 0.25;
  // This is a capability/reliability estimate, not a benchmark of model intelligence.
  const qualityScore = reliability * 0.65 + metadataScore * 0.35;
  const latency = row.avg_latency_ms ?? row.test_latency_ms;
  const speedScore = latency && latency > 0
    ? clamp01(10000 / Math.max(1000, latency))
    : 0.55;
  const rates = getModelRates(row.capabilities_json, row.provider_name);
  const averageRate = rates ? (rates.input + rates.output) / 2 : undefined;
  const costScore = averageRate !== undefined
    ? clamp01(1 - Math.log10(1 + averageRate) / 3)
    : 0.5;
  return qualityScore * 0.45 + speedScore * 0.30 + costScore * 0.25;
}


export interface RequiredAttachment {
  kind: AttachmentKind;
  mimeType: string;
}

/**
 * A fallback model must accept every attachment kind actually present
 * (image/video/audio/file), not merely "some image", and its provider
 * format must be able to carry each kind.
 */
export function modelSupportsRequiredAttachments(
  capabilitiesJson: string | null,
  providerName: string,
  required: readonly RequiredAttachment[]
): boolean {
  const caps = readCapabilities(capabilitiesJson);
  if (!caps.canChat) return false;
  const imageCount = required.filter((item) => item.kind === "image").length;
  if (imageCount > (caps.maxImagesPerRequest ?? 3)) return false;
  return required.every((item) =>
    modelSupportsAttachment(item.kind, caps.inputModalities) &&
    providerSupportsAttachment(providerName, item.kind, item.mimeType)
  );
}

/** Ready fallbacks first (rank preserved inside each group); provisioning is a last resort. */
export function orderReadyFallbacks<T>(candidates: readonly T[], isReady: (candidate: T) => boolean): T[] {
  const ready: T[] = [];
  const unready: T[] = [];
  for (const candidate of candidates) {
    (isReady(candidate) ? ready : unready).push(candidate);
  }
  return [...ready, ...unready];
}
