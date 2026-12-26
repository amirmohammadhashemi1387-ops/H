import { isImageGenerationModelName, isVideoGenerationModelName } from "./image-models.ts";
import type { ModelCapabilities } from "./providers.ts";

export function inferCapabilities(provider: string, modelId: string, displayName: string): ModelCapabilities {
  const name = (modelId + " " + displayName).toLowerCase();
  const isEmbedding = /embed|embedding|text-embedding|voyage.*embed|\bbge[-/]|\be5[-/]|\bgte[-/]|arctic-embed|jina-embeddings/.test(name);
  const isRerank = /rerank|re-rank/.test(name);
  const isTranslation = /translat|indictrans|nllb|m2m100|seamless-m4t/.test(name);
  const isClassification = /classif|classifier|sentiment|toxicity|distilbert-sst|zero-shot/.test(name);
  const isModeration = /moderation|guard|safety-classifier|content-safety/.test(name);
  const isTranscription = /whisper|transcri|speech-to-text|asr/.test(name);
  const isSpeechOutput = /text-to-speech|\btts\b|speech-generation|playai-tts|orpheus-tts|kokoro/.test(name);
  const isImageOutput = isImageGenerationModelName(modelId, displayName);
  const isVideoOutput = isVideoGenerationModelName(modelId, displayName);
  const isAudioInput = isTranscription || /audio-input|audio-understanding|gpt-4o-audio|gpt-audio/.test(name);
  const isAudioModel = /gpt-4o-audio|gpt-audio|audio-preview|audio-generation|realtime/.test(name);
  // Video-output models are not image-understanding chat models even when the
  // family name contains gemini/gpt/claude.
  // DeepSeek V4.1 Flash is a vision-capable chat family (dl.new's catalogue
  // declares `vision: true` for deepseek/deepseek-v4.1-flash-1214), so match
  // the hyphenated id and the spaced display name ("DeepSeek V4.1 Flash").
  const isVision = !isVideoOutput &&
    /vision|\bvl\b|pixtral|llava|gemini|gpt-4o|gpt-4\.1|gpt-5|gpt-6|claude-3|claude-4|llama-4|qwen3\.8-27b|deepseek[- ]v4\.1[- ]flash/.test(name);
  // DeepSeek V4.1 Flash is a reasoning chat family (Altare logs show it
  // spending reasoning_tokens on every call), so it gets the in-chat thinking
  // level picker. DeepSeek V3 / deepseek-chat stay untouched unless their
  // catalog metadata declares reasoning.
  const isReasoning = /reason|thinking|\bo[134]\b|qwen3\.8-27b|gpt-oss|deepseek[-/\s_]?v4\.1[-/\s_]?flash/.test(name);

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
    // Image/reference/video driven video models take visual input; pure
    // text-to-video models take text only. Either way the output is video and
    // the model is neither a chat nor an image-generation candidate.
    inputModalities = /image-to-video|reference-to-video|first-last-frame|keyframes-to-video|video-to-video/.test(name)
      ? ["text", "image"]
      : ["text"];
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

  const knownFamily = /gpt|grok|o[134]|claude|gemini|deepseek|llama|qwen|mistral|mixtral|gemma|command|phi|muse|spark|whisper|dall-e|imagen|flux|veo|sora|kling|embed|rerank|playai|orpheus|audio|speech|transcri|asr|video|image|nano-banana|seedream|hidream|recraft|ideogram|midjourney|sdxl|stable-diffusion|indictrans|nllb|m2m100|seamless|bge|\be5[-/]|\bgte[-/]|distilbert|classifier|sentiment|toxicity|ocr|starcoder|codestral/.test(name);
  const specializedOnly = isEmbedding || isRerank || isTranslation || isClassification ||
    isModeration || isTranscription || isSpeechOutput || isImageOutput || isVideoOutput;
  // An unrecognized name with no specialized-task signal is most likely a
  // chat model from a family we don't know yet (e.g. oc/muse-spark-*,
  // oc/union-alpha). Treat it as a chat candidate with inferred text
  // modalities so the smoke test verifies it, instead of silently marking
  // it Unknown/Non-chat and never testing it. If the test fails, the model
  // is marked unavailable with the recorded error.
  const unknownFamily = !knownFamily && !specializedOnly;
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
    inputModalities,
    outputModalities,
    useCases: [...new Set(specializedOnly
      ? useCases.filter((value) => !["chat", "writing", "summarization", "analysis", "coding"].includes(value) || isCoding)
      : useCases)],
    categories: [...new Set(categories.length ? categories : ["other"])],
    features: [...new Set(features)],
    supportedParameters: [],
    canChat: !specializedOnly &&
      inputModalities.includes("text") && outputModalities.includes("text"),
    // Unknown families are inferred chat candidates pending the smoke test.
    confidence: unknownFamily ? "unknown" : "inferred"
  };
}

