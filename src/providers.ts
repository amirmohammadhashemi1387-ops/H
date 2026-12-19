export type ModelCapabilityConfidence = "provider" | "inferred" | "unknown";

export interface ModelCapabilities {
  inputModalities: string[];
  outputModalities: string[];
  useCases: string[];
  canChat: boolean;
  confidence: ModelCapabilityConfidence;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface DiscoveredModel {
  id: string;
  displayName: string;
  capabilities: ModelCapabilities;
}

export type ProviderCheckIssue = "invalid_key" | "rate_limited" | "provider_error" | "invalid_response";

export type ProviderCheckResult =
  | { ok: true; models: DiscoveredModel[] }
  | { ok: false; issue: ProviderCheckIssue; httpStatus?: number };

const MAX_MODELS = 150;
const MODALITIES = new Set(["text", "image", "audio", "video", "embeddings", "rerank"]);

function getString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function getNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function getObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function getStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.toLowerCase().trim())
    .filter((item) => MODALITIES.has(item));
  return values.length ? [...new Set(values)] : undefined;
}

function inferCapabilities(provider: string, modelId: string, displayName: string): ModelCapabilities {
  const name = (modelId + " " + displayName).toLowerCase();
  const isEmbedding = /embed|embedding|text-embedding|voyage.*embed/.test(name);
  const isRerank = /rerank|re-rank/.test(name);
  const isModeration = /moderation|guard|safety-classifier/.test(name);
  const isTranscription = /whisper|transcri|speech-to-text|asr/.test(name);
  const isSpeechOutput = /text-to-speech|\btts\b|speech-generation|playai-tts|orpheus-tts/.test(name);
  const isImageOutput = /dall-e|imagen|gpt-image|image-generation|image-gen|stable-diffusion|flux\b/.test(name);
  const isVideoOutput = /veo|sora|video-generation|video-gen|kling/.test(name);
  const isAudioInput = isTranscription || /audio-input|audio-understanding|gpt-4o-audio|gpt-audio/.test(name);
  const isAudioModel = /gpt-4o-audio|gpt-audio|audio-preview|audio-generation|realtime/.test(name);
  const isVision = /vision|\bvl\b|pixtral|llava|gemini|gpt-4o|gpt-4\.1|gpt-5|gpt-6|claude-3|claude-4|llama-4/.test(name);

  let inputModalities = ["text"];
  let outputModalities = ["text"];
  if (isEmbedding) {
    outputModalities = ["embeddings"];
  } else if (isRerank) {
    inputModalities = ["text"];
    outputModalities = ["rerank"];
  } else if (isModeration) {
    outputModalities = ["text"];
  } else if (isTranscription) {
    inputModalities = ["audio"];
    outputModalities = ["text"];
  } else if (isAudioModel) {
    inputModalities = isAudioInput ? ["text", "audio"] : ["text"];
    outputModalities = ["text", "audio"];
  } else if (isSpeechOutput) {
    inputModalities = ["text"];
    outputModalities = ["audio"];
  } else if (isImageOutput) {
    inputModalities = ["text"];
    outputModalities = ["image"];
  } else if (isVideoOutput) {
    inputModalities = ["text"];
    outputModalities = ["video"];
  } else {
    if (isVision || (provider === "anthropic" && /claude-(3|4)/.test(name))) {
      inputModalities = ["text", "image"];
    }
    // Gemini and a number of hosted multimodal models accept video, but the
    // model name alone is not enough to assert that capability.
  }

  const useCases: string[] = [];
  if (inputModalities.includes("text") && outputModalities.includes("text")) {
    useCases.push("chat", "writing", "summarization", "analysis", "coding");
  }
  if (inputModalities.includes("image")) useCases.push("image-understanding");
  if (inputModalities.includes("audio")) useCases.push("audio-understanding", "transcription");
  if (inputModalities.includes("video")) useCases.push("video-understanding");
  if (outputModalities.includes("image")) useCases.push("image-generation");
  if (outputModalities.includes("audio")) useCases.push("speech-generation");
  if (outputModalities.includes("video")) useCases.push("video-generation");
  if (outputModalities.includes("rerank")) useCases.push("reranking");
  if (isModeration) useCases.push("content-moderation");

  const knownFamily = /gpt|o[134]|claude|gemini|deepseek|llama|qwen|mistral|mixtral|gemma|command|phi|whisper|dall-e|imagen|flux|veo|sora|kling|embed|rerank|playai|orpheus|audio|speech|transcri|asr|video|image/.test(name);
  const unknownSpecialTask = !knownFamily && !isEmbedding && !isRerank && !isModeration;
  return {
    inputModalities: unknownSpecialTask ? [] : inputModalities,
    outputModalities: unknownSpecialTask ? [] : outputModalities,
    useCases: unknownSpecialTask ? [] : useCases,
    canChat: !unknownSpecialTask && !isEmbedding && !isRerank && !isModeration &&
      inputModalities.includes("text") && outputModalities.includes("text"),
    confidence: unknownSpecialTask ? "unknown" : "inferred"
  };
}

function normalizeCapabilities(item: Record<string, unknown>, provider: string, id: string, displayName: string): ModelCapabilities {
  const architecture = getObject(item.architecture);
  const input = getStringArray(item.input_modalities) ??
    getStringArray(item.inputModalities) ??
    getStringArray(architecture?.input_modalities);
  const output = getStringArray(item.output_modalities) ??
    getStringArray(item.outputModalities) ??
    getStringArray(architecture?.output_modalities);

  const inferred = inferCapabilities(provider, id, displayName);
  const methods = Array.isArray(item.supportedGenerationMethods)
    ? item.supportedGenerationMethods.filter((value): value is string => typeof value === "string")
    : [];
  const isEmbeddingOnly = provider === "gemini" && methods.includes("embedContent") && !methods.includes("generateContent");
  const inputModalities = input ?? (isEmbeddingOnly ? ["text"] : inferred.inputModalities);
  const outputModalities = output ?? (isEmbeddingOnly ? ["embeddings"] : inferred.outputModalities);
  const hasProviderModalities = !!input || !!output;

  const canChat = inputModalities.includes("text") &&
    outputModalities.includes("text") &&
    !outputModalities.includes("embeddings") &&
    !outputModalities.includes("rerank");

  const useCases: string[] = [];
  if (canChat) useCases.push("chat", "writing", "summarization", "analysis", "coding");
  if (isEmbeddingOnly || outputModalities.includes("embeddings")) useCases.push("semantic-search");
  if (inputModalities.includes("image")) useCases.push("image-understanding");
  if (inputModalities.includes("audio")) useCases.push("audio-understanding", "transcription");
  if (inputModalities.includes("video")) useCases.push("video-understanding");
  if (outputModalities.includes("image")) useCases.push("image-generation");
  if (outputModalities.includes("audio")) useCases.push("speech-generation");
  if (outputModalities.includes("video")) useCases.push("video-generation");
  if (outputModalities.includes("embeddings")) useCases.push("semantic-search");
  if (outputModalities.includes("rerank")) useCases.push("reranking");

  return {
    inputModalities,
    outputModalities,
    useCases: hasProviderModalities ? useCases : inferred.useCases,
    canChat: hasProviderModalities ? (isEmbeddingOnly ? false : canChat) : inferred.canChat,
    confidence: input && output ? "provider" : inferred.confidence,
    contextWindow: getNumber(item.context_window) ?? getNumber(item.context_length) ??
      getNumber(item.contextLength) ?? getNumber(item.inputTokenLimit),
    maxOutputTokens: getNumber(item.max_output_tokens) ?? getNumber(item.max_completion_tokens) ??
      getNumber(item.outputTokenLimit) ?? getNumber(item.max_tokens)
  };
}

function normalizeModels(payload: unknown, provider: string): DiscoveredModel[] {
  const root = getObject(payload);
  if (!root) return [];
  const rawItems = provider === "gemini" ? root.models : root.data;
  if (!Array.isArray(rawItems)) return [];

  const unique = new Map<string, DiscoveredModel>();
  for (const raw of rawItems) {
    const item = getObject(raw);
    if (!item) continue;

    const rawId = getString(item.id) ?? getString(item.name);
    if (!rawId) continue;
    const id = provider === "gemini" ? rawId.replace(/^models\//, "") : rawId;
    const displayName = getString(item.display_name) ??
      getString(item.displayName) ??
      getString(item.name) ??
      id;
    if (!unique.has(id)) {
      unique.set(id, {
        id,
        displayName,
        capabilities: normalizeCapabilities(item, provider, id, displayName)
      });
    }
    if (unique.size >= MAX_MODELS) break;
  }
  return [...unique.values()];
}

function endpointFor(provider: string): { url: string; headers: Record<string, string> } | null {
  switch (provider) {
    case "openai":
      return { url: "https://api.openai.com/v1/models", headers: {} };
    case "deepseek":
      return { url: "https://api.deepseek.com/models", headers: {} };
    case "openrouter":
      // Include non-text outputs as well: images, audio, video, embeddings, etc.
      return { url: "https://openrouter.ai/api/v1/models?output_modalities=all", headers: {} };
    case "groq":
      return { url: "https://api.groq.com/openai/v1/models", headers: {} };
    case "anthropic":
      return {
        url: "https://api.anthropic.com/v1/models",
        headers: { "anthropic-version": "2023-06-01" }
      };
    case "gemini":
      return {
        url: "https://generativelanguage.googleapis.com/v1beta/models",
        headers: { "x-goog-api-key": "" }
      };
    default:
      return null;
  }
}

/**
 * Checks credentials and discovers model capabilities using fixed, official provider hosts.
 * Custom URLs are intentionally excluded until a hardened outbound-URL policy exists.
 */
export async function checkProviderAndDiscoverModels(
  provider: string,
  apiKey: string
): Promise<ProviderCheckResult> {
  const endpoint = endpointFor(provider);
  if (!endpoint) return { ok: false, issue: "provider_error" };

  const headers: Record<string, string> = {
    accept: "application/json",
    ...endpoint.headers
  };

  if (provider === "gemini") {
    headers["x-goog-api-key"] = apiKey;
  } else if (provider === "anthropic") {
    headers["x-api-key"] = apiKey;
  } else {
    headers.authorization = "Bearer " + apiKey;
  }

  const requestOptions: RequestInit = {
    method: "GET",
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(10000)
  };

  // OpenRouter's model catalogue is public, so authenticate against its key
  // endpoint first; the public catalogue alone cannot prove that the key works.
  if (provider === "openrouter") {
    let keyResponse: Response;
    try {
      keyResponse = await fetch("https://openrouter.ai/api/v1/key", requestOptions);
    } catch {
      return { ok: false, issue: "provider_error" };
    }
    if (keyResponse.status === 401 || keyResponse.status === 403) {
      return { ok: false, issue: "invalid_key", httpStatus: keyResponse.status };
    }
    if (keyResponse.status === 429) {
      return { ok: false, issue: "rate_limited", httpStatus: keyResponse.status };
    }
    if (!keyResponse.ok) {
      return { ok: false, issue: "provider_error", httpStatus: keyResponse.status };
    }
  }

  let response: Response;
  try {
    response = await fetch(endpoint.url, requestOptions);
  } catch {
    return { ok: false, issue: "provider_error" };
  }

  if (response.status === 401 || response.status === 403) {
    return { ok: false, issue: "invalid_key", httpStatus: response.status };
  }
  if (response.status === 429) {
    return { ok: false, issue: "rate_limited", httpStatus: response.status };
  }
  if (!response.ok) {
    return { ok: false, issue: "provider_error", httpStatus: response.status };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, issue: "invalid_response", httpStatus: response.status };
  }

  const models = normalizeModels(payload, provider);
  const root = getObject(payload);
  const hasExpectedList = provider === "gemini"
    ? Array.isArray(root?.models)
    : Array.isArray(root?.data);

  if (!hasExpectedList) {
    return { ok: false, issue: "invalid_response", httpStatus: response.status };
  }

  return { ok: true, models };
}
