import type { ModelCapabilities } from "./providers";

export interface StoredModelRow {
  id: number;
  provider_name?: string;
  model_id: string;
  display_name: string | null;
  status: string;
  key_status?: string;
  capabilities_json: string | null;
  confidence: string | null;
  /** 1 when the latest image-generation probe for this model passed. */
  image_verified?: number | null;
  /** Sanitized reason from the latest failed test, when recorded. */
  last_error_detail?: string | null;
}

export function readCapabilities(json: string | null): ModelCapabilities {
  if (json) {
    try {
      const parsed = JSON.parse(json) as Partial<ModelCapabilities>;
      if (Array.isArray(parsed.inputModalities) && Array.isArray(parsed.outputModalities)) {
        return {
          inputModalities: parsed.inputModalities,
          outputModalities: parsed.outputModalities,
          useCases: Array.isArray(parsed.useCases) ? parsed.useCases : [],
          categories: Array.isArray(parsed.categories)
            ? parsed.categories.filter((item): item is string => typeof item === "string")
            : inferStoredCategories(parsed),
          features: Array.isArray(parsed.features) ? parsed.features : [],
          supportedParameters: Array.isArray(parsed.supportedParameters) ? parsed.supportedParameters : [],
          canChat: parsed.canChat === true,
          confidence: parsed.confidence === "provider" || parsed.confidence === "inferred"
            ? parsed.confidence
            : "unknown",
          description: typeof parsed.description === "string" ? parsed.description : undefined,
          owner: typeof parsed.owner === "string" ? parsed.owner : undefined,
          createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : undefined,
          promptPrice: typeof parsed.promptPrice === "string" ? parsed.promptPrice : undefined,
          completionPrice: typeof parsed.completionPrice === "string" ? parsed.completionPrice : undefined,
          contextWindow: parsed.contextWindow,
          maxOutputTokens: parsed.maxOutputTokens,
          maxImagesPerRequest: parsed.maxImagesPerRequest,
          maxImageBytes: parsed.maxImageBytes,
          technicalDetails: Array.isArray(parsed.technicalDetails)
            ? parsed.technicalDetails.filter((item): item is string => typeof item === "string")
            : []
        };
      }
    } catch { /* Older model rows may not have capability metadata yet. */ }
  }
  return {
    inputModalities: [],
    outputModalities: [],
    useCases: [],
    categories: ["other"],
    features: [],
    supportedParameters: [],
    canChat: false,
    confidence: "unknown"
  };
}

export function inferStoredCategories(value: Partial<ModelCapabilities>): string[] {
  const uses = new Set(Array.isArray(value.useCases) ? value.useCases : []);
  const outputs = new Set(Array.isArray(value.outputModalities) ? value.outputModalities : []);
  const inputs = new Set(Array.isArray(value.inputModalities) ? value.inputModalities : []);
  const categories = new Set<string>();
  if (uses.has("translation")) categories.add("translation");
  if (uses.has("classification")) categories.add("classification");
  if (uses.has("content-moderation")) categories.add("moderation");
  if (uses.has("reranking") || outputs.has("rerank")) categories.add("reranking");
  if (outputs.has("embeddings")) categories.add("embeddings");
  if (uses.has("transcription")) categories.add("transcription");
  if (inputs.has("audio")) categories.add("audio-understanding");
  if (inputs.has("video")) categories.add("video-understanding");
  if (outputs.has("decisions")) categories.add("decisions");
  if (uses.has("speech-generation") || outputs.has("audio")) categories.add("audio-generation");
  if (uses.has("image-generation") || outputs.has("image")) categories.add("image-generation");
  if (uses.has("image-editing")) categories.add("image-editing");
  if (uses.has("video-generation") || outputs.has("video")) categories.add("video-generation");
  if (uses.has("image-understanding") || inputs.has("image")) categories.add("image-understanding");
  if (uses.has("ocr")) categories.add("ocr");
  if (uses.has("reasoning")) categories.add("reasoning");
  if (uses.has("coding")) categories.add("coding");
  if (value.canChat === true) categories.add("chat");
  return categories.size ? [...categories] : ["other"];
}

export function modelCategoryLabel(value: string, fa: boolean): string {
  const labels: Record<string, [string, string]> = {
    chat: ["چت و تولید متن", "Chat & text"],
    reasoning: ["استدلال", "Reasoning"],
    coding: ["برنامه‌نویسی", "Coding"],
    "image-generation": ["تولید تصویر", "Image generation"],
    "image-editing": ["ویرایش تصویر", "Image editing"],
    "image-understanding": ["تحلیل تصویر", "Image understanding"],
    "video-generation": ["تولید ویدئو", "Video generation"],
    "audio-generation": ["تولید صوت", "Audio generation"],
    "audio-understanding": ["تحلیل صوت", "Audio understanding"],
    "video-understanding": ["تحلیل ویدئو", "Video understanding"],
    decisions: ["مدل‌های تصمیم‌گیری", "Decision models"],
    transcription: ["تبدیل گفتار به متن", "Transcription"],
    embeddings: ["بردارسازی", "Embeddings"],
    reranking: ["رتبه‌بندی", "Reranking"],
    translation: ["ترجمه", "Translation"],
    classification: ["طبقه‌بندی", "Classification"],
    moderation: ["بررسی ایمنی محتوا", "Content moderation"],
    ocr: ["استخراج متن (OCR)", "OCR"],
    other: ["سایر مدل‌ها", "Other"]
  };
  return labels[value]?.[fa ? 0 : 1] ?? value;
}

export function modalityLabel(value: string, fa: boolean): string {
  const labels: Record<string, [string, string]> = {
    text: ["متن", "Text"],
    image: ["تصویر", "Image"],
    audio: ["صوت", "Audio"],
    video: ["ویدئو", "Video"],
    file: ["فایل", "File"],
    speech: ["گفتار", "Speech"],
    transcription: ["رونویسی صوت", "Transcription"],
    decisions: ["تصمیم‌گیری", "Decisions"],
    embeddings: ["بردارسازی", "Embeddings"],
    rerank: ["رتبه‌بندی", "Reranking"]
  };
  return labels[value]?.[fa ? 0 : 1] ?? value;
}

export function useCaseLabel(value: string, fa: boolean): string {
  const labels: Record<string, [string, string]> = {
    chat: ["گفتگو", "Chat"],
    writing: ["تولید متن", "Writing"],
    summarization: ["خلاصه‌سازی", "Summarization"],
    analysis: ["تحلیل و استدلال", "Analysis"],
    coding: ["برنامه‌نویسی", "Coding"],
    "image-understanding": ["تحلیل تصویر", "Image understanding"],
    "audio-understanding": ["درک صوت", "Audio understanding"],
    transcription: ["تبدیل گفتار به متن", "Transcription"],
    "video-understanding": ["درک ویدئو", "Video understanding"],
    "image-generation": ["ساخت تصویر", "Image generation"],
    "speech-generation": ["تولید صدا", "Speech generation"],
    "video-generation": ["ساخت ویدئو", "Video generation"],
    "semantic-search": ["جست‌وجوی معنایی", "Semantic search"],
    translation: ["ترجمه", "Translation"],
    classification: ["طبقه‌بندی", "Classification"],
    "image-editing": ["ویرایش تصویر", "Image editing"],
    reranking: ["مرتب‌سازی نتایج", "Reranking"],
    "content-moderation": ["بررسی محتوا", "Content moderation"],
    reasoning: ["استدلال پیشرفته", "Reasoning"],
    ocr: ["استخراج متن از تصویر (OCR)", "OCR"],
    "visual-question-answering": ["پاسخ‌گویی تصویری", "Visual Q&A"],
    "document-understanding": ["درک اسناد", "Document understanding"],
    "agentic-coding": ["برنامه‌نویسی عامل‌محور", "Agentic coding"],
    "tool-use": ["فراخوانی ابزار", "Tool use"],
    "structured-generation": ["تولید ساختاریافته", "Structured generation"],
    "math-reasoning": ["حل مسائل ریاضی", "Math reasoning"],
    "creative-writing": ["نویسندگی خلاق", "Creative writing"],
    "decision-support": ["برنامه‌ریزی و پشتیبانی تصمیم", "Planning and decision support"],
    "multilingual-generation": ["تولید محتوای چندزبانه", "Multilingual generation"]
  };
  return labels[value]?.[fa ? 0 : 1] ?? value;
}

export function joinLabels(values: string[], fa: boolean): string {
  return values.length ? values.map((value) => modalityLabel(value, fa)).join("، ") : (fa ? "نامشخص" : "Unknown");
}

export function featureLabel(value: string, fa: boolean): string {
  const labels: Record<string, [string, string]> = {
    vision: ["بینایی و تحلیل تصویر", "Vision"],
    "tool-use": ["فراخوانی ابزار", "Tool use"],
    "structured-outputs": ["خروجی ساختاریافته", "Structured outputs"],
    "json-mode": ["حالت JSON", "JSON mode"],
    "json-object-mode": ["خروجی JSON Object", "JSON Object mode"],
    "json-schema-mode": ["خروجی بر اساس JSON Schema", "JSON Schema mode"],
    reasoning: ["استدلال پیشرفته", "Reasoning"],
    streaming: ["پاسخ جریانی", "Streaming"],
    "generation-controls": ["کنترل پارامترهای تولید", "Generation controls"],
    multilingual: ["چندزبانه", "Multilingual"]
  };
  return labels[value]?.[fa ? 0 : 1] ?? value;
}

export const MODEL_PAGE_SIZE = 8;

