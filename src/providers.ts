import { validateBaseUrl } from "./security";
import { isImageGenerationModelName } from "./image-models";

export { isImageGenerationModelName } from "./image-models";

export type ModelCapabilityConfidence = "provider" | "inferred" | "unknown";

export interface ModelCapabilities {
  inputModalities: string[];
  outputModalities: string[];
  useCases: string[];
  /** Primary and secondary task categories, shared across every provider. */
  categories: string[];
  features: string[];
  supportedParameters: string[];
  canChat: boolean;
  confidence: ModelCapabilityConfidence;
  description?: string;
  owner?: string;
  createdAt?: number;
  promptPrice?: string;
  completionPrice?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  maxImagesPerRequest?: number;
  maxImageBytes?: number;
  technicalDetails?: string[];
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
const MODALITIES = new Set(["text", "image", "audio", "video", "file", "speech", "transcription", "decisions", "embeddings", "rerank"]);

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

function getTextArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean))];
}

function featuresFromParameters(parameters: string[]): string[] {
  const features = new Set<string>();
  for (const parameter of parameters) {
    if (parameter === "tools" || parameter === "tool_choice") features.add("tool-use");
    if (parameter === "structured_outputs") features.add("structured-outputs");
    if (parameter === "response_format") features.add("json-mode");
    if (parameter === "reasoning" || parameter === "include_reasoning" ||
        parameter === "reasoning_effort" || parameter === "reasoning_format") {
      features.add("reasoning");
    }
    if (parameter === "stream") features.add("streaming");
    if (parameter === "stop" || parameter === "temperature" || parameter === "top_p") {
      features.add("generation-controls");
    }
  }
  return [...features];
}

function inferCapabilities(provider: string, modelId: string, displayName: string): ModelCapabilities {
  const name = (modelId + " " + displayName).toLowerCase();
  const isEmbedding = /embed|embedding|text-embedding|voyage.*embed|\bbge[-/]|\be5[-/]|\bgte[-/]|arctic-embed|jina-embeddings/.test(name);
  const isRerank = /rerank|re-rank/.test(name);
  const isTranslation = /translat|indictrans|nllb|m2m100|seamless-m4t/.test(name);
  const isClassification = /classif|classifier|sentiment|toxicity|distilbert-sst|zero-shot/.test(name);
  const isModeration = /moderation|guard|safety-classifier|content-safety/.test(name);
  const isTranscription = /whisper|transcri|speech-to-text|asr/.test(name);
  const isSpeechOutput = /text-to-speech|\btts\b|speech-generation|playai-tts|orpheus-tts/.test(name);
  const isImageOutput = isImageGenerationModelName(modelId, displayName);
  const isVideoOutput = /veo|sora|video-generation|video-gen|kling/.test(name);
  const isAudioInput = isTranscription || /audio-input|audio-understanding|gpt-4o-audio|gpt-audio/.test(name);
  const isAudioModel = /gpt-4o-audio|gpt-audio|audio-preview|audio-generation|realtime/.test(name);
  const isVision = /vision|\bvl\b|pixtral|llava|gemini|gpt-4o|gpt-4\.1|gpt-5|gpt-6|claude-3|claude-4|llama-4|qwen3\.8-27b/.test(name);
  const isReasoning = /reason|thinking|\bo[134]\b|qwen3\.8-27b|gpt-oss/.test(name);

  const isCoding = /coder|code|codestral|starcoder|deepseek-coder|codegemma/.test(name);
  const isOcr = /ocr|document-ocr|text-recognition/.test(name);
  const isImageEditing = /image-edit|inpaint|outpaint|image-to-image/.test(name);

  let inputModalities = ["text"];
  let outputModalities = ["text"];
  if (isEmbedding) {
    outputModalities = ["embeddings"];
  } else if (isRerank) {
    outputModalities = ["rerank"];
  } else if (isTranslation || isClassification || isModeration) {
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
    // Multimodal image models (Gemini/Nano Banana, Qwen-Image, editors) also
    // accept image input for editing; pure generators take text only.
    inputModalities = /gemini|nano-banana|qwen-image|image-edit|inpaint|outpaint/.test(name)
      ? ["text", "image"]
      : ["text"];
    outputModalities = ["image"];
  } else if (isVideoOutput) {
    inputModalities = ["text"];
    outputModalities = ["video"];
  } else if (isVision || (provider === "anthropic" && /claude-(3|4)/.test(name))) {
    inputModalities = ["text", "image"];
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
  if (outputModalities.includes("embeddings")) useCases.push("semantic-search");
  if (outputModalities.includes("rerank")) useCases.push("reranking");
  if (isTranslation) useCases.push("translation");
  if (isClassification) useCases.push("classification");
  if (isModeration) useCases.push("content-moderation");
  if (isOcr) useCases.push("ocr");
  if (isImageEditing) useCases.push("image-editing");
  if (isCoding) useCases.push("coding");
  if (isReasoning) useCases.push("reasoning");

  const features: string[] = [];
  if (isVision) features.push("vision");
  if (isReasoning) features.push("reasoning");
  if (/qwen3\.8-27b/.test(name)) {
    features.push("tool-use", "json-object-mode", "json-schema-mode", "multilingual");
    useCases.push(
      "ocr", "document-understanding", "visual-question-answering", "agentic-coding",
      "tool-use", "math-reasoning", "creative-writing", "decision-support", "multilingual-generation"
    );
  }

  const knownFamily = /gpt|grok|o[134]|claude|gemini|deepseek|llama|qwen|mistral|mixtral|gemma|command|phi|whisper|dall-e|imagen|flux|veo|sora|kling|embed|rerank|playai|orpheus|audio|speech|transcri|asr|video|image|nano-banana|seedream|hidream|recraft|ideogram|midjourney|sdxl|stable-diffusion|indictrans|nllb|m2m100|seamless|bge|\be5[-/]|\bgte[-/]|distilbert|classifier|sentiment|toxicity|ocr|starcoder|codestral/.test(name);
  const specializedOnly = isEmbedding || isRerank || isTranslation || isClassification ||
    isModeration || isTranscription || isSpeechOutput || isImageOutput || isVideoOutput;
  const unknownSpecialTask = !knownFamily;
  const categories = [
    ...(isEmbedding ? ["embeddings"] : []),
    ...(isRerank ? ["reranking"] : []),
    ...(isTranslation ? ["translation"] : []),
    ...(isClassification ? ["classification"] : []),
    ...(isModeration ? ["moderation"] : []),
    ...(isTranscription ? ["transcription"] : []),
    ...(isSpeechOutput || isAudioModel ? ["audio-generation"] : []),
    ...(isImageOutput ? [isImageEditing ? "image-editing" : "image-generation"] : []),
    ...(isVideoOutput ? ["video-generation"] : []),
    ...(isVision ? ["image-understanding"] : []),
    ...(isOcr ? ["ocr"] : []),
    ...(isReasoning ? ["reasoning"] : []),
    ...(isCoding ? ["coding"] : []),
    ...(!specializedOnly && inputModalities.includes("text") && outputModalities.includes("text") ? ["chat"] : [])
  ];
  return {
    inputModalities: unknownSpecialTask ? [] : inputModalities,
    outputModalities: unknownSpecialTask ? [] : outputModalities,
    useCases: unknownSpecialTask ? [] : [...new Set(specializedOnly
      ? useCases.filter((value) => !["chat", "writing", "summarization", "analysis", "coding"].includes(value) || isCoding)
      : useCases)],
    categories: unknownSpecialTask ? ["other"] : [...new Set(categories.length ? categories : ["other"])],
    features: unknownSpecialTask ? [] : [...new Set(features)],
    supportedParameters: [],
    canChat: !unknownSpecialTask && !specializedOnly &&
      inputModalities.includes("text") && outputModalities.includes("text"),
    confidence: unknownSpecialTask ? "unknown" : "inferred"
  };
}

function normalizeCapabilities(item: Record<string, unknown>, provider: string, id: string, displayName: string): ModelCapabilities {
  const architecture = getObject(item.architecture);
  const topProvider = getObject(item.top_provider);
  // Some catalogs report modalities as an architecture string like
  // "text+image->text+image" (OpenRouter) or a task/modality label.
  const modalityText = [architecture?.modality, item.modality, item.task]
    .filter((value): value is string => typeof value === "string")
    .join(" ").toLowerCase();
  const arrowParts = modalityText.split("->");
  const metadataInput = arrowParts.length === 2
    ? getStringArray(arrowParts[0]!.split("+").map((part) => part.trim()))
    : undefined;
  const metadataOutput = arrowParts.length === 2
    ? getStringArray(arrowParts[1]!.split("+").map((part) => part.trim()))
    : /image generation|text-to-image|text to image/.test(modalityText)
      ? ["image"]
      : undefined;
  const input = getStringArray(item.input_modalities) ??
    getStringArray(item.inputModalities) ??
    getStringArray(architecture?.input_modalities) ??
    metadataInput;
  const output = getStringArray(item.output_modalities) ??
    getStringArray(item.outputModalities) ??
    getStringArray(architecture?.output_modalities) ??
    metadataOutput;
  const qwenGroq = provider === "groq" && /qwen3\.8-27b/i.test(id + " " + displayName);
  const inferred = inferCapabilities(provider, id, displayName);
  const methods = Array.isArray(item.supportedGenerationMethods)
    ? item.supportedGenerationMethods.filter((value): value is string => typeof value === "string")
    : [];
  const isEmbeddingOnly = provider === "gemini" && methods.includes("embedContent") && !methods.includes("generateContent");

  const inputModalities = input ?? (qwenGroq ? ["text", "image"] : isEmbeddingOnly ? ["text"] : inferred.inputModalities);
  const outputModalities = output ?? (qwenGroq ? ["text"] : isEmbeddingOnly ? ["embeddings"] : inferred.outputModalities);
  const taskOnly = inferred.categories.some((category) =>
    ["embeddings", "reranking", "translation", "classification", "moderation", "transcription",
      "audio-generation", "image-generation", "image-editing", "video-generation", "ocr"].includes(category)
  ) && !inferred.categories.includes("chat");
  const canChat = !taskOnly && inputModalities.includes("text") &&
    outputModalities.includes("text") &&
    !outputModalities.includes("embeddings") &&
    !outputModalities.includes("rerank");

  // Provider catalogs are not fully consistent: OpenRouter-compatible catalogs
  // commonly expose supported_parameters, while some return supportedParameters
  // or nest the same list under capabilities. Normalize these shapes before
  // the UI and request builder consume the capability metadata.
  const capabilityMetadata = getObject(item.capabilities);
  const supportedParameterSource =
    item.supported_parameters ??
    item.supportedParameters ??
    capabilityMetadata?.supported_parameters ??
    capabilityMetadata?.supportedParameters;
  const supportedParameters = getTextArray(supportedParameterSource);
  // LiteLLM exposes the common reasoning capability as reasoning_effort even
  // when a model catalog names the capability simply "reasoning".
  if (supportedParameters.includes("reasoning") && !supportedParameters.includes("reasoning_effort")) {
    supportedParameters.push("reasoning_effort");
  }
  if (qwenGroq) {
    for (const parameter of ["tools", "tool_choice", "response_format", "reasoning_effort", "reasoning_format"]) {
      if (!supportedParameters.includes(parameter)) supportedParameters.push(parameter);
    }
  }
  const featureSet = new Set([
    ...inferred.features,
    ...featuresFromParameters(supportedParameters)
  ]);
  if (qwenGroq) {
    for (const feature of ["vision", "tool-use", "json-object-mode", "json-schema-mode", "reasoning", "multilingual"]) {
      featureSet.add(feature);
    }
  }
  if (inputModalities.includes("image")) featureSet.add("vision");
  const useCaseSet = new Set(inferred.useCases);
  const categorySet = new Set(inferred.categories);
  if (canChat) categorySet.add("chat");
  if (inputModalities.includes("image") && outputModalities.includes("text")) categorySet.add("image-understanding");
  if (inputModalities.includes("audio") && outputModalities.includes("text")) categorySet.add("transcription");
  if (outputModalities.includes("image")) categorySet.add("image-generation");
  if (outputModalities.includes("video")) categorySet.add("video-generation");
  if (outputModalities.includes("audio")) categorySet.add("audio-generation");
  if (outputModalities.includes("embeddings")) categorySet.add("embeddings");
  if (outputModalities.includes("rerank")) categorySet.add("reranking");
  if (inputModalities.includes("audio")) categorySet.add("audio-understanding");
  if (inputModalities.includes("video")) categorySet.add("video-understanding");
  if (outputModalities.includes("decisions")) categorySet.add("decisions");
  if (featureSet.has("reasoning")) categorySet.add("reasoning");
  if (featureSet.has("tool-use")) useCaseSet.add("tool-use");
  if (canChat && !useCaseSet.has("chat")) {
    for (const useCase of ["chat", "writing", "summarization", "analysis", "coding"]) useCaseSet.add(useCase);
  }
  if (inputModalities.includes("image")) {
    for (const useCase of ["image-understanding", "ocr", "visual-question-answering"]) useCaseSet.add(useCase);
  }
  if (featureSet.has("reasoning")) useCaseSet.add("reasoning");
  if (featureSet.has("tool-use")) useCaseSet.add("tool-use");
  if (featureSet.has("json-object-mode") || featureSet.has("json-schema-mode")) useCaseSet.add("structured-generation");

  const pricing = getObject(item.pricing);
  const description = getString(item.description);
  const owner = getString(item.owned_by) ?? getString(topProvider?.provider_name);
  const createdAt = getNumber(item.created);
  const contextWindow = getNumber(item.context_window) ??
    getNumber(item.context_length) ??
    getNumber(item.contextLength) ??
    getNumber(item.inputTokenLimit) ??
    getNumber(topProvider?.context_length);
  const maxOutputTokens = getNumber(item.max_output_tokens) ??
    getNumber(item.max_completion_tokens) ??
    getNumber(item.outputTokenLimit) ??
    getNumber(item.max_tokens) ??
    getNumber(topProvider?.max_completion_tokens);

  return {
    inputModalities,
    outputModalities,
    useCases: [...useCaseSet],
    categories: [...categorySet],
    features: [...featureSet],
    supportedParameters,
    canChat: isEmbeddingOnly ? false : canChat,
    confidence: (input && output) || qwenGroq ? "provider" : inferred.confidence,
    description: description ?? (qwenGroq
      ? "مدل چندوجهی Qwen 3.8 27B از Alibaba؛ ورودی متن و تصویر، خروجی متن، بینایی، OCR، استدلال، فراخوانی ابزار و خروجی JSON."
      : undefined),
    owner: owner ?? (qwenGroq ? "Alibaba Cloud / Qwen" : undefined),
    createdAt,
    contextWindow: qwenGroq ? 131072 : contextWindow,
    maxOutputTokens: qwenGroq ? 16384 : maxOutputTokens,
    maxImagesPerRequest: qwenGroq ? 3 : undefined,
    maxImageBytes: qwenGroq ? 20 * 1024 * 1024 : undefined,
    technicalDetails: qwenGroq ? [
      "27B parameters",
      "Dense architecture, 64 layers",
      "Hybrid Gated DeltaNet + Gated Attention",
      "Groq TruePoint Numerics"
    ] : undefined,
    promptPrice: qwenGroq ? "$0.80 / 1M tokens" : getString(pricing?.prompt),
    completionPrice: qwenGroq ? "$4.00 / 1M tokens" : getString(pricing?.completion)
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
export async function checkCustomProviderAndDiscoverModels(
  baseUrl: string,
  apiKey: string
): Promise<ProviderCheckResult> {
  let normalizedBase: string;
  try {
    normalizedBase = validateBaseUrl(baseUrl);
  } catch {
    return { ok: false, issue: "provider_error" };
  }
  const requestOptions: RequestInit = {
    method: "GET",
    headers: {
      accept: "application/json",
      authorization: "Bearer " + apiKey
    },
    redirect: "manual",
    signal: AbortSignal.timeout(10000)
  };

  let response: Response;
  try {
    response = await fetch(normalizedBase + "/models", requestOptions);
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

  const root = getObject(payload);
  if (!Array.isArray(root?.data)) {
    return { ok: false, issue: "invalid_response", httpStatus: response.status };
  }

  // Preserve the capabilities inferred from model IDs or supplied by the catalog.
  // In particular, image-generation models must not be forced into text chat tests.
  // Known chat families such as GPT and Grok are classified by inferCapabilities().
  const models = normalizeModels(payload, "openai");
  return { ok: true, models };
}


function normalizeCloudflareModels(payload: unknown): DiscoveredModel[] {
  const root = getObject(payload);
  const items = Array.isArray(root?.result) ? root.result : [];
  const models: DiscoveredModel[] = [];
  for (const raw of items) {
    const item = getObject(raw);
    if (!item) continue;
    // Prefer a runnable model path. Some account-catalog responses expose
    // a UUID in model_id while the canonical @cf/author/name path is in name or id.
    const candidates = [item.model_id, item.id, item.name]
      .map((value) => getString(value)?.trim())
      .filter((value): value is string => Boolean(value));
    const canonicalId = candidates.find((value) => {
      const candidate = value.replace(/^models\//i, "");
      return /^@?cf\/[a-z0-9-]+\/[a-z0-9._-]+$/i.test(candidate) ||
        /^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(candidate);
    });
    const rawId = canonicalId ?? candidates[0];
    if (!rawId) continue;
    // Cloudflare's run endpoint expects the canonical @cf/ namespace.
    // Some catalog responses or previously stored entries may omit the leading @.
    const withoutModelsPrefix = rawId.replace(/^models\//i, "");
    const id = withoutModelsPrefix.startsWith("@cf/")
      ? withoutModelsPrefix
      : withoutModelsPrefix.startsWith("cf/")
        ? "@" + withoutModelsPrefix
        : /^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(withoutModelsPrefix)
          ? "@cf/" + withoutModelsPrefix
          : withoutModelsPrefix;
    const displayName = getString(item.name) ?? id;
    const modality = getString(item.modality) ?? "";
    const task = getString(item.task) ?? "";
    const tags = getTextArray(item.tags);
    const imageTask = [modality, task, ...tags].some((value) =>
      /^(image|image generation|image-generation|text to image|text-to-image|text2image)$/i.test(value)
    );
    const taskText = [modality, task, ...tags].join(" ").toLowerCase();
    const isImage = imageTask || /flux|stable[ -]diffusion|text-to-image/i.test(id + " " + displayName);
    const isEmbedding = /embedding|embed|\bbge[-/]|\be5[-/]|\bgte[-/]/i.test(taskText + " " + id);
    const isRerank = /rerank|re-rank/i.test(taskText + " " + id);
    const isTranslation = /translat|indictrans|nllb|m2m100|seamless-m4t/i.test(taskText + " " + id);
    const isTranscription = /speech recognition|transcription|automatic speech|\\basr\\b|whisper/i.test(taskText + " " + id);
    const isSpeechOutput = /text.to.speech|speech generation|\\btts\\b/i.test(taskText + " " + id);
    const isVideo = /video generation|text.to.video|veo|sora|kling/i.test(taskText + " " + id);
    const isClassification = /classification|classifier|sentiment|toxicity/i.test(taskText + " " + id);
    const isModeration = /moderation|safety classifier|content safety/i.test(taskText + " " + id);
    // Catalog metadata is incomplete for some instruction-tuned models (for example
    // Gemma-based chat models). Use task metadata first, then conservative model-family
    // and instruction/chat suffix signals as a fallback.
    const chatFamily = /gemma|llama|qwen|deepseek|mistral|mixtral|phi|command-r|granite|falcon|aya|sea-lion/i.test(id);
    const instructionTuned = /(?:^|[-_.])(it|instruct|instruction|chat)(?:$|[-_.])/i.test(id);
    const explicitlyNonChat = /embedding|embed|rerank|translation|indictrans|nllb|m2m100|seamless|whisper|transcri|speech-to-text|\\basr\\b|text-to-speech|\\btts\\b|flux|stable[ -]diffusion|dall-e|imagen|video-generation|classifier|sentiment|toxicity|moderation/i.test(taskText + " " + id);
    const isText = (/text[ -]generation|chat|conversational/i.test(taskText) ||
      ((chatFamily || instructionTuned) && !explicitlyNonChat)) && !isImage &&
      !isEmbedding && !isRerank && !isTranslation && !isTranscription && !isSpeechOutput &&
      !isVideo && !isClassification && !isModeration;
    const inputModalities = isTranscription ? ["audio"] : ["text"];
    const outputModalities = isImage ? ["image"] : isVideo ? ["video"] :
      isEmbedding ? ["embeddings"] : isRerank ? ["rerank"] :
      isSpeechOutput ? ["audio"] : (isText || isTranslation || isClassification || isModeration || isTranscription) ? ["text"] : [];
    const useCases = [
      ...(isImage ? ["image-generation"] : []),
      ...(isText ? ["chat", "writing", "summarization", "analysis", "coding"] : []),
      ...(isEmbedding ? ["semantic-search"] : []),
      ...(isRerank ? ["reranking"] : []),
      ...(isTranslation ? ["translation"] : []),
      ...(isTranscription ? ["transcription"] : []),
      ...(isSpeechOutput ? ["speech-generation"] : []),
      ...(isVideo ? ["video-generation"] : []),
      ...(isClassification ? ["classification"] : []),
      ...(isModeration ? ["content-moderation"] : [])
    ];
    const categories = [
      ...(isText ? ["chat"] : []),
      ...(isImage ? ["image-generation"] : []),
      ...(isVideo ? ["video-generation"] : []),
      ...(isEmbedding ? ["embeddings"] : []),
      ...(isRerank ? ["reranking"] : []),
      ...(isTranslation ? ["translation"] : []),
      ...(isTranscription ? ["transcription"] : []),
      ...(isSpeechOutput ? ["audio-generation"] : []),
      ...(isClassification ? ["classification"] : []),
      ...(isModeration ? ["moderation"] : []),
      ...(!isText && !isImage && !isVideo && !isEmbedding && !isRerank && !isTranslation &&
        !isTranscription && !isSpeechOutput && !isClassification && !isModeration ? ["other"] : [])
    ];
    models.push({
      id,
      displayName,
      capabilities: {
        inputModalities,
        outputModalities,
        useCases,
        categories,
        features: [],
        supportedParameters: [],
        canChat: isText,
        confidence: "provider",
        description: getString(item.description),
        owner: getString(item.author),
        contextWindow: getNumber(item.context_length),
        maxOutputTokens: getNumber(item.max_output_tokens),
        promptPrice: getString(getObject(item.pricing)?.prompt),
        completionPrice: getString(getObject(item.pricing)?.completion)
      }
    });
    if (models.length >= MAX_MODELS) break;
  }
  return models;
}

/** Verifies a Cloudflare Workers AI token and discovers models from the paginated account catalog. */
export async function checkCloudflareProviderAndDiscoverModels(
  accountBaseUrl: string,
  apiKey: string
): Promise<ProviderCheckResult> {
  const match = /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/([a-f0-9]{32})$/i.exec(accountBaseUrl);
  if (!match) return { ok: false, issue: "provider_error" };
  const catalog: unknown[] = [];
  for (let page = 1; page <= 5; page++) {
    let response: Response;
    try {
      response = await fetch(accountBaseUrl + "/ai/models/search?per_page=100&page=" + page, {
        method: "GET",
        headers: { accept: "application/json", authorization: "Bearer " + apiKey },
        redirect: "manual",
        signal: AbortSignal.timeout(12000)
      });
    } catch {
      return { ok: false, issue: "provider_error" };
    }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, issue: "invalid_key", httpStatus: response.status };
    }
    if (response.status === 429) return { ok: false, issue: "rate_limited", httpStatus: response.status };
    if (!response.ok) return { ok: false, issue: "provider_error", httpStatus: response.status };
    let payload: unknown;
    try { payload = await response.json(); } catch {
      return { ok: false, issue: "invalid_response", httpStatus: response.status };
    }
    const root = getObject(payload);
    if (root?.success !== true || !Array.isArray(root.result)) {
      return { ok: false, issue: "invalid_response", httpStatus: response.status };
    }
    catalog.push(...root.result);
    if (root.result.length < 100) break;
  }
  return { ok: true, models: normalizeCloudflareModels({ result: catalog }) };
}

/** Runs a Workers AI image model and returns the generated image bytes. */
export async function generateCloudflareImage(
  accountBaseUrl: string,
  apiKey: string,
  modelId: string,
  prompt: string
): Promise<{ bytes: Uint8Array; contentType: string }> {
  let normalizedAccountUrl = accountBaseUrl.trim();
  while (normalizedAccountUrl.endsWith("/")) normalizedAccountUrl = normalizedAccountUrl.slice(0, -1);
  const rawModelId = modelId.trim().replace(/^models\//i, "");
  const normalizedModelId = rawModelId.startsWith("@cf/")
    ? rawModelId
    : rawModelId.startsWith("cf/")
      ? "@" + rawModelId
      : /^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(rawModelId)
        ? "@cf/" + rawModelId
        : rawModelId;
  if (!/^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[a-f0-9]{32}$/i.test(normalizedAccountUrl)) {
    throw new Error("Cloudflare Account ID or saved account URL is invalid. Reconnect Workers AI and verify the 32-character Account ID.");
  }
  if (!/^@cf\/[a-z0-9-]+\/[a-z0-9._-]+$/i.test(normalizedModelId)) {
    throw new Error("The selected model ID is not a valid Cloudflare Workers AI model ID.");
  }

  // FLUX.2 models require multipart/form-data, even for text-only prompts.
  // Other Workers AI image models continue to use their JSON input schema.
  const requiresMultipart = /^@cf\/black-forest-labs\/flux-2-(?:dev|klein-4b|klein-9b)$/i.test(normalizedModelId);
  const headers: Record<string, string> = {
    authorization: "Bearer " + apiKey,
    accept: "image/png, application/json"
  };
  let body: BodyInit;
  if (requiresMultipart) {
    const form = new FormData();
    form.append("prompt", prompt);
    form.append("width", "1024");
    form.append("height", "768");
    body = form;
    // Do not set Content-Type manually: fetch adds the multipart boundary.
  } else {
    headers["content-type"] = "application/json";
    body = JSON.stringify({ prompt });
  }

  const response = await fetch(normalizedAccountUrl + "/ai/run/" + normalizedModelId, {
    method: "POST",
    headers,
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(90000)
  });
  if (!response.ok) {
    let detail = "Cloudflare returned HTTP " + response.status + ".";
    try {
      const payload = getObject(await response.json());
      const errors = Array.isArray(payload?.errors) ? payload.errors : [];
      const first = getObject(errors[0]);
      if (typeof first?.message === "string") detail = first.message.slice(0, 300);
    } catch { /* Keep the status-based message. */ }
    throw new Error(detail);
  }
  const contentType = (response.headers.get("content-type") ?? "image/png").split(";")[0]!.trim();
  if (contentType.startsWith("image/")) {
    return { bytes: new Uint8Array(await response.arrayBuffer()), contentType };
  }
  const payload = getObject(await response.json());
  const result = getObject(payload?.result);
  const encoded = typeof result?.image === "string" ? result.image
    : typeof payload?.image === "string" ? payload.image : undefined;
  if (!encoded) throw new Error("Cloudflare returned no image data.");
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes, contentType: "image/png" };
}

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
