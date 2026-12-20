import { detectLanguage, languageKeyboard, languageName, tr, type Language } from "./i18n";
import type { Env, TelegramMessage, TelegramUpdate, TelegramUser } from "./types";
import {
  TelegramApi, mainKeyboard, providerKeyboard,
  getTelegramEditState, seedTelegramEditState, isExpiredCallbackQueryError
} from "./telegram";
import { decryptSecret, encryptSecret, validateBaseUrl } from "./security";
import { checkCustomProviderAndDiscoverModels, checkProviderAndDiscoverModels, checkCloudflareProviderAndDiscoverModels, generateCloudflareImage, type ModelCapabilities } from "./providers";
import { generateTextReply, type ChatAttachment, type ChatTurn } from "./chat";
import { compactChatHistory, createChatCacheKey, readChatResponseCache, summarizeTokenSavings, writeChatResponseCache } from "./optimization";
import { LiteLLMProvisionError, provisionLiteLLMModels, revokeLiteLLMKey } from "./litellm";

const MAX_NEW_LITELLM_MODELS_PER_VERIFY = 8;
const LIVE_REPORT_MIN_EDIT_INTERVAL_MS = 1500;

const PROVIDERS: Record<string, { label: string; baseUrl: string }> = {
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  gemini: { label: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  anthropic: { label: "Anthropic", baseUrl: "https://api.anthropic.com/v1" },
  deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  groq: { label: "Groq", baseUrl: "https://api.groq.com/openai/v1" }
};

type ReportStatus = "done" | "running" | "waiting" | "failed" | "skipped";

function isAdmin(env: Env, telegramId: number): boolean {
  return (env.ADMIN_TELEGRAM_IDS ?? "").split(",").map((id) => id.trim()).includes(String(telegramId));
}

function buildLiveReport(
  language: Language,
  save: ReportStatus,
  provider: ReportStatus,
  models: ReportStatus,
  detail: string,
  modelCount?: number
): Record<string, unknown> {
  const fa = language === "fa";
  const labels: Record<ReportStatus, string> = {
    done: fa ? "✅ انجام شد" : "✅ Done",
    running: fa ? "⏳ در حال اجرا" : "⏳ Running",
    waiting: fa ? "در انتظار" : "Waiting",
    failed: fa ? "❌ ناموفق" : "❌ Failed",
    skipped: fa ? "رد شد" : "Skipped"
  };
  const align = fa ? "right" : "left";
  const table = {
    type: "table",
    caption: fa ? "وضعیت مراحل بررسی" : "Verification progress",
    is_bordered: true,
    is_striped: true,
    is_compact: true,
    cells: [
      [
        { text: fa ? "مرحله" : "Step", is_header: true, align, valign: "middle" },
        { text: fa ? "وضعیت" : "Status", is_header: true, align: "center", valign: "middle" }
      ],
      [
        { text: fa ? "ذخیره امن کلید" : "Secure key save", align, valign: "middle" },
        { text: labels[save], align: "center", valign: "middle" }
      ],
      [
        { text: fa ? "بررسی ارائه‌دهنده" : "Provider check", align, valign: "middle" },
        { text: labels[provider], align: "center", valign: "middle" }
      ],
      [
        { text: fa ? "شناسایی مدل‌ها" : "Model discovery", align, valign: "middle" },
        { text: labels[models], align: "center", valign: "middle" }
      ]
    ]
  };
  const blocks: Record<string, unknown>[] = [
    { type: "heading", size: 3, text: fa ? "گزارش زنده اتصال API" : "Live API connection report" },
    table,
    { type: "paragraph", text: detail }
  ];
  if (modelCount !== undefined) {
    blocks.push({
      type: "paragraph",
      text: fa
        ? "تعداد مدل‌های شناسایی‌شده: " + String(modelCount)
        : "Models discovered: " + String(modelCount)
    });
  }
  return { blocks, is_rtl: fa };
}

interface StoredModelRow {
  id: number;
  provider_name?: string;
  model_id: string;
  display_name: string | null;
  status: string;
  key_status?: string;
  capabilities_json: string | null;
  confidence: string | null;
}

function readCapabilities(json: string | null): ModelCapabilities {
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

function inferStoredCategories(value: Partial<ModelCapabilities>): string[] {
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

function modelCategoryLabel(value: string, fa: boolean): string {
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

function modalityLabel(value: string, fa: boolean): string {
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

function useCaseLabel(value: string, fa: boolean): string {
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

function joinLabels(values: string[], fa: boolean): string {
  return values.length ? values.map((value) => modalityLabel(value, fa)).join("، ") : (fa ? "نامشخص" : "Unknown");
}

function featureLabel(value: string, fa: boolean): string {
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

const MODEL_PAGE_SIZE = 8;

function getModelKeyboard(
  rows: StoredModelRow[],
  fa: boolean,
  page = 0,
  totalCount = rows.length,
  providerKeyId?: string
): Record<string, unknown> | undefined {
  const inlineKeyboard: Record<string, unknown>[][] = rows
    .filter((row) => {
      const caps = readCapabilities(row.capabilities_json);
      return caps.canChat && row.status === "available" &&
        (!row.key_status || row.key_status === "saved");
    })
    .map((row) => [{
      text: (fa ? "💬 شروع چت · " : "💬 Chat · ") + (row.display_name || row.model_id).slice(0, 42),
      callback_data: "model:chat:" + String(row.id),
      style: "primary"
    }]);
  const pageCount = Math.max(1, Math.ceil(totalCount / MODEL_PAGE_SIZE));
  const pageCallbackPrefix = providerKeyId
    ? "models:keypage:" + providerKeyId + ":"
    : "models:page:";
  if (!providerKeyId) {
    inlineKeyboard.unshift([{
      text: fa ? "✨ انتخاب هوشمند مدل" : "✨ Smart model selection",
      callback_data: "models:smart"
    }]);
  }
  inlineKeyboard.push([{
    text: fa ? "🖼️ مدل‌های تصویرساز" : "🖼️ Image generation models",
    callback_data: "models:images"
  }]);
  const navigation: Record<string, unknown>[] = [];
  if (page > 0) navigation.push({
    text: fa ? "⬅️ قبلی" : "⬅️ Previous",
    callback_data: pageCallbackPrefix + String(page - 1)
  });
  navigation.push({
    text: (fa ? "صفحه " : "Page ") + (page + 1) + "/" + pageCount,
    callback_data: "models:page:noop"
  });
  if (page + 1 < pageCount) navigation.push({
    text: fa ? "بعدی ➡️" : "Next ➡️",
    callback_data: pageCallbackPrefix + String(page + 1)
  });
  inlineKeyboard.push(navigation);
  inlineKeyboard.push([{
    text: fa ? "↩️ بازگشت به منوی اصلی" : "↩️ Back to main menu",
    callback_data: "home"
  }]);
  return { inline_keyboard: inlineKeyboard };
}

async function sendModelCatalogPage(
  env: Env,
  tg: TelegramApi,
  chatId: number,
  messageId: number,
  userId: number,
  language: Language,
  page: number,
  providerKeyId?: string
): Promise<void> {
  const result = providerKeyId
    ? await env.DB.prepare(
      "SELECT m.id, k.provider_name, m.model_id, m.display_name, m.status, " +
      "k.status AS key_status, c.capabilities_json, c.confidence " +
      "FROM models m INNER JOIN user_api_keys k ON k.id=m.provider_key_id " +
      "LEFT JOIN model_capabilities c ON c.model_id=m.id " +
      "WHERE k.user_id=? AND m.provider_key_id=? " +
      "ORDER BY CASE WHEN m.status='available' THEN 0 WHEN m.status='unavailable' THEN 1 ELSE 2 END, m.model_id"
    ).bind(userId, providerKeyId).all<StoredModelRow>()
    : await env.DB.prepare(
      "SELECT m.id, k.provider_name, m.model_id, m.display_name, m.status, " +
      "k.status AS key_status, c.capabilities_json, c.confidence " +
      "FROM models m INNER JOIN user_api_keys k ON k.id=m.provider_key_id " +
      "LEFT JOIN model_capabilities c ON c.model_id=m.id " +
      "WHERE k.user_id=? AND m.status='available' " +
      "ORDER BY k.created_at DESC, m.model_id"
    ).bind(userId).all<StoredModelRow>();
  const categoryOrder = [
    "chat", "reasoning", "coding", "image-generation", "image-editing", "image-understanding",
    "video-generation", "video-understanding", "audio-generation", "audio-understanding",
    "transcription", "embeddings", "reranking", "translation", "classification", "moderation",
    "ocr", "decisions", "other"
  ];
  const statusOrder: Record<string, number> = {
    available: 0,
    unavailable: 1,
    untested: 2,
    not_chat: 3
  };
  const sortedRows = [...result.results].sort((a, b) => {
    // Keep verified healthy models ahead of failed and not-yet-tested models.
    // Category grouping is applied only within each health/status group.
    const statusDiff = (statusOrder[a.status] ?? 4) - (statusOrder[b.status] ?? 4);
    if (statusDiff !== 0) return statusDiff;
    const aCategory = readCapabilities(a.capabilities_json).categories[0] ?? "other";
    const bCategory = readCapabilities(b.capabilities_json).categories[0] ?? "other";
    const categoryDiff = categoryOrder.indexOf(aCategory) - categoryOrder.indexOf(bCategory);
    return categoryDiff || a.model_id.localeCompare(b.model_id);
  });
  const totalCount = sortedRows.length;
  const pageCount = Math.max(1, Math.ceil(totalCount / MODEL_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, pageCount - 1));
  const pageRows = sortedRows.slice(safePage * MODEL_PAGE_SIZE, (safePage + 1) * MODEL_PAGE_SIZE);
  const apiChatRows = providerKeyId
    ? result.results.filter((row) => readCapabilities(row.capabilities_json).canChat)
    : [];
  const testSummary = providerKeyId ? {
    passed: apiChatRows.filter((row) => row.status === "available").length,
    totalChat: apiChatRows.length,
    failed: apiChatRows.filter((row) => row.status === "unavailable").length,
    nonChat: result.results.length - apiChatRows.length
  } : undefined;
  await tg.editRichMessage(
    chatId,
    messageId,
    buildModelCatalogMessage(pageRows, language, false, totalCount, safePage, testSummary),
    getModelKeyboard(pageRows, language === "fa", safePage, totalCount, providerKeyId)
  );
}

function buildModelCatalogMessage(
  rows: StoredModelRow[],
  language: Language,
  includeProgress = false,
  totalCount = rows.length,
  page = 0,
  testSummary?: { passed: number; totalChat: number; failed: number; nonChat: number }
): Record<string, unknown> {
  const fa = language === "fa";
  const headers: Record<string, unknown>[] = [
    { text: fa ? "ارائه‌دهنده" : "Provider", is_header: true, align: fa ? "right" : "left", valign: "middle" },
    { text: fa ? "مدل" : "Model", is_header: true, align: fa ? "right" : "left", valign: "middle" },
    { text: fa ? "ورودی / خروجی" : "Input / Output", is_header: true, align: fa ? "right" : "left", valign: "middle" },
    { text: fa ? "قابلیت‌ها و محدودیت‌های اصلی" : "Key capabilities & limits", is_header: true, align: fa ? "right" : "left", valign: "middle" }
  ];
  const cells: Record<string, unknown>[][] = [headers];

  for (const row of rows) {
    const caps = readCapabilities(row.capabilities_json);
    const uses = caps.useCases.slice(0, 3).map((value) => useCaseLabel(value, fa));
    const inputOutput = (fa ? "ورودی: " : "In: ") + joinLabels(caps.inputModalities, fa) +
      "\n" + (fa ? "خروجی: " : "Out: ") + joinLabels(caps.outputModalities, fa);
    const keyDetails = [
      uses.length ? (fa ? "کاربرد: " : "Use: ") + uses.join("، ") : "",
      caps.contextWindow ? (fa ? "زمینه: " : "Context: ") + caps.contextWindow.toLocaleString() : "",
      caps.maxOutputTokens ? (fa ? "حداکثر خروجی: " : "Max output: ") + caps.maxOutputTokens.toLocaleString() : "",
      caps.confidence === "provider"
        ? (fa ? "منبع رسمی" : "Official")
        : caps.confidence === "inferred"
          ? (fa ? "تخمینی" : "Estimated")
          : ""
    ].filter(Boolean);
    const displayName = row.display_name && row.display_name !== row.model_id
      ? row.display_name + "\n" + row.model_id
      : row.model_id;
    cells.push([
      { text: ({
        openai: "OpenAI",
        gemini: "Google Gemini",
        anthropic: "Anthropic",
        deepseek: "DeepSeek",
        openrouter: "OpenRouter",
        groq: "Groq",
        cloudflare: "Cloudflare Workers AI",
        custom: fa ? "سفارشی" : "Custom"
      } as Record<string, string>)[(row.provider_name ?? "").toLowerCase()] ?? row.provider_name ?? "—",
        align: fa ? "right" : "left", valign: "middle" },
      { text: displayName + "\n" +
        (row.status === "available" ? (fa ? "🟢 تست پاسخ: موفق" : "🟢 Reply test: passed") :
          row.status === "unavailable" ? (fa ? "🔴 تست پاسخ: ناموفق" : "🔴 Reply test: failed") :
          row.status === "not_chat" ? (fa ? "⚪ غیرچتی" : "⚪ Non-chat") :
          (fa ? "🟡 تست‌نشده" : "🟡 Not tested")), align: fa ? "right" : "left", valign: "middle" },
      { text: inputOutput, align: fa ? "right" : "left", valign: "middle" },
      { text: keyDetails.join("\n") || (fa ? "اطلاعات ثبت نشده" : "Not specified"), align: fa ? "right" : "left", valign: "middle" }
    ]);
  }

  const blocks: Record<string, unknown>[] = [
    { type: "heading", size: 2, text: fa ? "مدل‌های شناسایی‌شده" : "Discovered models" },
    {
      type: "paragraph",
      text: (fa ? "تعداد مدل‌ها: " : "Total models: ") + String(totalCount) +
        " · " + (fa ? "صفحه " : "Page ") + (page + 1) + "/" + Math.max(1, Math.ceil(totalCount / MODEL_PAGE_SIZE)) +
        " · " + (fa ? "نمایش " : "Showing ") + String(rows.length)
    },
    {
      type: "paragraph",
      text: testSummary
        ? (fa
            ? `نتیجه تست: ${testSummary.passed} مدل موفق از ${testSummary.totalChat} مدل گفت‌وگویی، ${testSummary.failed} ناموفق، ${testSummary.nonChat} غیرگفت‌وگویی`
            : `Test result: ${testSummary.passed} of ${testSummary.totalChat} chat models passed, ${testSummary.failed} failed, ${testSummary.nonChat} non-chat`)
        : (fa ? "مدل‌های تأییدشده: " : "Approved models: ") + String(totalCount)
    },
    {
      type: "paragraph",
      text: fa
        ? "مدل‌ها بر اساس کاربرد واقعی دسته‌بندی شده‌اند؛ یک مدل می‌تواند در چند دسته قرار بگیرد. فقط مدل‌های واقعاً گفت‌وگویی در انتخاب چت نمایش داده می‌شوند."
        : "Models are grouped by their actual tasks; a model may belong to multiple categories. Only chat-capable models appear in chat selection."
    },
    ...(totalCount >= 150 ? [{
      type: "paragraph",
      text: fa
        ? "این فهرست به سقف فعلی ۱۵۰ مدل رسیده است؛ ممکن است مدل‌های بیشتری در کاتالوگ ارائه‌دهنده وجود داشته باشند."
        : "The current display limit of 150 models was reached; the provider may have additional models."
    }] : []),
    {
      type: "table",
      caption: fa ? "مدل‌ها، نوع ورودی/خروجی و کاربردها" : "Models, modalities and use cases",
      is_bordered: true,
      is_striped: true,
      is_compact: true,
      cells
    },
  ];
  if (includeProgress) {
    blocks.unshift({
      type: "heading",
      size: 3,
      text: fa ? "گزارش زنده اتصال API" : "Live API connection report"
    });
    blocks.splice(1, 0, {
      type: "table",
      caption: fa ? "وضعیت مراحل بررسی" : "Verification progress",
      is_bordered: true,
      is_striped: true,
      is_compact: true,
      cells: [
        [
          { text: fa ? "مرحله" : "Step", is_header: true, align: fa ? "right" : "left", valign: "middle" },
          { text: fa ? "وضعیت" : "Status", is_header: true, align: "center", valign: "middle" }
        ],
        [
          { text: fa ? "ذخیره امن کلید" : "Secure key save", align: fa ? "right" : "left", valign: "middle" },
          { text: fa ? "✅ انجام شد" : "✅ Done", align: "center", valign: "middle" }
        ],
        [
          { text: fa ? "بررسی ارائه‌دهنده" : "Provider check", align: fa ? "right" : "left", valign: "middle" },
          { text: fa ? "✅ انجام شد" : "✅ Done", align: "center", valign: "middle" }
        ],
        [
          { text: fa ? "شناسایی مدل‌ها" : "Model discovery", align: fa ? "right" : "left", valign: "middle" },
          { text: fa ? "✅ انجام شد" : "✅ Done", align: "center", valign: "middle" }
        ]
      ]
    });
  }
  return { is_rtl: fa, blocks };
}

async function updateLiveReport(
  tg: TelegramApi,
  chatId: number,
  messageId: number,
  language: Language,
  save: ReportStatus,
  provider: ReportStatus,
  models: ReportStatus,
  detail: string,
  modelCount?: number
): Promise<void> {
  try {
    const terminal = (provider !== "running" && provider !== "waiting") &&
      (models !== "running" && models !== "waiting");
    await tg.editRichMessage(
      chatId,
      messageId,
      buildLiveReport(language, save, provider, models, detail, modelCount),
      undefined,
      {
        minIntervalMs: terminal ? 0 : LIVE_REPORT_MIN_EDIT_INTERVAL_MS,
        waitForCooldown: terminal,
        retryOnceAfterRateLimit: terminal
      }
    );
  } catch (error) {
    console.error("Live report update failed:", error instanceof Error ? error.message : "unknown error");
  }
}

interface ModelSmokeTestRow {
  id: number;
  model_id: string;
  status: string;
  capabilities_json: string | null;
}

interface ModelSmokeTestSummary {
  tested: number;
  passed: number;
  failed: number;
  skipped: number;
  remaining: number;
}

async function testDiscoveredModels(
  env: Env,
  provider: string,
  baseUrl: string,
  apiKey: string,
  keyId: string,
  language: Language,
  onProgress: (detail: string) => Promise<void>
): Promise<ModelSmokeTestSummary> {
  const result = await env.DB.prepare(
    "SELECT m.id, m.model_id, m.status, c.capabilities_json FROM models m " +
    "LEFT JOIN model_capabilities c ON c.model_id=m.id WHERE m.provider_key_id=?"
  ).bind(keyId).all<ModelSmokeTestRow>();

  const allChatModels = result.results.filter((model) => readCapabilities(model.capabilities_json).canChat);
  const chatModels = allChatModels.filter((model) => model.status === "untested");
  const nonChatModels = result.results.filter((model) => !readCapabilities(model.capabilities_json).canChat);
  let passed = allChatModels.filter((model) => model.status === "available").length;
  let failed = allChatModels.filter((model) => model.status === "unavailable").length;
  let completed = passed + failed;
  let persistenceFailed = false;
  let batchCompleted = 0;

  if (nonChatModels.length) {
    await env.DB.batch(nonChatModels.map((model) => env.DB.prepare(
      "UPDATE models SET status='not_chat' WHERE id=?"
    ).bind(model.id)));
  }

  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < Math.min(chatModels.length, 3)) {
      const model = chatModels[nextIndex++];
      if (!model) continue;
      const startedAt = Date.now();
      let status = "failed";
      let errorCode: string | null = null;
      try {
        // A hard outer deadline guarantees a stalled provider cannot block this worker.
        // The fetch itself is also aborted slightly earlier by generateTextReply.
        const capabilities = readCapabilities(model.capabilities_json);
        const tokenBudget = provider === "gemini" ? 128 :
          provider === "groq" && /qwen3\.8-27b/i.test(model.model_id) ? 256 : 64;
        const supportsLowReasoning = capabilities.supportedParameters.includes("reasoning_effort");
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        const testPromise = generateTextReply(
          provider,
          baseUrl,
          apiKey,
          model.model_id,
          [{ role: "user", content: "Reply with exactly: OK. This is a simple response check. Do not analyze, explain, show steps, use tools, or perform extended reasoning. Output only the two letters OK." }],
          "en",
          tokenBudget,
          10000,
          supportsLowReasoning ? "low" : undefined
        );
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error("model_test_timeout")), 11000);
        });
        let response: Awaited<ReturnType<typeof generateTextReply>>;
        try {
          response = await Promise.race([testPromise, timeoutPromise]);
        } finally {
          if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
        }
        if (!response.text.trim()) throw new Error("empty_response");
        status = "passed";
        passed++;
      } catch (error) {
        failed++;
        const message = error instanceof Error ? error.message : "unknown_error";
        errorCode = /HTTP 401|HTTP 403/i.test(message) ? "auth_error"
          : /HTTP 404/i.test(message) ? "model_not_found"
          : /HTTP 429|rate.?limit/i.test(message) ? "rate_limited"
          : /timed out|timeout|could not be reached/i.test(message) ? "timeout_or_network"
          : /no text|empty_response/i.test(message) ? "empty_response"
          : "request_failed";
      }

      const latency = Math.max(0, Date.now() - startedAt);
      completed++;
      batchCompleted++;

      // A database write failure for one result must not terminate the remaining workers.
      try {
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE models SET status=? WHERE id=?"
          ).bind(status === "passed" ? "available" : "unavailable", model.id),
          env.DB.prepare(
            "INSERT INTO model_tests (model_id, status, latency_ms, error_code) VALUES (?, ?, ?, ?)"
          ).bind(model.id, status, latency, errorCode)
        ]);
      } catch (error) {
        persistenceFailed = true;
        console.error("Could not save model test result:", model.model_id,
          error instanceof Error ? error.message : "unknown error");
      }
    }
  };
  await onProgress(language === "fa"
    ? `${allChatModels.length} مدل گفت‌وگویی و ${nonChatModels.length} مدل غیرگفت‌وگویی پیدا شد. این نوبت حداکثر ۳ مدل را بررسی می‌کند.`
    : `Found ${allChatModels.length} chat models and ${nonChatModels.length} non-chat models. Checking the next batch of up to 3 models...`);
  await Promise.all(Array.from({ length: Math.min(3, chatModels.length) }, () => worker()));
  if (persistenceFailed) throw new Error("Could not persist one or more model test results.");
  const remaining = Math.max(0, chatModels.length - batchCompleted);
  await onProgress(language === "fa"
    ? `آزمایش‌شده: ${completed}/${allChatModels.length}\nموفق: ${passed} | ناموفق: ${failed}\n${remaining > 0 ? "در حال آماده‌سازی دسته بعدی..." : "آزمایش همه مدل‌ها تمام شد."}`
    : `Tested: ${completed}/${allChatModels.length}\nPassed: ${passed} | Failed: ${failed}\n${remaining > 0 ? "Preparing the next batch..." : "All model tests completed."}`);
  return {
    tested: completed,
    passed,
    failed,
    skipped: nonChatModels.length,
    remaining
  };
}

interface ModelTestContinuationPayload {
  chatId: number;
  userId: number;
  keyId: string;
  language: Language;
  progressMessageId: number;
  reportState?: { fingerprint: string; at: number };
}

async function scheduleModelTestContinuation(
  origin: string,
  env: Env,
  payload: ModelTestContinuationPayload
): Promise<void> {
  const continuationRequest = new Request(new URL("/internal/model-tests", origin), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Internal-Task-Token": env.TELEGRAM_WEBHOOK_SECRET
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000)
  });
  // Use a self service binding instead of public fetch to avoid workers.dev
  // same-zone routing restrictions and keep continuation requests internal.
  const response = await env.SELF.fetch(continuationRequest);
  if (!response.ok) {
    const responseDetail = (await response.text()).slice(0, 300);
    throw new Error(`Could not schedule the next model-test batch (HTTP ${response.status}): ${responseDetail}`);
  }
}

async function finalizeModelCatalog(
  env: Env,
  tg: TelegramApi,
  chatId: number,
  keyId: string,
  language: Language,
  progressMessageId: number
): Promise<void> {
  const fa = language === "fa";
  const modelRows = await env.DB.prepare(
    "SELECT m.id, m.model_id, m.display_name, m.status, k.status AS key_status, " +
    "c.capabilities_json, c.confidence FROM models m " +
    "INNER JOIN user_api_keys k ON k.id=m.provider_key_id " +
    "LEFT JOIN model_capabilities c ON c.model_id=m.id " +
    "WHERE m.provider_key_id=? " +
    "ORDER BY CASE WHEN m.status='available' THEN 0 WHEN m.status='unavailable' THEN 1 ELSE 2 END, m.model_id"
  ).bind(keyId).all<StoredModelRow>();

  if (modelRows.results.length) {
    const chatModels = modelRows.results.filter((row) => readCapabilities(row.capabilities_json).canChat);
    const testSummary = {
      passed: chatModels.filter((row) => row.status === "available").length,
      totalChat: chatModels.length,
      failed: chatModels.filter((row) => row.status === "unavailable").length,
      nonChat: modelRows.results.length - chatModels.length
    };
    const firstPageRows = modelRows.results.slice(0, MODEL_PAGE_SIZE);
    await tg.editRichMessage(
      chatId,
      progressMessageId,
      buildModelCatalogMessage(firstPageRows, language, true, modelRows.results.length, 0, testSummary),
      getModelKeyboard(firstPageRows, fa, 0, modelRows.results.length, keyId),
      { waitForCooldown: true, retryOnceAfterRateLimit: true }
    );
  } else {
    await updateLiveReport(
      tg, chatId, progressMessageId, language,
      "done", "done", "done",
      fa
        ? "اتصال تأیید شد، اما ارائه‌دهنده مدلی در فهرست خود برنگرداند."
        : "Connection verified, but the provider returned no models in its model list.",
      0
    );
  }
}

async function runModelTestContinuation(
  env: Env,
  tg: TelegramApi,
  payload: ModelTestContinuationPayload,
  origin: string
): Promise<void> {
  const fa = payload.language === "fa";
  seedTelegramEditState(payload.chatId, payload.progressMessageId, payload.reportState);
  try {
    const savedKey = await env.DB.prepare(
      "SELECT provider_name, base_url, api_key_ciphertext, api_key_iv " +
      "FROM user_api_keys WHERE id=? AND user_id=?"
    ).bind(payload.keyId, payload.userId).first<{
      provider_name: string;
      base_url: string;
      api_key_ciphertext: string;
      api_key_iv: string;
    }>();
    if (!savedKey) throw new Error("The API key was removed before model testing finished.");

    const apiKey = await decryptSecret(
      savedKey.api_key_ciphertext,
      savedKey.api_key_iv,
      env.ENCRYPTION_MASTER_KEY
    );
    const smokeTest = await testDiscoveredModels(
      env,
      savedKey.provider_name,
      savedKey.base_url,
      apiKey,
      payload.keyId,
      payload.language,
      async (detail) => {
        await updateLiveReport(
          tg, payload.chatId, payload.progressMessageId, payload.language,
          "done", "done", "running", detail
        );
      }
    );
    console.log("Model test batch:", {
      provider: savedKey.provider_name,
      tested: smokeTest.tested,
      passed: smokeTest.passed,
      failed: smokeTest.failed,
      remaining: smokeTest.remaining
    });

    if (smokeTest.remaining > 0) {
      const nextPayload: ModelTestContinuationPayload = { ...payload };
      const reportState = getTelegramEditState(payload.chatId, payload.progressMessageId);
      if (reportState) nextPayload.reportState = reportState;
      await scheduleModelTestContinuation(origin, env, nextPayload);
      return;
    }
    await finalizeModelCatalog(
      env, tg, payload.chatId, payload.keyId, payload.language, payload.progressMessageId
    );
  } catch (error) {
    console.error("Model test continuation failed:", error instanceof Error ? error.message : "unknown error");
    await updateLiveReport(
      tg, payload.chatId, payload.progressMessageId, payload.language,
      "done", "done", "failed",
      fa
        ? "آزمایش مدل‌ها متوقف شد. می‌توانی از گزینه تست مجدد API دوباره شروع کنی."
        : "Model testing stopped unexpectedly. You can restart it with Test API.",
    );
  }
}

async function verifyKeyAndReport(
  env: Env,
  tg: TelegramApi,
  chatId: number,
  userId: number,
  keyId: string,
  provider: string,
  baseUrl: string,
  apiKey: string,
  language: Language,
  origin: string
): Promise<void> {
  const fa = language === "fa";
  let progressMessageId: number;

  try {
    const report = await tg.sendRichMessage(
      chatId,
      buildLiveReport(
        language,
        "done",
        "running",
        "waiting",
        fa
          ? "کلید رمزنگاری و ذخیره شد. در حال بررسی اتصال به ارائه‌دهنده..."
          : "The key is encrypted and stored. Checking the provider endpoint..."
      )
    );
    progressMessageId = report.message_id;
  } catch (error) {
    console.error("Could not start live API report:", error instanceof Error ? error.message : "unknown error");
    await tg.sendMessage(chatId, fa
      ? "کلید API ذخیره شد، اما نمایش گزارش زنده ممکن نشد."
      : "The API key was saved, but the live report could not be displayed.");
    return;
  }

  const check = provider === "custom"
    ? await checkCustomProviderAndDiscoverModels(baseUrl, apiKey)
    : provider === "cloudflare"
      ? await checkCloudflareProviderAndDiscoverModels(baseUrl, apiKey)
      : await checkProviderAndDiscoverModels(provider, apiKey);
  if (!check.ok) {
    if (check.issue === "invalid_key") {
      await env.DB.prepare(
        "UPDATE user_api_keys SET status='invalid', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND user_id=?"
      ).bind(keyId, userId).run();
    }

    const detail = check.issue === "invalid_key"
      ? (fa ? "ارائه‌دهنده این کلید را نپذیرفت (خطای 401 یا 403)." : "The provider rejected this API key (HTTP 401/403).")
      : check.issue === "rate_limited"
        ? (fa ? "ارائه‌دهنده محدودیت درخواست اعمال کرد (خطای 429). کلید ذخیره شده است؛ بعداً دوباره امتحان کن." : "The provider rate-limited the check (HTTP 429). The key remains saved; retry later.")
        : check.issue === "invalid_response"
          ? (fa ? "پاسخ فهرست مدل‌های ارائه‌دهنده قابل شناسایی نبود." : "The provider returned an unsupported model-list response.")
          : (fa ? "ارتباط با مسیر فهرست مدل‌های ارائه‌دهنده برقرار نشد. کلید برای تلاش دوباره ذخیره باقی ماند." : "Could not reach the provider model endpoint. The key remains saved for retry.");

    await updateLiveReport(
      tg, chatId, progressMessageId, language,
      "done", "failed", "skipped", detail
    );
    return;
  }

  let centralRouting: Awaited<ReturnType<typeof provisionLiteLLMModels>> | null = null;
  if (provider !== "cloudflare") {
    if (!env.LITELLM_BASE_URL || !env.LITELLM_MASTER_KEY) {
      await updateLiveReport(
        tg, chatId, progressMessageId, language,
        "done", "done", "failed",
        fa
          ? "مسیر مرکزی LiteLLM روی سرور تنظیم نشده است؛ برای جلوگیری از ارسال مستقیم کلید، اتصال فعال نشد."
          : "Central LiteLLM is not configured on the server; the connection was not enabled to prevent direct provider calls."
      );
      return;
    }
    try {
      const existing = await env.DB.prepare(
        "SELECT litellm_team_id, litellm_key_ciphertext, litellm_key_iv FROM user_api_keys WHERE id=? AND user_id=?"
      ).bind(keyId, userId).first<{
        litellm_team_id: string | null;
        litellm_key_ciphertext: string | null;
        litellm_key_iv: string | null;
      }>();
      const existingAliasRows = await env.DB.prepare(
        "SELECT model_id, litellm_model_alias FROM models WHERE provider_key_id=? AND litellm_model_alias IS NOT NULL"
      ).bind(keyId).all<{ model_id: string; litellm_model_alias: string }>();
      let existingVirtualKey: string | undefined;
      if (existing?.litellm_key_ciphertext && existing.litellm_key_iv) {
        try {
          existingVirtualKey = await decryptSecret(
            existing.litellm_key_ciphertext,
            existing.litellm_key_iv,
            env.ENCRYPTION_MASTER_KEY
          );
        } catch (error) {
          console.warn("Stored LiteLLM virtual key could not be decrypted; a replacement key will be requested.",
            error instanceof Error ? error.message : "unknown error");
        }
      }
      centralRouting = await provisionLiteLLMModels(
        env, keyId, provider, baseUrl, apiKey,
        check.models.filter((model) => model.capabilities.canChat).map((model) => ({ id: model.id })),
        {
          teamId: existing?.litellm_team_id ?? undefined,
          virtualKey: existingVirtualKey,
          existingAliases: existingAliasRows.results.map((row) => ({
            modelId: row.model_id,
            alias: row.litellm_model_alias
          })),
          maxNewModels: MAX_NEW_LITELLM_MODELS_PER_VERIFY,
          verifyExisting: true
        }
      );
      if (centralRouting.keyChanged || !existing?.litellm_key_ciphertext || !existing.litellm_key_iv) {
        const encryptedProxyKey = await encryptSecret(centralRouting.virtualKey, env.ENCRYPTION_MASTER_KEY);
        await env.DB.prepare(
          "UPDATE user_api_keys SET litellm_team_id=?, litellm_key_ciphertext=?, litellm_key_iv=? WHERE id=? AND user_id=?"
        ).bind(centralRouting.teamId, encryptedProxyKey.ciphertext, encryptedProxyKey.iv, keyId, userId).run();
      } else if (centralRouting.teamId !== existing.litellm_team_id) {
        await env.DB.prepare(
          "UPDATE user_api_keys SET litellm_team_id=? WHERE id=? AND user_id=?"
        ).bind(centralRouting.teamId, keyId, userId).run();
      }
    } catch (error) {
      console.error("Central LiteLLM provisioning failed:", error instanceof Error ? error.message : "unknown error");
      if (error instanceof LiteLLMProvisionError) {
        try {
          if (error.partial.teamId) {
            await env.DB.prepare("UPDATE user_api_keys SET litellm_team_id=? WHERE id=? AND user_id=?")
              .bind(error.partial.teamId, keyId, userId).run();
          }
          if (error.partial.registeredAliases.length) {
            await env.DB.batch(error.partial.registeredAliases.map((item) => {
              const discovered = check.models.find((model) => model.id === item.modelId);
              return env.DB.prepare(
                "INSERT INTO models (provider_key_id, model_id, display_name, status, last_discovered_at, litellm_model_alias) " +
                "VALUES (?, ?, ?, 'untested', strftime('%Y-%m-%dT%H:%M:%fZ','now'), ?) " +
                "ON CONFLICT(provider_key_id, model_id) DO UPDATE SET litellm_model_alias=excluded.litellm_model_alias"
              ).bind(keyId, item.modelId, discovered?.displayName ?? item.modelId, item.alias);
            }));
          }
        } catch (persistError) {
          console.warn("Could not persist partial LiteLLM provisioning state:",
            persistError instanceof Error ? persistError.message : "unknown error");
        }
      }
      await updateLiveReport(tg, chatId, progressMessageId, language, "done", "done", "failed",
        fa ? "ثبت مدل‌ها در LiteLLM مرکزی ناموفق بود؛ برای جلوگیری از ارسال مستقیم کلید، این اتصال فعال نشد." :
        "Central LiteLLM provisioning failed; this connection was not enabled to avoid bypassing the proxy.");
      return;
    }
  }

  await updateLiveReport(
    tg, chatId, progressMessageId, language,
    "done", "done", "running",
    fa
      ? "ارائه‌دهنده کلید را پذیرفت. در حال ذخیره فهرست مدل‌های شناسایی‌شده..."
      : "Provider accepted the credentials. Saving the discovered model list..."
  );

  try {
    await env.DB.prepare(
      "UPDATE user_api_keys SET status='saved', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND user_id=?"
    ).bind(keyId, userId).run();

    if (check.models.length) {
      const statements = check.models.map((model) =>
        env.DB.prepare(
          "INSERT INTO models (provider_key_id, model_id, display_name, status, last_discovered_at) " +
          "VALUES (?, ?, ?, 'untested', strftime('%Y-%m-%dT%H:%M:%fZ','now')) " +
          "ON CONFLICT(provider_key_id, model_id) DO UPDATE SET display_name=excluded.display_name, " +
          "status='untested', last_discovered_at=excluded.last_discovered_at"
        ).bind(keyId, model.id, model.displayName)
      );
      await env.DB.batch(statements);
      if (centralRouting?.registeredAliases.length) {
        await env.DB.batch(centralRouting.registeredAliases.map((item) => env.DB.prepare(
          "UPDATE models SET litellm_model_alias=? WHERE provider_key_id=? AND model_id=?"
        ).bind(item.alias, keyId, item.modelId)));
      }

      // Remove models no longer advertised by the provider so the report is current.
      const currentModelIds = check.models.map((model) => model.id);
      const placeholders = currentModelIds.map(() => "?").join(", ");
      await env.DB.prepare(
        "DELETE FROM models WHERE provider_key_id=? AND model_id NOT IN (" + placeholders + ")"
      ).bind(keyId, ...currentModelIds).run();

      const storedModels = await env.DB.prepare(
        "SELECT id, model_id FROM models WHERE provider_key_id=?"
      ).bind(keyId).all<{ id: number; model_id: string }>();
      const capabilityStatements = storedModels.results.flatMap((stored) => {
        const discovered = check.models.find((model) => model.id === stored.model_id);
        if (!discovered) return [];
        return [env.DB.prepare(
          "INSERT INTO model_capabilities (model_id, capabilities_json, confidence) VALUES (?, ?, ?) " +
          "ON CONFLICT(model_id) DO UPDATE SET capabilities_json=excluded.capabilities_json, " +
          "confidence=excluded.confidence, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
        ).bind(
          stored.id,
          JSON.stringify(discovered.capabilities),
          discovered.capabilities.confidence
        )];
      });
      if (capabilityStatements.length) await env.DB.batch(capabilityStatements);

      const continuationPayload: ModelTestContinuationPayload = {
        chatId,
        userId,
        keyId,
        language,
        progressMessageId
      };
      const reportState = getTelegramEditState(chatId, progressMessageId);
      if (reportState) continuationPayload.reportState = reportState;
      await scheduleModelTestContinuation(origin, env, continuationPayload);
      return;
    } else {
      await env.DB.prepare(
        "DELETE FROM models WHERE provider_key_id=?"
      ).bind(keyId).run();
    }

    await finalizeModelCatalog(env, tg, chatId, keyId, language, progressMessageId);
  } catch (error) {
    console.error("Saving discovered models failed:", error instanceof Error ? error.message : "unknown error");
    await updateLiveReport(
      tg, chatId, progressMessageId, language,
      "done", "done", "failed",
      fa
        ? "اتصال به ارائه‌دهنده معتبر است، اما ذخیره فهرست مدل‌ها در دیتابیس ناموفق بود."
        : "The provider connection is valid, but saving its model list to the database failed.",
      check.models.length
    );
  }
}

interface EnsuredLiteLLMRouting {
  aliases: Map<string, string>;
  virtualKeys: Map<string, string>;
  errors: Map<string, string>;
}

/**
 * Registers a model on demand when a provider has more chat models than can be
 * provisioned within one Worker invocation's subrequest budget. Reuses the
 * stored LiteLLM team, virtual key and existing model aliases without any
 * management call when they are already present.
 */
async function ensureLiteLLMModelsProvisioned(
  env: Env,
  userId: number,
  providerKeyId: string,
  targetModelIds: string[] = [],
  maxNewModels = Math.max(1, targetModelIds.length)
): Promise<EnsuredLiteLLMRouting> {
  const result: EnsuredLiteLLMRouting = {
    aliases: new Map(),
    virtualKeys: new Map(),
    errors: new Map()
  };
  if (!env.LITELLM_BASE_URL || !env.LITELLM_MASTER_KEY) {
    result.errors.set(providerKeyId, "Central LiteLLM routing is not configured.");
    return result;
  }
  try {
    const keyRow = await env.DB.prepare(
      "SELECT id, provider_name, base_url, api_key_ciphertext, api_key_iv, litellm_team_id, " +
      "litellm_key_ciphertext, litellm_key_iv, status FROM user_api_keys WHERE id=? AND user_id=?"
    ).bind(providerKeyId, userId).first<{
      id: string;
      provider_name: string;
      base_url: string;
      api_key_ciphertext: string;
      api_key_iv: string;
      litellm_team_id: string | null;
      litellm_key_ciphertext: string | null;
      litellm_key_iv: string | null;
      status: string;
    }>();
    if (!keyRow) {
      result.errors.set(providerKeyId, "API key not found.");
      return result;
    }
    if (keyRow.provider_name === "cloudflare" || keyRow.provider_name === "litellm") return result;
    if (keyRow.status !== "saved") {
      result.errors.set(providerKeyId, "API key is not verified.");
      return result;
    }

    const rows = await env.DB.prepare(
      "SELECT m.model_id, m.litellm_model_alias, c.capabilities_json FROM models m " +
      "LEFT JOIN model_capabilities c ON c.model_id=m.id WHERE m.provider_key_id=?"
    ).bind(providerKeyId).all<{
      model_id: string;
      litellm_model_alias: string | null;
      capabilities_json: string | null;
    }>();
    const chatModelIds = rows.results
      .filter((row) => readCapabilities(row.capabilities_json).canChat)
      .map((row) => row.model_id);
    // Target models go first so they are registered within the bounded batch.
    const orderedModelIds = [...new Set([...targetModelIds, ...chatModelIds])];
    const orderedSet = new Set(orderedModelIds);
    const existingAliasMap = new Map<string, string>();
    const existingAliases: Array<{ modelId: string; alias: string }> = [];
    for (const row of rows.results) {
      if (row.litellm_model_alias && orderedSet.has(row.model_id)) {
        existingAliasMap.set(row.model_id, row.litellm_model_alias);
        existingAliases.push({ modelId: row.model_id, alias: row.litellm_model_alias });
      }
    }

    const upstreamKey = await decryptSecret(keyRow.api_key_ciphertext, keyRow.api_key_iv, env.ENCRYPTION_MASTER_KEY);
    let existingVirtualKey: string | undefined;
    if (keyRow.litellm_key_ciphertext && keyRow.litellm_key_iv) {
      try {
        existingVirtualKey = await decryptSecret(
          keyRow.litellm_key_ciphertext,
          keyRow.litellm_key_iv,
          env.ENCRYPTION_MASTER_KEY
        );
      } catch (error) {
        console.warn("Stored LiteLLM virtual key could not be decrypted; a replacement key will be requested.",
          error instanceof Error ? error.message : "unknown error");
      }
    }

    const missingTargets = targetModelIds.filter((id) => !existingAliasMap.has(id));
    const effectiveMaxNew = missingTargets.length > 0
      ? Math.min(25, Math.max(maxNewModels, missingTargets.length))
      : 0;
    const provisioned = await provisionLiteLLMModels(
      env,
      providerKeyId,
      keyRow.provider_name,
      keyRow.base_url,
      upstreamKey,
      orderedModelIds.map((id) => ({ id })),
      {
        teamId: keyRow.litellm_team_id ?? undefined,
        virtualKey: existingVirtualKey,
        existingAliases,
        maxNewModels: effectiveMaxNew,
        verifyExisting: false
      }
    );

    if (provisioned.keyChanged || !keyRow.litellm_key_ciphertext || !keyRow.litellm_key_iv) {
      const encrypted = await encryptSecret(provisioned.virtualKey, env.ENCRYPTION_MASTER_KEY);
      await env.DB.prepare(
        "UPDATE user_api_keys SET litellm_team_id=?, litellm_key_ciphertext=?, litellm_key_iv=? WHERE id=? AND user_id=?"
      ).bind(provisioned.teamId, encrypted.ciphertext, encrypted.iv, providerKeyId, userId).run();
    } else if (provisioned.teamId !== keyRow.litellm_team_id) {
      await env.DB.prepare(
        "UPDATE user_api_keys SET litellm_team_id=? WHERE id=? AND user_id=?"
      ).bind(provisioned.teamId, providerKeyId, userId).run();
    }
    if (provisioned.registeredAliases.length) {
      await env.DB.batch(provisioned.registeredAliases.map((item) => env.DB.prepare(
        "UPDATE models SET litellm_model_alias=? WHERE provider_key_id=? AND model_id=?"
      ).bind(item.alias, providerKeyId, item.modelId)));
      for (const item of provisioned.registeredAliases) {
        existingAliasMap.set(item.modelId, item.alias);
      }
    }
    for (const [modelId, alias] of existingAliasMap) {
      if (orderedSet.has(modelId)) {
        result.aliases.set(providerKeyId + ":" + modelId, alias);
      }
    }
    result.virtualKeys.set(providerKeyId, provisioned.virtualKey);
  } catch (error) {
    if (error instanceof LiteLLMProvisionError) {
      try {
        if (error.partial.teamId) {
          await env.DB.prepare("UPDATE user_api_keys SET litellm_team_id=? WHERE id=? AND user_id=?")
            .bind(error.partial.teamId, providerKeyId, userId).run();
        }
        if (error.partial.registeredAliases.length) {
          await env.DB.batch(error.partial.registeredAliases.map((item) => env.DB.prepare(
            "UPDATE models SET litellm_model_alias=? WHERE provider_key_id=? AND model_id=?"
          ).bind(item.alias, providerKeyId, item.modelId)));
        }
      } catch (persistError) {
        console.warn("Could not persist partial LiteLLM provisioning state:",
          persistError instanceof Error ? persistError.message : "unknown error");
      }
    }
    console.warn("Lazy LiteLLM provisioning failed:",
      error instanceof Error ? error.message : "unknown error");
    result.errors.set(providerKeyId, error instanceof Error ? error.message : "LiteLLM provisioning failed.");
  }
  return result;
}

interface ChatModelRecord {
  id: number;
  model_id: string;
  display_name: string | null;
  provider_key_id: string;
  provider_name: string;
  base_url: string;
  key_status: string;
  capabilities_json: string | null;
  litellm_model_alias?: string | null;
  litellm_key_ciphertext?: string | null;
  litellm_key_iv?: string | null;
}

interface RankedChatModel extends ChatModelRecord {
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

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Converts known provider catalogue prices to USD per million tokens.
 * OpenRouter publishes raw USD-per-token decimals; other formats must
 * explicitly state their 1K/1M unit before they are trusted.
 */
function parseUsdPerMillion(price: string | undefined, provider: string): number | undefined {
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

function getModelRates(capabilitiesJson: string | null, provider: string) {
  const caps = readCapabilities(capabilitiesJson);
  const input = parseUsdPerMillion(caps.promptPrice, provider);
  const output = parseUsdPerMillion(caps.completionPrice, provider);
  return input !== undefined && output !== undefined ? { input, output } : null;
}

function estimateModelCost(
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

function scoreChatModel(row: Omit<RankedChatModel, "route_score">): number {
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

async function rankChatModels(
  env: Env,
  userId: number,
  excludedProviderKeyId?: string,
  excludedModelId?: string,
  requiredImageCount = 0
): Promise<RankedChatModel[]> {
  const result = await env.DB.prepare(
    "SELECT m.id, m.model_id, m.display_name, m.provider_key_id, k.provider_name, " +
    "k.base_url, k.status AS key_status, k.api_key_ciphertext, k.api_key_iv, k.litellm_key_ciphertext, k.litellm_key_iv, m.litellm_model_alias, c.capabilities_json, " +
    "(SELECT AVG(ul.latency_ms) FROM usage_logs ul WHERE ul.provider_key_id=k.id AND ul.model_id=m.model_id " +
    "AND ul.request_status='success' AND ul.latency_ms IS NOT NULL) AS avg_latency_ms, " +
    "(SELECT AVG(CASE WHEN ul.request_status='success' THEN 1.0 ELSE 0.0 END) FROM usage_logs ul " +
    "WHERE ul.provider_key_id=k.id AND ul.model_id=m.model_id) AS usage_reliability, " +
    "(SELECT AVG(mt.latency_ms) FROM model_tests mt WHERE mt.model_id=m.id AND mt.status='passed') AS test_latency_ms, " +
    "(SELECT AVG(CASE WHEN mt.status='passed' THEN 1.0 ELSE 0.0 END) FROM model_tests mt WHERE mt.model_id=m.id) AS test_reliability " +
    "FROM models m INNER JOIN user_api_keys k ON k.id=m.provider_key_id " +
    "LEFT JOIN model_capabilities c ON c.model_id=m.id " +
    "WHERE k.user_id=? AND k.status='saved' AND m.status='available' " +
    "AND (? IS NULL OR NOT (k.id=? AND m.model_id=?)) " +
    "ORDER BY m.id DESC LIMIT 150"
  ).bind(
    userId,
    excludedProviderKeyId ?? null,
    excludedProviderKeyId ?? null,
    excludedModelId ?? null
  ).all<{
    id: number;
    model_id: string;
    display_name: string | null;
    provider_key_id: string;
    provider_name: string;
    base_url: string;
    key_status: string;
    api_key_ciphertext: string;
    api_key_iv: string;
    litellm_key_ciphertext: string | null;
    litellm_key_iv: string | null;
    litellm_model_alias: string | null;
    capabilities_json: string | null;
    avg_latency_ms: number | null;
    usage_reliability: number | null;
    test_latency_ms: number | null;
    test_reliability: number | null;
  }>();

  return result.results
    .filter((row) => {
      const caps = readCapabilities(row.capabilities_json);
      return caps.canChat &&
        (requiredImageCount === 0 || (
          caps.inputModalities.includes("image") &&
          requiredImageCount <= (caps.maxImagesPerRequest ?? 3)
        ));
    })
    .map((row) => {
      const candidate = { ...row, route_score: 0 };
      candidate.route_score = scoreChatModel(candidate);
      return candidate;
    })
    .sort((a, b) => b.route_score - a.route_score);
}

async function logModelRequest(
  env: Env,
  userId: number,
  model: {
    provider_key_id: string;
    model_id: string;
    provider_name: string;
    capabilities_json: string | null;
  },
  status: "success" | "failed",
  latencyMs: number,
  inputTokens?: number,
  outputTokens?: number,
  usedFallback = false
): Promise<void> {
  const cost = status === "success"
    ? estimateModelCost(model.capabilities_json, model.provider_name, inputTokens, outputTokens)
    : null;
  try {
    await env.DB.prepare(
      "INSERT INTO usage_logs " +
      "(user_id, provider_key_id, model_id, input_tokens, output_tokens, estimated_cost, latency_ms, request_status, cost_source, used_fallback) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      userId,
      model.provider_key_id,
      model.model_id,
      inputTokens ?? null,
      outputTokens ?? null,
      cost?.cost ?? null,
      Math.max(0, Math.floor(latencyMs)),
      status,
      cost?.source ?? null,
      usedFallback ? 1 : 0
    ).run();
  } catch (error) {
    // Metrics must never turn a successful model response into a failed chat.
    console.warn("Could not save model usage metrics:", error instanceof Error ? error.message : "unknown error");
  }
}

function shouldTryFallback(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/HTTP\s+(401|403)\b/i.test(message)) return false;
  return /HTTP\s+(404|408|409|425|429|5\d\d)\b|timeout|timed out|could not be reached|provider returned an unreadable response|model returned no text/i.test(message);
}

async function startModelChat(
  env: Env,
  tg: TelegramApi,
  chatId: number,
  userId: number,
  modelRowId: number,
  language: Language
): Promise<void> {
  const fa = language === "fa";
  const model = await env.DB.prepare(
    "SELECT m.id, m.model_id, m.display_name, m.provider_key_id, k.provider_name, " +
    "k.base_url, k.status AS key_status, k.litellm_key_ciphertext, k.litellm_key_iv, " +
    "m.litellm_model_alias, c.capabilities_json " +
    "FROM models m INNER JOIN user_api_keys k ON k.id=m.provider_key_id " +
    "LEFT JOIN model_capabilities c ON c.model_id=m.id " +
    "WHERE m.id=? AND k.user_id=?"
  ).bind(modelRowId, userId).first<ChatModelRecord>();

  if (!model) {
    await tg.sendMessage(chatId, fa ? "این مدل برای حساب تو پیدا نشد." : "This model was not found for your account.");
    return;
  }
  if (model.key_status !== "saved") {
    await tg.sendMessage(chatId, fa
      ? "کلید این ارائه‌دهنده معتبر نیست یا نیاز به بررسی مجدد دارد. ابتدا API را دوباره تست کن."
      : "This provider key is not currently verified. Test the API again first.");
    return;
  }

  const capabilities = readCapabilities(model.capabilities_json);
  if (!capabilities.canChat) {
    const input = joinLabels(capabilities.inputModalities, fa);
    const output = joinLabels(capabilities.outputModalities, fa);
    await tg.sendMessage(chatId, fa
      ? "این مدل برای گفتگوی متنی مناسب نیست.\nورودی: " + input + "\nخروجی: " + output
      : "This model is not suitable for text chat.\nInput: " + input + "\nOutput: " + output);
    return;
  }
  if (!["openai", "gemini", "anthropic", "deepseek", "openrouter", "groq", "custom", "litellm", "cloudflare"].includes(model.provider_name)) {
    await tg.sendMessage(chatId, fa
      ? "گفتگو با این ارائه‌دهنده هنوز فعال نشده است."
      : "Chat is not enabled for this provider yet.");
    return;
  }

  if (model.provider_name !== "cloudflare" &&
      (!model.litellm_model_alias || !model.litellm_key_ciphertext || !model.litellm_key_iv)) {
    const routing = await ensureLiteLLMModelsProvisioned(
      env, userId, model.provider_key_id, [model.model_id], 1
    );
    const provisioningError = routing.errors.get(model.provider_key_id);
    if (provisioningError) {
      await tg.sendMessage(chatId, fa
        ? "آماده‌سازی این مدل در LiteLLM مرکزی ناموفق بود: " + provisioningError.slice(0, 250)
        : "Could not prepare this model in the central LiteLLM proxy: " + provisioningError.slice(0, 250));
      return;
    }
  }

  await env.DB.prepare(
    "UPDATE conversations SET status='archived', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
    "WHERE user_id=? AND status='active'"
  ).bind(userId).run();

  const conversationId = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO conversations (id, user_id, provider_key_id, provider_name, model_id, title, status) " +
    "VALUES (?, ?, ?, ?, ?, ?, 'active')"
  ).bind(
    conversationId,
    userId,
    model.provider_key_id,
    model.provider_name,
    model.model_id,
    model.display_name || model.model_id
  ).run();

  const thinkingSupported = capabilities.supportedParameters.includes("reasoning_effort");
  const chatKeyboard: Record<string, unknown>[][] = [];
  if (thinkingSupported) chatKeyboard.push([
    { text: fa ? "🧠 تفکر: خاموش" : "🧠 Thinking: Off", callback_data: "chat:thinking:off" },
    { text: fa ? "کم" : "Low", callback_data: "chat:thinking:low" },
    { text: fa ? "متوسط" : "Medium", callback_data: "chat:thinking:normal" },
    { text: fa ? "زیاد" : "High", callback_data: "chat:thinking:high" }
  ]);
  chatKeyboard.push([
    { text: fa ? "⏹ پایان گفتگو" : "⏹ End chat", callback_data: "chat:stop" },
    { text: fa ? "🧠 انتخاب مدل دیگر" : "🧠 Choose another model", callback_data: "models:list" }
  ]);
  await tg.sendMessage(
    chatId,
    (fa ? "💬 گفتگو با مدل فعال شد: " : "💬 Chat started with: ") +
      (model.display_name || model.model_id) +
      (fa ? "\nپیامت را بفرست. برای پایان گفتگو /exit را ارسال کن." : "\nSend a message. Send /exit to end this chat.") +
      (thinkingSupported ? (fa ? "\nسطح تفکر را از گزینه‌های زیر انتخاب کن؛ حالت پیش‌فرض خاموش است." : "\nChoose a thinking level below; it is off by default.") : ""),
    { inline_keyboard: chatKeyboard }
  );
}

function splitTelegramText(value: string, limit = 3800): string[] {
  const chunks: string[] = [];
  let remaining = value.trim();
  while (remaining.length > limit) {
    let splitAt = remaining.lastIndexOf("\n", limit);
    if (splitAt < Math.floor(limit * 0.55)) splitAt = limit;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks.length ? chunks : [" "];
}

async function handleActiveChatMessage(
  env: Env,
  tg: TelegramApi,
  chatId: number,
  userId: number,
  message: TelegramMessage,
  language: Language
): Promise<boolean> {
  let textValue = message.text ?? message.caption ?? "";
  const conversation = await env.DB.prepare(
    "SELECT c.id, c.model_id, c.provider_name, c.provider_key_id, c.thinking_level, k.base_url, " +
    "k.api_key_ciphertext, k.api_key_iv, k.litellm_key_ciphertext, k.litellm_key_iv, " +
    "m.litellm_model_alias, k.status AS key_status, mc.capabilities_json " +
    "FROM conversations c INNER JOIN user_api_keys k ON k.id=c.provider_key_id " +
    "LEFT JOIN models m ON m.provider_key_id=c.provider_key_id AND m.model_id=c.model_id " +
    "LEFT JOIN model_capabilities mc ON mc.model_id=m.id " +
    "WHERE c.user_id=? AND c.status='active' ORDER BY c.updated_at DESC LIMIT 1"
  ).bind(userId).first<{
    id: string;
    model_id: string;
    provider_name: string;
    provider_key_id: string;
    base_url: string;
    api_key_ciphertext: string;
    api_key_iv: string;
    litellm_key_ciphertext: string | null;
    litellm_key_iv: string | null;
    litellm_model_alias: string | null;
    key_status: string;
    capabilities_json: string | null;
    thinking_level: "low" | "normal" | "high" | null;
  }>();

  if (!conversation) return false;
  if (conversation.key_status !== "saved") {
    await env.DB.prepare(
      "UPDATE conversations SET status='archived' WHERE id=? AND user_id=?"
    ).bind(conversation.id, userId).run();
    await tg.sendMessage(chatId, language === "fa"
      ? "کلید API این گفتگو معتبر نیست. گفتگو بسته شد؛ ابتدا کلید را دوباره بررسی کن."
      : "The API key for this chat is not verified. The chat has been closed; verify the key first.");
    return true;
  }

  const capabilities = readCapabilities(conversation.capabilities_json);
  const photo = message.photo?.length ? message.photo[message.photo.length - 1] : undefined;
  const document = message.document;
  const documentMime = (document?.mime_type ?? "").toLowerCase();
  const documentName = (document?.file_name ?? "").toLowerCase();
  const imageDocument = !!document && (
    documentMime.startsWith("image/") ||
    /\.(png|jpe?g|webp)$/i.test(documentName)
  );
  const hasImage = !!photo || imageDocument;
  const attachments: ChatAttachment[] = [];
  let imageReference: { fileId: string; mimeType: string } | undefined;

  if (hasImage) {
    if (!capabilities.inputModalities.includes("image")) {
      await tg.sendMessage(chatId, language === "fa"
        ? "این مدل ورودی تصویر را پشتیبانی نمی‌کند. قابلیت‌های ورودی آن را در جدول مدل‌ها ببین."
        : "This model does not support image input. Check its input modalities in the model table.");
      return true;
    }

    const fileId = photo?.file_id ?? document?.file_id;
    const mimeType = photo
      ? "image/jpeg"
      : documentMime.startsWith("image/")
        ? documentMime
        : documentName.endsWith(".png") ? "image/png"
          : documentName.endsWith(".webp") ? "image/webp" : "image/jpeg";
    if (!fileId || !["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
      await tg.sendMessage(chatId, language === "fa"
        ? "فرمت تصویر پشتیبانی نمی‌شود. تصویر را با فرمت JPG، PNG یا WebP بفرست."
        : "Unsupported image format. Send a JPG, PNG, or WebP image.");
      return true;
    }

    const maxBytes = Math.min(capabilities.maxImageBytes ?? (10 * 1024 * 1024), 19 * 1024 * 1024);
    const declaredSize = photo?.file_size ?? document?.file_size;
    if (typeof declaredSize === "number" && declaredSize > maxBytes) {
      await tg.sendMessage(chatId, language === "fa"
        ? "حجم تصویر از حد مجاز این مدل بیشتر است."
        : "The image exceeds this model's upload size limit.");
      return true;
    }
    try {
      const file = await tg.downloadFileAsBase64(fileId, maxBytes);
      attachments.push({ mimeType, dataBase64: file.dataBase64 });
      imageReference = { fileId, mimeType };
      if (!textValue.trim()) {
        textValue = language === "fa" ? "لطفاً این تصویر را بررسی و توصیف کن." : "Please inspect and describe this image.";
      }
    } catch (error) {
      await tg.sendMessage(chatId, language === "fa"
        ? "دریافت تصویر از تلگرام ناموفق بود: " + (error instanceof Error ? error.message : "خطای ناشناخته")
        : "Could not retrieve the image from Telegram: " + (error instanceof Error ? error.message : "Unknown error"));
      return true;
    }
  } else if (document) {
    await tg.sendMessage(chatId, language === "fa"
      ? "در حال حاضر در این گفتگو فقط فایل‌های تصویری پشتیبانی‌شده توسط مدل قابل ارسال هستند."
      : "This chat currently forwards only image files supported by the selected model.");
    return true;
  }

  const storedText = textValue + (imageReference
    ? (textValue ? "\n" : "") + "[TG_IMAGE|" + imageReference.mimeType + "|" + encodeURIComponent(imageReference.fileId) + "]"
    : "");
  const messageId = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO messages (id, conversation_id, role, content) VALUES (?, ?, 'user', ?)"
  ).bind(messageId, conversation.id, storedText).run();

  const historyResult = await env.DB.prepare(
    "SELECT role, content FROM messages WHERE conversation_id=? ORDER BY created_at DESC LIMIT 20"
  ).bind(conversation.id).all<{ role: "user" | "assistant"; content: string }>();
  const imageReferences: Array<{ turnIndex: number; fileId: string; mimeType: string }> = [];
  const history: ChatTurn[] = historyResult.results.reverse().map((row, turnIndex) => ({
    role: row.role,
    content: row.content.replace(/\[TG_IMAGE\|([^|]+)\|([^\]]+)\]/g, (_match, mimeType: string, encodedFileId: string) => {
      imageReferences.push({ turnIndex, mimeType, fileId: decodeURIComponent(encodedFileId) });
      return "";
    }).trim()
  }));

  // Keep the most recent images in context for follow-up questions without storing binary files in D1.
  let remainingImages = capabilities.maxImagesPerRequest ?? 3;
  for (let i = imageReferences.length - 1; i >= 0 && remainingImages > 0; i--) {
    const reference = imageReferences[i];
    if (!reference) continue;
    const turn = history[reference.turnIndex];
    if (!turn) continue;
    if (imageReference && reference.turnIndex === history.length - 1 &&
        reference.fileId === imageReference.fileId && attachments.length) {
      turn.attachments = attachments;
      remainingImages--;
      continue;
    }
    try {
      const previousImage = await tg.downloadFileAsBase64(
        reference.fileId,
        Math.min(capabilities.maxImageBytes ?? (10 * 1024 * 1024), 19 * 1024 * 1024)
      );
      turn.attachments = [...(turn.attachments ?? []), {
        mimeType: reference.mimeType,
        dataBase64: previousImage.dataBase64
      }];
      remainingImages--;
    } catch (error) {
      console.warn("A previous chat image could not be restored:", error instanceof Error ? error.message : "unknown error");
    }
  }

  const maxOutputTokens = Math.max(64, Math.min(capabilities.maxOutputTokens ?? 1200, 1200));
  const optimized = compactChatHistory(history, {
    contextWindow: capabilities.contextWindow,
    maxOutputTokens,
    maxTurns: 12
  });
  const requestHistory = optimized.history;
  if (!requestHistory.length) {
    await tg.sendMessage(chatId, language === "fa"
      ? "این پیام یا تصویر از بودجه ورودی مدل انتخاب‌شده بزرگ‌تر است. لطفاً تصویر کوچک‌تری بفرست یا پیام را کوتاه‌تر کن."
      : "This message or image exceeds the selected model's input budget. Send a smaller image or shorten the message.");
    return true;
  }
  // Compaction savings are recorded only once a reply actually succeeds (cache hit
  // or provider response), so failed requests do not inflate saved tokens.
  let compactionTokensSaved = optimized.estimatedTokensSaved;
  let compactionModelId = conversation.model_id;
  if (optimized.droppedTurns > 0) {
    console.log("Prompt context optimized:", {
      model: conversation.model_id,
      droppedTurns: optimized.droppedTurns,
      estimatedTokensBefore: optimized.originalEstimatedInputTokens,
      estimatedTokensAfter: optimized.estimatedInputTokens,
      estimatedTokensSaved: optimized.estimatedTokensSaved
    });
  }

  let cacheKey: string | null = null;
  const hasAttachments = requestHistory.some((turn) => (turn.attachments?.length ?? 0) > 0);
  if (!conversation.thinking_level && !hasAttachments) {
    try {
      cacheKey = await createChatCacheKey({
        userId,
        providerKeyId: conversation.provider_key_id,
        provider: conversation.provider_name,
        modelId: conversation.model_id,
        language,
        maxOutputTokens,
        history: requestHistory
      });
    } catch (error) {
      console.warn("Could not create chat cache key:", error instanceof Error ? error.message : "unknown error");
    }
  } else {
    await logOptimizationMetric(
      env,
      userId,
      conversation.model_id,
      conversation.thinking_level ? "cache_bypass_thinking" : "cache_bypass_attachment"
    );
  }

  const progress = await tg.sendMessage(
    chatId,
    language === "fa" ? "⏳ در حال دریافت پاسخ از مدل..." : "⏳ Waiting for the model..."
  );

  try {
    const cached = cacheKey
      ? await readChatResponseCache(env.DB, cacheKey, userId)
      : null;
    let responseText = "";
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    const cacheHit = !!cached;
    // A miss is meaningful only when the cache was eligible and actually queried.
    // Thinking requests and image requests intentionally bypass the response cache;
    // counting them as misses would inflate the miss rate and mislead the admin report.
    if (cacheKey) {
      await logOptimizationMetric(
        env,
        userId,
        conversation.model_id,
        cacheHit ? "cache_hit" : "cache_miss",
        cacheHit ? ((cached?.input_tokens ?? 0) + (cached?.output_tokens ?? 0)) : 0,
        cacheHit
          ? estimateModelCost(conversation.capabilities_json, conversation.provider_name,
              cached?.input_tokens ?? undefined, cached?.output_tokens ?? undefined)?.cost ?? 0
          : 0
      );
    }
    let usedProviderName = conversation.provider_name;
    let usedModelId = conversation.model_id;
    let usedProviderKeyId = conversation.provider_key_id;
    let usedFallback = false;

    if (cached) {
      responseText = cached.response_text;
      console.log("Exact chat response cache hit:", {
        provider: conversation.provider_name,
        model: conversation.model_id
      });
    } else {
      let result: Awaited<ReturnType<typeof generateTextReply>> | null = null;
      let lastError: unknown;
      const primaryStartedAt = Date.now();
      try {
        const isCloudflareModel = conversation.provider_name === "cloudflare";
        if (!isCloudflareModel && !env.LITELLM_BASE_URL) {
          throw new Error("Central LiteLLM routing is not configured.");
        }
        let requestKey: string;
        let requestModelId: string;
        if (isCloudflareModel) {
          requestKey = await decryptSecret(conversation.api_key_ciphertext, conversation.api_key_iv, env.ENCRYPTION_MASTER_KEY);
          requestModelId = conversation.model_id;
        } else {
          let modelAlias = conversation.litellm_model_alias;
          let virtualKey: string | null = null;
          if (!modelAlias || !conversation.litellm_key_ciphertext || !conversation.litellm_key_iv) {
            const routing = await ensureLiteLLMModelsProvisioned(
              env, userId, conversation.provider_key_id, [conversation.model_id], 1
            );
            const provisioningError = routing.errors.get(conversation.provider_key_id);
            if (provisioningError) {
              throw new Error("This model could not be provisioned in the central LiteLLM proxy: " + provisioningError);
            }
            modelAlias = routing.aliases.get(conversation.provider_key_id + ":" + conversation.model_id) ?? modelAlias;
            virtualKey = routing.virtualKeys.get(conversation.provider_key_id) ?? null;
          }
          if (!modelAlias) {
            throw new Error("This model has not been provisioned in the central LiteLLM proxy. Reconnect its provider API key and run model discovery again.");
          }
          if (!virtualKey) {
            if (!conversation.litellm_key_ciphertext || !conversation.litellm_key_iv) {
              throw new Error("This model has not been provisioned in the central LiteLLM proxy. Reconnect its provider API key and run model discovery again.");
            }
            virtualKey = await decryptSecret(
              conversation.litellm_key_ciphertext, conversation.litellm_key_iv, env.ENCRYPTION_MASTER_KEY
            );
          }
          requestKey = virtualKey;
          requestModelId = modelAlias;
        }
        result = await generateTextReply(
          isCloudflareModel ? "cloudflare" : "litellm",
          isCloudflareModel ? conversation.base_url : env.LITELLM_BASE_URL!.replace(/\/+$/, "") + "/v1",
          requestKey,
          requestModelId,
          requestHistory,
          language,
          maxOutputTokens,
          45000,
          conversation.thinking_level === "normal" ? "medium" :
            conversation.thinking_level ?? undefined
        );
        await logModelRequest(
          env, userId, {
            provider_key_id: conversation.provider_key_id,
            model_id: conversation.model_id,
            provider_name: conversation.provider_name,
            capabilities_json: conversation.capabilities_json
          },
          "success",
          Date.now() - primaryStartedAt,
          result.inputTokens,
          result.outputTokens
        );
      } catch (error) {
        lastError = error;
        await logModelRequest(
          env, userId, {
            provider_key_id: conversation.provider_key_id,
            model_id: conversation.model_id,
            provider_name: conversation.provider_name,
            capabilities_json: conversation.capabilities_json
          },
          "failed",
          Date.now() - primaryStartedAt
        );
      }

      if (!result && shouldTryFallback(lastError)) {
        await tg.editMessageText(chatId, progress.message_id, language === "fa"
          ? "⚠️ مدل فعلی پاسخ نداد؛ در حال امتحان مدل‌های جایگزین متصل به حساب تو..."
          : "⚠️ The selected model failed. Trying your other verified chat models...");
        const imageCount = requestHistory.reduce(
          (sum, turn) => sum + (turn.attachments?.length ?? 0), 0
        );
        const backups = await rankChatModels(
          env,
          userId,
          conversation.provider_key_id,
          conversation.model_id,
          imageCount
        );
        const fallbackCandidates = backups.slice(0, 3);
        const preparedFallbacks = new Map<number, { alias: string; virtualKey: string }>();
        const missingByKey = new Map<string, string[]>();
        for (const backup of fallbackCandidates) {
          if (backup.provider_name === "cloudflare") continue;
          if (!backup.litellm_key_ciphertext || !backup.litellm_key_iv || !backup.litellm_model_alias) {
            const modelIds = missingByKey.get(backup.provider_key_id) ?? [];
            if (!modelIds.includes(backup.model_id)) modelIds.push(backup.model_id);
            missingByKey.set(backup.provider_key_id, modelIds);
          }
        }
        for (const [providerKeyId, modelIds] of missingByKey) {
          const routing = await ensureLiteLLMModelsProvisioned(
            env, userId, providerKeyId, modelIds, Math.min(modelIds.length, 3)
          );
          const virtualKey = routing.virtualKeys.get(providerKeyId);
          if (!virtualKey) continue;
          for (const backup of fallbackCandidates) {
            if (backup.provider_key_id !== providerKeyId) continue;
            const alias = routing.aliases.get(providerKeyId + ":" + backup.model_id) ?? backup.litellm_model_alias;
            if (alias) preparedFallbacks.set(backup.id, { alias, virtualKey });
          }
        }
        for (const backup of fallbackCandidates) {
          const attemptStartedAt = Date.now();
          try {
            if (!env.LITELLM_BASE_URL) continue;
            const prepared = preparedFallbacks.get(backup.id);
            const backupAlias = prepared?.alias ?? backup.litellm_model_alias;
            if (!backupAlias) continue;
            let backupRequestKey = prepared?.virtualKey ?? null;
            if (!backupRequestKey) {
              if (!backup.litellm_key_ciphertext || !backup.litellm_key_iv) continue;
              backupRequestKey = await decryptSecret(
                backup.litellm_key_ciphertext, backup.litellm_key_iv, env.ENCRYPTION_MASTER_KEY
              );
            }
            const backupCapabilities = readCapabilities(backup.capabilities_json);
            const backupMaxOutput = Math.max(
              64,
              Math.min(backupCapabilities.maxOutputTokens ?? 1200, 1200)
            );
            const backupOptimized = compactChatHistory(history, {
              contextWindow: backupCapabilities.contextWindow,
              maxOutputTokens: backupMaxOutput,
              maxTurns: 12
            });
            const backupHistory = backupOptimized.history;
            if (!backupHistory.length) continue;
            const backupResult = await generateTextReply(
              "litellm",
              env.LITELLM_BASE_URL.replace(/\/+$/, "") + "/v1",
              backupRequestKey,
              backupAlias,
              backupHistory,
              language,
              backupMaxOutput,
              45000,
              backupCapabilities.supportedParameters.includes("reasoning_effort")
                ? (conversation.thinking_level === "normal" ? "medium" : conversation.thinking_level ?? undefined)
                : undefined
            );
            await logModelRequest(
              env, userId, {
                provider_key_id: backup.provider_key_id,
                model_id: backup.model_id,
                provider_name: backup.provider_name,
                capabilities_json: backup.capabilities_json
              },
              "success",
              Date.now() - attemptStartedAt,
              backupResult.inputTokens,
              backupResult.outputTokens,
              true
            );
            result = backupResult;
            usedProviderName = backup.provider_name;
            usedModelId = backup.model_id;
            usedProviderKeyId = backup.provider_key_id;
            usedFallback = true;
            compactionTokensSaved = backupOptimized.estimatedTokensSaved;
            compactionModelId = backup.model_id;
            break;
          } catch (backupError) {
            lastError = backupError;
            await logModelRequest(
              env, userId, {
                provider_key_id: backup.provider_key_id,
                model_id: backup.model_id,
                provider_name: backup.provider_name,
                capabilities_json: backup.capabilities_json
              },
              "failed",
              Date.now() - attemptStartedAt,
              undefined,
              undefined,
              true
            );
          }
        }
      }

      if (!result) throw lastError instanceof Error ? lastError : new Error("The model request failed.");
      responseText = result.text;
      inputTokens = result.inputTokens;
      outputTokens = result.outputTokens;

      if (cacheKey && !usedFallback) {
        await writeChatResponseCache(env.DB, cacheKey, userId, conversation.provider_key_id, result);
      }
    }

    if (compactionTokensSaved > 0) {
      await logOptimizationMetric(env, userId, compactionModelId, "history_compaction", compactionTokensSaved);
    }

    await env.DB.prepare(
      "INSERT INTO messages (id, conversation_id, role, content) VALUES (?, ?, 'assistant', ?)"
    ).bind(crypto.randomUUID(), conversation.id, responseText).run();
    await env.DB.prepare(
      "UPDATE conversations SET provider_key_id=?, provider_name=?, model_id=?, " +
      "updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND user_id=?"
    ).bind(
      usedProviderKeyId,
      usedProviderName,
      usedModelId,
      conversation.id,
      userId
    ).run();

    const [firstChunk, ...remainingChunks] = splitTelegramText(responseText);
    if (firstChunk !== undefined) {
      const finalText = usedFallback
        ? (language === "fa" ? "✅ پاسخ از مدل جایگزین دریافت شد.\n\n" : "✅ Replied using a fallback model.\n\n") + firstChunk
        : firstChunk;
      await tg.editMessageText(chatId, progress.message_id, finalText);
      for (const chunk of remainingChunks) {
        await tg.sendMessage(chatId, chunk);
      }
    }
  } catch (error) {
    console.error("Model chat request failed:", error instanceof Error ? error.message : "unknown error");
    const detail = error instanceof Error ? error.message.slice(0, 350) : "Unknown provider error";
    await tg.editMessageText(
      chatId,
      progress.message_id,
      (language === "fa" ? "❌ دریافت پاسخ از مدل ناموفق بود. " : "❌ Model request failed. ") + detail
    );
  }
  return true;
}

async function sendImageModelCatalog(
  env: Env, tg: TelegramApi, chatId: number, messageId: number, userId: number, language: Language
): Promise<void> {
  const fa = language === "fa";
  const result = await env.DB.prepare(
    "SELECT m.id, m.model_id, m.display_name, m.status, c.capabilities_json, " +
    "CASE WHEN pref.model_id=m.id THEN 1 ELSE 0 END AS is_selected " +
    "FROM models m INNER JOIN user_api_keys k ON k.id=m.provider_key_id " +
    "LEFT JOIN model_capabilities c ON c.model_id=m.id " +
    "LEFT JOIN user_image_model_preferences pref ON pref.user_id=k.user_id " +
    "WHERE k.user_id=? AND k.status='saved' AND k.provider_name='cloudflare' " +
    "ORDER BY k.created_at DESC, m.model_id"
  ).bind(userId).all<{
    id: number; model_id: string; display_name: string | null; status: string;
    capabilities_json: string | null; is_selected: number;
  }>();
  const imageModels = result.results.filter(row =>
    readCapabilities(row.capabilities_json).outputModalities.includes("image")
  );
  const blocks: Record<string, unknown>[] = [
    { type: "heading", size: 2, text: fa ? "مدل‌های تصویرساز" : "Image generation models" },
    { type: "paragraph", text: fa
      ? "مدل موردنظر را انتخاب کن؛ انتخابت برای دفعات بعد ذخیره می‌شود."
      : "Choose an image model. Your selection is saved for future requests." }
  ];
  const keyboard: Record<string, unknown>[][] = [];
  if (imageModels.length) {
    blocks.push({
      type: "table", caption: fa ? "مدل‌های متصل‌شده" : "Connected image models",
      is_bordered: true, is_striped: true, is_compact: true,
      cells: [
        [{ text: fa ? "مدل" : "Model", is_header: true }, { text: fa ? "وضعیت" : "Status", is_header: true }],
        ...imageModels.map(row => [
          { text: (row.display_name || row.model_id) + "\n" + row.model_id },
          { text: row.is_selected ? (fa ? "✅ انتخاب‌شده" : "✅ Selected") :
            row.status === "not_chat" ? (fa ? "تصویرساز" : "Image model") : row.status }
        ])
      ]
    });
    for (const row of imageModels) keyboard.push([{
      text: (row.is_selected ? "✅ " : "🖼️ ") + (row.display_name || row.model_id).slice(0, 48),
      callback_data: "image:model:" + String(row.id)
    }]);
    blocks.push({ type: "paragraph", text: fa
      ? "پس از انتخاب مدل، دستور را به این شکل بفرست: /image یک منظره زیبا"
      : "After selecting a model, send: /image a beautiful landscape" });
  } else {
    blocks.push({ type: "paragraph", text: fa
      ? "مدل تصویرسازی پیدا نشد. از بخش «APIهای من» اتصال Cloudflare Workers AI را دوباره آزمایش کن."
      : "No image model found. Re-test Cloudflare Workers AI from My APIs." });
  }
  keyboard.push([
    { text: fa ? "💬 مدل‌های چت" : "💬 Chat models", callback_data: "models:list" },
    { text: fa ? "↩️ منوی اصلی" : "↩️ Main menu", callback_data: "home" }
  ]);
  await tg.editRichMessage(chatId, messageId, { blocks, is_rtl: fa }, { inline_keyboard: keyboard });
}

async function handleImageGenerationCommand(
  env: Env, tg: TelegramApi, chatId: number, userId: number, language: Language, prompt: string
): Promise<void> {
  const fa = language === "fa";
  if (!prompt.trim()) {
    await tg.sendMessage(chatId, fa ? "برای ساخت تصویر بنویس: /image یک شهر آینده‌نگر در شب" :
      "To generate an image, send: /image a futuristic city at night");
    return;
  }
  if (prompt.length > 2000) {
    await tg.sendMessage(chatId, fa ? "متن درخواست تصویر بیش از حد طولانی است." : "The image prompt is too long.");
    return;
  }
  const result = await env.DB.prepare(
    "SELECT k.base_url, k.api_key_ciphertext, k.api_key_iv, m.id AS model_row_id, m.model_id, c.capabilities_json, " +
    "CASE WHEN pref.model_id=m.id THEN 1 ELSE 0 END AS is_selected " +
    "FROM user_api_keys k INNER JOIN models m ON m.provider_key_id=k.id " +
    "LEFT JOIN model_capabilities c ON c.model_id=m.id " +
    "LEFT JOIN user_image_model_preferences pref ON pref.user_id=k.user_id " +
    "WHERE k.user_id=? AND k.provider_name='cloudflare' AND k.status='saved' ORDER BY k.created_at DESC"
  ).bind(userId).all<{
    base_url: string; api_key_ciphertext: string; api_key_iv: string; model_row_id: number;
    model_id: string; capabilities_json: string | null; is_selected: number;
  }>();
  const imageModels = result.results.filter(row =>
    readCapabilities(row.capabilities_json).outputModalities.includes("image")
  );
  const selected = imageModels.find(row => row.is_selected === 1) ??
    (imageModels.length === 1 ? imageModels[0] : undefined);
  if (!selected) {
    await tg.sendMessage(chatId, imageModels.length
      ? (fa ? "چند مدل تصویرساز داری اما هنوز مدلی انتخاب نشده است. از بخش مدل‌های تصویرساز یکی را انتخاب کن." :
        "You have multiple image models but none is selected. Choose one from Image generation models.")
      : (fa ? "مدل تصویرسازی پیدا نشد. ابتدا اتصال Cloudflare Workers AI را بررسی کن." :
        "No image model found. Connect and verify Cloudflare Workers AI first."),
      { inline_keyboard: [[{ text: fa ? "🖼️ انتخاب مدل تصویرساز" : "🖼️ Choose image model", callback_data: "models:images" }]] });
    return;
  }
  const progress = await tg.sendMessage(chatId, fa ? "🎨 در حال ساخت تصویر..." : "🎨 Generating your image...");
  try {
    const apiKey = await decryptSecret(selected.api_key_ciphertext, selected.api_key_iv, env.ENCRYPTION_MASTER_KEY);
    const generated = await generateCloudflareImage(selected.base_url, apiKey, selected.model_id, prompt.trim());
    if (!generated.bytes.length || generated.bytes.byteLength > 9 * 1024 * 1024) {
      throw new Error(fa ? "حجم تصویر خروجی برای ارسال در تلگرام مناسب نیست." : "The generated image is too large to send through Telegram.");
    }
    await tg.sendPhoto(chatId, generated.bytes, generated.contentType, prompt.trim());
    await tg.deleteMessage(chatId, progress.message_id).catch(() => undefined);
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 300) : "Unknown image generation error.";
    await tg.editMessageText(chatId, progress.message_id,
      (fa ? "❌ ساخت تصویر ناموفق بود: " : "❌ Image generation failed: ") + detail);
  }
}

async function ensureUser(env: Env, from: TelegramUser) {
  const detectedLanguage = detectLanguage(from.language_code);
  const language = detectedLanguage === "en" ? "en" : "fa";
  const role = isAdmin(env, from.id) ? "admin" : "user";
  await env.DB.prepare(
    "INSERT INTO users (telegram_id, username, first_name, language, role) VALUES (?, ?, ?, ?, ?) " +
    "ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name, " +
    "role=excluded.role, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
  ).bind(String(from.id), from.username ?? null, from.first_name ?? null, language, role).run();
  const created = await env.DB.prepare("SELECT id FROM users WHERE telegram_id = ?")
    .bind(String(from.id)).first<{ id: number }>();
  if (created) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO user_language_preferences (user_id, language) VALUES (?, ?)"
    ).bind(created.id, detectedLanguage).run();
  }
  return getUser(env, from.id);
}

async function getUser(env: Env, telegramId: number) {
  return env.DB.prepare(
    "SELECT u.id, COALESCE(p.language, u.language) AS language, u.role " +
    "FROM users u LEFT JOIN user_language_preferences p ON p.user_id=u.id WHERE u.telegram_id=?"
  ).bind(String(telegramId)).first<{ id: number; language: Language; role: string }>();
}

async function replyHome(
  tg: TelegramApi, env: Env, chatId: number, telegramId: number, messageId?: number
) {
  const user = await getUser(env, telegramId);
  const lang = user?.language ?? "fa";
  const text = tr(lang, "choose");
  const keyboard = mainKeyboard(lang, user?.role === "admin");
  if (messageId !== undefined) {
    await tg.editMessageText(chatId, messageId, text, keyboard);
  } else {
    await tg.sendMessage(chatId, text, keyboard);
  }
}

let optimizationMetricsSchemaReady: Promise<void> | null = null;

async function ensureOptimizationMetricsSchema(env: Env): Promise<void> {
  if (!optimizationMetricsSchemaReady) {
    optimizationMetricsSchemaReady = env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS optimization_metrics (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, model_id TEXT NOT NULL, " +
      "event_type TEXT NOT NULL, tokens_saved INTEGER NOT NULL DEFAULT 0, " +
      "estimated_cost_saved REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))"
    ).run().then(() => undefined).catch((error) => {
      optimizationMetricsSchemaReady = null;
      throw error;
    });
  }
  await optimizationMetricsSchemaReady;
}

async function logOptimizationMetric(
  env: Env,
  userId: number,
  modelId: string,
  eventType: "cache_hit" | "cache_miss" | "cache_bypass_thinking" | "cache_bypass_attachment" | "history_compaction",
  tokensSaved = 0,
  estimatedCostSaved = 0
): Promise<void> {
  try {
    await ensureOptimizationMetricsSchema(env);
    await env.DB.prepare(
      "INSERT INTO optimization_metrics (user_id, model_id, event_type, tokens_saved, estimated_cost_saved) VALUES (?, ?, ?, ?, ?)"
    ).bind(userId, modelId, eventType, Math.max(0, Math.floor(tokensSaved)), Math.max(0, estimatedCostSaved)).run();
  } catch (error) {
    console.warn("Optimization metric write skipped:", error instanceof Error ? error.message : "unknown error");
  }
}

type UsagePeriod = "today" | "week" | "month" | "all";

async function sendAdminUsage(
  env: Env,
  tg: TelegramApi,
  chatId: number,
  messageId: number,
  language: Language,
  period: UsagePeriod
): Promise<void> {
  const fa = language === "fa";
  const filters: Record<UsagePeriod, string> = {
    today: "WHERE created_at >= strftime('%Y-%m-%dT00:00:00Z','now')",
    week: "WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')",
    month: "WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')",
    all: ""
  };
  const where = filters[period];

  const summary = await env.DB.prepare(
    "SELECT COUNT(*) AS requests, COALESCE(SUM(input_tokens),0) AS input_tokens, " +
    "COALESCE(SUM(output_tokens),0) AS output_tokens, " +
    "COALESCE(SUM(CASE WHEN request_status='success' THEN 1 ELSE 0 END),0) AS successes, " +
    "COALESCE(SUM(CASE WHEN request_status='failed' THEN 1 ELSE 0 END),0) AS failures, " +
    "COALESCE(SUM(used_fallback),0) AS fallbacks, AVG(latency_ms) AS avg_latency, " +
    "SUM(estimated_cost) AS known_cost, " +
    "SUM(CASE WHEN estimated_cost IS NOT NULL THEN 1 ELSE 0 END) AS priced_requests " +
    "FROM usage_logs " + where
  ).first<{
    requests: number; input_tokens: number; output_tokens: number;
    successes: number; failures: number; fallbacks: number;
    avg_latency: number | null; known_cost: number | null; priced_requests: number;
  }>();
  const models = await env.DB.prepare(
    "SELECT model_id, COUNT(*) AS requests, COALESCE(SUM(input_tokens + output_tokens),0) AS tokens, " +
    "COALESCE(SUM(used_fallback),0) AS fallbacks FROM usage_logs " + where +
    " GROUP BY model_id ORDER BY requests DESC LIMIT 10"
  ).all<{ model_id: string | null; requests: number; tokens: number; fallbacks: number }>();
  const n = (value: number | null | undefined) => (value ?? 0).toLocaleString(fa ? "fa-IR" : "en-US");
  const periodLabel: Record<UsagePeriod, string> = {
    today: fa ? "امروز" : "Today", week: fa ? "۷ روز اخیر" : "Last 7 days",
    month: fa ? "۳۰ روز اخیر" : "Last 30 days", all: fa ? "کل زمان" : "All time"
  };
  const summaryLines = [
    (fa ? "📊 گزارش مصرف API — " : "📊 API Usage — ") + periodLabel[period],
    "",
    (fa ? "درخواست‌ها: " : "Requests: ") + n(summary?.requests),
    (fa ? "موفق: " : "Successful: ") + n(summary?.successes) + " | " +
      (fa ? "ناموفق: " : "Failed: ") + n(summary?.failures),
    (fa ? "توکن ورودی: " : "Input tokens: ") + n(summary?.input_tokens),
    (fa ? "توکن خروجی: " : "Output tokens: ") + n(summary?.output_tokens),
    (fa ? "مجموع توکن: " : "Total tokens: ") + n((summary?.input_tokens ?? 0) + (summary?.output_tokens ?? 0)),
    (fa ? "میانگین زمان پاسخ: " : "Average latency: ") +
      (summary?.avg_latency == null ? (fa ? "نامشخص" : "N/A") : n(Math.round(summary.avg_latency)) + " ms"),
    (fa ? "تعداد Fallback: " : "Fallback count: ") + n(summary?.fallbacks),
    (fa ? "هزینه تخمینیِ قابل محاسبه: " : "Known estimated cost: ") +
      (summary?.known_cost == null ? (fa ? "نامشخص" : "N/A") : "$" + summary.known_cost.toFixed(6)),
    (fa ? "درخواست‌های دارای قیمت معتبر: " : "Requests with known pricing: ") + n(summary?.priced_requests)
  ];
  const modelCells: Record<string, unknown>[][] = [[
    { text: fa ? "مدل" : "Model", is_header: true, align: fa ? "right" : "left", valign: "middle" },
    { text: fa ? "تعداد درخواست" : "Requests", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "توکن مصرف‌شده" : "Used tokens", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "Fallback" : "Fallbacks", is_header: true, align: "center", valign: "middle" }
  ]];
  for (const row of models.results) {
    modelCells.push([
      { text: row.model_id || (fa ? "نامشخص" : "Unknown"), align: fa ? "right" : "left", valign: "middle" },
      { text: n(row.requests), align: "center", valign: "middle" },
      { text: n(row.tokens), align: "center", valign: "middle" },
      { text: n(row.fallbacks), align: "center", valign: "middle" }
    ]);
  }
  if (!models.results.length) {
    modelCells.push([{ text: fa ? "هنوز آماری ثبت نشده است." : "No usage has been recorded yet.", align: fa ? "right" : "left", valign: "middle" }, { text: "—" }, { text: "—" }, { text: "—" }]);
  }
  const richMessage = {
    blocks: [
      { type: "heading", size: 2, text: (fa ? "📊 گزارش مصرف API — " : "📊 API Usage — ") + periodLabel[period] },
      { type: "paragraph", text: summaryLines.slice(2).join("\n") },
      { type: "table", caption: fa ? "جدول مصرف هر مدل" : "Per-model usage", is_bordered: true, is_striped: true, is_compact: true, cells: modelCells }
    ],
    is_rtl: fa
  };
  const keyboard = [
    [
      { text: fa ? "امروز" : "Today", callback_data: "admin:usage:today" },
      { text: fa ? "۷ روز" : "7 days", callback_data: "admin:usage:week" }
    ],
    [
      { text: fa ? "۳۰ روز" : "30 days", callback_data: "admin:usage:month" },
      { text: fa ? "همه" : "All", callback_data: "admin:usage:all" }
    ],
    [{ text: fa ? "📉 آمار بهینه‌سازی" : "📉 Optimization stats", callback_data: "admin:optimization:" + period }],
    [{ text: fa ? "↩️ پنل مدیریت" : "↩️ Admin panel", callback_data: "admin:panel" }]
  ];
  await tg.editRichMessage(chatId, messageId, richMessage, { inline_keyboard: keyboard });
}

async function sendAdminOptimization(
  env: Env,
  tg: TelegramApi,
  chatId: number,
  messageId: number,
  language: Language,
  period: UsagePeriod
): Promise<void> {
  const fa = language === "fa";
  await ensureOptimizationMetricsSchema(env);
  const filters: Record<UsagePeriod, string> = {
    today: "WHERE created_at >= strftime('%Y-%m-%dT00:00:00Z','now')",
    week: "WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')",
    month: "WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')",
    all: ""
  };
  const where = filters[period];

  // Compare the period after the latest optimization checkpoint with an equally
  // long period immediately before it. This avoids mixing pre-deploy traffic into
  // post-deploy optimization results.
  const latestRelease = await env.DB.prepare(
    "SELECT label, activated_at FROM optimization_releases ORDER BY activated_at DESC LIMIT 1"
  ).first<{ label: string; activated_at: string }>();
  const periodDurationMs: Record<UsagePeriod, number> = {
    today: 24 * 60 * 60 * 1000,
    week: 7 * 24 * 60 * 60 * 1000,
    month: 30 * 24 * 60 * 60 * 1000,
    all: 7 * 24 * 60 * 60 * 1000
  };
  const comparisonNow = Date.now();
  const releaseTime = latestRelease ? Date.parse(latestRelease.activated_at) : Number.NaN;
  const afterStartTime = Number.isFinite(releaseTime)
    ? Math.max(releaseTime, comparisonNow - periodDurationMs[period])
    : Number.NaN;
  const comparisonDuration = comparisonNow - afterStartTime;
  const hasComparisonWindow = Number.isFinite(comparisonDuration) && comparisonDuration >= 60_000;
  const afterStart = hasComparisonWindow ? new Date(afterStartTime).toISOString() : "";
  const afterEnd = hasComparisonWindow ? new Date(comparisonNow).toISOString() : "";
  const beforeStart = hasComparisonWindow
    ? new Date(releaseTime - comparisonDuration).toISOString()
    : "";
  const beforeEnd = hasComparisonWindow ? new Date(releaseTime).toISOString() : "";
  const readComparisonUsage = async (start: string, end: string) => env.DB.prepare(
    "SELECT COUNT(*) AS requests, " +
    "COALESCE(SUM(COALESCE(input_tokens,0) + COALESCE(output_tokens,0)),0) AS tokens, " +
    "SUM(estimated_cost) AS estimated_cost, " +
    "COUNT(estimated_cost) AS priced_requests " +
    "FROM usage_logs WHERE created_at >= ? AND created_at < ?"
  ).bind(start, end).first<{
    requests: number; tokens: number; estimated_cost: number | null; priced_requests: number;
  }>();
  const readComparisonOptimization = async (start: string, end: string) => env.DB.prepare(
    "SELECT " +
    "COUNT(*) AS tracked_events, " +
    "COUNT(CASE WHEN event_type='cache_hit' THEN 1 END) AS cache_hits, " +
    "COUNT(CASE WHEN event_type='cache_miss' THEN 1 END) AS cache_misses, " +
    "COALESCE(SUM(CASE WHEN event_type='cache_hit' THEN tokens_saved ELSE 0 END),0) AS cached_tokens, " +
    "COALESCE(SUM(CASE WHEN event_type='history_compaction' THEN tokens_saved ELSE 0 END),0) AS compacted_tokens, " +
    "COALESCE(SUM(estimated_cost_saved),0) AS estimated_saved_cost " +
    "FROM optimization_metrics WHERE created_at >= ? AND created_at < ?"
  ).bind(start, end).first<{
    tracked_events: number; cache_hits: number; cache_misses: number; cached_tokens: number;
    compacted_tokens: number; estimated_saved_cost: number;
  }>();
  const comparison = hasComparisonWindow
    ? await Promise.all([
        readComparisonUsage(beforeStart, beforeEnd),
        readComparisonUsage(afterStart, afterEnd),
        readComparisonOptimization(beforeStart, beforeEnd),
        readComparisonOptimization(afterStart, afterEnd)
      ])
    : [];
  const [beforeUsage, afterUsage, beforeOptimization, afterOptimization] = comparison;
  const optimization = await env.DB.prepare(
    "SELECT COUNT(*) AS tracked_events, " +
    "COUNT(CASE WHEN event_type='cache_hit' THEN 1 END) AS cache_hits, " +
    "COUNT(CASE WHEN event_type='cache_miss' THEN 1 END) AS cache_misses, " +
    "COUNT(CASE WHEN event_type='cache_bypass_thinking' THEN 1 END) AS thinking_bypasses, " +
    "COUNT(CASE WHEN event_type='cache_bypass_attachment' THEN 1 END) AS attachment_bypasses, " +
    "COALESCE(SUM(CASE WHEN event_type='history_compaction' THEN tokens_saved ELSE 0 END),0) AS compacted_tokens, " +
    "COALESCE(SUM(CASE WHEN event_type='cache_hit' THEN tokens_saved ELSE 0 END),0) AS cached_tokens, " +
    "COALESCE(SUM(estimated_cost_saved),0) AS estimated_saved_cost FROM optimization_metrics " + where
  ).first<{
    tracked_events: number; cache_hits: number; cache_misses: number; thinking_bypasses: number; attachment_bypasses: number;
    compacted_tokens: number; cached_tokens: number; estimated_saved_cost: number;
  }>();
  const usage = await env.DB.prepare(
    "SELECT COUNT(*) AS requests, COALESCE(SUM(input_tokens + output_tokens),0) AS tokens, " +
    "COALESCE(SUM(estimated_cost),0) AS estimated_cost, COUNT(estimated_cost) AS priced_requests " +
    "FROM usage_logs " + where
  ).first<{ requests: number; tokens: number; estimated_cost: number; priced_requests: number }>();
  const rows = await env.DB.prepare(
    "WITH model_ids AS (" +
    " SELECT model_id FROM usage_logs " + where +
    " UNION SELECT model_id FROM optimization_metrics " + where +
    "), usage AS (" +
    " SELECT model_id, COUNT(*) AS requests, COALESCE(SUM(input_tokens + output_tokens),0) AS tokens, " +
    " COALESCE(SUM(estimated_cost),0) AS cost, COUNT(estimated_cost) AS priced_requests " +
    " FROM usage_logs " + where + " GROUP BY model_id" +
    "), opt AS (" +
    " SELECT model_id, COUNT(CASE WHEN event_type='cache_hit' THEN 1 END) AS hits, " +
    " COUNT(CASE WHEN event_type='cache_miss' THEN 1 END) AS misses, " +
    " COALESCE(SUM(CASE WHEN event_type='cache_hit' THEN tokens_saved ELSE 0 END),0) AS cached_tokens, " +
    " COALESCE(SUM(CASE WHEN event_type='history_compaction' THEN tokens_saved ELSE 0 END),0) AS compacted_tokens, " +
    " COALESCE(SUM(CASE WHEN event_type IN ('cache_hit','history_compaction') THEN tokens_saved ELSE 0 END),0) AS saved_tokens, " +
    " COALESCE(SUM(estimated_cost_saved),0) AS saved_cost FROM optimization_metrics " + where + " GROUP BY model_id" +
    ") SELECT model_ids.model_id, COALESCE(usage.requests,0) AS requests, COALESCE(usage.tokens,0) AS tokens, " +
    "COALESCE(usage.cost,0) AS cost, COALESCE(usage.priced_requests,0) AS priced_requests, " +
    "COALESCE(opt.hits,0) AS hits, COALESCE(opt.misses,0) AS misses, " +
    "COALESCE(opt.cached_tokens,0) AS cached_tokens, COALESCE(opt.compacted_tokens,0) AS compacted_tokens, " +
    "COALESCE(opt.saved_tokens,0) AS saved_tokens, COALESCE(opt.saved_cost,0) AS saved_cost FROM model_ids " +
    "LEFT JOIN usage ON usage.model_id=model_ids.model_id LEFT JOIN opt ON opt.model_id=model_ids.model_id " +
    "ORDER BY requests DESC, hits DESC LIMIT 15"
  ).all<{
    model_id: string; requests: number; tokens: number; cost: number; priced_requests: number;
    hits: number; misses: number; cached_tokens: number; compacted_tokens: number; saved_tokens: number; saved_cost: number;
  }>();
  const n = (value: number | null | undefined) => (value ?? 0).toLocaleString(fa ? "fa-IR" : "en-US");
  const money = (value: number | null | undefined) => "$" + (value ?? 0).toFixed(6);
  const knownMoney = (value: number | null | undefined, pricedRequests: number) =>
    pricedRequests > 0 ? money(value) : (fa ? "قیمت نامشخص" : "Not priced");
  const periodLabel: Record<UsagePeriod, string> = {
    today: fa ? "امروز" : "Today", week: fa ? "۷ روز اخیر" : "Last 7 days",
    month: fa ? "۳۰ روز اخیر" : "Last 30 days", all: fa ? "کل زمان" : "All time"
  };
  const align = fa ? "right" : "left";
  const tokenSavings = summarizeTokenSavings({
    actualTokensUsed: Number(usage?.tokens ?? 0),
    cachedTokensSaved: Number(optimization?.cached_tokens ?? 0),
    compactedTokensSaved: Number(optimization?.compacted_tokens ?? 0),
    trackedEvents: Number(optimization?.tracked_events ?? 0)
  });
  const percentLabel = (value: number | null | undefined) =>
    value == null ? (fa ? "نامشخص" : "N/A") : value.toFixed(1) + "%";
  const savingsCells: Record<string, unknown>[][] = [[
    { text: fa ? "شاخص" : "Metric", is_header: true, align, valign: "middle" },
    { text: fa ? "مقدار" : "Value", is_header: true, align: "center", valign: "middle" }
  ]];
  if (!tokenSavings.hasTrackingData) {
    savingsCells.push([
      { text: fa
        ? "هنوز داده‌ای برای محاسبه صرفه‌جویی توکن در این بازه ثبت نشده است."
        : "No token-saving data has been recorded for this period yet.",
        align, valign: "middle", colspan: 2 }
    ]);
  } else {
    savingsCells.push(
      [
        { text: fa ? "کل توکن‌های صرفه‌جویی‌شده" : "Total tokens saved", align, valign: "middle" },
        { text: n(tokenSavings.totalTokensSaved), align: "center", valign: "middle" }
      ],
      [
        { text: fa
            ? "صرفه‌جویی با پاسخ Cache (" + n(optimization?.cache_hits) + " مورد)"
            : "Saved by response cache (" + n(optimization?.cache_hits) + " hits)",
          align, valign: "middle" },
        { text: n(tokenSavings.cachedTokensSaved), align: "center", valign: "middle" }
      ],
      [
        { text: fa ? "صرفه‌جویی با فشرده‌سازی تاریخچه (تخمینی)" : "Saved by history compaction (estimated)", align, valign: "middle" },
        { text: n(tokenSavings.compactedTokensSaved), align: "center", valign: "middle" }
      ],
      [
        { text: fa ? "توکن مصرفی واقعی API" : "Actual API tokens used", align, valign: "middle" },
        { text: n(tokenSavings.actualTokensUsed), align: "center", valign: "middle" }
      ],
      [
        { text: fa ? "مبنای تخمینی (مصرفی + صرفه‌جویی)" : "Estimated baseline (used + saved)", align, valign: "middle" },
        { text: n(tokenSavings.baselineTokens), align: "center", valign: "middle" }
      ],
      [
        { text: fa ? "درصد صرفه‌جویی از مبنا" : "Saved vs. baseline", align, valign: "middle" },
        { text: percentLabel(tokenSavings.savedPercent), align: "center", valign: "middle" }
      ]
    );
  }
  const overallCells: Record<string, unknown>[][] = [
    [
      { text: fa ? "شاخص" : "Metric", is_header: true, align, valign: "middle" },
      { text: fa ? "مقدار" : "Value", is_header: true, align: "center", valign: "middle" }
    ],
    [{ text: fa ? "درخواست‌های واقعی API" : "Actual API requests", align, valign: "middle" }, { text: n(usage?.requests), align: "center", valign: "middle" }],
    [{ text: fa ? "توکن مصرف‌شده" : "Used tokens", align, valign: "middle" }, { text: n(usage?.tokens), align: "center", valign: "middle" }],
    [{ text: fa ? "هزینه تخمینی API (قیمت‌های معتبر)" : "Estimated API cost (known prices)", align, valign: "middle" }, { text: knownMoney(usage?.estimated_cost, Number(usage?.priced_requests ?? 0)), align: "center", valign: "middle" }],
    [{ text: fa ? "درخواست‌های دارای قیمت معتبر" : "Requests with known pricing", align, valign: "middle" }, { text: n(usage?.priced_requests) + " / " + n(usage?.requests), align: "center", valign: "middle" }],
    [{ text: "Cache Hit", align, valign: "middle" }, { text: n(optimization?.cache_hits), align: "center", valign: "middle" }],
    [{ text: "Cache Miss", align, valign: "middle" }, { text: n(optimization?.cache_misses), align: "center", valign: "middle" }],
    [{ text: fa ? "توکن ذخیره‌شده با Cache" : "Tokens saved by cache", align, valign: "middle" }, { text: n(optimization?.cached_tokens), align: "center", valign: "middle" }],
    [{ text: fa ? "درخواست‌های مستثنا به‌دلیل Thinking" : "Cache bypassed by Thinking", align, valign: "middle" }, { text: n(optimization?.thinking_bypasses), align: "center", valign: "middle" }],
    [{ text: fa ? "درخواست‌های مستثنا به‌دلیل پیوست" : "Cache bypassed by attachments", align, valign: "middle" }, { text: n(optimization?.attachment_bypasses), align: "center", valign: "middle" }],
    [{ text: fa ? "توکن فشرده‌شده از تاریخچه" : "History tokens compacted", align, valign: "middle" }, { text: n(optimization?.compacted_tokens), align: "center", valign: "middle" }],
    [{ text: fa ? "صرفه‌جویی تخمینی هزینه Cache" : "Estimated cache cost savings", align, valign: "middle" }, { text: money(optimization?.estimated_saved_cost), align: "center", valign: "middle" }]
  ];
  const modelCells: Record<string, unknown>[][] = [[
    { text: fa ? "مدل" : "Model", is_header: true, align, valign: "middle" },
    { text: fa ? "درخواست" : "Requests", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "توکن مصرفی" : "Used tokens", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "هزینه تخمینی" : "Est. API cost", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "قیمت‌گذاری" : "Priced", is_header: true, align: "center", valign: "middle" },
    { text: "Hit / Miss", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "توکن Cache" : "Cached tokens", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "توکن فشرده‌شده" : "Compacted tokens", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "کل صرفه‌جویی" : "Total saved", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "هزینه ذخیره‌شده (تخمینی)" : "Est. cost saved", is_header: true, align: "center", valign: "middle" }
  ]];
  for (const row of rows.results) {
    modelCells.push([
      { text: row.model_id || (fa ? "نامشخص" : "Unknown"), align, valign: "middle" },
      { text: n(row.requests), align: "center", valign: "middle" },
      { text: n(row.tokens), align: "center", valign: "middle" },
      { text: knownMoney(row.cost, row.priced_requests), align: "center", valign: "middle" },
      { text: n(row.priced_requests) + " / " + n(row.requests), align: "center", valign: "middle" },
      { text: n(row.hits) + " / " + n(row.misses), align: "center", valign: "middle" },
      { text: n(row.cached_tokens), align: "center", valign: "middle" },
      { text: n(row.compacted_tokens), align: "center", valign: "middle" },
      { text: n(row.saved_tokens), align: "center", valign: "middle" },
      { text: money(row.saved_cost), align: "center", valign: "middle" }
    ]);
  }
  if (!rows.results.length) {
    modelCells.push([
      { text: fa ? "هنوز داده‌ای ثبت نشده است." : "No metrics recorded yet.", align, valign: "middle" },
      { text: "—" }, { text: "—" }, { text: "—" }, { text: "—" }, { text: "—" }, { text: "—" }, { text: "—" }, { text: "—" }, { text: "—" }, { text: "—" }
    ]);
  }
  const comparisonCells: Record<string, unknown>[][] = [[
    { text: fa ? "شاخص" : "Metric", is_header: true, align, valign: "middle" },
    { text: fa ? "قبل از بهینه‌سازی" : "Before", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "بعد از بهینه‌سازی" : "After", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "تغییر" : "Change", is_header: true, align: "center", valign: "middle" }
  ]];
  const comparisonNumber = (value: number | null | undefined) => value ?? 0;
  const comparisonChange = (before: number, after: number, lowerIsBetter = true) => {
    if (before === 0) return after === 0 ? "0%" : (fa ? "مبنای صفر" : "New baseline");
    const percent = ((after - before) / Math.abs(before)) * 100;
    const sign = percent > 0 ? "+" : "";
    const formatted = sign + percent.toFixed(1) + "%";
    return lowerIsBetter ? formatted : formatted;
  };
  const addComparisonRow = (label: string, before: number, after: number, formatter: (value: number) => string, lowerIsBetter = true) => {
    const delta = before === 0
      ? (after === 0 ? "0%" : (fa ? "مبنای صفر" : "New baseline"))
      : comparisonChange(before, after, lowerIsBetter);
    comparisonCells.push([
      { text: label, align, valign: "middle" },
      { text: formatter(before), align: "center", valign: "middle" },
      { text: formatter(after), align: "center", valign: "middle" },
      { text: delta, align: "center", valign: "middle" }
    ]);
  };
  if (hasComparisonWindow && beforeUsage && afterUsage && beforeOptimization && afterOptimization) {
    const beforeRequests = comparisonNumber(beforeUsage.requests);
    const afterRequests = comparisonNumber(afterUsage.requests);
    const beforeTokens = comparisonNumber(beforeUsage.tokens);
    const afterTokens = comparisonNumber(afterUsage.tokens);
    const beforeCost = comparisonNumber(beforeUsage.estimated_cost);
    const afterCost = comparisonNumber(afterUsage.estimated_cost);
    const beforePriced = comparisonNumber(beforeUsage.priced_requests);
    const afterPriced = comparisonNumber(afterUsage.priced_requests);
    addComparisonRow(fa ? "درخواست‌های API" : "API requests", beforeRequests, afterRequests, n);
    addComparisonRow(fa ? "مجموع توکن مصرفی" : "Total tokens used", beforeTokens, afterTokens, n);
    addComparisonRow(
      fa ? "میانگین توکن به‌ازای درخواست" : "Average tokens per request",
      beforeRequests ? beforeTokens / beforeRequests : 0,
      afterRequests ? afterTokens / afterRequests : 0,
      (value) => n(Math.round(value))
    );
    comparisonCells.push([
      { text: fa ? "هزینه تخمینی (قیمت‌های معتبر)" : "Estimated cost (known prices)", align, valign: "middle" },
      { text: knownMoney(beforeCost, beforePriced), align: "center", valign: "middle" },
      { text: knownMoney(afterCost, afterPriced), align: "center", valign: "middle" },
      { text: beforePriced > 0 && afterPriced > 0
        ? comparisonChange(beforeCost, afterCost)
        : (fa ? "داده قیمت کافی نیست" : "Insufficient pricing data"), align: "center", valign: "middle" }
    ]);
    comparisonCells.push([
      { text: fa ? "میانگین هزینه هر درخواست قیمت‌گذاری‌شده" : "Average cost per priced request", align, valign: "middle" },
      { text: beforePriced > 0 ? money(beforeCost / beforePriced) : (fa ? "نامشخص" : "N/A"), align: "center", valign: "middle" },
      { text: afterPriced > 0 ? money(afterCost / afterPriced) : (fa ? "نامشخص" : "N/A"), align: "center", valign: "middle" },
      { text: beforePriced > 0 && afterPriced > 0
        ? comparisonChange(beforeCost / beforePriced, afterCost / afterPriced)
        : (fa ? "داده قیمت کافی نیست" : "Insufficient pricing data"), align: "center", valign: "middle" }
    ]);
    addComparisonRow(
      fa ? "درخواست‌های دارای قیمت معتبر" : "Requests with known pricing",
      beforePriced, afterPriced, n, false
    );
    addComparisonRow(fa ? "Cache Hit" : "Cache hits", comparisonNumber(beforeOptimization.cache_hits), comparisonNumber(afterOptimization.cache_hits), n, false);
    const beforeCacheAttempts = comparisonNumber(beforeOptimization.cache_hits) + comparisonNumber(beforeOptimization.cache_misses);
    const afterCacheAttempts = comparisonNumber(afterOptimization.cache_hits) + comparisonNumber(afterOptimization.cache_misses);
    addComparisonRow(
      fa ? "نرخ موفقیت Cache" : "Cache hit rate",
      beforeCacheAttempts ? comparisonNumber(beforeOptimization.cache_hits) / beforeCacheAttempts * 100 : 0,
      afterCacheAttempts ? comparisonNumber(afterOptimization.cache_hits) / afterCacheAttempts * 100 : 0,
      (value) => value.toFixed(1) + "%"
    , false);
    addComparisonRow(fa ? "توکن ذخیره‌شده با Cache" : "Tokens saved by cache", comparisonNumber(beforeOptimization.cached_tokens), comparisonNumber(afterOptimization.cached_tokens), n, false);
    addComparisonRow(fa ? "توکن ذخیره‌شده با فشرده‌سازی" : "Tokens saved by compaction", comparisonNumber(beforeOptimization.compacted_tokens), comparisonNumber(afterOptimization.compacted_tokens), n, false);
    const beforeSaved = comparisonNumber(beforeOptimization.cached_tokens) + comparisonNumber(beforeOptimization.compacted_tokens);
    const afterSaved = comparisonNumber(afterOptimization.cached_tokens) + comparisonNumber(afterOptimization.compacted_tokens);
    addComparisonRow(fa ? "کل توکن‌های صرفه‌جویی‌شده" : "Total tokens saved", beforeSaved, afterSaved, n, false);
    const beforeSavingsTracked = comparisonNumber(beforeOptimization.tracked_events) > 0 || beforeSaved > 0;
    const afterSavingsTracked = comparisonNumber(afterOptimization.tracked_events) > 0 || afterSaved > 0;
    const beforeBaseline = beforeTokens + beforeSaved;
    const afterBaseline = afterTokens + afterSaved;
    const beforeSavedPercent = beforeSavingsTracked && beforeBaseline > 0 ? beforeSaved / beforeBaseline * 100 : null;
    const afterSavedPercent = afterSavingsTracked && afterBaseline > 0 ? afterSaved / afterBaseline * 100 : null;
    comparisonCells.push([
      { text: fa ? "درصد صرفه‌جویی از مبنا" : "Token savings vs. baseline", align, valign: "middle" },
      { text: percentLabel(beforeSavedPercent), align: "center", valign: "middle" },
      { text: percentLabel(afterSavedPercent), align: "center", valign: "middle" },
      { text: beforeSavedPercent !== null && afterSavedPercent !== null
        ? comparisonChange(beforeSavedPercent, afterSavedPercent, false)
        : (fa ? "داده کافی نیست" : "Insufficient data"), align: "center", valign: "middle" }
    ]);
    addComparisonRow(fa ? "صرفه‌جویی تخمینی هزینه Cache" : "Estimated cache cost savings", comparisonNumber(beforeOptimization.estimated_saved_cost), comparisonNumber(afterOptimization.estimated_saved_cost), money, false);
  } else {
    comparisonCells.push([
      { text: fa ? "برای مقایسه، حداقل یک دقیقه داده پس از فعال‌شدن نسخه جدید لازم است." : "At least one minute of post-release data is required for comparison.", align, valign: "middle", colspan: 4 }
    ]);
  }
  const comparisonDurationLabel = hasComparisonWindow
    ? (comparisonDuration / 3600000).toFixed(1) + (fa ? " ساعت" : " hours")
    : "—";
  const richMessage = {
    blocks: [
      { type: "heading", size: 2, text: (fa ? "📉 گزارش بهینه‌سازی — " : "📉 Optimization report — ") + periodLabel[period] },
      { type: "heading", size: 3, text: fa ? "💾 صرفه‌جویی توکن" : "💾 Token savings" },
      { type: "table", caption: fa ? "خلاصه صرفه‌جویی توکن" : "Token savings summary", is_bordered: true, is_striped: true, is_compact: true, cells: savingsCells },
      { type: "paragraph", text: fa
        ? "کل صرفه‌جویی = صرفه‌جویی پاسخ‌های Cache + فشرده‌سازی تاریخچه (تخمینی). درصد از نسبت صرفه‌جویی به «توکن مصرفی واقعی + صرفه‌جویی» محاسبه می‌شود و فقط داده‌های ثبت‌شده را شامل می‌شود."
        : "Total saved = tokens saved by response cache + history compaction (estimated). The percentage is total saved divided by (actual API tokens used + total saved) and only includes recorded data." },
      { type: "heading", size: 3, text: fa ? "📊 مصرف و آمار کلی" : "📊 Overall usage & statistics" },
      { type: "table", caption: fa ? "خلاصه مصرف و بهینه‌سازی" : "Usage and optimization summary", is_bordered: true, is_striped: true, is_compact: true, cells: overallCells },
      { type: "heading", size: 3, text: fa ? "📈 مقایسه قبل و بعد از آخرین بهینه‌سازی" : "📈 Before/after latest optimization" },
      { type: "paragraph", text: hasComparisonWindow
        ? (fa ? "نسخه: " : "Release: ") + (latestRelease?.label ?? "—") + " | " +
          (fa ? "مدت هر بازه: " : "Length of each window: ") + comparisonDurationLabel +
          (fa ? "؛ بازه قبل بلافاصله پیش از فعال‌سازی و بازه بعد از زمان فعال‌سازی محاسبه شده است." : "; the before window ends at activation and the after window starts at activation.")
        : (fa ? "هنوز داده کافی پس از آخرین فعال‌سازی برای مقایسه وجود ندارد." : "Not enough post-release data is available yet.") },
      { type: "table", caption: fa ? "شاخص‌های واقعی قبل و بعد" : "Measured before/after metrics", is_bordered: true, is_striped: true, is_compact: true, cells: comparisonCells },
      { type: "heading", size: 3, text: fa ? "جزئیات مصرف هر مدل" : "Per-model breakdown" },
      { type: "table", caption: fa ? "جدول جزئیات مدل‌ها" : "Per-model details", is_bordered: true, is_striped: true, is_compact: true, cells: modelCells },
      { type: "paragraph", text: fa
        ? "هزینه‌ها تخمینی و بر اساس قیمت کاتالوگ‌اند؛ پاسخ Cache شده در مصرف واقعی API شمرده نمی‌شود. صرفه‌جویی فشرده‌سازی از تخمین محلی توکن‌ها به‌دست می‌آید."
        : "Costs are estimates based on catalogue pricing; cached replies are not counted as actual provider API usage. Compaction savings come from a local token estimate." }
    ],
    is_rtl: fa
  };
  const keyboard = [
    [
      { text: fa ? "امروز" : "Today", callback_data: "admin:optimization:today" },
      { text: fa ? "۷ روز" : "7 days", callback_data: "admin:optimization:week" }
    ],
    [
      { text: fa ? "۳۰ روز" : "30 days", callback_data: "admin:optimization:month" },
      { text: fa ? "همه" : "All", callback_data: "admin:optimization:all" }
    ],
    [{ text: fa ? "📊 گزارش مصرف API" : "📊 API usage report", callback_data: "admin:usage:" + period }],
    [{ text: fa ? "↩️ پنل مدیریت" : "↩️ Admin panel", callback_data: "admin:panel" }]
  ];
  await tg.editRichMessage(chatId, messageId, richMessage, { inline_keyboard: keyboard });
}

async function answerCallbackSafely(tg: TelegramApi, callbackId: string): Promise<void> {
  try {
    await tg.answerCallbackQuery(callbackId);
  } catch (error) {
    // An expired query ID cannot be acknowledged anymore; do not treat it as a webhook failure.
    if (isExpiredCallbackQueryError(error)) return;
    console.warn("Callback acknowledgement failed:", error instanceof Error ? error.message : "unknown error");
  }
}

async function notifyCallbackFailure(tg: TelegramApi, update: TelegramUpdate, error: unknown): Promise<void> {
  console.error("Webhook processing failed:", error instanceof Error ? error.message : "unknown error");
  // Telegram retries non-2xx webhook deliveries. Retrying a callback can replay
  // an action after its first attempt partially completed, so tell the user to
  // retry manually instead of replaying it.
  const callbackChatId = update.callback_query?.message?.chat.id;
  if (callbackChatId === undefined) return;
  try {
    await tg.sendMessage(callbackChatId, "این دکمه به‌درستی اجرا نشد. لطفاً دوباره امتحان کن.");
  } catch (notificationError) {
    console.warn("Could not notify callback user:", notificationError instanceof Error ? notificationError.message : "unknown error");
  }
}

async function handleCallback(update: TelegramUpdate, env: Env, tg: TelegramApi, ctx: ExecutionContext, origin: string): Promise<void> {
  const callback = update.callback_query;
  if (!callback) return;
  const chatId = callback.message?.chat.id;
  if (!chatId) return;

  const messageId = callback.message?.message_id;
  if (messageId === undefined) return;
  const data = callback.data ?? "";
  const user = await getUser(env, callback.from.id);
  const lang = user?.language ?? "fa";
  const fa = lang === "fa";

  if (data === "home") {
    await env.DB.prepare("DELETE FROM user_sessions WHERE telegram_id=?").bind(String(callback.from.id)).run();
    await replyHome(tg, env, chatId, callback.from.id, messageId);
  } else if (data === "provider:add") {
    await tg.editMessageText(chatId, messageId, tr(lang, "provider"), providerKeyboard(lang));
  } else if (data.startsWith("provider:")) {
    const provider = data.split(":")[1] ?? "";
    if (provider === "cloudflare") {
      await env.DB.prepare(
        "INSERT INTO user_sessions (telegram_id, step, provider, base_url) VALUES (?, 'awaiting_base_url', 'cloudflare', NULL) " +
        "ON CONFLICT(telegram_id) DO UPDATE SET step='awaiting_base_url', provider='cloudflare', base_url=NULL, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
      ).bind(String(callback.from.id)).run();
      await tg.editMessageText(chatId, messageId, fa
        ? "Account ID سی‌ودورقمی Cloudflare را ارسال کن."
        : "Send your 32-character Cloudflare Account ID.", {
          inline_keyboard: [[{ text: tr(lang, "back"), callback_data: "home" }]]
        });
    } else if (provider === "custom") {
      await env.DB.prepare(
        "INSERT INTO user_sessions (telegram_id, step, provider, base_url) VALUES (?, 'awaiting_base_url', ?, NULL) " +
        "ON CONFLICT(telegram_id) DO UPDATE SET step='awaiting_base_url', provider=excluded.provider, base_url=NULL, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
      ).bind(String(callback.from.id), provider).run();
      await tg.editMessageText(chatId, messageId, fa ? "Base URL را با https:// ارسال کن. آدرس‌های داخلی و localhost پذیرفته نمی‌شوند." : "Send the HTTPS Base URL. Local and private network hosts are blocked.", {
          inline_keyboard: [[{ text: tr(lang, "back"), callback_data: "home" }]]
        });
    } else if (PROVIDERS[provider]) {
      await env.DB.prepare(
        "INSERT INTO user_sessions (telegram_id, step, provider, base_url) VALUES (?, 'awaiting_key', ?, ?) " +
        "ON CONFLICT(telegram_id) DO UPDATE SET step='awaiting_key', provider=excluded.provider, base_url=excluded.base_url, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
      ).bind(String(callback.from.id), provider, PROVIDERS[provider].baseUrl).run();
      await tg.editMessageText(chatId, messageId, fa
        ? "API Key مربوط به " + PROVIDERS[provider].label + " را در همین گفت‌وگوی خصوصی بفرست."
        : "Send your " + PROVIDERS[provider].label + " API key in this private chat.", {
          inline_keyboard: [[{ text: tr(lang, "back"), callback_data: "home" }]]
        });
    }
  } else if (data === "language:toggle" && user) {
    await tg.editMessageText(
      chatId,
      messageId,
      tr(lang, "chooseLanguage"),
      languageKeyboard(lang)
    );
  } else if (data.startsWith("language:set:") && user) {
    const selected = data.slice("language:set:".length) as Language;
    const validLanguages: Language[] = ["fa", "en", "ar", "de", "fr", "es", "ru", "tr"];
    if (!validLanguages.includes(selected)) return;
    await env.DB.prepare(
      "INSERT INTO user_language_preferences (user_id, language, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now')) " +
      "ON CONFLICT(user_id) DO UPDATE SET language=excluded.language, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
    ).bind(user.id, selected).run();
    await tg.editMessageText(
      chatId,
      messageId,
      tr(selected, "changed") + "\n" + tr(selected, "choose"),
      mainKeyboard(selected, user.role === "admin")
    );
  } else if (data === "keys:list" && user) {
    const result = await env.DB.prepare(
      "SELECT id, provider_name, base_url, status FROM user_api_keys WHERE user_id=? ORDER BY created_at DESC"
    ).bind(user.id).all<{ id: string; provider_name: string; base_url: string; status: string }>();
    const rows = result.results.map((item) => {
      const statusLabel = item.status === "saved"
        ? (fa ? "ذخیره‌شده" : "Saved")
        : item.status === "invalid"
          ? (fa ? "کلید نامعتبر" : "Invalid key")
          : item.status;
      return item.provider_name + " — " + statusLabel + "\n" + item.base_url;
    });
    const keyboard = result.results.map((item) => ([
      { text: "🧪 " + item.provider_name, callback_data: "key:test:" + item.id },
      { text: fa ? "حذف" : "Delete", callback_data: "key:delete:" + item.id }
    ]));
    keyboard.push([{ text: tr(lang, "back"), callback_data: "home" }]);
    await tg.editMessageText(
      chatId, messageId,
      rows.length ? rows.join("\n\n") : (fa ? "هنوز API ثبت نکرده‌ای." : "You have not saved an API key yet."),
      { inline_keyboard: keyboard }
    );
  } else if (data.startsWith("key:test:") && user) {
    const id = data.slice("key:test:".length);
    const savedKey = await env.DB.prepare(
      "SELECT id, provider_name, base_url, api_key_ciphertext, api_key_iv FROM user_api_keys WHERE id=? AND user_id=?"
    ).bind(id, user.id).first<{
      id: string;
      provider_name: string;
      base_url: string;
      api_key_ciphertext: string;
      api_key_iv: string;
    }>();

    if (!savedKey) {
      await tg.editMessageText(chatId, messageId, fa ? "این API پیدا نشد یا قبلاً حذف شده است." : "This API key was not found or was already deleted.", {
        inline_keyboard: [[{ text: tr(lang, "back"), callback_data: "keys:list" }]]
      });
      return;
    }

    try {
      const apiKey = await decryptSecret(
        savedKey.api_key_ciphertext,
        savedKey.api_key_iv,
        env.ENCRYPTION_MASTER_KEY
      );
      ctx.waitUntil(verifyKeyAndReport(
        env, tg, chatId, user.id, savedKey.id, savedKey.provider_name, savedKey.base_url, apiKey, lang, origin
      ));
    } catch (error) {
      console.error("Saved API key could not be decrypted:", error instanceof Error ? error.message : "unknown error");
      await tg.sendMessage(chatId, fa
        ? "رمزگشایی کلید ذخیره‌شده انجام نشد. تنظیم ENCRYPTION_MASTER_KEY را بررسی کن."
        : "Could not decrypt the saved key. Check ENCRYPTION_MASTER_KEY.");
    }
  } else if (data.startsWith("key:delete:") && user) {
    const id = data.slice("key:delete:".length);
    const savedProxy = await env.DB.prepare(
      "SELECT litellm_team_id, litellm_key_ciphertext, litellm_key_iv FROM user_api_keys WHERE id=? AND user_id=?"
    ).bind(id, user.id).first<{
      litellm_team_id: string | null;
      litellm_key_ciphertext: string | null;
      litellm_key_iv: string | null;
    }>();
    await env.DB.prepare("DELETE FROM user_api_keys WHERE id=? AND user_id=?").bind(id, user.id).run();
    const proxyCiphertext = savedProxy?.litellm_key_ciphertext;
    const proxyIv = savedProxy?.litellm_key_iv;
    const proxyTeamId = savedProxy?.litellm_team_id ?? undefined;
    if (proxyCiphertext && proxyIv && env.LITELLM_BASE_URL && env.LITELLM_MASTER_KEY) {
      ctx.waitUntil((async () => {
        try {
          const virtualKey = await decryptSecret(proxyCiphertext, proxyIv, env.ENCRYPTION_MASTER_KEY);
          await revokeLiteLLMKey(env, virtualKey, proxyTeamId);
        } catch (error) {
          console.warn("LiteLLM key revocation failed:", error instanceof Error ? error.message : "unknown error");
        }
      })());
    }
    const remaining = await env.DB.prepare(
      "SELECT id, provider_name, base_url, status FROM user_api_keys WHERE user_id=? ORDER BY created_at DESC"
    ).bind(user.id).all<{ id: string; provider_name: string; base_url: string; status: string }>();
    const rows = remaining.results.map((item) =>
      item.provider_name + " — " + item.status + "\n" + item.base_url
    );
    const keyboard = remaining.results.map((item) => ([
      { text: "🧪 " + item.provider_name, callback_data: "key:test:" + item.id },
      { text: fa ? "حذف" : "Delete", callback_data: "key:delete:" + item.id }
    ]));
    keyboard.push([{ text: tr(lang, "back"), callback_data: "home" }]);
    await tg.editMessageText(chatId, messageId,
      (fa ? "API حذف شد.\n\n" : "API deleted.\n\n") + (rows.join("\n\n") || (fa ? "API دیگری ذخیره نشده است." : "No other APIs are saved.")),
      { inline_keyboard: keyboard }
    );
  } else if (data === "admin:panel") {
    if (!isAdmin(env, callback.from.id)) return;
    await tg.editMessageText(chatId, messageId, fa
      ? "⚙️ پنل مدیریت\n\nاز این بخش می‌توانی گزارش مصرف API را مشاهده کنی."
      : "⚙️ Admin panel\n\nView API usage reports from here.", {
        inline_keyboard: [
          [{ text: fa ? "📊 آمار مصرف API" : "📊 API usage analytics", callback_data: "admin:usage:today" }],
          [{ text: fa ? "📉 آمار بهینه‌سازی و مصرف" : "📉 Optimization & usage", callback_data: "admin:optimization:today" }],
          [{ text: tr(lang, "back"), callback_data: "home" }]
        ]
      });
  } else if (data.startsWith("admin:usage:")) {
    if (!isAdmin(env, callback.from.id)) return;
    const period = data.slice("admin:usage:".length) as UsagePeriod;
    if (!["today", "week", "month", "all"].includes(period)) return;
    await sendAdminUsage(env, tg, chatId, messageId, lang, period);
  } else if (data.startsWith("admin:optimization:")) {
    if (!isAdmin(env, callback.from.id)) return;
    const period = data.slice("admin:optimization:".length) as UsagePeriod;
    if (!["today", "week", "month", "all"].includes(period)) return;
    await sendAdminOptimization(env, tg, chatId, messageId, lang, period);
  } else if (data.startsWith("image:model:") && user) {
    const modelRowId = Number(data.slice("image:model:".length));
    if (!Number.isSafeInteger(modelRowId) || modelRowId <= 0) return;
    const validModel = await env.DB.prepare(
      "SELECT m.id FROM models m INNER JOIN user_api_keys k ON k.id=m.provider_key_id " +
      "WHERE m.id=? AND k.user_id=? AND k.provider_name='cloudflare' AND k.status='saved' LIMIT 1"
    ).bind(modelRowId, user.id).first<{ id: number }>();
    if (!validModel) {
      await tg.sendMessage(chatId, fa ? "این مدل تصویرساز معتبر نیست." : "This image model is not valid.");
      return;
    }
    const capability = await env.DB.prepare(
      "SELECT capabilities_json FROM model_capabilities WHERE model_id=?"
    ).bind(modelRowId).first<{ capabilities_json: string }>();
    if (!readCapabilities(capability?.capabilities_json ?? null).outputModalities.includes("image")) {
      await tg.sendMessage(chatId, fa ? "این مدل قابلیت تولید تصویر ندارد." : "This model does not support image generation.");
      return;
    }
    await env.DB.prepare(
      "INSERT INTO user_image_model_preferences (user_id, model_id, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now')) " +
      "ON CONFLICT(user_id) DO UPDATE SET model_id=excluded.model_id, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
    ).bind(user.id, modelRowId).run();
    await sendImageModelCatalog(env, tg, chatId, messageId, user.id, lang);
  } else if (data.startsWith("model:chat:") && user) {
    const modelRowId = Number(data.slice("model:chat:".length));
    if (!Number.isSafeInteger(modelRowId) || modelRowId <= 0) {
      await tg.sendMessage(chatId, fa ? "شناسه مدل معتبر نیست." : "Invalid model identifier.");
      return;
    }
    await startModelChat(env, tg, chatId, user.id, modelRowId, lang);
  } else if (data.startsWith("chat:thinking:") && user) {
    const level = data.slice("chat:thinking:".length);
    if (!["off", "low", "normal", "high"].includes(level)) return;
    const active = await env.DB.prepare(
      "SELECT c.id, mc.capabilities_json FROM conversations c " +
      "LEFT JOIN models m ON m.provider_key_id=c.provider_key_id AND m.model_id=c.model_id " +
      "LEFT JOIN model_capabilities mc ON mc.model_id=m.id " +
      "WHERE c.user_id=? AND c.status='active' ORDER BY c.updated_at DESC LIMIT 1"
    ).bind(user.id).first<{ id: string; capabilities_json: string | null }>();
    if (!active || !readCapabilities(active.capabilities_json).supportedParameters.includes("reasoning_effort")) return;
    await env.DB.prepare(
      "UPDATE conversations SET thinking_level=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND user_id=?"
    ).bind(level === "off" ? null : level, active.id, user.id).run();
    const labels: Record<string, [string, string]> = {
      off: ["خاموش", "Off"], low: ["کم", "Low"], normal: ["متوسط", "Medium"], high: ["زیاد", "High"]
    };
    await tg.sendMessage(chatId, lang === "fa"
      ? "سطح تفکر مدل روی «" + labels[level]![0] + "» تنظیم شد."
      : "Model thinking level set to " + labels[level]![1] + ".");
  } else if (data === "chat:stop" && user) {
    await env.DB.prepare(
      "UPDATE conversations SET status='archived', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
      "WHERE user_id=? AND status='active'"
    ).bind(user.id).run();
    await tg.sendMessage(chatId, fa ? "گفتگو پایان یافت." : "Chat ended.");
  } else if ((data === "models:list" || data === "chat:start") && user) {
    const result = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM models m INNER JOIN user_api_keys k ON k.id=m.provider_key_id WHERE k.user_id=?"
    ).bind(user.id).first<{ count: number }>();
    if (!result?.count) {
      await tg.editMessageText(chatId, messageId, fa
        ? "هنوز مدلی شناسایی نشده است. ابتدا یک API معتبر از بخش «اتصال ارائه‌دهنده» ثبت کن."
        : "No models have been discovered yet. Add a provider with a valid API key first.", {
          inline_keyboard: [[{ text: tr(lang, "back"), callback_data: "home" }]]
        });
    } else {
      await sendModelCatalogPage(env, tg, chatId, messageId, user.id, lang, 0);
    }
  } else if (data === "models:smart" && user) {
    const ranked = await rankChatModels(env, user.id);
    const selected = ranked[0];
    if (!selected) {
      await tg.editMessageText(chatId, messageId, fa
        ? "مدل گفت‌وگویی تأییدشده‌ای برای انتخاب هوشمند پیدا نشد. ابتدا یک ارائه‌دهنده را متصل و مدل‌هایش را آزمایش کن."
        : "No verified chat model is available for smart selection. Connect a provider and test its models first.", {
          inline_keyboard: [[{ text: tr(lang, "back"), callback_data: "home" }]]
        });
    } else {
      const latency = selected.avg_latency_ms ?? selected.test_latency_ms;
      const latencyText = latency ? `${Math.round(latency)} ms` : (fa ? "داده کافی نیست" : "not enough data");
      await tg.editMessageText(chatId, messageId, fa
        ? `✨ انتخاب هوشمند مدل\n\n${selected.display_name || selected.model_id}\nارائه‌دهنده: ${selected.provider_name}\nامتیاز مسیریابی: ${Math.round(selected.route_score * 100)}/100\nسرعت ثبت‌شده: ${latencyText}\nارزیابی: ترکیبی از پایداری، قابلیت‌ها، سرعت و قیمت کاتالوگ (در صورت وجود).`
        : `✨ Smart model selection\n\n${selected.display_name || selected.model_id}\nProvider: ${selected.provider_name}\nRouting score: ${Math.round(selected.route_score * 100)}/100\nRecorded latency: ${latencyText}\nRanking combines reliability, declared capabilities, latency and catalogue pricing when available.`, {
          inline_keyboard: [[{ text: fa ? "💬 شروع گفتگو با این مدل" : "💬 Start chat with this model", callback_data: "model:chat:" + String(selected.id) }],
            [{ text: tr(lang, "back"), callback_data: "models:list" }]]
        });
    }
  } else if (data === "models:images" && user) {
    await sendImageModelCatalog(env, tg, chatId, messageId, user.id, lang);
  } else if (data.startsWith("models:keypage:") && user) {
    const [, , providerKeyId, requestedPage] = data.split(":");
    const page = Number(requestedPage);
    if (providerKeyId && /^[a-zA-Z0-9-]{1,64}$/.test(providerKeyId) &&
        Number.isSafeInteger(page) && page >= 0) {
      await sendModelCatalogPage(env, tg, chatId, messageId, user.id, lang, page, providerKeyId);
    }
  } else if (data.startsWith("models:page:") && user) {
    const requestedPage = data.slice("models:page:".length);
    if (requestedPage !== "noop") {
      const page = Number(requestedPage);
      if (Number.isSafeInteger(page) && page >= 0) {
        await sendModelCatalogPage(env, tg, chatId, messageId, user.id, lang, page);
      }
    }
  } else if (data === "help") {
    await tg.editMessageText(chatId, messageId, "API getaway\n" + (fa
      ? "برای شروع، ابتدا یک ارائه‌دهنده را متصل کن. کلید API فقط در گفت‌وگوی خصوصی ارسال شود."
      : "Connect a provider to begin. Send API keys only in a private chat."), {
        inline_keyboard: [[{ text: tr(lang, "back"), callback_data: "home" }]]
      });
  }
}

async function handleMessage(update: TelegramUpdate, env: Env, tg: TelegramApi, ctx: ExecutionContext, origin: string): Promise<void> {
  const message = update.message;
  if (!message?.from) return;
  const messageText = message.text ?? message.caption ?? "";
  if (!messageText && !message.photo?.length && !message.document) return;

  if (message.chat.type !== "private") {
    await tg.sendMessage(message.chat.id, "Please use this bot in a private chat.");
    return;
  }

  const user = await ensureUser(env, message.from);
  const lang = user?.language ?? "fa";
  const sessionKey = String(message.from.id);

  if (messageText === "/start") {
    await tg.sendMessage(message.chat.id,
      tr(lang, "welcome") + " " + tr(lang, "choose"),
      mainKeyboard(lang, user?.role === "admin"));
    return;
  }

  if (messageText === "/admin") {
    if (!isAdmin(env, message.from.id)) return;
    await tg.sendMessage(message.chat.id, "Admin access confirmed.");
    return;
  }

  if (["/exit", "/stop", "/end"].includes(messageText.trim().toLowerCase())) {
    const stopped = await env.DB.prepare(
      "UPDATE conversations SET status='archived', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
      "WHERE user_id=? AND status='active'"
    ).bind(user!.id).run();
    await tg.sendMessage(message.chat.id, stopped.meta.changes
      ? (lang === "fa" ? "گفتگو پایان یافت." : "Chat ended.")
      : (lang === "fa" ? "گفتگوی فعالی وجود ندارد." : "There is no active chat."));
    return;
  }

  const session = await env.DB.prepare(
    "SELECT step, provider, base_url AS baseUrl FROM user_sessions WHERE telegram_id=?"
  ).bind(sessionKey).first<{ step: "awaiting_key" | "awaiting_base_url"; provider: string; baseUrl: string | null }>();

  if (session?.step === "awaiting_base_url") {
    if (!messageText) {
      await tg.sendMessage(message.chat.id, lang === "en"
        ? (session.provider === "cloudflare" ? "Send the Cloudflare Account ID as text." : "Send the HTTPS Base URL as text.")
        : (session.provider === "cloudflare" ? "Account ID را به‌صورت متن ارسال کن." : "آدرس Base URL را به‌صورت متن ارسال کن."));
      return;
    }
    try {
      let baseUrl: string;
      if (session.provider === "cloudflare") {
        const accountId = messageText.trim();
        if (!/^[a-f0-9]{32}$/i.test(accountId)) throw new Error(lang === "en" ? "Cloudflare Account ID must contain exactly 32 hexadecimal characters." : "Account ID باید دقیقاً ۳۲ کاراکتر هگزادسیمال باشد.");
        baseUrl = "https://api.cloudflare.com/client/v4/accounts/" + accountId.toLowerCase();
      } else {
        baseUrl = validateBaseUrl(messageText.trim());
      }
      await env.DB.prepare(
        "UPDATE user_sessions SET step='awaiting_key', base_url=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE telegram_id=?"
      ).bind(baseUrl, sessionKey).run();
      await tg.sendMessage(message.chat.id, lang === "en"
        ? (session.provider === "cloudflare" ? "Account ID accepted. Now send your Workers AI API token." : "Base URL accepted. Now send the API key.")
        : (session.provider === "cloudflare" ? "Account ID پذیرفته شد. حالا Workers AI API Token را بفرست." : "Base URL پذیرفته شد. حالا API Key را ارسال کن."));
    } catch (error) {
      await tg.sendMessage(message.chat.id, error instanceof Error ? error.message : "Invalid value.");
    }
    return;
  }

  if (session?.step === "awaiting_key") {
    if (!messageText) {
      await tg.sendMessage(message.chat.id, lang === "en" ? "Send the API key as text." : "کلید API را به‌صورت متن ارسال کن.");
      return;
    }
    const apiKey = messageText.trim();
    if (apiKey.length < 8 || apiKey.length > 4096) {
      await tg.sendMessage(message.chat.id, lang === "en" ? "The API key format looks invalid." : "فرمت API Key معتبر به نظر نمی‌رسد.");
      return;
    }

    let keyId = "";
    try {
      const baseUrl = session.baseUrl ?? PROVIDERS[session.provider]?.baseUrl;
      if (!baseUrl) throw new Error("Provider Base URL missing.");

      // Do not allow the same provider endpoint to be added more than once per user.
      const existingKey = await env.DB.prepare(
        "SELECT id FROM user_api_keys WHERE user_id=? AND provider_name=? AND base_url=? AND status!='revoked' LIMIT 1"
      ).bind(user!.id, session.provider, baseUrl).first<{ id: string }>();

      if (existingKey) {
        await env.DB.prepare("DELETE FROM user_sessions WHERE telegram_id=?").bind(sessionKey).run();
        try { await tg.deleteMessage(message.chat.id, message.message_id); } catch { /* Best effort only. */ }
        await tg.sendMessage(message.chat.id, tr(lang, "duplicateApi"));
        return;
      }

      const encrypted = await encryptSecret(apiKey, env.ENCRYPTION_MASTER_KEY);
      keyId = crypto.randomUUID();
      await env.DB.prepare(
        "INSERT INTO user_api_keys (id, user_id, provider_name, base_url, api_key_ciphertext, api_key_iv) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(keyId, user!.id, session.provider, baseUrl, encrypted.ciphertext, encrypted.iv).run();
      await env.DB.prepare("DELETE FROM user_sessions WHERE telegram_id=?").bind(sessionKey).run();
      try { await tg.deleteMessage(message.chat.id, message.message_id); } catch { /* Best effort only. */ }
    } catch (error) {
      console.error("Secure API key save failed:", error instanceof Error ? error.message : "unknown error");
      await tg.sendMessage(message.chat.id, lang === "en"
        ? "Could not securely save the key. Check server configuration."
        : "ذخیره امن کلید انجام نشد. تنظیمات سرور را بررسی کن.");
      return;
    }

    ctx.waitUntil(verifyKeyAndReport(
      env, tg, message.chat.id, user!.id, keyId, session.provider, session.baseUrl ?? PROVIDERS[session.provider]?.baseUrl ?? "", apiKey, lang, origin
    ));
    return;
  }

  if (messageText.trim().toLowerCase().startsWith("/image")) {
    const prompt = messageText.trim().replace(/^\/image(?:@\w+)?\s*/i, "");
    await handleImageGenerationCommand(env, tg, message.chat.id, user!.id, lang, prompt);
    return;
  }

  const handledByChat = await handleActiveChatMessage(
    env,
    tg,
    message.chat.id,
    user!.id,
    message,
    lang
  );
  if (handledByChat) return;

  await tg.sendMessage(message.chat.id, lang === "en" ? "Send /start to open the menu." : "برای نمایش منو /start را بفرست.");
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return new Response("API getaway is running.", { status: 200 });
    }
    if (request.method === "POST" && url.pathname === "/internal/model-tests") {
      const suppliedTaskToken = request.headers.get("X-Internal-Task-Token") ?? "";
      if (!safeEqual(suppliedTaskToken, env.TELEGRAM_WEBHOOK_SECRET)) {
        return new Response("Unauthorized", { status: 401 });
      }
      let payload: ModelTestContinuationPayload;
      try {
        const body = await request.json() as Partial<ModelTestContinuationPayload>;
        if (!Number.isSafeInteger(body.chatId) || !Number.isSafeInteger(body.userId) ||
            typeof body.keyId !== "string" || !body.keyId ||
            !Number.isSafeInteger(body.progressMessageId) ||
            typeof body.language !== "string") {
          return new Response("Bad Request", { status: 400 });
        }
        payload = body as ModelTestContinuationPayload;
        const rawReportState = (body as { reportState?: unknown }).reportState;
        if (rawReportState && typeof rawReportState === "object") {
          const stateObject = rawReportState as { fingerprint?: unknown; at?: unknown };
          if (typeof stateObject.fingerprint === "string" &&
              typeof stateObject.at === "number" && Number.isFinite(stateObject.at)) {
            payload.reportState = { fingerprint: stateObject.fingerprint, at: stateObject.at };
          } else {
            delete payload.reportState;
          }
        } else {
          delete payload.reportState;
        }
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
      const telegram = new TelegramApi(env.TELEGRAM_BOT_TOKEN);
      ctx.waitUntil(runModelTestContinuation(env, telegram, payload, url.origin));
      return new Response("Accepted", { status: 202 });
    }
    if (request.method !== "POST" || url.pathname !== "/telegram/webhook") {
      return new Response("Not found", { status: 404 });
    }

    const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
    if (!safeEqual(supplied, env.TELEGRAM_WEBHOOK_SECRET)) {
      return new Response("Unauthorized", { status: 401 });
    }

    let update: TelegramUpdate;
    try {
      update = await request.json() as TelegramUpdate;
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    const telegram = new TelegramApi(env.TELEGRAM_BOT_TOKEN);
    if (update.callback_query) {
      // Acknowledge the button immediately, then process the callback in the background so
      // the webhook response returns quickly and the callback query ID does not expire in queue.
      await answerCallbackSafely(telegram, update.callback_query.id);
      ctx.waitUntil(handleCallback(update, env, telegram, ctx, url.origin)
        .catch((error) => notifyCallbackFailure(telegram, update, error)));
      return new Response("OK");
    }
    try {
      await handleMessage(update, env, telegram, ctx, url.origin);
      return new Response("OK");
    } catch (error) {
      console.error("Webhook processing failed:", error instanceof Error ? error.message : "unknown error");
      return new Response("Internal error", { status: 500 });
    }
  }
} satisfies ExportedHandler<Env>;
