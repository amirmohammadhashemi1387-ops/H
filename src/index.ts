import { detectLanguage, languageKeyboard, languageName, tr, type Language } from "./i18n";
import type { Env, TelegramMessage, TelegramUpdate, TelegramUser } from "./types";
import {
  TelegramApi, mainKeyboard, providerKeyboard,
  getTelegramEditState, seedTelegramEditState, isExpiredCallbackQueryError
} from "./telegram";
import { decryptSecret, encryptSecret, validateBaseUrl } from "./security";
import { checkCustomProviderAndDiscoverModels, checkProviderAndDiscoverModels, checkCloudflareProviderAndDiscoverModels, type ModelCapabilities } from "./providers";
import { generateImage, ImageGenerationError } from "./image-generation";
import { filterVerifiedImageModels, isVerifiedImageModel, probeImageModel, sanitizeErrorDetail, selectVerifiedImageModel, IMAGE_PROBE_PROMPT } from "./image-verification";
import { generateTextReply, CHAT_TOTAL_TIMEOUT_MS, CHAT_REPLY_BUDGET_MS, MIN_CHAT_ATTEMPT_MS, STREAM_IDLE_TIMEOUT_MS, remainingAttemptTimeoutMs, resolveChatMaxOutputTokens, resolveReasoningEffort, shouldTryFallback, withRateLimitRetries, type ChatAttachment, type ChatStreamOptions, type ChatTurn } from "./chat";
import {
  processChatQueueBatch, routeIncomingMessage, INTERNAL_QUEUE_ORIGIN,
  claimWebhookUpdate, markChatReplyStage, markChatUpdateStatus,
  CHAT_UPDATE_STATUS_DONE, CHAT_UPDATE_STATUS_FAILED
} from "./chat-queue";
import {
  DIRECT_RESPONSES_SQL, LITELLM_RESPONSES_SQL, litellmChatEndpoint,
  persistChatApiPreference
} from "./chat-api-preferences";
import { resolveUserSetupSession } from "./session";
import { ensureRuntimeSchema } from "./schema-compat";
import { disableImageMode, enableImageMode, isImageModeActiveForUser, isImageModePromptText } from "./image-mode";
import { attachmentKindForMime, decodeTextFile, evaluateAttachment, isPlainTextFile, ATTACHMENT_CPU_MAX_BYTES, TEXT_FILE_MAX_BYTES, type AttachmentKind } from "./attachments";
import { cleanupStaleState } from "./cleanup";
import { ThrottledMessageEditor, canFallbackAfterStreaming, buildStreamInterruptedText, reasoningStatusText, STREAM_EDIT_INTERVAL_MS, STREAM_MAX_LIVE_EDITS } from "./streaming";
import {
  TELEGRAM_SAFE_MESSAGE_LENGTH, escapeTelegramHtml, markdownToTelegramHtml,
  renderStreamingTelegramHtml, splitTelegramHtml
} from "./telegram-format";
import { compactChatHistory, createChatCacheKey, readChatResponseCache, summarizeTokenSavings, writeChatResponseCache } from "./optimization";
import { LiteLLMProvisionError, provisionLiteLLMModels, revokeLiteLLMKey } from "./litellm";
import { buildLiveReport, type ReportStatus } from "./live-report";
import {
  readCapabilities, modelCategoryLabel, modalityLabel, useCaseLabel,
  joinLabels, featureLabel, MODEL_PAGE_SIZE, type StoredModelRow
} from "./model-labels";
import {
  scoreChatModel, estimateModelCost, modelSupportsRequiredAttachments,
  orderReadyFallbacks, type ChatModelRecord, type RankedChatModel,
  type RequiredAttachment
} from "./model-ranking";
import { safeEqual } from "./text-utils";
import {
  MODEL_TEST_BATCH_SIZE, MODEL_TEST_CONCURRENCY, MODEL_TEST_CHAT_TIMEOUT_MS, MODEL_TEST_FREE_SUBREQUEST_LIMIT,
  MAX_SELF_CONTINUATION_HOPS, MAX_CRON_RESUMED_RUNS_PER_TICK, MODEL_TEST_STALE_RUN_MS,
  MAX_MODEL_TEST_RATE_LIMIT_RETRIES,
  isCloudflareDailyQuotaError, isProviderRateLimitError, isPaymentRequiredError,
  quotaExhaustedMessage, paymentRequiredMessage, rateLimitPausedMessage,
  planModelTestBatch, nextContinuationMode, estimateModelTestSubrequests,
  buildModelTestQueue, sortChatModelsForTest, sortImageModelsForProbe,
  type ModelTestJob, type ModelTestQuotaScope
} from "./model-test-quota";

// Host placeholder for service-binding continuation requests. env.SELF.fetch
// resolves through the binding, the hostname is never looked up.
const INTERNAL_SERVICE_ORIGIN = "https://api-getaway.internal";

const MAX_NEW_LITELLM_MODELS_PER_VERIFY = 8;
// Live streaming display shows at most TELEGRAM_SAFE_MESSAGE_LENGTH chars;
// rendering more Markdown than this head is wasted CPU.
const STREAM_RENDER_MAX_CHARS = 6000;
// Total bytes of previous-turn images restored into one request. Restoring
// up to 3 images of 10 MB each (re-download + base64 + JSON) on every
// message is heavy enough to trip the Worker CPU limit.
const HISTORY_IMAGE_TOTAL_MAX_BYTES = 3 * 1024 * 1024;
const HISTORY_IMAGE_MAX_COUNT = 2;
const LIVE_REPORT_MIN_EDIT_INTERVAL_MS = 1500;
// D1 allows at most 100 bound parameters per query and prefers smaller write
// transactions, so model catalogue writes are split into bounded batches.
const D1_BATCH_CHUNK_SIZE = 50;
// 1 only when the latest recorded image probe passed; unverified image
// models (never probed, or probe failed e.g. free-tier billing) stay hidden.
const IMAGE_VERIFIED_SQL =
  "(SELECT CASE WHEN (SELECT t.status FROM model_tests t WHERE t.model_id=m.id AND t.test_kind='image' ORDER BY t.id DESC LIMIT 1)='passed' THEN 1 ELSE 0 END) AS image_verified";
// Sanitized reason from the model's latest failed test (chat or image).
const LAST_ERROR_SQL =
  "(SELECT t.error_detail FROM model_tests t WHERE t.model_id=m.id AND t.status='failed' AND t.error_detail IS NOT NULL ORDER BY t.id DESC LIMIT 1) AS last_error_detail";

/** Unverified image models are hidden from every catalog; only counts show. */
function isHiddenUnverifiedImageRow(row: StoredModelRow): boolean {
  const caps = readCapabilities(row.capabilities_json);
  return caps.outputModalities.includes("image") && !caps.canChat &&
    !isVerifiedImageModel(row);
}

async function runBatchedStatements(
  db: Env["DB"],
  statements: D1PreparedStatement[],
  chunkSize = D1_BATCH_CHUNK_SIZE
): Promise<void> {
  for (let offset = 0; offset < statements.length; offset += chunkSize) {
    const chunk = statements.slice(offset, offset + chunkSize);
    if (chunk.length) await db.batch(chunk);
  }
}

const PROVIDERS: Record<string, { label: string; baseUrl: string }> = {
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  gemini: { label: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  anthropic: { label: "Anthropic", baseUrl: "https://api.anthropic.com/v1" },
  deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  groq: { label: "Groq", baseUrl: "https://api.groq.com/openai/v1" }
};

function isAdmin(env: Env, telegramId: number): boolean {
  return (env.ADMIN_TELEGRAM_IDS ?? "").split(",").map((id) => id.trim()).includes(String(telegramId));
}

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

/** Most frequent sanitized failure reason among this connection's models. */
function mostCommonError(rows: StoredModelRow[]): string | undefined {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.status === "unavailable" && row.last_error_detail) {
      counts.set(row.last_error_detail, (counts.get(row.last_error_detail) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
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
      "k.status AS key_status, c.capabilities_json, c.confidence, " + IMAGE_VERIFIED_SQL + ", " + LAST_ERROR_SQL + " " +
      "FROM models m INNER JOIN user_api_keys k ON k.id=m.provider_key_id " +
      "LEFT JOIN model_capabilities c ON c.model_id=m.id " +
      "WHERE k.user_id=? AND m.provider_key_id=? " +
      "ORDER BY CASE WHEN m.status='available' THEN 0 WHEN m.status='unavailable' THEN 1 ELSE 2 END, m.model_id"
    ).bind(userId, providerKeyId).all<StoredModelRow>()
    : await env.DB.prepare(
      "SELECT m.id, k.provider_name, m.model_id, m.display_name, m.status, " +
      "k.status AS key_status, c.capabilities_json, c.confidence, " + IMAGE_VERIFIED_SQL + " " +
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
  const visibleResults = result.results.filter((row) => !isHiddenUnverifiedImageRow(row));
  const sortedRows = [...visibleResults].sort((a, b) => {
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
  const apiImageRows = providerKeyId
    ? result.results.filter((row) => readCapabilities(row.capabilities_json).outputModalities.includes("image"))
    : [];
  const testSummary = providerKeyId ? {
    passed: apiChatRows.filter((row) => row.status === "available").length,
    totalChat: apiChatRows.length,
    failed: apiChatRows.filter((row) => row.status === "unavailable").length,
    nonChat: result.results.length - apiChatRows.length,
    imageTotal: apiImageRows.length,
    imageVerified: apiImageRows.filter((row) => isVerifiedImageModel(row)).length,
    topError: mostCommonError(result.results)
  } : undefined;
  await tg.editRichMessage(
    chatId,
    messageId,
    buildModelCatalogMessage(pageRows, language, false, totalCount, safePage, testSummary),
    getModelKeyboard(pageRows, language === "fa", safePage, totalCount, providerKeyId)
  );
}

function quotaScope(summary: { quotaCloudflare?: boolean }): ModelTestQuotaScope {
  return summary.quotaCloudflare ? "cloudflare" : "provider";
}

function buildModelCatalogMessage(
  rows: StoredModelRow[],
  language: Language,
  includeProgress = false,
  totalCount = rows.length,
  page = 0,
  testSummary?: { passed: number; totalChat: number; failed: number; nonChat: number; imageTotal?: number; imageVerified?: number; topError?: string; quotaPending?: number; quotaCloudflare?: boolean; paymentPending?: number }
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
        (row.status === "available" && caps.outputModalities.includes("image") && !caps.canChat
          ? (fa ? "🟢 تست ساخت تصویر: موفق" : "🟢 Image test: passed") :
          row.status === "available" ? (fa ? "🟢 تست پاسخ: موفق" : "🟢 Reply test: passed") :
          row.status === "unavailable" ? (fa ? "🔴 تست ناموفق" : "🔴 Test failed") +
            (row.last_error_detail ? ": " + row.last_error_detail.slice(0, 110) : "") :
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
            ? `نتیجه تست: ${testSummary.passed} مدل موفق از ${testSummary.totalChat} مدل گفت‌وگویی، ${testSummary.failed} ناموفق، ${testSummary.nonChat} غیرگفت‌وگویی` +
              (testSummary.imageTotal ? `\nمدل‌های تصویرساز: ${testSummary.imageVerified ?? 0} تأییدشده از ${testSummary.imageTotal} مدل شناسایی‌شده (بقیه تست ساخت تصویر را رد کردند و نمایش داده نمی‌شوند)` : "") +
              ((testSummary.quotaPending ?? 0) > 0 ? "\n" + quotaExhaustedMessage(true, testSummary.quotaPending!, quotaScope(testSummary)) : "") +
              ((testSummary.paymentPending ?? 0) > 0 ? "\n" + paymentRequiredMessage(true, testSummary.paymentPending!) : "")
            : `Test result: ${testSummary.passed} of ${testSummary.totalChat} chat models passed, ${testSummary.failed} failed, ${testSummary.nonChat} non-chat` +
              (testSummary.imageTotal ? `\nImage models: ${testSummary.imageVerified ?? 0} verified of ${testSummary.imageTotal} discovered (the rest failed the image test and are not shown)` : "") +
              ((testSummary.quotaPending ?? 0) > 0 ? "\n" + quotaExhaustedMessage(false, testSummary.quotaPending!, quotaScope(testSummary)) : "") +
              ((testSummary.paymentPending ?? 0) > 0 ? "\n" + paymentRequiredMessage(false, testSummary.paymentPending!) : "")) +
            (testSummary.topError
              ? (fa ? "\nدلیل رایج ناموفق بودن تست‌ها: " : "\nMost common test failure: ") + testSummary.topError +
                (/HTTP 401|HTTP 403|authentication|permission/i.test(testSummary.topError)
                  ? (fa
                      ? "\nبه نظر می‌رسد توکن اجازه اجرای مدل ندارد؛ برای Cloudflare توکن Workers AI با دسترسی Read و Write و Account ID درست لازم است."
                      : "\nThis looks like a token permission problem: for Cloudflare, use a Workers AI API token with Read and Write access and the matching Account ID.")
                  : "")
              : "")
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
  image_verified: number;
  chat_api_direct: number;
}

interface ModelSmokeTestSummary {
  tested: number;
  passed: number;
  failed: number;
  skipped: number;
  remaining: number;
  imageTotal: number;
  imageVerified: number;
  /** Pending models after a Cloudflare Workers AI daily quota (4006) stop. */
  quotaPending: number;
  /** True when the quota stop was Cloudflare's own daily neuron allocation. */
  quotaCloudflare: boolean;
  /** Pending models after a temporary provider rate limit (HTTP 429) stop. */
  rateLimitPending: number;
  paymentPending: number;
  /** The batch contained an image probe and needs the 15-minute cron budget. */
  deferred: boolean;
  /** The batch after this one contains an image probe (run it via cron). */
  nextBatchHasImage: boolean;
}

async function testDiscoveredModels(
  env: Env,
  provider: string,
  baseUrl: string,
  apiKey: string,
  keyId: string,
  language: Language,
  onProgress: (detail: string) => Promise<void>,
  options: { allowImageProbe: boolean }
): Promise<ModelSmokeTestSummary> {
  const result = await env.DB.prepare(
    "SELECT m.id, m.model_id, m.status, " + DIRECT_RESPONSES_SQL + " AS chat_api_direct, c.capabilities_json, " + IMAGE_VERIFIED_SQL +
    " FROM models m INNER JOIN user_api_keys k ON k.id=m.provider_key_id " +
    "LEFT JOIN model_capabilities c ON c.model_id=m.id WHERE m.provider_key_id=?"
  ).bind(keyId).all<ModelSmokeTestRow>();

  const capsOf = (model: ModelSmokeTestRow) => readCapabilities(model.capabilities_json);
  const allChatModels = result.results.filter((model) => capsOf(model).canChat);
  const allImageModels = result.results.filter((model) =>
    capsOf(model).outputModalities.includes("image"));
  // Image models are verified only by a real generation probe. Models still
  // awaiting a probe (fresh discovery resets status to 'untested'; rows from
  // before image probing sit at 'not_chat') are queued; already-probed models
  // (available/unavailable) are not re-probed within this verification run.
  // Already-verified models are not re-tested: rediscovery preserves
  // 'available', so re-tests only check new/failed models and cannot burn
  // quota re-proving models that already passed.
  const chatQueue = sortChatModelsForTest(
    allChatModels.filter((model) => model.status === "untested"));
  const imageQueue = sortImageModelsForProbe(allImageModels.filter((model) =>
    model.image_verified !== 1 &&
    (model.status === "untested" || model.status === "not_chat")));
  const otherNonChatModels = result.results.filter((model) =>
    !capsOf(model).canChat && !capsOf(model).outputModalities.includes("image"));
  let passed = allChatModels.filter((model) => model.status === "available").length;
  let failed = allChatModels.filter((model) => model.status === "unavailable").length;
  let imageVerified = allImageModels.filter((model) => model.image_verified === 1).length;
  let completed = passed + failed;
  let persistenceFailed = false;
  let batchCompleted = 0;
  let quotaHit = false;
  let rateLimitHit = false;
  let quotaCloudflare = false;
  let paymentHit = false;
  const stopRequested = () => quotaHit || rateLimitHit || paymentHit;

  if (otherNonChatModels.length) {
    // Only rows not already marked: after the first invocation this is empty,
    // so later hops spend no D1 statements re-marking the same models.
    const unmarked = otherNonChatModels.filter((model) => model.status !== "not_chat");
    if (unmarked.length) {
      await runBatchedStatements(env.DB, unmarked.map((model) => env.DB.prepare(
        "UPDATE models SET status='not_chat' WHERE id=?"
      ).bind(model.id)));
    }
  }

  // Interleave chat and image checks so image models get verified early
  // instead of waiting behind a long chat queue; free models (chat and image)
  // are always queued ahead of paid ones. Each invocation runs at most
  // MODEL_TEST_BATCH_SIZE checks with MODEL_TEST_CONCURRENCY simultaneous
  // provider requests (estimateModelTestSubrequests stays below the Free-plan
  // 50-subrequest limit); the scheduler chains a bounded number of hops and
  // then hands the queue to the every-minute Cron Trigger.
  const queue = buildModelTestQueue(chatQueue, imageQueue);
  const batch = planModelTestBatch(queue);
  const batchIds = new Set(batch.map((job) => job.model.id));
  const nextBatch = planModelTestBatch(queue.filter((job) => !batchIds.has(job.model.id)));
  const nextBatchHasImage = nextBatch.some((job) => job.kind === "image");

  if (!options.allowImageProbe && batch.some((job) => job.kind === "image")) {
    // A 45-second image probe does not fit the 30-second waitUntil window of a
    // self-chained HTTP continuation. Leave the batch untouched and let the
    // scheduler persist it as paused so the cron invocation (15-minute wall
    // budget) runs it.
    return {
      tested: completed,
      passed,
      failed,
      skipped: otherNonChatModels.length,
      remaining: queue.length,
      imageTotal: allImageModels.length,
      imageVerified,
      quotaPending: 0,
      quotaCloudflare: false,
      rateLimitPending: 0,
      paymentPending: 0,
      deferred: true,
      nextBatchHasImage: true
    };
  }

  const runChatTest = async (model: ModelSmokeTestRow): Promise<void> => {
    if (stopRequested()) return;
    const startedAt = Date.now();
    let status = "failed";
    let errorCode: string | null = null;
    let errorDetail: string | null = null;
    try {
      const capabilities = capsOf(model);
      const tokenBudget = provider === "gemini" ? 128 :
        provider === "groq" && /qwen3\.8-27b/i.test(model.model_id) ? 256 : 16;
      const supportsLowReasoning = capabilities.supportedParameters.includes("reasoning_effort");
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const testPromise = generateTextReply(
        provider,
        baseUrl,
        apiKey,
        model.model_id,
        [{ role: "user", content: "Reply with exactly: OK" }],
        "en",
        tokenBudget,
        MODEL_TEST_CHAT_TIMEOUT_MS - 1000,
        supportsLowReasoning ? "low" : undefined,
        true,
        capabilities.inputModalities.includes("image"),
        undefined,
        undefined,
        {
          // Model tests call the provider directly, so only a direct-route
          // preference for this exact endpoint applies here.
          apiFormat: model.chat_api_direct === 1 ? "responses" : null,
          onApiFormatDetected: async () => {
            await persistChatApiPreference(env.DB, {
              providerKeyId: keyId, modelId: model.model_id,
              route: "direct", endpoint: baseUrl
            });
          }
        }
      );
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error("model_test_timeout")), MODEL_TEST_CHAT_TIMEOUT_MS);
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
      if (isCloudflareDailyQuotaError(error, provider)) {
        // Cloudflare Workers AI daily neuron allocation (HTTP 429 / 4006):
        // stop the whole run until the 00:00 UTC reset, keep this model
        // pending (not failed), and record nothing that could overwrite a pass.
        quotaHit = true;
        quotaCloudflare = true;
        try {
          await env.DB.prepare("UPDATE models SET status='untested' WHERE id=? AND status<>'available'")
            .bind(model.id).run();
        } catch { /* pending state is also the pre-test state */ }
        return;
      }
      if (isProviderRateLimitError(error, provider)) {
        // Temporary provider-side HTTP 429 / rate limit: pause the run and let
        // the cron trigger retry it (bounded retries); keep this model pending
        // and never record it as failed.
        rateLimitHit = true;
        try {
          await env.DB.prepare("UPDATE models SET status='untested' WHERE id=? AND status<>'available'")
            .bind(model.id).run();
        } catch { /* pending state is also the pre-test state */ }
        return;
      }
      if (isPaymentRequiredError(error)) {
        // Payment/credit refusal (HTTP 402, insufficient balance, locked free
        // tier): every further model would fail the same way, so stop early
        // and keep this and the remaining models pending (never failed).
        paymentHit = true;
        try {
          await env.DB.prepare("UPDATE models SET status='untested' WHERE id=? AND status<>'available'")
            .bind(model.id).run();
        } catch { /* pending state is also the pre-test state */ }
        return;
      }
      failed++;
      const message = error instanceof Error ? error.message : "unknown_error";
      errorDetail = sanitizeErrorDetail(error);
      errorCode = /HTTP 401|HTTP 403/i.test(message) ? "auth_error"
        : /HTTP 404/i.test(message) ? "model_not_found"
        : /HTTP 429|rate.?limit/i.test(message) ? "rate_limited"
        : /timed out|timeout|could not be reached/i.test(message) ? "timeout_or_network"
        : /no text|empty_response/i.test(message) ? "empty_response"
        : "request_failed";
      console.error("Model test failed:", {
        provider, model: model.model_id, kind: "chat", errorCode, errorDetail
      });
    }
    completed++;
    batchCompleted++;
    try {
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE models SET status=? WHERE id=?"
        ).bind(status === "passed" ? "available" : "unavailable", model.id),
        env.DB.prepare(
          "INSERT INTO model_tests (model_id, status, latency_ms, error_code, test_kind, error_detail) VALUES (?, ?, ?, ?, 'chat', ?)"
        ).bind(model.id, status, Math.max(0, Date.now() - startedAt), errorCode, errorDetail)
      ]);
    } catch (error) {
      persistenceFailed = true;
      console.error("Could not save model test result:", model.model_id,
        error instanceof Error ? error.message : "unknown error");
    }
  };

  const runImageProbe = async (model: ModelSmokeTestRow): Promise<void> => {
    if (stopRequested()) return;
    // Real minimal generation through the same dispatch /image uses. The
    // probe image is discarded; only success/failure is recorded. A model
    // whose probe fails (free-tier billing, unsupported route, auth, ...)
    // stays hidden from the image catalog and selection.
    const probe = await probeImageModel(async () => {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error("image_probe_timeout")), 45000);
      });
      try {
        return await Promise.race([
          generateImage({ provider, baseUrl, apiKey, modelId: model.model_id, prompt: IMAGE_PROBE_PROMPT }),
          timeoutPromise
        ]);
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      }
    });
    if (probe.status === "failed" && isCloudflareDailyQuotaError(probe.errorDetail ?? "", provider)) {
      // Do not record a failed probe: it would hide a previously verified
      // model. Keep it pending and stop testing until the daily reset.
      quotaHit = true;
      quotaCloudflare = true;
      try {
        await env.DB.prepare("UPDATE models SET status='untested' WHERE id=? AND status<>'available'")
          .bind(model.id).run();
      } catch { /* pending state is also the pre-test state */ }
      return;
    }
    if (probe.status === "failed" && isProviderRateLimitError(probe.errorDetail ?? "", provider)) {
      // Provider-side 429 on the image probe: same retry-later path as chat.
      rateLimitHit = true;
      try {
        await env.DB.prepare("UPDATE models SET status='untested' WHERE id=? AND status<>'available'")
          .bind(model.id).run();
      } catch { /* pending state is also the pre-test state */ }
      return;
    }
    if (probe.status === "passed") imageVerified++;
    else {
      console.error("Model test failed:", {
        provider, model: model.model_id, kind: "image",
        errorCode: probe.errorCode, errorDetail: probe.errorDetail
      });
    }
    batchCompleted++;
    try {
      const statements = [
        env.DB.prepare(
          "INSERT INTO model_tests (model_id, status, latency_ms, error_code, test_kind, error_detail) VALUES (?, ?, ?, ?, 'image', ?)"
        ).bind(model.id, probe.status, probe.latencyMs, probe.errorCode, probe.errorDetail)
      ];
      // Image-only models mirror probe outcome in models.status. A model
      // that is also chat-capable keeps the status its chat test decides;
      // image visibility is governed by the recorded probe either way.
      if (!capsOf(model).canChat) {
        statements.unshift(env.DB.prepare(
          "UPDATE models SET status=? WHERE id=?"
        ).bind(probe.status === "passed" ? "available" : "unavailable", model.id));
      }
      await env.DB.batch(statements);
    } catch (error) {
      persistenceFailed = true;
      console.error("Could not save image probe result:", model.model_id,
        error instanceof Error ? error.message : "unknown error");
    }
  };

  await onProgress(language === "fa"
    ? `${allChatModels.length} مدل گفت‌وگویی و ${allImageModels.length} مدل تصویرساز پیدا شد. مدل‌های تصویرساز فقط پس از تست موفق ساخت تصویر نمایش داده می‌شوند. مدل‌های رایگان اول آزمایش می‌شوند و این دسته حداکثر ${MODEL_TEST_BATCH_SIZE} مدل را با حداکثر ${MODEL_TEST_CONCURRENCY} درخواست هم‌زمان بررسی می‌کند.`
    : `Found ${allChatModels.length} chat models and ${allImageModels.length} image models. Image models are shown only after a successful image-generation test. Free models are tested first; checking the next batch of up to ${MODEL_TEST_BATCH_SIZE} models with at most ${MODEL_TEST_CONCURRENCY} simultaneous requests...`);
  // Bounded concurrency: at most MODEL_TEST_CONCURRENCY provider requests are
  // in flight (Workers Free plan allows 6 simultaneously waiting for headers;
  // 1 chat + 1 image probe = 2 stays far below that and gentle on providers).
  // A quota/credit stop sets stopRequested(), after which no new job starts;
  // at most the already in-flight requests (<= concurrency) finish. That
  // keeps the early stop intact without serialising the whole batch.
  const chatJobs = batch.filter((job) => job.kind === "chat");
  const imageJobs = batch.filter((job) => job.kind === "image");
  // Hard guard: a batch must never exceed the Workers Free-plan subrequest
  // budget (50), counting every D1 statement and Telegram edit.
  const estimatedSubrequests = estimateModelTestSubrequests(chatJobs.length, imageJobs.length);
  if (estimatedSubrequests > MODEL_TEST_FREE_SUBREQUEST_LIMIT) {
    throw new Error(`Model test batch would exceed the Workers Free plan subrequest budget (${estimatedSubrequests}/${MODEL_TEST_FREE_SUBREQUEST_LIMIT}).`);
  }
  const chatConcurrency = imageJobs.length
    ? Math.max(1, MODEL_TEST_CONCURRENCY - 1)
    : MODEL_TEST_CONCURRENCY;
  const runPool = async (jobs: Array<ModelTestJob<ModelSmokeTestRow>>, limit: number, worker: (job: ModelTestJob<ModelSmokeTestRow>) => Promise<void>): Promise<void> => {
    let cursor = 0;
    const runner = async (): Promise<void> => {
      while (!stopRequested()) {
        const index = cursor++;
        if (index >= jobs.length) return;
        await worker(jobs[index]!);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, () => runner()));
  };
  await Promise.all([
    runPool(chatJobs, chatConcurrency, (job) => runChatTest(job.model)),
    runPool(imageJobs, 1, (job) => runImageProbe(job.model))
  ]);
  if (persistenceFailed) throw new Error("Could not persist one or more model test results.");
  const pending = Math.max(0, queue.length - batchCompleted);
  const quotaPending = quotaHit ? pending : 0;
  const rateLimitPending = rateLimitHit ? pending : 0;
  const paymentPending = paymentHit ? pending : 0;
  const remaining = quotaHit || rateLimitHit || paymentHit ? 0 : pending;
  const quotaScopeValue: ModelTestQuotaScope = quotaCloudflare ? "cloudflare" : "provider";
  await onProgress(language === "fa"
    ? `آزمایش‌شده: ${completed}/${allChatModels.length}\nموفق: ${passed} | ناموفق: ${failed} | در صف: ${pending}\nمدل‌های تصویرساز تأییدشده: ${imageVerified}/${allImageModels.length}\n${quotaPending > 0 ? quotaExhaustedMessage(true, quotaPending, quotaScopeValue) : rateLimitPending > 0 ? rateLimitPausedMessage(true, rateLimitPending, 1, MAX_MODEL_TEST_RATE_LIMIT_RETRIES) : paymentPending > 0 ? paymentRequiredMessage(true, paymentPending) : remaining > 0 ? "در حال آماده‌سازی دسته بعدی..." : "آزمایش همه مدل‌ها تمام شد."}`
    : `Tested: ${completed}/${allChatModels.length}\nPassed: ${passed} | Failed: ${failed} | Pending: ${pending}\nVerified image models: ${imageVerified}/${allImageModels.length}\n${quotaPending > 0 ? quotaExhaustedMessage(false, quotaPending, quotaScopeValue) : rateLimitPending > 0 ? rateLimitPausedMessage(false, rateLimitPending, 1, MAX_MODEL_TEST_RATE_LIMIT_RETRIES) : paymentPending > 0 ? paymentRequiredMessage(false, paymentPending) : remaining > 0 ? "Preparing the next batch..." : "All model tests completed."}`);
  return {
    tested: completed,
    passed,
    failed,
    skipped: otherNonChatModels.length,
    remaining,
    imageTotal: allImageModels.length,
    imageVerified,
    quotaPending,
    quotaCloudflare,
    rateLimitPending,
    paymentPending,
    deferred: false,
    nextBatchHasImage
  };
}

interface ModelTestContinuationPayload {
  chatId: number;
  userId: number;
  keyId: string;
  language: Language;
  progressMessageId: number;
  reportState?: { fingerprint: string; at: number };
  /** Depth of this invocation inside the current self-fetch chain (1 = first hop). */
  hop?: number;
  /** Identifies the active run in `model_test_runs` (a newer test supersedes older chains). */
  runId?: string;
}

interface ModelTestRunRow {
  key_id: string;
  run_id: string;
  user_id: number;
  chat_id: number;
  progress_message_id: number;
  language: string;
  report_state_json: string | null;
  hop: number;
  state: string;
  /** Consecutive provider HTTP 429 pauses already retried for this run. */
  rate_limit_retries?: number | null;
}

interface ModelTestRunInput {
  keyId: string;
  runId: string;
  userId: number;
  chatId: number;
  progressMessageId: number;
  language: Language;
  reportState?: { fingerprint: string; at: number };
  hop: number;
  state: "active" | "paused";
  rateLimitRetries?: number;
}

/**
 * Upserts the durable continuation state for a model-test run. The row is the
 * source of truth for the every-minute Cron Trigger: a paused row (hop cap
 * reached, image batch awaiting the 15-minute cron budget, self-fetch failed)
 * or an active row untouched for MODEL_TEST_STALE_RUN_MS is resumed from here.
 */
async function writeModelTestRun(env: Env, run: ModelTestRunInput, options: { allowReplace?: boolean } = {}): Promise<void> {
  const guard = options.allowReplace ? "" : " WHERE model_test_runs.run_id=excluded.run_id";
  await env.DB.prepare(
    "INSERT INTO model_test_runs (key_id, run_id, user_id, chat_id, progress_message_id, language, report_state_json, hop, state, rate_limit_retries, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now')) " +
    "ON CONFLICT(key_id) DO UPDATE SET run_id=excluded.run_id, user_id=excluded.user_id, chat_id=excluded.chat_id, " +
    "progress_message_id=excluded.progress_message_id, language=excluded.language, report_state_json=excluded.report_state_json, " +
    "hop=excluded.hop, state=excluded.state, rate_limit_retries=excluded.rate_limit_retries, updated_at=excluded.updated_at" + guard
  ).bind(
    run.keyId, run.runId, run.userId, run.chatId, run.progressMessageId, run.language,
    run.reportState ? JSON.stringify(run.reportState) : null, run.hop, run.state, run.rateLimitRetries ?? 0
  ).run();
}

async function loadModelTestRun(env: Env, keyId: string): Promise<ModelTestRunRow | null> {
  return env.DB.prepare(
    "SELECT key_id, run_id, user_id, chat_id, progress_message_id, language, report_state_json, hop, state, rate_limit_retries FROM model_test_runs WHERE key_id=?"
  ).bind(keyId).first<ModelTestRunRow>();
}

/** Removes the run row only when it still belongs to this run (never a newer run's row). */
async function deleteModelTestRun(env: Env, keyId: string, runId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM model_test_runs WHERE key_id=? AND run_id=?").bind(keyId, runId).run();
}

function parseReportState(json: string | null): { fingerprint: string; at: number } | undefined {
  if (!json) return undefined;
  try {
    const parsed = JSON.parse(json) as { fingerprint?: unknown; at?: unknown };
    if (typeof parsed.fingerprint === "string" && typeof parsed.at === "number" && Number.isFinite(parsed.at)) {
      return { fingerprint: parsed.fingerprint, at: parsed.at };
    }
  } catch { /* ignore malformed state */ }
  return undefined;
}

/**
 * Schedules the next self-fetch hop through the SELF service binding. Returns
 * false (instead of throwing) when the hop could not be scheduled, so the
 * caller can pause the run for cron pickup and log the exact platform error.
 */
async function scheduleModelTestContinuation(
  origin: string,
  env: Env,
  payload: ModelTestContinuationPayload
): Promise<boolean> {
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
  try {
    const response = await env.SELF.fetch(continuationRequest);
    if (!response.ok) {
      const responseDetail = (await response.text().catch(() => "")).slice(0, 300);
      console.error("Model test self-continuation rejected:", {
        keyId: payload.keyId, hop: payload.hop, status: response.status,
        statusText: response.statusText, detail: responseDetail
      });
      return false;
    }
    return true;
  } catch (error) {
    console.error("Model test self-continuation request failed:", {
      keyId: payload.keyId, hop: payload.hop,
      error: error instanceof Error ? error.message : String(error ?? "unknown error")
    });
    return false;
  }
}

async function finalizeModelCatalog(
  env: Env,
  tg: TelegramApi,
  chatId: number,
  keyId: string,
  language: Language,
  progressMessageId: number,
  testOutcome?: {
    quotaPending?: number;
    quotaCloudflare?: boolean;
    rateLimitPending?: number;
    paymentPending?: number;
  }
): Promise<void> {
  const fa = language === "fa";
  const modelRows = await env.DB.prepare(
    "SELECT m.id, k.provider_name, m.model_id, m.display_name, m.status, k.status AS key_status, " +
    "c.capabilities_json, c.confidence, " + IMAGE_VERIFIED_SQL + ", " + LAST_ERROR_SQL + " FROM models m " +
    "INNER JOIN user_api_keys k ON k.id=m.provider_key_id " +
    "LEFT JOIN model_capabilities c ON c.model_id=m.id " +
    "WHERE m.provider_key_id=? " +
    "ORDER BY CASE WHEN m.status='available' THEN 0 WHEN m.status='unavailable' THEN 1 ELSE 2 END, m.model_id"
  ).bind(keyId).all<StoredModelRow>();

  if (modelRows.results.length) {
    const chatModels = modelRows.results.filter((row) => readCapabilities(row.capabilities_json).canChat);
    const imageRows = modelRows.results.filter((row) =>
      readCapabilities(row.capabilities_json).outputModalities.includes("image"));
    const visibleRows = modelRows.results.filter((row) => !isHiddenUnverifiedImageRow(row));
    const testSummary = {
      passed: chatModels.filter((row) => row.status === "available").length,
      totalChat: chatModels.length,
      failed: chatModels.filter((row) => row.status === "unavailable").length,
      nonChat: modelRows.results.length - chatModels.length,
      imageTotal: imageRows.length,
      imageVerified: imageRows.filter((row) => isVerifiedImageModel(row)).length,
      quotaPending: (testOutcome?.quotaPending ?? 0) + (testOutcome?.rateLimitPending ?? 0),
      quotaCloudflare: testOutcome?.quotaCloudflare ?? false,
      paymentPending: testOutcome?.paymentPending ?? 0,
      topError: mostCommonError(modelRows.results)
    };
    const firstPageRows = visibleRows.slice(0, MODEL_PAGE_SIZE);
    await tg.editRichMessage(
      chatId,
      progressMessageId,
      buildModelCatalogMessage(firstPageRows, language, true, visibleRows.length, 0, testSummary),
      getModelKeyboard(firstPageRows, fa, 0, visibleRows.length, keyId),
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

const PAUSED_CONTINUATION_DETAIL_FA =
  "ادامهٔ آزمایش مدل‌ها در دقیقهٔ بعد به‌صورت خودکار اجرا می‌شود...";
const PAUSED_CONTINUATION_DETAIL_EN =
  "The next batch of model tests will run automatically on the next scheduled minute...";

async function runModelTestContinuation(
  env: Env,
  tg: TelegramApi,
  payload: ModelTestContinuationPayload,
  origin: string,
  mode: "http" | "cron" = "http"
): Promise<void> {
  const fa = payload.language === "fa";
  seedTelegramEditState(payload.chatId, payload.progressMessageId, payload.reportState);
  try {
    const existingRun = await loadModelTestRun(env, payload.keyId);
    if (mode === "http" && existingRun && payload.runId && existingRun.run_id !== payload.runId) {
      // A newer test (or key deletion + re-add) superseded this chain.
      console.log("Model test continuation skipped: superseded by a newer run.", {
        keyId: payload.keyId, runId: payload.runId
      });
      return;
    }
    if (mode === "http" && existingRun && payload.runId &&
        existingRun.run_id === payload.runId && existingRun.state === "paused") {
      // Already handed to the cron trigger; the stale hop must not double-run it.
      console.log("Model test continuation skipped: run is paused for cron pickup.", {
        keyId: payload.keyId, runId: payload.runId
      });
      return;
    }
    const runId = payload.runId ?? existingRun?.run_id ?? crypto.randomUUID();
    // hop 0 = cron-root invocation; HTTP hops are 1..MAX_SELF_CONTINUATION_HOPS.
    const hop = mode === "cron" ? 0
      : Math.min(Math.max(1, Math.trunc(payload.hop ?? existingRun?.hop ?? 1)), MAX_SELF_CONTINUATION_HOPS);
    const writeRun = async (
      state: "active" | "paused",
      nextHop: number,
      reportState?: { fingerprint: string; at: number },
      rateLimitRetries = 0
    ) => {
      await writeModelTestRun(env, {
        keyId: payload.keyId, runId, userId: payload.userId, chatId: payload.chatId,
        progressMessageId: payload.progressMessageId, language: payload.language,
        reportState: reportState ?? getTelegramEditState(payload.chatId, payload.progressMessageId),
        hop: nextHop, state, rateLimitRetries
      });
    };
    if (mode === "http") await writeRun("active", hop);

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
      },
      { allowImageProbe: mode === "cron" }
    );
    console.log("Model test batch:", {
      provider: savedKey.provider_name,
      mode,
      hop,
      tested: smokeTest.tested,
      passed: smokeTest.passed,
      failed: smokeTest.failed,
      remaining: smokeTest.remaining,
      quotaPending: smokeTest.quotaPending,
      quotaCloudflare: smokeTest.quotaCloudflare,
      rateLimitPending: smokeTest.rateLimitPending,
      paymentPending: smokeTest.paymentPending,
      deferred: smokeTest.deferred,
      nextBatchHasImage: smokeTest.nextBatchHasImage
    });

    if (smokeTest.rateLimitPending > 0) {
      // Provider-side HTTP 429 rate limit: temporary. Pause and let the
      // every-minute cron tick retry the same queue, bounded so it never
      // loops forever. The retry counter is stored on the run row.
      const retriesSoFar = Math.max(0, existingRun?.rate_limit_retries ?? 0);
      const retryAttempt = retriesSoFar + 1;
      if (retryAttempt <= MAX_MODEL_TEST_RATE_LIMIT_RETRIES) {
        await writeRun("paused", 0, undefined, retryAttempt);
        await updateLiveReport(
          tg, payload.chatId, payload.progressMessageId, payload.language,
          "done", "done", "running",
          rateLimitPausedMessage(fa, smokeTest.rateLimitPending, retryAttempt, MAX_MODEL_TEST_RATE_LIMIT_RETRIES)
        );
        return;
      }
      // Retries exhausted: stop cleanly with a provider-specific message and
      // leave the remaining models pending (never counted as failed).
      await deleteModelTestRun(env, payload.keyId, runId);
      await finalizeModelCatalog(
        env, tg, payload.chatId, payload.keyId, payload.language, payload.progressMessageId,
        { rateLimitPending: smokeTest.rateLimitPending, quotaCloudflare: false }
      );
      return;
    }

    if (smokeTest.deferred) {
      // The next batch starts with an image probe (45 s timeout): it must run
      // in the cron invocation (15-minute wall budget), not in a 30 s waitUntil hop.
      await writeRun("paused", 0);
      await updateLiveReport(
        tg, payload.chatId, payload.progressMessageId, payload.language,
        "done", "done", "running", fa ? PAUSED_CONTINUATION_DETAIL_FA : PAUSED_CONTINUATION_DETAIL_EN
      );
      return;
    }

    const decision = nextContinuationMode({
      remaining: smokeTest.remaining,
      hop,
      nextBatchHasImage: smokeTest.nextBatchHasImage
    });
    if (decision === "self") {
      const nextPayload: ModelTestContinuationPayload = { ...payload, hop: hop + 1, runId };
      const reportState = getTelegramEditState(payload.chatId, payload.progressMessageId);
      if (reportState) nextPayload.reportState = reportState;
      else delete nextPayload.reportState;
      await writeRun("active", hop + 1, reportState);
      const scheduled = await scheduleModelTestContinuation(origin, env, nextPayload);
      if (scheduled) return;
      // The self-fetch hop failed (for example a platform limit): never end the
      // run with an error - persist it as paused so the cron trigger resumes it
      // within a minute with a fresh chain.
      await writeRun("paused", 0, reportState);
      await updateLiveReport(
        tg, payload.chatId, payload.progressMessageId, payload.language,
        "done", "done", "running", fa ? PAUSED_CONTINUATION_DETAIL_FA : PAUSED_CONTINUATION_DETAIL_EN
      );
      return;
    }
    if (decision === "cron") {
      await writeRun("paused", 0);
      await updateLiveReport(
        tg, payload.chatId, payload.progressMessageId, payload.language,
        "done", "done", "running", fa ? PAUSED_CONTINUATION_DETAIL_FA : PAUSED_CONTINUATION_DETAIL_EN
      );
      return;
    }
    await deleteModelTestRun(env, payload.keyId, runId);
    await finalizeModelCatalog(
      env, tg, payload.chatId, payload.keyId, payload.language, payload.progressMessageId,
      {
        quotaPending: smokeTest.quotaPending,
        quotaCloudflare: smokeTest.quotaCloudflare,
        paymentPending: smokeTest.paymentPending
      }
    );
  } catch (error) {
    console.error("Model test continuation failed:", error instanceof Error ? error.message : "unknown error", {
      keyId: payload.keyId, hop: payload.hop, mode
    });
    await updateLiveReport(
      tg, payload.chatId, payload.progressMessageId, payload.language,
      "done", "done", "failed",
      fa
        ? "آزمایش مدل‌ها متوقف شد. می‌توانی از گزینه تست مجدد API دوباره شروع کنی."
        : "Model testing stopped unexpectedly. You can restart it with Test API.",
    );
  }
}

/**
 * Every-minute Cron Trigger: resumes runs that paused (hop cap reached, image
 * batch, self-fetch failure) and recovers active runs abandoned for longer
 * than MODEL_TEST_STALE_RUN_MS (for example an isolate killed mid-batch).
 * A cron invocation is a fresh top-level request, so the resumed run starts a
 * new self-fetch chain at hop 0 and never approaches Cloudflare's 16-invocation
 * loop limit. The cron invocation has a 15-minute wall budget and awaits each
 * resumed batch directly.
 */
async function resumeModelTestRunsFromCron(env: Env): Promise<void> {
  const staleBefore = new Date(Date.now() - MODEL_TEST_STALE_RUN_MS).toISOString();
  // Idle tick: one tiny indexed D1 read, zero external fetches when no run
  // needs attention (the Telegram client is created only for a resumed row).
  const rows = await env.DB.prepare(
    "SELECT key_id, run_id, user_id, chat_id, progress_message_id, language, report_state_json, hop, state, rate_limit_retries " +
    "FROM model_test_runs WHERE state='paused' OR updated_at < ? ORDER BY updated_at LIMIT ?"
  ).bind(staleBefore, MAX_CRON_RESUMED_RUNS_PER_TICK).all<ModelTestRunRow>();
  if (!rows.results.length) return;
  const telegram = new TelegramApi(env.TELEGRAM_BOT_TOKEN);
  for (const row of rows.results) {
    // Claim the row first so an overlapping tick cannot pick it up twice.
    const claim = await env.DB.prepare(
      "UPDATE model_test_runs SET state='active', hop=0, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
      "WHERE key_id=? AND run_id=?"
    ).bind(row.key_id, row.run_id).run();
    if (!claim.meta.changes) continue;
    console.log("Resuming paused model test run from cron:", {
      keyId: row.key_id, runId: row.run_id, previousState: row.state, previousHop: row.hop
    });
    const payload: ModelTestContinuationPayload = {
      chatId: row.chat_id,
      userId: row.user_id,
      keyId: row.key_id,
      language: (row.language === "en" ? "en" : "fa") as Language,
      progressMessageId: row.progress_message_id,
      hop: 0,
      runId: row.run_id
    };
    const reportState = parseReportState(row.report_state_json);
    if (reportState) payload.reportState = reportState;
    await runModelTestContinuation(env, telegram, payload, INTERNAL_SERVICE_ORIGIN, "cron");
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
            await runBatchedStatements(env.DB, error.partial.registeredAliases.map((item) => {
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
          // Keep verified models verified across re-discovery so a re-test
          // does not re-burn quota re-proving them.
          "status=CASE WHEN models.status='available' THEN 'available' ELSE 'untested' END, " +
          "last_discovered_at=excluded.last_discovered_at"
        ).bind(keyId, model.id, model.displayName)
      );
      await runBatchedStatements(env.DB, statements);
      if (centralRouting?.registeredAliases.length) {
        await runBatchedStatements(env.DB, centralRouting.registeredAliases.map((item) => env.DB.prepare(
          "UPDATE models SET litellm_model_alias=? WHERE provider_key_id=? AND model_id=?"
        ).bind(item.alias, keyId, item.modelId)));
      }

      const storedModels = await env.DB.prepare(
        "SELECT id, model_id FROM models WHERE provider_key_id=?"
      ).bind(keyId).all<{ id: number; model_id: string }>();
      // Remove models no longer advertised by the provider so the report is current.
      // The diff is computed in JS and each stale row is deleted by primary key so
      // no query ever binds more than one model ID (D1 caps bound parameters at 100).
      const currentModelIdSet = new Set(check.models.map((model) => model.id));
      const staleModels = storedModels.results.filter((stored) => !currentModelIdSet.has(stored.model_id));
      if (staleModels.length) {
        await runBatchedStatements(env.DB, staleModels.map((stale) =>
          env.DB.prepare("DELETE FROM models WHERE id=?").bind(stale.id)
        ));
      }

      const capabilityStatements = storedModels.results.flatMap((stored) => {
        if (!currentModelIdSet.has(stored.model_id)) return [];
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
      await runBatchedStatements(env.DB, capabilityStatements);

      // Durable run row + first continuation hop. The run row lets the cron
      // trigger resume this run if the first self-fetch hop cannot be scheduled
      // or a later chain stops (hop cap, image batch, failure).
      const runId = crypto.randomUUID();
      const reportState = getTelegramEditState(chatId, progressMessageId);
      const continuationPayload: ModelTestContinuationPayload = {
        chatId,
        userId,
        keyId,
        language,
        progressMessageId,
        hop: 1,
        runId
      };
      if (reportState) continuationPayload.reportState = reportState;
      await writeModelTestRun(env, {
        keyId, runId, userId, chatId, progressMessageId, language,
        reportState, hop: 1, state: "active"
      }, { allowReplace: true });
      const scheduled = await scheduleModelTestContinuation(origin, env, continuationPayload);
      if (!scheduled) {
        await writeModelTestRun(env, {
          keyId, runId, userId, chatId, progressMessageId, language,
          reportState, hop: 0, state: "paused"
        }, { allowReplace: true });
        console.error("Initial model-test batch could not be scheduled; paused for cron pickup.", {
          keyId, runId
        });
      }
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
      await runBatchedStatements(env.DB, provisioned.registeredAliases.map((item) => env.DB.prepare(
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
          await runBatchedStatements(env.DB, error.partial.registeredAliases.map((item) => env.DB.prepare(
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

async function rankChatModels(
  env: Env,
  userId: number,
  excludedProviderKeyId?: string,
  excludedModelId?: string,
  requiredAttachments: readonly RequiredAttachment[] = []
): Promise<RankedChatModel[]> {
  const result = await env.DB.prepare(
    "SELECT m.id, m.model_id, m.display_name, m.provider_key_id, k.provider_name, " +
    "k.base_url, k.status AS key_status, k.api_key_ciphertext, k.api_key_iv, k.litellm_key_ciphertext, k.litellm_key_iv, m.litellm_model_alias, " +
    DIRECT_RESPONSES_SQL + " AS chat_api_direct, " + LITELLM_RESPONSES_SQL + " AS chat_api_litellm, c.capabilities_json, " +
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
    litellmChatEndpoint(env.LITELLM_BASE_URL),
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
    chat_api_direct: number;
    chat_api_litellm: number;
    capabilities_json: string | null;
    avg_latency_ms: number | null;
    usage_reliability: number | null;
    test_latency_ms: number | null;
    test_reliability: number | null;
  }>();

  return result.results
    .filter((row) => modelSupportsRequiredAttachments(
      row.capabilities_json,
      // Fallbacks normally travel the OpenAI-compatible LiteLLM hop; only
      // Anthropic/Cloudflare have narrower attachment formats of their own.
      row.provider_name === "anthropic" || row.provider_name === "cloudflare"
        ? row.provider_name
        : "litellm",
      requiredAttachments
    ))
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
  usedFallback = false,
  errorMessage?: string
): Promise<void> {
  const cost = status === "success"
    ? estimateModelCost(model.capabilities_json, model.provider_name, inputTokens, outputTokens)
    : null;
  try {
    await env.DB.prepare(
      "INSERT INTO usage_logs " +
      "(user_id, provider_key_id, model_id, input_tokens, output_tokens, estimated_cost, latency_ms, request_status, cost_source, used_fallback, error_message) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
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
      usedFallback ? 1 : 0,
      errorMessage ? errorMessage.slice(0, 500) : null
    ).run();
  } catch (error) {
    // Metrics must never turn a successful model response into a failed chat.
    console.warn("Could not save model usage metrics:", error instanceof Error ? error.message : "unknown error");
  }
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
    "m.litellm_model_alias, " + DIRECT_RESPONSES_SQL + " AS chat_api_direct, c.capabilities_json " +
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

  if (model.provider_name !== "cloudflare" && model.chat_api_direct !== 1 &&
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

function createChatStreamOptions(
  editor: ThrottledMessageEditor,
  language: Language,
  state: { visibleText: string },
  totalTimeoutMs = CHAT_TOTAL_TIMEOUT_MS
): ChatStreamOptions {
  // Rendering the whole growing reply on every token delta is O(n^2) CPU
  // and can get the invocation killed (exceededCpu) on long replies, while
  // the editor only sends one edit per interval and caps live edits anyway.
  // Render at most once per edit interval, at most as many times as the
  // editor can send, and only the head that fits the live display.
  let lastRenderAt = 0;
  let renders = 0;
  return {
    stream: true,
    idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    totalTimeoutMs,
    onReasoning: () => {
      // Reasoning deltas only switch the status line; their text is never shown.
      if (state.visibleText.trim().length === 0) {
        editor.update(escapeTelegramHtml(reasoningStatusText(language)));
      }
    },
    onDelta: (delta: string) => {
      state.visibleText += delta;
      const now = Date.now();
      if (renders >= STREAM_MAX_LIVE_EDITS) return;
      if (lastRenderAt && now - lastRenderAt < STREAM_EDIT_INTERVAL_MS) return;
      const visible = state.visibleText.trimStart();
      if (visible) {
        lastRenderAt = now;
        renders++;
        editor.update(renderStreamingTelegramHtml(
          visible.slice(0, STREAM_RENDER_MAX_CHARS), TELEGRAM_SAFE_MESSAGE_LENGTH
        ));
      }
    }
  };
}

async function handleActiveChatMessage(
  env: Env,
  tg: TelegramApi,
  chatId: number,
  userId: number,
  message: TelegramMessage,
  language: Language,
  updateId?: number
): Promise<boolean> {
  let textValue = message.text ?? message.caption ?? "";
  const conversation = await env.DB.prepare(
    "SELECT c.id, c.model_id, c.provider_name, c.provider_key_id, c.thinking_level, k.base_url, " +
    "k.api_key_ciphertext, k.api_key_iv, k.litellm_key_ciphertext, k.litellm_key_iv, " +
    "m.display_name, m.litellm_model_alias, " + DIRECT_RESPONSES_SQL + " AS chat_api_direct, " +
    LITELLM_RESPONSES_SQL + " AS chat_api_litellm, k.status AS key_status, mc.capabilities_json " +
    "FROM conversations c INNER JOIN user_api_keys k ON k.id=c.provider_key_id " +
    "LEFT JOIN models m ON m.provider_key_id=c.provider_key_id AND m.model_id=c.model_id " +
    "LEFT JOIN model_capabilities mc ON mc.model_id=m.id " +
    "WHERE c.user_id=? AND c.status='active' ORDER BY c.updated_at DESC LIMIT 1"
  ).bind(litellmChatEndpoint(env.LITELLM_BASE_URL), userId).first<{
    id: string;
    model_id: string;
    display_name: string | null;
    provider_name: string;
    provider_key_id: string;
    base_url: string;
    api_key_ciphertext: string;
    api_key_iv: string;
    litellm_key_ciphertext: string | null;
    litellm_key_iv: string | null;
    litellm_model_alias: string | null;
    chat_api_direct: number;
    chat_api_litellm: number;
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

  const fa = language === "fa";
  const assistantMessageId = updateId !== undefined
    ? "tg-update-" + updateId + "-assistant"
    : crypto.randomUUID();
  if (updateId !== undefined) {
    // Replay after a killed invocation: a generated reply is resumed from
    // storage instead of calling the model again, and a reply that was
    // already sending/sent is never delivered twice.
    const existingReply = await env.DB.prepare(
      "SELECT a.content, p.reply_stage FROM messages a " +
      "LEFT JOIN processed_chat_updates p ON p.update_id=? " +
      "WHERE a.id=? AND a.conversation_id=? AND a.role='assistant' LIMIT 1"
    ).bind(updateId, assistantMessageId, conversation.id)
      .first<{ content: string; reply_stage: string | null }>();
    if (existingReply) {
      if (existingReply.reply_stage === "sending" || existingReply.reply_stage === "sent") {
        return true;
      }
      await markChatReplyStage(env.DB, updateId, "sending");
      try {
        for (const chunk of splitTelegramHtml(
          markdownToTelegramHtml(existingReply.content), TELEGRAM_SAFE_MESSAGE_LENGTH
        )) {
          await tg.sendMessage(chatId, chunk, undefined, "HTML");
        }
        await markChatReplyStage(env.DB, updateId, "sent");
      } catch (error) {
        // Stage stays 'sending': delivery is ambiguous, so a replay must
        // not risk a second copy.
        console.error("Resumed chat reply delivery failed:",
          error instanceof Error ? error.message : "unknown error");
      }
      return true;
    }
  }

  const capabilities = readCapabilities(conversation.capabilities_json);
  // Telegram sends several photo sizes; the largest can be many MB and its
  // base64 + JSON encoding dominates CPU. The first size at least ~1024px
  // wide is plenty for vision models.
  const photo = message.photo?.length
    ? (message.photo.find((size) => (size.width ?? 0) >= 1024) ??
       message.photo[message.photo.length - 1])
    : undefined;
  const mediaFile = message.document ?? message.video ?? message.voice ??
    message.audio ?? message.video_note ?? message.animation;
  const attachments: ChatAttachment[] = [];
  let imageReference: { fileId: string; mimeType: string } | undefined;
  let attachmentNote = "";

  if (photo || mediaFile) {
    const fileId = photo?.file_id ?? mediaFile!.file_id;
    const fileName = mediaFile?.file_name;
    let mimeType = photo ? "image/jpeg" : (mediaFile?.mime_type ?? "").toLowerCase();
    if (!mimeType) {
      mimeType = message.voice ? "audio/ogg"
        : message.video_note || message.video || message.animation ? "video/mp4"
        : message.audio ? "audio/mpeg" : "application/octet-stream";
    }
    const kind: AttachmentKind = photo ? "image"
      : message.video || message.video_note || message.animation ? "video"
      : message.voice || message.audio ? "audio"
      : attachmentKindForMime(mimeType, fileName);
    if (kind === "image" && !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mimeType)) {
      mimeType = /\.png$/i.test(fileName ?? "") ? "image/png"
        : /\.webp$/i.test(fileName ?? "") ? "image/webp"
        : /\.gif$/i.test(fileName ?? "") ? "image/gif" : "image/jpeg";
    }
    const plainText = kind === "file" && isPlainTextFile(mimeType, fileName);
    const maxBytes = plainText ? TEXT_FILE_MAX_BYTES
      : kind === "image"
        ? Math.min(capabilities.maxImageBytes ?? ATTACHMENT_CPU_MAX_BYTES, ATTACHMENT_CPU_MAX_BYTES)
        : ATTACHMENT_CPU_MAX_BYTES;
    const decision = evaluateAttachment({
      kind, mimeType, fileName,
      provider: conversation.provider_name,
      inputModalities: capabilities.inputModalities,
      declaredSize: photo?.file_size ?? mediaFile?.file_size,
      maxBytes
    });
    if (!decision.ok) {
      await tg.sendMessage(chatId, fa ? decision.errorFa! : decision.errorEn!);
      return true;
    }
    try {
      const file = await tg.downloadFileAsBase64(fileId, maxBytes);
      if (plainText) {
        const decoded = decodeTextFile(file.dataBase64);
        const label = fileName || "file.txt";
        textValue = (textValue ? textValue + "\n\n" : "") +
          (fa ? "محتوای فایل «" + label + "»:\n" : "Contents of file \"" + label + "\":\n") +
          decoded.text +
          (decoded.truncated ? (fa ? "\n[فایل طولانی بود و بریده شد]" : "\n[file truncated]") : "");
        attachmentNote = "[فایل متنی: " + label + "]";
      } else {
        attachments.push({ kind, mimeType, dataBase64: file.dataBase64, fileName });
        if (kind === "image") imageReference = { fileId, mimeType };
        attachmentNote = "[پیوست: " + (fileName || kind) + "]";
        if (!textValue.trim()) {
          textValue = fa
            ? (kind === "video" ? "لطفاً این ویدیو را بررسی و توصیف کن."
              : kind === "audio" ? "لطفاً این صدا را بررسی و متن/خلاصه‌اش را بگو."
              : kind === "file" ? "لطفاً این فایل را بررسی و خلاصه کن."
              : "لطفاً این تصویر را بررسی و توصیف کن.")
            : (kind === "video" ? "Please inspect and describe this video."
              : kind === "audio" ? "Please inspect this audio and transcribe/summarize it."
              : kind === "file" ? "Please inspect and summarize this file."
              : "Please inspect and describe this image.");
        }
      }
    } catch (error) {
      await tg.sendMessage(chatId, fa
        ? "دریافت فایل از تلگرام ناموفق بود: " + (error instanceof Error ? error.message : "خطای ناشناخته")
        : "Could not retrieve the file from Telegram: " + (error instanceof Error ? error.message : "Unknown error"));
      return true;
    }
  }

  const storedText = (attachmentNote && !imageReference
    ? textValue.slice(0, 2000) + "\n" + attachmentNote
    : textValue) + (imageReference
    ? (textValue ? "\n" : "") + "[TG_IMAGE|" + imageReference.mimeType + "|" + encodeURIComponent(imageReference.fileId) + "]"
    : "");
  // Deterministic id per Telegram update: if a killed invocation is
  // reclaimed and reprocessed, the user turn is not duplicated in history,
  // and if the assistant reply already reached the user before the kill,
  // the reprocess is a no-op instead of a second answer.
  const messageId = updateId !== undefined
    ? "tg-update-" + updateId
    : crypto.randomUUID();
  const insertedUserTurn = await env.DB.prepare(
    "INSERT OR IGNORE INTO messages (id, conversation_id, role, content) VALUES (?, ?, 'user', ?)"
  ).bind(messageId, conversation.id, storedText).run();
  void insertedUserTurn;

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

  // The current turn carries the full inlined text / attachment even though
  // only a short note is stored in D1 history.
  const currentTurn = history[history.length - 1];
  if (currentTurn && attachmentNote) {
    currentTurn.content = textValue;
    if (attachments.length && !imageReference) currentTurn.attachments = attachments;
  }

  // Keep the most recent images in context for follow-up questions without
  // storing binary files in D1, within a strict total byte budget: every
  // restored image is re-downloaded, base64-encoded and JSON-serialized on
  // each message, which is exactly the CPU that got invocations killed.
  let remainingImages = Math.min(capabilities.maxImagesPerRequest ?? 3, HISTORY_IMAGE_MAX_COUNT);
  let historyImageBudget = HISTORY_IMAGE_TOTAL_MAX_BYTES;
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
    if (historyImageBudget <= 0) break;
    try {
      const previousImage = await tg.downloadFileAsBase64(
        reference.fileId,
        Math.min(capabilities.maxImageBytes ?? (10 * 1024 * 1024), historyImageBudget)
      );
      historyImageBudget -= previousImage.size;
      turn.attachments = [...(turn.attachments ?? []), {
        mimeType: reference.mimeType,
        dataBase64: previousImage.dataBase64
      }];
      remainingImages--;
    } catch (error) {
      console.warn("A previous chat image could not be restored:", error instanceof Error ? error.message : "unknown error");
    }
  }

  const maxOutputTokens = resolveChatMaxOutputTokens(capabilities);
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
  // Live streaming edits are throttled (~1.2 s between edits), harmless
  // "message is not modified" errors are ignored, and 429 retry_after is
  // respected through the shared edit cooldown in TelegramApi.
  const streamEditor = new ThrottledMessageEditor(
    (text) => tg.editMessageText(chatId, progress.message_id, text, undefined, {
      parseMode: "HTML",
      waitForCooldown: true,
      retryOnceAfterRateLimit: true,
      maxCooldownWaitMs: 5000
    })
  );

  // Absolute reply deadline (primary + one short 429 retry + fallbacks).
  // After it passes, no attempt gets extra time and no new attempt starts.
  const replyDeadline = Date.now() + CHAT_REPLY_BUDGET_MS;
  const attemptTimeoutMs = () => remainingAttemptTimeoutMs(replyDeadline);
  const hasAttemptTime = () => attemptTimeoutMs() >= MIN_CHAT_ATTEMPT_MS;
  const provisionWithinDeadline = async (
    providerKeyId: string, modelIds: string[]
  ) => {
    const budgetMs = attemptTimeoutMs() - MIN_CHAT_ATTEMPT_MS;
    if (budgetMs <= 0) {
      throw new Error("The provider request timed out before the reply was complete.");
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        ensureLiteLLMModelsProvisioned(env, userId, providerKeyId, modelIds, 1),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(
            "The provider request timed out before the reply was complete."
          )), budgetMs);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  let replyStage: "generated" | "sending" | "sent" | null = null;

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
      // Visible text already streamed to the user by a failed attempt. Once any
      // visible text was shown, a fallback model must never overwrite it.
      let partialVisibleText = "";
      const primaryAttempt = { visibleText: "" };
      const primaryStartedAt = Date.now();
      try {
        const isCloudflareModel = conversation.provider_name === "cloudflare";
        // Only a direct-route preference for this exact provider endpoint
        // bypasses LiteLLM. A LiteLLM-route preference stays on LiteLLM and
        // merely switches that hop to Responses format.
        const useDirectResponses = !isCloudflareModel && conversation.chat_api_direct === 1;
        const useLiteLLMResponses = !isCloudflareModel && !useDirectResponses &&
          conversation.chat_api_litellm === 1;
        if (!isCloudflareModel && !useDirectResponses && !env.LITELLM_BASE_URL) {
          throw new Error("Central LiteLLM routing is not configured.");
        }
        let requestKey: string;
        let requestModelId: string;
        if (isCloudflareModel || useDirectResponses) {
          requestKey = await decryptSecret(conversation.api_key_ciphertext, conversation.api_key_iv, env.ENCRYPTION_MASTER_KEY);
          requestModelId = conversation.model_id;
        } else {
          let modelAlias = conversation.litellm_model_alias;
          let virtualKey: string | null = null;
          if (!modelAlias || !conversation.litellm_key_ciphertext || !conversation.litellm_key_iv) {
            const routing = await provisionWithinDeadline(
              conversation.provider_key_id, [conversation.model_id]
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
        // A provider 429 (e.g. a full free queue) usually clears within
        // seconds: retry the selected model with backoff before falling
        // back to another model. Never retry once visible text streamed.
        result = await withRateLimitRetries(
          () => {
            if (!hasAttemptTime()) {
              throw new Error("The provider request timed out before the reply was complete.");
            }
            return generateTextReply(
            isCloudflareModel ? "cloudflare" : useDirectResponses ? conversation.provider_name : "litellm",
            isCloudflareModel || useDirectResponses ? conversation.base_url : env.LITELLM_BASE_URL!.replace(/\/+$/, "") + "/v1",
            requestKey,
            requestModelId,
            requestHistory,
            language,
            maxOutputTokens,
            attemptTimeoutMs(),
            resolveReasoningEffort(conversation.thinking_level),
            false,
            capabilities.inputModalities.includes("image"),
            createChatStreamOptions(
              streamEditor, language, primaryAttempt, attemptTimeoutMs()
            ),
            {
              displayName: conversation.display_name || conversation.model_id,
              modelId: conversation.model_id
            },
            {
              apiFormat: useDirectResponses || useLiteLLMResponses ? "responses" : null,
              onApiFormatDetected: async () => {
                await persistChatApiPreference(env.DB, {
                  providerKeyId: conversation.provider_key_id,
                  modelId: conversation.model_id,
                  route: useDirectResponses ? "direct" : "litellm",
                  endpoint: useDirectResponses
                    ? conversation.base_url
                    : litellmChatEndpoint(env.LITELLM_BASE_URL)
                });
              }
            }
            );
          },
          {
            deadlineMs: replyDeadline,
            canRetry: () => canFallbackAfterStreaming(primaryAttempt.visibleText),
            onRetry: ({ retry, delayMs, error }) => {
              console.error("Chat rate-limit retry:", {
                provider: conversation.provider_name,
                model: conversation.model_id,
                retry,
                delayMs,
                error: error instanceof Error
                  ? error.message.slice(0, 500)
                  : String(error).slice(0, 500)
              });
              streamEditor.update(escapeTelegramHtml(language === "fa"
                ? "⏳ مدل شلوغه (محدودیت نرخ)؛ چند ثانیه دیگه دوباره روی همون مدل تلاش می‌کنم..."
                : "⏳ The model is rate-limited; retrying the same model in a few seconds..."));
            }
          }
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
        if (!canFallbackAfterStreaming(primaryAttempt.visibleText)) {
          partialVisibleText = primaryAttempt.visibleText;
        }
        await logModelRequest(
          env, userId, {
            provider_key_id: conversation.provider_key_id,
            model_id: conversation.model_id,
            provider_name: conversation.provider_name,
            capabilities_json: conversation.capabilities_json
          },
          "failed",
          Date.now() - primaryStartedAt,
          undefined,
          undefined,
          false,
          error instanceof Error ? error.message : String(error)
        );
      }

      if (!result && canFallbackAfterStreaming(partialVisibleText) && shouldTryFallback(lastError)) {
        console.error("Chat fallback triggered:", {
          provider: conversation.provider_name,
          model: conversation.model_id,
          error: lastError instanceof Error ? lastError.message.slice(0, 500) : String(lastError).slice(0, 500)
        });
        streamEditor.update(escapeTelegramHtml(language === "fa"
          ? "⚠️ مدل فعلی پاسخ نداد؛ در حال امتحان مدل‌های جایگزین متصل به حساب تو..."
          : "⚠️ The selected model failed. Trying your other verified chat models..."));
        const requiredAttachments: RequiredAttachment[] = requestHistory.flatMap(
          (turn) => (turn.attachments ?? []).map((attachment) => ({
            kind: attachment.kind ?? "image",
            mimeType: attachment.mimeType
          }))
        );
        const backups = await rankChatModels(
          env,
          userId,
          conversation.provider_key_id,
          conversation.model_id,
          requiredAttachments
        );
        const isReadyFallback = (backup: RankedChatModel) =>
          backup.provider_name === "cloudflare" ||
          backup.chat_api_direct === 1 ||
          !!(backup.litellm_model_alias && backup.litellm_key_ciphertext && backup.litellm_key_iv);
        // Ready fallbacks are attempted before any provisioning work, even
        // when an unready model ranked slightly higher.
        const fallbackCandidates = orderReadyFallbacks(backups, isReadyFallback).slice(0, 3);
        const preparedFallbacks = new Map<number, { alias: string; virtualKey: string }>();
        for (const backup of fallbackCandidates) {
          if (!canFallbackAfterStreaming(partialVisibleText) || !hasAttemptTime()) break;
          const attemptStartedAt = Date.now();
          const backupAttempt = { visibleText: "" };
          try {
            const backupCloudflare = backup.provider_name === "cloudflare";
            const backupDirectResponses = !backupCloudflare && backup.chat_api_direct === 1;
            const backupLiteLLMResponses = !backupCloudflare && !backupDirectResponses &&
              backup.chat_api_litellm === 1;
            if (!backupCloudflare && !backupDirectResponses && !env.LITELLM_BASE_URL) continue;
            // Provision only when an unready candidate is actually reached,
            // after every ready fallback has had its chance.
            if (!isReadyFallback(backup) && !preparedFallbacks.has(backup.id)) {
              if (!hasAttemptTime()) break;
              const routing = await provisionWithinDeadline(
                backup.provider_key_id, [backup.model_id]
              );
              const virtualKey = routing.virtualKeys.get(backup.provider_key_id);
              const alias = routing.aliases.get(
                backup.provider_key_id + ":" + backup.model_id
              ) ?? backup.litellm_model_alias;
              if (virtualKey && alias) {
                preparedFallbacks.set(backup.id, { alias, virtualKey });
              }
              if (!hasAttemptTime()) break;
            }
            const prepared = preparedFallbacks.get(backup.id);
            const backupAlias = backupCloudflare || backupDirectResponses
              ? backup.model_id
              : prepared?.alias ?? backup.litellm_model_alias;
            if (!backupAlias) continue;
            let backupRequestKey = backupCloudflare || backupDirectResponses
              ? null
              : prepared?.virtualKey ?? null;
            if (!backupRequestKey) {
              if (backupCloudflare || backupDirectResponses) {
                backupRequestKey = await decryptSecret(
                  backup.api_key_ciphertext, backup.api_key_iv, env.ENCRYPTION_MASTER_KEY
                );
              } else {
                if (!backup.litellm_key_ciphertext || !backup.litellm_key_iv) continue;
                backupRequestKey = await decryptSecret(
                  backup.litellm_key_ciphertext, backup.litellm_key_iv, env.ENCRYPTION_MASTER_KEY
                );
              }
            }
            const backupCapabilities = readCapabilities(backup.capabilities_json);
            const backupMaxOutput = resolveChatMaxOutputTokens(backupCapabilities);
            const backupOptimized = compactChatHistory(history, {
              contextWindow: backupCapabilities.contextWindow,
              maxOutputTokens: backupMaxOutput,
              maxTurns: 12
            });
            const backupHistory = backupOptimized.history;
            if (!backupHistory.length) continue;
            if (!hasAttemptTime()) break;
            const backupResult = await generateTextReply(
              backupCloudflare ? "cloudflare" : backupDirectResponses ? backup.provider_name : "litellm",
              backupCloudflare || backupDirectResponses ? backup.base_url : env.LITELLM_BASE_URL!.replace(/\/+$/, "") + "/v1",
              backupRequestKey,
              backupAlias,
              backupHistory,
              language,
              backupMaxOutput,
              attemptTimeoutMs(),
              backupCapabilities.supportedParameters.includes("reasoning_effort")
                ? resolveReasoningEffort(conversation.thinking_level)
                : undefined,
              false,
              backupCapabilities.inputModalities.includes("image"),
              createChatStreamOptions(streamEditor, language, backupAttempt, attemptTimeoutMs()),
              {
                displayName: backup.display_name || backup.model_id,
                modelId: backup.model_id
              },
              {
                apiFormat: backupDirectResponses || backupLiteLLMResponses ? "responses" : null,
                onApiFormatDetected: async () => {
                  await persistChatApiPreference(env.DB, {
                    providerKeyId: backup.provider_key_id,
                    modelId: backup.model_id,
                    route: backupDirectResponses ? "direct" : "litellm",
                    endpoint: backupDirectResponses
                      ? backup.base_url
                      : litellmChatEndpoint(env.LITELLM_BASE_URL)
                  });
                }
              }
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
            if (!canFallbackAfterStreaming(backupAttempt.visibleText)) {
              partialVisibleText = backupAttempt.visibleText;
            }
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
              true,
              backupError instanceof Error ? backupError.message : String(backupError)
            );
            if (!canFallbackAfterStreaming(partialVisibleText)) break;
          }
        }
      }

      if (!result) {
        if (!canFallbackAfterStreaming(partialVisibleText)) {
          // Visible text already reached the user: keep the partial answer and
          // append a short error note instead of overwriting it with a second model.
          responseText = buildStreamInterruptedText(partialVisibleText, lastError, language);
        } else {
          throw lastError instanceof Error ? lastError : new Error("The model request failed.");
        }
      } else {
        responseText = result.text;
        inputTokens = result.inputTokens;
        outputTokens = result.outputTokens;

        if (cacheKey && !usedFallback) {
          await writeChatResponseCache(env.DB, cacheKey, userId, conversation.provider_key_id, result);
        }
      }
    }

    if (compactionTokensSaved > 0) {
      await logOptimizationMetric(env, userId, compactionModelId, "history_compaction", compactionTokensSaved);
    }

    const insertedReply = await env.DB.prepare(
      "INSERT OR IGNORE INTO messages (id, conversation_id, role, content) VALUES (?, ?, 'assistant', ?)"
    ).bind(assistantMessageId, conversation.id, responseText).run();
    if (Number(insertedReply.meta?.changes ?? 0) === 0) {
      // Another owner already generated this update's reply; never send a
      // second copy. Its stage governs whether delivery already happened.
      streamEditor.cancel();
      return true;
    }
    replyStage = "generated";
    if (updateId !== undefined) {
      await markChatReplyStage(env.DB, updateId, "generated");
    }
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

    // Convert the model's Markdown into balanced Telegram HTML and split safely
    // under the 4096-character limit without cutting tags or entities.
    const finalMarkdown =
      (usedFallback
        ? (language === "fa" ? "✅ پاسخ از مدل جایگزین دریافت شد.\n\n" : "✅ Replied using a fallback model.\n\n")
        : "") + responseText;
    const finalChunks = splitTelegramHtml(
      markdownToTelegramHtml(finalMarkdown),
      TELEGRAM_SAFE_MESSAGE_LENGTH
    );
    const [firstChunk, ...remainingChunks] = finalChunks;
    if (firstChunk !== undefined) {
      replyStage = "sending";
      if (updateId !== undefined) {
        await markChatReplyStage(env.DB, updateId, "sending");
      }
      await streamEditor.flush(firstChunk);
      for (const chunk of remainingChunks) {
        await tg.sendMessage(chatId, chunk, undefined, "HTML");
      }
      replyStage = "sent";
      if (updateId !== undefined) {
        await markChatReplyStage(env.DB, updateId, "sent");
      }
    }
  } catch (error) {
    streamEditor.cancel();
    console.error("Model chat request failed:", error instanceof Error ? error.message : "unknown error");
    if (replyStage === "sending" || replyStage === "sent") {
      // The final reply may already be visible; overwriting it with an
      // error (or letting the queue retry) would duplicate/corrupt it.
      return true;
    }
    const detail = error instanceof Error ? error.message.slice(0, 350) : "Unknown provider error";
    if (updateId !== undefined) {
      await markChatReplyStage(env.DB, updateId, "sending").catch(() => undefined);
    }
    await tg.editMessageText(
      chatId,
      progress.message_id,
      (language === "fa" ? "❌ دریافت پاسخ از مدل ناموفق بود. " : "❌ Model request failed. ") + detail
    );
    if (updateId !== undefined) {
      await markChatReplyStage(env.DB, updateId, "sent").catch(() => undefined);
    }
  }
  return true;
}

async function sendImageModelCatalog(
  env: Env, tg: TelegramApi, chatId: number, messageId: number, userId: number, language: Language
): Promise<void> {
  const fa = language === "fa";
  const result = await env.DB.prepare(
    "SELECT m.id, m.model_id, m.display_name, m.status, k.provider_name, c.capabilities_json, " + IMAGE_VERIFIED_SQL + ", " +
    "CASE WHEN pref.model_id=m.id THEN 1 ELSE 0 END AS is_selected " +
    "FROM models m INNER JOIN user_api_keys k ON k.id=m.provider_key_id " +
    "LEFT JOIN model_capabilities c ON c.model_id=m.id " +
    "LEFT JOIN user_image_model_preferences pref ON pref.user_id=k.user_id " +
    "WHERE k.user_id=? AND k.status='saved' " +
    "ORDER BY k.created_at DESC, m.model_id"
  ).bind(userId).all<{
    id: number; model_id: string; display_name: string | null; status: string; provider_name: string;
    capabilities_json: string | null; is_selected: number; image_verified: number;
  }>();
  const discoveredImageModels = result.results.filter(row =>
    readCapabilities(row.capabilities_json).outputModalities.includes("image")
  );
  // Verified-only: unverified/failed image models are never listed or
  // selectable. A saved preference pointing at one is cleared.
  const imageModels = filterVerifiedImageModels(discoveredImageModels);
  if (discoveredImageModels.some(row => row.is_selected === 1 && !isVerifiedImageModel(row))) {
    await env.DB.prepare(
      "DELETE FROM user_image_model_preferences WHERE user_id=?"
    ).bind(userId).run().catch(() => undefined);
  }
  const blocks: Record<string, unknown>[] = [
    { type: "heading", size: 2, text: fa ? "مدل‌های تصویرساز" : "Image generation models" },
    { type: "paragraph", text: fa
      ? "فقط مدل‌هایی نمایش داده می‌شوند که تست ساخت تصویرشان با API تو موفق بوده است. مدل موردنظر را انتخاب کن؛ انتخابت برای دفعات بعد ذخیره می‌شود."
      : "Only models whose image-generation test passed with your API are shown. Choose one; your selection is saved for future requests." }
  ];
  const keyboard: Record<string, unknown>[][] = [];
  if (imageModels.length) {
    blocks.push({
      type: "table", caption: fa ? "مدل‌های متصل‌شده" : "Connected image models",
      is_bordered: true, is_striped: true, is_compact: true,
      cells: [
        [{ text: fa ? "مدل" : "Model", is_header: true }, { text: fa ? "وضعیت" : "Status", is_header: true }],
        ...imageModels.map(row => [
          { text: (row.display_name || row.model_id) + "\n" + row.model_id + "\n" + (PROVIDERS[row.provider_name]?.label ?? (row.provider_name === "cloudflare" ? "Cloudflare Workers AI" : row.provider_name)) },
          { text: row.is_selected ? (fa ? "✅ انتخاب‌شده" : "✅ Selected") :
            (fa ? "🟢 تأییدشده" : "🟢 Verified") }
        ])
      ]
    });
    const nameCounts = new Map<string, number>();
    for (const row of imageModels) {
      const label = row.display_name || row.model_id;
      nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1);
    }
    for (const row of imageModels) {
      const label = row.display_name || row.model_id;
      // Disambiguate identical display names (e.g. several "Nano Banana Pro"
      // entries) with the model id so each button is identifiable.
      const suffix = (nameCounts.get(label) ?? 0) > 1 && label !== row.model_id
        ? " · " + row.model_id
        : "";
      keyboard.push([{
        text: ((row.is_selected ? "✅ " : "🖼️ ") + label + suffix).slice(0, 64),
        callback_data: "image:model:" + String(row.id)
      }]);
    }
    blocks.push({ type: "paragraph", text: fa
      ? "روی مدل بزن تا حالت تصویر فعال شود؛ بعدش متن ساده‌ات عکس می‌شود، بدون نیاز به /image. برای برگشت به چت، «مدل‌های چت» یا «منوی اصلی» را بزن."
      : "Tap a model to turn image mode on; after that your plain text becomes an image, no /image needed. Tap Chat models or Main menu to go back to chat." });
  } else {
    blocks.push({ type: "paragraph", text: fa
      ? "مدل تصویرساز تأییدشده‌ای نداری. مدل‌های تصویرساز فقط وقتی نمایش داده می‌شوند که تست ساخت تصویرشان با API تو موفق باشد؛ مثلاً مدل‌های Nano Banana با کلید رایگان Gemini کار نمی‌کنند. یک API مناسب وصل کن و از بخش «APIهای من» دوباره آزمایشش کن."
      : "No verified image model. Image models appear only after their image-generation test passes with your API (e.g. Nano Banana models do not work on a free Gemini key). Connect a suitable API and re-test it from My APIs." });
  }
  keyboard.push([
    { text: fa ? "💬 مدل‌های چت" : "💬 Chat models", callback_data: "models:list" },
    { text: fa ? "↩️ منوی اصلی" : "↩️ Main menu", callback_data: "home" }
  ]);
  await tg.editRichMessage(chatId, messageId, { blocks, is_rtl: fa }, { inline_keyboard: keyboard });
}

async function handleImageGenerationCommand(
  env: Env, tg: TelegramApi, chatId: number, userId: number, language: Language, prompt: string,
  updateId?: number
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
    "SELECT k.provider_name, k.base_url, k.api_key_ciphertext, k.api_key_iv, m.id AS model_row_id, m.model_id, c.capabilities_json, " + IMAGE_VERIFIED_SQL + ", " +
    "CASE WHEN pref.model_id=m.id THEN 1 ELSE 0 END AS is_selected " +
    "FROM user_api_keys k INNER JOIN models m ON m.provider_key_id=k.id " +
    "LEFT JOIN model_capabilities c ON c.model_id=m.id " +
    "LEFT JOIN user_image_model_preferences pref ON pref.user_id=k.user_id " +
    "WHERE k.user_id=? AND k.status='saved' ORDER BY k.created_at DESC"
  ).bind(userId).all<{
    provider_name: string; base_url: string; api_key_ciphertext: string; api_key_iv: string; model_row_id: number;
    model_id: string; capabilities_json: string | null; is_selected: number; image_verified: number;
  }>();
  const discoveredImageModels = result.results.filter(row =>
    readCapabilities(row.capabilities_json).outputModalities.includes("image")
  );
  // Verified-only: a preference for an unverified model is ignored/cleared,
  // and unverified models are never used as the /image default.
  const imageModels = filterVerifiedImageModels(discoveredImageModels);
  if (discoveredImageModels.some(row => row.is_selected === 1 && !isVerifiedImageModel(row))) {
    await env.DB.prepare(
      "DELETE FROM user_image_model_preferences WHERE user_id=?"
    ).bind(userId).run().catch(() => undefined);
  }
  const selected = selectVerifiedImageModel(discoveredImageModels);
  if (!selected) {
    await tg.sendMessage(chatId, imageModels.length
      ? (fa ? "چند مدل تصویرساز داری اما هنوز مدلی انتخاب نشده است. از بخش مدل‌های تصویرساز یکی را انتخاب کن." :
        "You have multiple image models but none is selected. Choose one from Image generation models.")
      : (fa ? "مدل تصویرسازی پیدا نشد. ابتدا یک ارائه‌دهنده با مدل تصویرساز (مثل Cloudflare، Gemini/Imagen، OpenAI یا OpenRouter) وصل و بررسی کن." :
        "No image model found. Connect and verify a provider with an image model (e.g. Cloudflare, Gemini/Imagen, OpenAI, or OpenRouter) first."),
      { inline_keyboard: [[{ text: fa ? "🖼️ انتخاب مدل تصویرساز" : "🖼️ Choose image model", callback_data: "models:images" }]] });
    return;
  }
  const progress = await tg.sendMessage(chatId, fa ? "🎨 در حال ساخت تصویر..." : "🎨 Generating your image...");
  try {
    const apiKey = await decryptSecret(selected.api_key_ciphertext, selected.api_key_iv, env.ENCRYPTION_MASTER_KEY);
    const generated = await generateImage({
      provider: selected.provider_name,
      baseUrl: selected.base_url,
      apiKey,
      modelId: selected.model_id,
      prompt: prompt.trim()
    });
    if (!generated.bytes.length || generated.bytes.byteLength > 9 * 1024 * 1024) {
      throw new Error(fa ? "حجم تصویر خروجی برای ارسال در تلگرام مناسب نیست." : "The generated image is too large to send through Telegram.");
    }
    if (updateId !== undefined) {
      await markChatReplyStage(env.DB, updateId, "generated");
      await markChatReplyStage(env.DB, updateId, "sending");
    }
    await tg.sendPhoto(chatId, generated.bytes, generated.contentType, prompt.trim());
    if (updateId !== undefined) {
      await markChatReplyStage(env.DB, updateId, "sent");
    }
    await tg.deleteMessage(chatId, progress.message_id).catch(() => undefined);
  } catch (error) {
    const detail = error instanceof ImageGenerationError && error.code === "billing"
      ? (fa
        ? "این مدل تصویرساز به کلید پولی یا billing فعال نیاز دارد؛ سطح رایگان این ارائه‌دهنده ساخت تصویر را پوشش نمی‌دهد."
        : "This image model needs a paid or billing-enabled key; the provider free tier does not cover image generation.")
      : error instanceof ImageGenerationError && error.code === "unsupported"
        ? (fa
          ? "برای این ارائه‌دهنده/مدل مسیر ساخت تصویر پشتیبانی نمی‌شود. یک مدل تصویرساز از Cloudflare، Gemini/Imagen، OpenAI، OpenRouter یا ارائه‌دهنده سازگار با OpenAI انتخاب کن."
          : "No supported image route for this provider/model. Choose an image model from Cloudflare, Gemini/Imagen, OpenAI, OpenRouter, or an OpenAI-compatible provider.")
        : error instanceof Error ? error.message.slice(0, 300) : "Unknown image generation error.";
    if (updateId !== undefined) {
      await markChatReplyStage(env.DB, updateId, "sending").catch(() => undefined);
    }
    await tg.editMessageText(chatId, progress.message_id,
      (fa ? "❌ ساخت تصویر ناموفق بود: " : "❌ Image generation failed: ") + detail);
    if (updateId !== undefined) {
      await markChatReplyStage(env.DB, updateId, "sent").catch(() => undefined);
    }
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
  const bypassCount = Number(optimization?.thinking_bypasses ?? 0) + Number(optimization?.attachment_bypasses ?? 0);
  const bypassNote = bypassCount > 0
    ? " · " + (fa ? "مستثنا: " : "bypass: ") + n(optimization?.thinking_bypasses) + (fa ? " Thinking / " : " thinking / ") +
      n(optimization?.attachment_bypasses) + (fa ? " پیوست" : " attach")
    : "";
  const savingsBreakdown = tokenSavings.hasTrackingData
    ? n(tokenSavings.totalTokensSaved) + " (" + (fa ? "Cache " : "cache ") + n(tokenSavings.cachedTokensSaved) +
      " · " + (fa ? "فشرده‌سازی " : "compaction ") + n(tokenSavings.compactedTokensSaved) + ")"
    : "— (" + (fa ? "ثبت نشده" : "not tracked yet") + ")";
  const summaryCells: Record<string, unknown>[][] = [
    [
      { text: fa ? "شاخص" : "Metric", is_header: true, align, valign: "middle" },
      { text: fa ? "مقدار" : "Value", is_header: true, align: "center", valign: "middle" }
    ],
    [
      { text: fa ? "درخواست‌ها" : "Requests", align, valign: "middle" },
      { text: n(usage?.requests) + " (" + n(usage?.priced_requests) + (fa ? " قیمت‌دار)" : " priced)"), align: "center", valign: "middle" }
    ],
    [
      { text: fa ? "توکن مصرف‌شده" : "Tokens used", align, valign: "middle" },
      { text: n(usage?.tokens), align: "center", valign: "middle" }
    ],
    [
      { text: fa ? "توکن‌های صرفه‌جویی‌شده" : "Tokens saved", align, valign: "middle" },
      { text: savingsBreakdown, align: "center", valign: "middle" }
    ],
    [
      { text: fa ? "صرفه‌جویی از مبنا" : "Saved vs. baseline", align, valign: "middle" },
      { text: percentLabel(tokenSavings.savedPercent), align: "center", valign: "middle" }
    ],
    [
      { text: fa ? "Cache (موفق / ناموفق)" : "Cache (Hit / Miss)", align, valign: "middle" },
      { text: n(optimization?.cache_hits) + " / " + n(optimization?.cache_misses) + bypassNote, align: "center", valign: "middle" }
    ],
    [
      { text: fa ? "هزینه تخمینی (قیمت‌های معتبر)" : "Est. cost (known prices)", align, valign: "middle" },
      { text: knownMoney(usage?.estimated_cost, Number(usage?.priced_requests ?? 0)), align: "center", valign: "middle" }
    ],
    [
      { text: fa ? "صرفه‌جویی تخمینی هزینه Cache" : "Est. cache cost saved", align, valign: "middle" },
      { text: money(optimization?.estimated_saved_cost), align: "center", valign: "middle" }
    ]
  ];
  const modelCells: Record<string, unknown>[][] = [[
    { text: fa ? "مدل" : "Model", is_header: true, align, valign: "middle" },
    { text: fa ? "درخواست / توکن" : "Req / Used", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "صرفه‌جویی" : "Saved", is_header: true, align: "center", valign: "middle" },
    { text: "Cache H/M", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "هزینه" : "Cost", is_header: true, align: "center", valign: "middle" }
  ]];
  for (const row of rows.results) {
    modelCells.push([
      { text: row.model_id || (fa ? "نامشخص" : "Unknown"), align, valign: "middle" },
      { text: n(row.requests) + " / " + n(row.tokens), align: "center", valign: "middle" },
      { text: n(row.saved_tokens), align: "center", valign: "middle" },
      { text: n(row.hits) + " / " + n(row.misses), align: "center", valign: "middle" },
      { text: knownMoney(row.cost, row.priced_requests), align: "center", valign: "middle" }
    ]);
  }
  if (!rows.results.length) {
    modelCells.push([
      { text: fa ? "هنوز داده‌ای ثبت نشده است." : "No metrics recorded yet.", align, valign: "middle" },
      { text: "—" }, { text: "—" }, { text: "—" }, { text: "—" }
    ]);
  }
  const comparisonCells: Record<string, unknown>[][] = [[
    { text: fa ? "شاخص" : "Metric", is_header: true, align, valign: "middle" },
    { text: fa ? "قبل" : "Before", is_header: true, align: "center", valign: "middle" },
    { text: fa ? "بعد" : "After", is_header: true, align: "center", valign: "middle" },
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
    addComparisonRow(fa ? "درخواست‌های API" : "API requests", beforeRequests, afterRequests, n);
    addComparisonRow(fa ? "مجموع توکن مصرفی" : "Total tokens used", beforeTokens, afterTokens, n);
    addComparisonRow(
      fa ? "میانگین توکن به‌ازای درخواست" : "Avg tokens/request",
      beforeRequests ? beforeTokens / beforeRequests : 0,
      afterRequests ? afterTokens / afterRequests : 0,
      (value) => n(Math.round(value))
    );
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
      { text: fa ? "صرفه‌جویی از مبنا" : "Saved vs. baseline", align, valign: "middle" },
      { text: percentLabel(beforeSavedPercent), align: "center", valign: "middle" },
      { text: percentLabel(afterSavedPercent), align: "center", valign: "middle" },
      { text: beforeSavedPercent !== null && afterSavedPercent !== null
        ? comparisonChange(beforeSavedPercent, afterSavedPercent, false)
        : (fa ? "داده کافی نیست" : "Insufficient data"), align: "center", valign: "middle" }
    ]);
    const beforeCacheAttempts = comparisonNumber(beforeOptimization.cache_hits) + comparisonNumber(beforeOptimization.cache_misses);
    const afterCacheAttempts = comparisonNumber(afterOptimization.cache_hits) + comparisonNumber(afterOptimization.cache_misses);
    addComparisonRow(
      fa ? "نرخ موفقیت Cache" : "Cache hit rate",
      beforeCacheAttempts ? comparisonNumber(beforeOptimization.cache_hits) / beforeCacheAttempts * 100 : 0,
      afterCacheAttempts ? comparisonNumber(afterOptimization.cache_hits) / afterCacheAttempts * 100 : 0,
      (value) => value.toFixed(1) + "%",
      false
    );
  } else {
    comparisonCells.push([
      { text: fa ? "داده کافی برای مقایسه ثبت نشده است." : "Not enough data for comparison yet.", align, valign: "middle", colspan: 4 }
    ]);
  }
  const comparisonWindowLabel = hasComparisonWindow
    ? comparisonDuration >= 3600000
      ? (comparisonDuration / 3600000).toFixed(1).replace(/\.0$/, "") + (fa ? " ساعته" : "h")
      : Math.max(1, Math.round(comparisonDuration / 60000)) + (fa ? " دقیقه‌ای" : "m")
    : "";
  const comparisonCaption = hasComparisonWindow
    ? (fa
        ? "نسخه " + (latestRelease?.label ?? "—") + " · بازه " + comparisonWindowLabel
        : "Release " + (latestRelease?.label ?? "—") + " · " + comparisonWindowLabel + " window")
    : (fa ? "داده کافی برای مقایسه نیست" : "Not enough data yet");
  const richMessage = {
    blocks: [
      { type: "heading", size: 2, text: (fa ? "📉 گزارش بهینه‌سازی — " : "📉 Optimization report — ") + periodLabel[period] },
      { type: "table", caption: fa ? "📊 خلاصه" : "📊 Summary", is_bordered: true, is_striped: true, is_compact: true, cells: summaryCells },
      { type: "heading", size: 3, text: fa ? "📈 قبل و بعد" : "📈 Before/after" },
      { type: "table", caption: comparisonCaption, is_bordered: true, is_striped: true, is_compact: true, cells: comparisonCells },
      { type: "table", caption: fa ? "🤖 هر مدل" : "🤖 Per-model", is_bordered: true, is_striped: true, is_compact: true, cells: modelCells },
      { type: "paragraph", text: fa
        ? "پاسخ‌های Cache در مصرف API شمرده نمی‌شوند؛ فشرده‌سازی و هزینه‌ها تخمینی‌اند."
        : "Cached replies are excluded from API usage; compaction and costs are estimates." }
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

async function finishWebhookUpdate(env: Env, updateId: number, status: string, leaseToken?: string | null): Promise<void> {
  if (!Number.isSafeInteger(updateId)) return;
  try {
    await markChatUpdateStatus(env.DB, updateId, status, Date.now(), leaseToken);
  } catch (error) {
    console.error("Could not update webhook update status:", error instanceof Error ? error.message : "unknown error");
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
    if (user) await disableImageMode(env.DB, user.id);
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
      "SELECT m.id, " + IMAGE_VERIFIED_SQL + " FROM models m INNER JOIN user_api_keys k ON k.id=m.provider_key_id " +
      "WHERE m.id=? AND k.user_id=? AND k.status='saved' LIMIT 1"
    ).bind(modelRowId, user.id).first<{ id: number; image_verified: number }>();
    if (!validModel || !isVerifiedImageModel(validModel)) {
      await tg.sendMessage(chatId, fa
        ? "این مدل تصویرساز تأیید نشده است. فقط مدل‌هایی قابل انتخاب‌اند که تست ساخت تصویرشان با API تو موفق بوده باشد."
        : "This image model is not verified. Only models whose image-generation test passed with your API can be selected.");
      return;
    }
    const capability = await env.DB.prepare(
      "SELECT capabilities_json FROM model_capabilities WHERE model_id=?"
    ).bind(modelRowId).first<{ capabilities_json: string }>();
    if (!readCapabilities(capability?.capabilities_json ?? null).outputModalities.includes("image")) {
      await tg.sendMessage(chatId, fa ? "این مدل قابلیت تولید تصویر ندارد." : "This model does not support image generation.");
      return;
    }
    await enableImageMode(env.DB, user.id, modelRowId);
    await sendImageModelCatalog(env, tg, chatId, messageId, user.id, lang);
    await tg.sendMessage(chatId, fa
      ? "🎨 حالت تصویر فعال شد. حالا متن ساده بفرست تا عکس شود، بدون نیاز به /image.\nحالت تصویر تا وقتی به چت برنگردی فعال می‌ماند؛ برای برگشت «مدل‌های چت» یا «منوی اصلی» را بزن."
      : "🎨 Image mode is on. Send plain text and it becomes an image, no /image needed.\nImage mode stays on until you go back to chat; tap Chat models or Main menu to return.",
      { inline_keyboard: [[
        { text: fa ? "💬 مدل‌های چت" : "💬 Chat models", callback_data: "models:list" },
        { text: fa ? "↩️ منوی اصلی" : "↩️ Main menu", callback_data: "home" }
      ]] });
  } else if (data.startsWith("model:chat:") && user) {
    const modelRowId = Number(data.slice("model:chat:".length));
    if (!Number.isSafeInteger(modelRowId) || modelRowId <= 0) {
      await tg.sendMessage(chatId, fa ? "شناسه مدل معتبر نیست." : "Invalid model identifier.");
      return;
    }
    await disableImageMode(env.DB, user.id);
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
    await disableImageMode(env.DB, user.id);
    await env.DB.prepare(
      "UPDATE conversations SET status='archived', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
      "WHERE user_id=? AND status='active'"
    ).bind(user.id).run();
    await tg.sendMessage(chatId, fa ? "گفتگو پایان یافت." : "Chat ended.");
  } else if ((data === "models:list" || data === "chat:start") && user) {
    await disableImageMode(env.DB, user.id);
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
  if (!messageText && !message.photo?.length && !message.document && !message.video &&
      !message.voice && !message.audio && !message.video_note && !message.animation) return;

  if (message.chat.type !== "private") {
    await tg.sendMessage(message.chat.id, "Please use this bot in a private chat.");
    return;
  }

  const user = await ensureUser(env, message.from);
  const lang = user?.language ?? "fa";
  const sessionKey = String(message.from.id);

  if (messageText === "/start") {
    if (user) await disableImageMode(env.DB, user.id);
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
    if (user) await disableImageMode(env.DB, user.id);
    const stopped = await env.DB.prepare(
      "UPDATE conversations SET status='archived', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
      "WHERE user_id=? AND status='active'"
    ).bind(user!.id).run();
    await tg.sendMessage(message.chat.id, stopped.meta.changes
      ? (lang === "fa" ? "گفتگو پایان یافت." : "Chat ended.")
      : (lang === "fa" ? "گفتگوی فعالی وجود ندارد." : "There is no active chat."));
    return;
  }

  const sessionResolution = await resolveUserSetupSession(env.DB, sessionKey);
  if (sessionResolution.status === "expired") {
    await tg.sendMessage(message.chat.id, lang === "en"
      ? "Your API key entry session expired. Please choose the provider again from the menu."
      : "زمان وارد کردن کلید API تمام شد. لطفاً از منو دوباره ارائه‌دهنده را انتخاب کن.");
    return;
  }
  const session = sessionResolution.status === "active" ? sessionResolution.session : null;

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
    await handleImageGenerationCommand(env, tg, message.chat.id, user!.id, lang, prompt, update.update_id);
    return;
  }

  if (message.text && !message.photo?.length && !message.document && !message.video &&
      !message.voice && !message.audio && !message.video_note && !message.animation &&
      isImageModePromptText(messageText) &&
      await isImageModeActiveForUser(env.DB, user!.id)) {
    await handleImageGenerationCommand(env, tg, message.chat.id, user!.id, lang, messageText.trim(), update.update_id);
    return;
  }

  const handledByChat = await handleActiveChatMessage(
    env,
    tg,
    message.chat.id,
    user!.id,
    message,
    lang,
    update.update_id
  );
  if (handledByChat) return;

  await tg.sendMessage(message.chat.id, lang === "en" ? "Send /start to open the menu." : "برای نمایش منو /start را بفرست.");
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Self-heal a pre-migration database before any handler query touches
    // new tables/columns (model buttons broke when the Worker went live
    // ahead of its D1 migration). Cached per isolate, never throws.
    await ensureRuntimeSchema(env.DB);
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
        const rawHop = (body as { hop?: unknown }).hop;
        if (rawHop === undefined) {
          delete payload.hop;
        } else if (typeof rawHop === "number" && Number.isSafeInteger(rawHop) && rawHop >= 0 && rawHop <= 64) {
          payload.hop = rawHop;
        } else {
          return new Response("Bad Request", { status: 400 });
        }
        const rawRunId = (body as { runId?: unknown }).runId;
        if (rawRunId === undefined) {
          delete payload.runId;
        } else if (typeof rawRunId === "string" && rawRunId.length > 0 && rawRunId.length <= 64) {
          payload.runId = rawRunId;
        } else {
          return new Response("Bad Request", { status: 400 });
        }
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
      const callbackChatId = update.callback_query.message?.chat.id ?? update.callback_query.from?.id;
      let leaseToken: string | null = null;
      if (Number.isSafeInteger(update.update_id) && Number.isSafeInteger(callbackChatId)) {
        let claimed = true;
        try {
          leaseToken = await claimWebhookUpdate(env.DB, update.update_id, callbackChatId as number);
          claimed = leaseToken !== null;
        } catch (error) {
          console.error("Could not claim callback update:", error instanceof Error ? error.message : "unknown error");
        }
        if (!claimed) {
          // Telegram re-delivered an update that was already handled: 200 OK quietly.
          return new Response("OK");
        }
      }
      // Acknowledge the button immediately, then process the callback in the background so
      // the webhook response returns quickly and the callback query ID does not expire in queue.
      await answerCallbackSafely(telegram, update.callback_query.id);
      ctx.waitUntil(
        handleCallback(update, env, telegram, ctx, url.origin)
          .then(() => finishWebhookUpdate(env, update.update_id, CHAT_UPDATE_STATUS_DONE, leaseToken))
          .catch(async (error) => {
            await finishWebhookUpdate(env, update.update_id, CHAT_UPDATE_STATUS_FAILED, leaseToken);
            await notifyCallbackFailure(telegram, update, error);
          })
      );
      return new Response("OK");
    }
    // Heavy AI work (active-chat messages and /image generation) goes to
    // CHAT_QUEUE so the webhook can reply 200 OK at once and the consumer
    // gets the 15-minute wall clock instead of the 30-second waitUntil cap.
    // Fast commands, setup flows and the chat no-queue fallback keep using
    // waitUntil as before; /image has no synchronous fallback. Every update
    // is deduplicated by update_id and heavy work is rate limited per
    // Telegram user (separate chat and image buckets).
    await routeIncomingMessage(
      env,
      update,
      (_routedUpdate, leaseToken) => {
        ctx.waitUntil(
          handleMessage(update, env, telegram, ctx, url.origin)
            .then(() => finishWebhookUpdate(env, update.update_id, CHAT_UPDATE_STATUS_DONE, leaseToken))
            .catch(async (error) => {
              console.error("Webhook processing failed:", error instanceof Error ? error.message : "unknown error");
              await finishWebhookUpdate(env, update.update_id, CHAT_UPDATE_STATUS_FAILED, leaseToken);
            })
        );
      },
      { notify: async (chatId, text) => { await telegram.sendMessage(chatId, text); } }
    );
    return new Response("OK");
  },

  /**
   * Cloudflare Queue consumer for heavy AI work (chat replies and /image
   * generation). max_batch_size = 1 gives every update a dedicated
   * 15-minute consumer invocation, and processed_chat_updates makes
   * duplicate deliveries a no-op.
   */
  async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
    await ensureRuntimeSchema(env.DB);
    await processChatQueueBatch(batch, env, ctx, {
      handleMessage: (queuedUpdate, queuedEnv, tg, queuedCtx, origin) =>
        handleMessage(queuedUpdate, queuedEnv, tg, queuedCtx, origin),
      createTelegram: (token) => new TelegramApi(token),
      origin: INTERNAL_QUEUE_ORIGIN
    });
  },

  /**
   * Cron Trigger (`* * * * *`): resumes paused model-test runs with a fresh
   * continuation chain, so testing never depends on a self-fetch chain longer
   * than MAX_SELF_CONTINUATION_HOPS (the Cloudflare 1019 loop limit is 16).
   * A cron invocation has a 15-minute wall budget, enough for image probes.
   */
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await ensureRuntimeSchema(env.DB);
    try {
      await resumeModelTestRunsFromCron(env);
    } catch (error) {
      console.error("Scheduled model-test resume failed:", error instanceof Error ? error.message : "unknown error");
    }
    try {
      const cleaned = await cleanupStaleState(env.DB);
      if (cleaned.processedUpdatesDeleted > 0 || cleaned.rateLimitBucketsDeleted > 0) {
        console.log("Stale state cleanup:", cleaned);
      }
    } catch (error) {
      console.error("Scheduled stale-state cleanup failed:", error instanceof Error ? error.message : "unknown error");
    }
  }
} satisfies ExportedHandler<Env>;
