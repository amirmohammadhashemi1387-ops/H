import { validateBaseUrl } from "./security.ts";
import { languageName, type Language } from "./i18n.ts";
import { anthropicAttachmentPart, openAiAttachmentPart, responsesAttachmentPart } from "./attachments.ts";
export interface ChatAttachment {
  kind?: "image" | "video" | "audio" | "file";
  mimeType: string;
  dataBase64: string;
  fileName?: string;
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
  attachments?: ChatAttachment[];
}

export type ChatApiFormat = "chat_completions" | "responses";

export interface ChatCompletionResult {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
  /** Wire format that actually produced this reply. */
  apiFormat?: ChatApiFormat;
}

export interface ChatApiOptions {
  /** Preferred wire format for this provider/model, when already known. */
  apiFormat?: ChatApiFormat | null;
  /** Called when auto-detection switches this provider/model to Responses. */
  onApiFormatDetected?: (format: ChatApiFormat) => void | Promise<void>;
  /**
   * Absolute epoch-ms deadline for the whole reply, when the caller has one.
   * The attempt budget (and any Responses-format retry inside it) is capped
   * by the time remaining to this deadline. `deadline` is an alias.
   */
  deadlineMs?: number;
  deadline?: number;
}

/** The model the user selected (or the fallback that took over) for this reply. */
export interface ChatModelIdentity {
  displayName?: string | null;
  modelId: string;
}

export interface ChatSystemPromptOptions {
  language: Language;
  imageInstruction: string;
  modelIdentity?: ChatModelIdentity;
  probe?: boolean;
}

/**
 * Tells the model which configured model/ID is actually answering so gateway
 * models (for example deepseek on dl.new) do not claim to be Claude or ChatGPT.
 */
export function formatModelIdentityInstruction(identity?: ChatModelIdentity | null): string {
  if (!identity) return "";
  const modelId = String(identity.modelId ?? "").replace(/[\r\n\t]+/g, " ").replace(/"/g, "'").trim().slice(0, 160);
  if (!modelId) return "";
  const rawName = String(identity.displayName ?? "").replace(/[\r\n\t]+/g, " ").replace(/"/g, "'").trim();
  const displayName = (rawName || modelId).slice(0, 120);
  return `You are currently answering through the model "${displayName}" (model ID: ${modelId}). ` +
    "If asked what model you are, identify yourself with this configured model name and ID, " +
    "and do not claim to be a different model or provider.";
}

export function buildChatSystemPrompt(options: ChatSystemPromptOptions): string {
  if (options.probe) return "Reply with exactly: OK";
  const identity = formatModelIdentityInstruction(options.modelIdentity);
  return "You are a helpful and accurate assistant. " +
    (identity ? identity + " " : "") +
    "Always reply in the same language as the user's latest message, regardless of the bot or app interface language. " +
    "If the latest message contains Persian, reply in Persian; if it contains English, reply in English; " +
    "otherwise match the language the user is using. If the message is multilingual, prefer the language used for the actual request. Only use " +
    languageName(options.language) +
    " when the latest user message contains no readable language (for example, an image-only message). " +
    options.imageInstruction +
    " Never claim unsupported abilities. Explain unsupported inputs briefly and be honest when uncertain.";
}

// Upper bound for a chat reply. Reasoning models can spend most of the budget
// on hidden reasoning before writing visible text, so 1200 was too low.
export const CHAT_MAX_OUTPUT_TOKENS = 4096;

/** Inactivity timeout while streaming: reset on every chunk received (including reasoning deltas). */
export const STREAM_IDLE_TIMEOUT_MS = 60_000;
/** Hard wall-clock cap for one streamed chat request. */
export const CHAT_TOTAL_TIMEOUT_MS = 240_000;
/**
 * Overall budget for a whole chat reply (primary attempt, its short rate-limit
 * retry). No new attempt may borrow time past it.
 */
export const CHAT_REPLY_BUDGET_MS = 300_000;
/** Timeout for a plain (non-streaming) chat request. */
export const CHAT_JSON_TIMEOUT_MS = 120_000;
/** Minimum useful time that must remain before starting another chat attempt. */
export const MIN_CHAT_ATTEMPT_MS = 20_000;

/**
 * Time left for one attempt before an absolute reply deadline, capped at the
 * per-attempt total. Returns 0 once the deadline has passed (never a small
 * "borrowed" allowance), so callers can refuse to start a new attempt.
 */
export function remainingAttemptTimeoutMs(deadline: number, now: number = Date.now()): number {
  if (Number.isNaN(deadline) || Number.isNaN(now)) return 0;
  return Math.max(0, Math.min(CHAT_TOTAL_TIMEOUT_MS, deadline - now));
}

/** A caller-supplied timeout, defaulted to and never above its hard cap. */
function cappedTimeoutMs(value: number | undefined, cap: number): number {
  if (value === undefined || Number.isNaN(value)) return cap;
  if (value <= 0) return 0;
  return Math.min(value, cap);
}

/** Provider error bodies are only needed for a short message: cap them tightly. */
export const PROVIDER_ERROR_BODY_MAX_BYTES = 64 * 1024;
/**
 * Success bodies (SSE or JSON) are also bounded. 4 MiB is far above a
 * 4096-token reply plus SSE framing/reasoning deltas, but stops a provider
 * from streaming unbounded data into Worker memory.
 */
export const PROVIDER_RESPONSE_BODY_MAX_BYTES = 4 * 1024 * 1024;

const STREAM_IDLE_ERROR = "The provider timed out because the stream stopped sending data.";
const STREAM_TOTAL_ERROR = "The provider request timed out before the reply was complete.";

export interface ChatStreamOptions {
  /** Ask OpenAI-compatible providers for SSE streaming (`stream: true`). */
  stream?: boolean;
  /** Called for each hidden reasoning delta; reasoning text never enters the final answer. */
  onReasoning?: (delta: string) => void;
  /** Called for each visible answer delta. */
  onDelta?: (delta: string) => void;
  /** Inactivity timeout while streaming. Defaults to STREAM_IDLE_TIMEOUT_MS. */
  idleTimeoutMs?: number;
  /** Hard cap for the whole streamed request. Defaults to CHAT_TOTAL_TIMEOUT_MS. */
  totalTimeoutMs?: number;
}

const STREAMING_PROVIDERS = ["openai", "gemini", "deepseek", "openrouter", "groq", "custom", "litellm"];

/** Whether this provider uses the OpenAI-compatible `/chat/completions` SSE format. */
export function supportsStreamingChat(provider: string): boolean {
  return STREAMING_PROVIDERS.includes(provider);
}

/**
 * Whether a failed attempt may be retried once on the SAME model. There is
 * no fallback model. Auth and bad-request errors are not retried;
 * transient/network/timeout/provider errors and reasoning-budget exhaustion
 * are. An error after visible text was already streamed must still be
 * filtered by the caller (see canFallbackAfterStreaming).
 */
export function shouldRetrySameModel(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/HTTP\s+(401|403)\b/i.test(message)) return false;
  return /HTTP\s+(404|408|409|425|429|5\d\d)\b|timeout|timed out|could not be reached|provider returned an unreadable response|stream was interrupted|model returned no text|ran out of output tokens/i.test(message);
}

/**
 * Some OpenAI-compatible gateways have disabled /chat/completions entirely
 * and answer HTTP 400 telling the client to use /v1/responses instead
 * (observed live, in Chinese: "本站已停用 /v1/chat/completions 接口，请改用
 * /v1/responses"). That specific refusal is recoverable: resend the same
 * request once in Responses format and remember the preference.
 */
export function isResponsesRequiredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (!/HTTP\s+400\b/i.test(message)) return false;
  return /\/responses\b|responses\s+api/i.test(message) &&
    /chat\/completions|停用|disabled|not supported|unsupported|改用|use\s+(?:the\s+)?responses/i.test(message);
}

const RESPONSES_PROVIDERS = ["openai", "gemini", "deepseek", "openrouter", "groq", "custom", "litellm"];

/**
 * One extra same-model attempt after a transient provider failure. A
 * provider's free queue often drains within seconds, and there is no
 * fallback model to switch to, so the selected model gets one short retry
 * inside the reply budget.
 */
export const RATE_LIMIT_RETRY_DELAYS_MS = [5_000];
/** Cap for a provider-supplied Retry-After so one reply cannot stall for minutes. */
export const RATE_LIMIT_RETRY_AFTER_CAP_MS = 10_000;

/**
 * Whether this failure is a transient provider rate limit worth retrying on
 * the same model. A daily-quota exhaustion (e.g. Cloudflare Workers AI free
 * allocation) is excluded: waiting seconds cannot refill it.
 */
export function isDailyQuotaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /daily free allocation|daily.*quota|quota.*exhausted/i.test(message);
}

export function isRateLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (isDailyQuotaError(error)) return false;
  return /HTTP\s+429\b|RateLimitError|rate.?limit|free queue full|too many requests/i.test(message);
}

/** Delay before retry number `retryIndex` (0-based), honouring Retry-After. */
export function rateLimitRetryDelayMs(error: unknown, retryIndex: number): number {
  const scheduled = RATE_LIMIT_RETRY_DELAYS_MS[
    Math.min(retryIndex, RATE_LIMIT_RETRY_DELAYS_MS.length - 1)
  ] ?? 5_000;
  const retryAfterMs = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(Math.max(retryAfterMs, scheduled), RATE_LIMIT_RETRY_AFTER_CAP_MS);
  }
  return scheduled;
}

export interface RateLimitRetryInfo {
  /** 1-based number of the retry about to run. */
  retry: number;
  delayMs: number;
  error: unknown;
}

export interface RateLimitRetryOptions {
  canRetry?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: RateLimitRetryInfo) => void;
  /**
   * Absolute deadline (epoch ms) for the whole reply. A retry is skipped
   * when the backoff plus a minimum useful attempt would cross it.
   * `deadline` is accepted as an alias for `deadlineMs`.
   */
  deadlineMs?: number;
  deadline?: number;
  /** Clock override for tests; either a function or a fixed epoch-ms value. */
  now?: (() => number) | number;
  /**
   * Minimum time the retried attempt itself needs after the backoff.
   * Defaults to MIN_CHAT_ATTEMPT_MS. `minAttempt` is an alias.
   */
  minAttemptMs?: number;
  minAttempt?: number;
}

/**
 * Run `attempt`, retrying the same call once after a transient failure
 * (429/5xx/timeout/network, see shouldRetrySameModel) with backoff
 * (RATE_LIMIT_RETRY_DELAYS_MS) before rethrowing. Auth/bad-request errors
 * and errors after visible output already reached the user (`canRetry`
 * false) are never retried, so a partial streamed answer is never
 * duplicated and no other model is ever called.
 */
export async function withRateLimitRetries<T>(
  attempt: (attemptIndex: number) => Promise<T>,
  options: RateLimitRetryOptions = {}
): Promise<T> {
  const sleep = options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = options.deadlineMs ?? options.deadline;
  const minAttemptMs = options.minAttemptMs ?? options.minAttempt ?? MIN_CHAT_ATTEMPT_MS;
  const nowMs = (): number =>
    typeof options.now === "function" ? options.now() :
    typeof options.now === "number" ? options.now : Date.now();
  for (let attemptIndex = 0; ; attemptIndex++) {
    try {
      return await attempt(attemptIndex);
    } catch (error) {
      const retryIndex = attemptIndex;
      if (retryIndex >= RATE_LIMIT_RETRY_DELAYS_MS.length ||
          !shouldRetrySameModel(error) ||
          isDailyQuotaError(error) ||
          (options.canRetry && !options.canRetry())) {
        throw error;
      }
      const delayMs = rateLimitRetryDelayMs(error, retryIndex);
      if (deadline !== undefined) {
        const remainingMs = deadline - nowMs();
        const minimumMs = Number.isFinite(minAttemptMs) && minAttemptMs > 0 ? minAttemptMs : 0;
        // Do not sleep away the last useful attempt window: if the backoff
        // plus a minimum attempt does not fit, surface the error immediately
        // so the caller can finish inside the same budget.
        if (Number.isNaN(remainingMs) || delayMs + minimumMs > remainingMs) {
          throw error;
        }
      }
      options.onRetry?.({ retry: retryIndex + 1, delayMs, error });
      await sleep(delayMs);
    }
  }
}

/** Parse a Retry-After header (delta-seconds or HTTP date) into milliseconds. */
function retryAfterMsFromHeaders(headers: Headers): number | undefined {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return delta;
  }
  return undefined;
}

/** Attach the provider's Retry-After (when present) to a thrown HTTP error. */
function withRetryAfter(error: Error, headers: Headers): Error {
  const retryAfterMs = retryAfterMsFromHeaders(headers);
  if (retryAfterMs !== undefined) {
    (error as Error & { retryAfterMs?: number }).retryAfterMs = retryAfterMs;
  }
  return error;
}

/** In-chat thinking-level choices stored on a conversation. */
export type ThinkingLevel = "low" | "normal" | "high";

/**
 * Maps the in-chat thinking-level buttons to the provider's reasoning_effort
 * value. "off" (null/unset) sends no reasoning_effort parameter at all, while
 * an explicit selection always wins: low -> low, normal -> medium, high -> high.
 */
export function resolveReasoningEffort(
  level: ThinkingLevel | string | null | undefined
): "low" | "medium" | "high" | undefined {
  if (level === "low") return "low";
  if (level === "normal") return "medium";
  if (level === "high") return "high";
  return undefined;
}

/**
 * Maximum output tokens to request for a chat turn: up to
 * CHAT_MAX_OUTPUT_TOKENS, never more than the model itself reports.
 */
export function resolveChatMaxOutputTokens(
  capabilities?: { maxOutputTokens?: number } | null
): number {
  const modelLimit = capabilities?.maxOutputTokens;
  const limit = typeof modelLimit === "number" && Number.isFinite(modelLimit)
    ? Math.min(modelLimit, CHAT_MAX_OUTPUT_TOKENS)
    : CHAT_MAX_OUTPUT_TOKENS;
  return Math.max(64, limit);
}

function getObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function getText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  return value.map((part) => {
    const item = getObject(part);
    return item && typeof item.text === "string" ? item.text : "";
  }).filter(Boolean).join("\n").trim();
}

function getUsage(payload: Record<string, unknown>): { inputTokens?: number; outputTokens?: number } {
  const result = getObject(payload.result);
  const usage =
    getObject(payload.usage) ??
    getObject(result?.usage) ??
    getObject(payload.usageMetadata);
  if (!usage) return {};

  const input = [
    usage.prompt_tokens,
    usage.input_tokens,
    usage.promptTokenCount,
    usage.inputTokenCount
  ].find((value): value is number => typeof value === "number" && Number.isFinite(value));
  const output = [
    usage.completion_tokens,
    usage.output_tokens,
    usage.candidatesTokenCount,
    usage.outputTokenCount
  ].find((value): value is number => typeof value === "number" && Number.isFinite(value));

  return { inputTokens: input, outputTokens: output };
}

function getFinishReason(choice: Record<string, unknown> | undefined, root: Record<string, unknown>): string {
  const value = [choice?.finish_reason, root.finish_reason, root.stop_reason]
    .find((item): item is string => typeof item === "string" && item.length > 0);
  return value ?? "";
}

/**
 * Whether hidden reasoning is present. Only a boolean is kept: the full
 * reasoning text is never retained, copied, or joined, it only distinguishes
 * "ran out of tokens while reasoning" from a genuinely empty reply.
 */
function hasReasoningText(message: Record<string, unknown> | undefined): boolean {
  if (!message) return false;
  for (const key of ["reasoning_content", "reasoning", "thinking"]) {
    const value = message[key];
    if (typeof value === "string" && /\S/.test(value)) return true;
    if (Array.isArray(value) && value.some((part) => {
      const item = getObject(part);
      return !!item && typeof item.text === "string" && /\S/.test(item.text);
    })) return true;
  }
  return false;
}

function hasThinkingBlock(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    const item = getObject(part);
    return !!item &&
      (item.type === "thinking" || item.type === "reasoning") &&
      typeof item.thinking === "string" && /\S/.test(item.thinking);
  });
}

function getReasoningTokenCount(root: Record<string, unknown>): number {
  const usages = [getObject(root.usage), getObject(getObject(root.result)?.usage)];
  for (const usage of usages) {
    if (!usage) continue;
    const details = getObject(usage.completion_tokens_details) ?? getObject(usage.output_tokens_details);
    for (const value of [details?.reasoning_tokens, usage.reasoning_tokens]) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
    }
  }
  return 0;
}

function getProviderError(payload: unknown, status: number): string {
  const root = getObject(payload);
  const error = getObject(root?.error);
  // Cloudflare wraps failures as { success:false, errors:[{code,message}] }.
  const cfErrors = Array.isArray(root?.errors) ? root.errors : [];
  const cfFirst = getObject(cfErrors[0]);
  const cfMessage = typeof cfFirst?.message === "string"
    ? (typeof cfFirst.code === "number" ? "[" + cfFirst.code + "] " : "") + cfFirst.message
    : "";
  const message = typeof error?.message === "string"
    ? error.message
    : cfMessage || (typeof root?.message === "string" ? root.message : "");
  return message
    ? "HTTP " + status + ": " + message.slice(0, 330)
    : "Provider returned HTTP " + status + ".";
}

function throwReasoningOrEmpty(
  finishReason: string,
  hasReasoning: boolean,
  reasoningTokens: number
): never {
  // A reasoning model can spend the whole output budget on hidden reasoning
  // and return empty visible content. Say that accurately instead of blaming
  // the input format; shouldRetrySameModel() keeps this error retry-eligible.
  if (hasReasoning || reasoningTokens > 0 ||
      finishReason === "length" || finishReason === "max_tokens" ||
      finishReason === "max_output_tokens") {
    throw new Error("The model ran out of output tokens while reasoning before writing a reply.");
  }
  throw new Error("The model returned no text. It may require a different input format.");
}

/** Visible text from a Responses API payload (output_text / output[].content[]). */
function getResponsesText(root: Record<string, unknown>): string {
  if (typeof root.output_text === "string" && root.output_text.trim()) {
    return root.output_text.trim();
  }
  const output = Array.isArray(root.output) ? root.output : [];
  const parts: string[] = [];
  for (const item of output) {
    const entry = getObject(item);
    if (!entry || (entry.type !== undefined && entry.type !== "message")) continue;
    const content = Array.isArray(entry.content) ? entry.content : [];
    for (const part of content) {
      const block = getObject(part);
      if (block && (block.type === "output_text" || block.type === "text") &&
          typeof block.text === "string" && block.text) {
        parts.push(block.text);
      }
    }
  }
  return parts.join("").trim();
}

/** Boolean-only Responses reasoning detection; summary text is not retained. */
function hasResponsesReasoning(root: Record<string, unknown>): boolean {
  const output = Array.isArray(root.output) ? root.output : [];
  for (const item of output) {
    const entry = getObject(item);
    if (!entry || entry.type !== "reasoning") continue;
    const summary = Array.isArray(entry.summary) ? entry.summary : [];
    if (summary.some((part) => {
      const block = getObject(part);
      return !!block && typeof block.text === "string" && /\S/.test(block.text);
    })) return true;
    const content = Array.isArray(entry.content) ? entry.content : [];
    if (content.some((part) => {
      const block = getObject(part);
      return !!block && typeof block.text === "string" && /\S/.test(block.text);
    })) return true;
  }
  return false;
}

function parseChatPayload(
  provider: string,
  payload: unknown,
  ok: boolean,
  status: number
): ChatCompletionResult {
  const root = getObject(payload);
  if (!ok || root?.success === false) {
    throw new Error(getProviderError(payload, status));
  }
  if (!root) throw new Error("The provider returned an invalid response.");

  let text = "";
  let finishReason = "";
  let hasReasoning = false;
  if (provider === "anthropic") {
    text = getText(root.content);
    finishReason = getFinishReason(undefined, root);
    hasReasoning = hasThinkingBlock(root.content);
  } else if (provider === "cloudflare") {
    const result = getObject(root.result);
    if (typeof result?.response === "string") {
      text = result.response;
    } else {
      // Some Workers AI models answer in OpenAI shape inside result.choices,
      // or nest the text under result.response.content / result.output_text.
      const choices = Array.isArray(result?.choices) ? result.choices : [];
      const first = getObject(choices[0]);
      const message = getObject(first?.message);
      const responseObj = getObject(result?.response);
      finishReason = getFinishReason(first, root);
      hasReasoning = hasReasoningText(message);
      text = getText(message?.content) ||
        (typeof responseObj?.content === "string" ? responseObj.content : "") ||
        (typeof result?.output_text === "string" ? result.output_text : "");
    }
  } else if (Array.isArray(root.output) || typeof root.output_text === "string") {
    // OpenAI Responses API shape.
    if (root.status === "failed" || root.error) {
      throw new Error(getProviderError(payload, status >= 400 ? status : 502));
    }
    const incomplete = getObject(root.incomplete_details);
    finishReason = typeof incomplete?.reason === "string" ? incomplete.reason : "";
    hasReasoning = hasResponsesReasoning(root);
    text = getResponsesText(root);
  } else {
    const choices = Array.isArray(root.choices) ? root.choices : [];
    const first = getObject(choices[0]);
    const message = getObject(first?.message);
    finishReason = getFinishReason(first, root);
    hasReasoning = hasReasoningText(message);
    text = getText(message?.content);
  }

  if (!text) {
    throwReasoningOrEmpty(finishReason, hasReasoning, getReasoningTokenCount(root));
  }
  return { text, ...getUsage(root) };
}

function extractDeltaText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((part) => {
    const item = getObject(part);
    if (!item) return "";
    if (typeof item.text === "string") return item.text;
    if (typeof item.content === "string") return item.content;
    return "";
  }).join("");
}

function getDeltaReasoningText(delta: Record<string, unknown>): string {
  for (const key of ["reasoning_content", "reasoning", "thinking"]) {
    const text = extractDeltaText(delta[key]);
    if (text) return text;
  }
  return "";
}

interface StreamAccumulator {
  text: string;
  /** Reasoning is counted, never retained: only its presence/length matter. */
  reasoningChars: number;
  hasReasoning: boolean;
  finishReason: string;
  reasoningTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  onReasoning?: (delta: string) => void;
  onDelta?: (delta: string) => void;
}

function invokeStreamCallback(callback: ((delta: string) => void) | undefined, delta: string): void {
  if (!callback) return;
  try {
    callback(delta);
  } catch (error) {
    // A UI callback must never break the model stream itself.
    console.warn("Stream callback failed:", error instanceof Error ? error.message : "unknown error");
  }
}

function applyStreamChunk(payload: unknown, state: StreamAccumulator): void {
  const root = getObject(payload);
  if (!root) return;
  if (root.error) throw new Error(getProviderError(root, 502));

  const usage = getUsage(root);
  if (usage.inputTokens !== undefined) state.inputTokens = usage.inputTokens;
  if (usage.outputTokens !== undefined) state.outputTokens = usage.outputTokens;
  const reasoningTokens = getReasoningTokenCount(root);
  if (reasoningTokens > 0) state.reasoningTokens = reasoningTokens;

  // OpenAI Responses API streaming events.
  if (typeof root.type === "string" && root.type.startsWith("response.")) {
    if (root.type === "response.output_text.delta" && typeof root.delta === "string" && root.delta) {
      state.text += root.delta;
      invokeStreamCallback(state.onDelta, root.delta);
      return;
    }
    if ((root.type === "response.reasoning_summary_text.delta" ||
         root.type === "response.reasoning_text.delta") &&
        typeof root.delta === "string" && root.delta) {
      state.reasoningChars += root.delta.length;
      state.hasReasoning = true;
      invokeStreamCallback(state.onReasoning, root.delta);
      return;
    }
    if (root.type === "response.failed" || root.type === "response.error") {
      const response = getObject(root.response);
      throw new Error(getProviderError(response ?? root, 502));
    }
    if (root.type === "response.completed" || root.type === "response.incomplete") {
      const response = getObject(root.response);
      if (response) {
        const finalUsage = getUsage(response);
        if (finalUsage.inputTokens !== undefined) state.inputTokens = finalUsage.inputTokens;
        if (finalUsage.outputTokens !== undefined) state.outputTokens = finalUsage.outputTokens;
        const finalReasoningTokens = getReasoningTokenCount(response);
        if (finalReasoningTokens > 0) state.reasoningTokens = finalReasoningTokens;
        const incomplete = getObject(response.incomplete_details);
        if (typeof incomplete?.reason === "string") state.finishReason = incomplete.reason;
        if (!state.hasReasoning && hasResponsesReasoning(response)) state.hasReasoning = true;
        // Some gateways send no deltas, only the completed response object.
        if (!state.text) {
          const finalText = getResponsesText(response);
          if (finalText) {
            state.text = finalText;
            invokeStreamCallback(state.onDelta, finalText);
          }
        }
      }
      return;
    }
    return;
  }
  if (root.type === "error") throw new Error(getProviderError(root, 502));

  const choices = Array.isArray(root.choices) ? root.choices : [];
  const first = getObject(choices[0]);
  if (!first) return;
  const finishReason = getFinishReason(first, root);
  if (finishReason) state.finishReason = finishReason;
  const delta = getObject(first.delta);
  const source = delta ?? getObject(first.message);
  if (!source) return;

  // Reasoning tokens stay hidden: they are reported to onReasoning and never appended to text.
  const reasoning = getDeltaReasoningText(source);
  if (reasoning) {
    state.reasoningChars += reasoning.length;
    state.hasReasoning = true;
    invokeStreamCallback(state.onReasoning, reasoning);
  }
  const content = extractDeltaText(source.content);
  if (content) {
    state.text += content;
    invokeStreamCallback(state.onDelta, content);
  }
}

// Returns true when the [DONE] sentinel is reached.
function processSseLine(line: string, state: StreamAccumulator): boolean {
  const normalized = line.replace(/\r$/, "").trimStart();
  if (!normalized.trim() || normalized.startsWith(":")) return false;
  if (!normalized.startsWith("data:")) return false;
  let data = normalized.slice(5);
  if (data.startsWith(" ")) data = data.slice(1);
  data = data.trim();
  if (!data) return false;
  if (data === "[DONE]") return true;
  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    throw new Error("The provider returned an unreadable response.");
  }
  applyStreamChunk(payload, state);
  return false;
}

function processSseText(text: string, state: StreamAccumulator): void {
  for (const line of text.split("\n")) {
    if (processSseLine(line, state)) break;
  }
}

function looksLikeSseText(text: string): boolean {
  return /(?:^|\n)\s*(?:data|event):/.test(text.slice(0, 2048)) && text.includes("data:");
}

function providerBodyTooLargeError(): Error {
  // Keep the "unreadable response" wording: shouldRetrySameModel() treats it as
  // a transient provider failure rather than a permanent bad request.
  return new Error("The provider returned an unreadable response (body too large).");
}

interface BoundedBody {
  text: string;
  truncated: boolean;
}

/**
 * Read a response body with a hard byte cap. Reading stops (and the stream
 * is cancelled) as soon as the cap is exceeded, so neither an error body nor
 * a success body can grow Worker memory without bound. For error bodies the
 * capped prefix is returned for message extraction; success callers treat
 * `truncated` as an unreadable response.
 */
async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  onActivity?: () => void
): Promise<BoundedBody> {
  if (!response.body) {
    const raw = await response.text();
    const byteLength = raw.length > maxBytes
      ? raw.length
      : new TextEncoder().encode(raw).length;
    return byteLength > maxBytes
      ? { text: raw.slice(0, maxBytes), truncated: true }
      : { text: raw, truncated: false };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let text = "";
  let totalBytes = 0;
  let truncated = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      onActivity?.();
      const value = chunk.value;
      if (totalBytes + value.byteLength > maxBytes) {
        const allowed = Math.max(0, maxBytes - totalBytes);
        if (allowed > 0) text += decoder.decode(value.subarray(0, allowed));
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          // The stream may already be closed or errored.
        }
        break;
      }
      totalBytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    if (!truncated) text += decoder.decode();
    return { text, truncated };
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // Preserve the original read/abort error.
    }
    throw error;
  }
}

/** Best-effort `"message": "..."` extraction from a capped error-body prefix. */
function extractProviderErrorMessage(raw: string): string {
  const match = /"message"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(raw.slice(0, PROVIDER_ERROR_BODY_MAX_BYTES));
  if (!match) return "";
  try {
    const parsed: unknown = JSON.parse('"' + match[1] + '"');
    return typeof parsed === "string" ? parsed : "";
  } catch {
    return "";
  }
}

/**
 * Build the HTTP error for a non-2xx provider response from a capped body
 * read. A truncated/oversized error body still yields the status (and the
 * provider message when it appears in the capped prefix), never an
 * unbounded read. Retry-After is attached for the rate-limit retry logic.
 */
async function readProviderHttpError(
  response: Response,
  onActivity?: () => void,
  shouldPropagateReadError?: (error: unknown) => boolean
): Promise<Error> {
  let raw = "";
  try {
    raw = (await readBoundedResponseText(response, PROVIDER_ERROR_BODY_MAX_BYTES, onActivity)).text;
  } catch (error) {
    if (shouldPropagateReadError?.(error)) throw error;
    raw = "";
  }
  if (raw.trim()) {
    try {
      const payload: unknown = JSON.parse(raw);
      return withRetryAfter(new Error(getProviderError(payload, response.status)), response.headers);
    } catch {
      const message = extractProviderErrorMessage(raw);
      if (message) {
        return withRetryAfter(
          new Error("HTTP " + response.status + ": " + message.slice(0, 330)),
          response.headers
        );
      }
    }
  }
  return withRetryAfter(
    new Error("Provider returned HTTP " + response.status + "."),
    response.headers
  );
}

type StreamingBodyKind = "sse" | "json" | "other" | "unknown";

/**
 * Classify a streamed success body from its first bytes, ignoring the
 * declared content-type: gateways routinely label SSE as text/plain (or
 * JSON as text/event-stream), and the body itself is the only truth.
 * "unknown" means more bytes are needed (only whitespace or a partial
 * SSE field name so far).
 */
function classifyStreamingBodyPrefix(text: string): StreamingBodyKind {
  const stripped = text.replace(/^\uFEFF/, "").trimStart();
  if (!stripped) return "unknown";
  if (stripped.startsWith("{") || stripped.startsWith("[")) return "json";
  if (stripped.startsWith(":")) return "sse";
  if (/^(?:data|event|id|retry):/.test(stripped)) return "sse";
  const lower = stripped.toLowerCase();
  if (["data:", "event:", "id:", "retry:"].some((field) => field.startsWith(lower))) {
    return "unknown";
  }
  return "other";
}

/**
 * Read a streamed success body live, whatever its content-type claims.
 * SSE is parsed line-by-line as chunks arrive (deltas fire before the body
 * ends); a plain JSON body is buffered under the same byte cap and parsed
 * at the end. Returns the parsed result for JSON, or null when SSE was
 * accumulated into `state`.
 */
async function readStreamingSuccessBody(
  response: Response,
  provider: string,
  state: StreamAccumulator,
  onActivity: () => void
): Promise<ChatCompletionResult | null> {
  const finishBuffered = (raw: string): ChatCompletionResult | null => {
    if (looksLikeSseText(raw)) {
      processSseText(raw, state);
      return null;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new Error("The provider returned an unreadable response.");
    }
    // The provider ignored stream:true and answered with a plain JSON completion.
    return parseChatPayload(provider, payload, true, response.status);
  };

  if (!response.body) {
    const { text, truncated } = await readBoundedResponseText(
      response, PROVIDER_RESPONSE_BODY_MAX_BYTES, onActivity
    );
    if (truncated) throw providerBodyTooLargeError();
    return finishBuffered(text);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let mode: StreamingBodyKind = "unknown";
  let pending = "";
  let sseBuffer = "";
  let bufferedText = "";
  let totalBytes = 0;
  let sawDone = false;
  let reachedEof = false;

  const processCompleteSseLines = (): void => {
    let newlineIndex = sseBuffer.indexOf("\n");
    while (newlineIndex >= 0 && !sawDone) {
      const line = sseBuffer.slice(0, newlineIndex);
      sseBuffer = sseBuffer.slice(newlineIndex + 1);
      if (processSseLine(line, state)) sawDone = true;
      onActivity();
      newlineIndex = sseBuffer.indexOf("\n");
    }
  };

  const feed = (textChunk: string): void => {
    if (!textChunk || sawDone) return;
    if (mode === "unknown") {
      pending += textChunk;
      const kind = classifyStreamingBodyPrefix(pending);
      if (kind === "unknown") {
        // Only whitespace / a partial field name so far. Bound the sniffing
        // window; anything longer is buffered and judged at the end.
        if (pending.length <= 8192) return;
        mode = "other";
        bufferedText = pending;
        pending = "";
        return;
      }
      mode = kind;
      if (kind === "sse") {
        sseBuffer = pending;
      } else {
        bufferedText = pending;
      }
      pending = "";
    } else if (mode === "sse") {
      sseBuffer += textChunk;
    } else {
      bufferedText += textChunk;
    }
    if (mode === "sse") processCompleteSseLines();
  };

  try {
    while (!sawDone) {
      const chunk = await reader.read();
      if (chunk.done) {
        reachedEof = true;
        feed(decoder.decode());
        break;
      }
      onActivity();
      totalBytes += chunk.value.byteLength;
      if (totalBytes > PROVIDER_RESPONSE_BODY_MAX_BYTES) {
        throw providerBodyTooLargeError();
      }
      feed(decoder.decode(chunk.value, { stream: true }));
    }
  } finally {
    if (!reachedEof) {
      try {
        await reader.cancel();
      } catch {
        // The stream may already be closed or errored.
      }
    }
  }

  // `mode` is mutated inside the feed closure; read it back through a
  // widened binding so control-flow narrowing does not pin it to "unknown".
  const finalMode = mode as StreamingBodyKind;
  if (finalMode === "sse") {
    if (!sawDone && sseBuffer.trim()) processSseLine(sseBuffer, state);
    return null;
  }
  return finishBuffered(finalMode === "unknown" ? pending : bufferedText);
}

/**
 * Whether the user explicitly asked for JSON-formatted output. Merely
 * mentioning JSON ("What is JSON?", "این JSON چیه؟", code that parses JSON)
 * must not force `json_object` mode; only an explicit output/format request
 * in English or Persian does.
 */
export function isExplicitJsonOutputRequest(text: string): boolean {
  const normalized = String(text ?? "")
    .toLowerCase()
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/[\u200c\u0640]/g, " ")
    .replace(/[\u064b-\u0652]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return false;

  const json = "(?:json|جیسون)";
  // Questions about JSON / code help ("How do I return JSON from my API?")
  // are not output-format requests, unless the user also directly tells
  // this assistant how to reply ("Explain X and reply in JSON format").
  const addressedReply =
    /\b(?:reply|respond|answer)\b[^.!?\n]{0,60}?\b(?:in|as)\s+(?:a\s+|an\s+)?(?:valid\s+)?json\b/.test(normalized) ||
    new RegExp("(?:پاسخ|جواب)[^.!؟\\n]{0,40}?(?:در قالب|به صورت|با فرمت|به فرمت)\\s+" + json + "(?=$|[\\s،,.!?؟:؛;])").test(normalized);
  const questionAboutJson =
    /^(?:what|why|how|explain|describe|define)\b/.test(normalized) ||
    /\b(?:what is|how do i|how to|difference between)\b[^.!?\n]{0,60}?\bjson\b/.test(normalized) ||
    (/(?:^|\s)(?:چیه|چیست|یعنی چه)(?:\s|$)/.test(normalized) &&
      (normalized.includes("json") || normalized.includes("جیسون")));
  if (questionAboutJson && !addressedReply) return false;

  // Strong, direct instructions to this assistant.
  const directPatterns = [
    // reply/respond/answer/output ... in/as JSON (format/object/...)
    new RegExp("\\b(?:reply|respond|answer|output|return|format)\\b[^.!?\\n]{0,60}?\\b(?:in|as)\\s+(?:a\\s+|an\\s+)?(?:valid\\s+)?json(?:\\s+(?:format|object|output|response))?\\b"),
    // return/output/give/provide/send (only/me) JSON (object/format/...)
    /\b(?:return|output|give|provide|send|produce|generate)\s+(?:me\s+|us\s+)?(?:only\s+)?(?:a\s+|an\s+)?(?:valid\s+)?json(?:\s+(?:format|object|output|response))?\b/,
    // verb ... JSON format/object/output/response
    /\b(?:reply|respond|answer|output|return|give|provide|send|use|want|need)\b[^.!?\n]{0,60}?\bjson\s+(?:format|object|output|response)\b/,
    /\bonly\s+(?:a\s+|an\s+)?(?:valid\s+)?json(?:\s+(?:format|object|output|response))?\b/,
    /\bjson\s+(?:format|object|output|response)?\s*only\b/,
    /\b(?:answer|response|output|result)\s+(?:must|should|needs to|has to)\s+be\s+(?:in\s+)?(?:a\s+|an\s+)?(?:valid\s+)?json\b/,
    /\b(?:convert|transform|turn)\b[^.!?\n]{0,80}?\b(?:to|into)\s+json\b/,
    /\bin\s+json\s+format\b/,
    /\b(?:reply|respond|answer)\s+with\s+(?:a\s+|an\s+)?(?:valid\s+)?json\b/,
    /\bjson\s+(?:format|object|output|response)\s+please\b/,
    /\b(?:want|need)\s+(?:only\s+)?(?:a\s+|an\s+)?json\s*(?:only|please|with\b|for\b|$)/,
    // Persian: پاسخ/خروجی در قالب یا به صورت JSON ...
    new RegExp("(?:پاسخ|جواب|خروجی|نتیجه)[^.!؟\\n]{0,40}?(?:در قالب|به صورت|با فرمت|به فرمت|قالب|فرمت)\\s+" + json + "(?=$|[\\s،,.!?؟:؛;])"),
    new RegExp("(?:در قالب|به صورت|با فرمت|به فرمت)\\s+" + json + "[^.!؟\\n]{0,40}?(?:بده|بفرست|برگردان|پاسخ|خروجی|باشه|باشد|استفاده کن)"),
    // فقط JSON / خروجی JSON بده / JSON برگردان ...
    new RegExp("فقط\\s+" + json + "(?=$|[\\s،,.!?؟:؛;])"),
    new RegExp("(?:پاسخ|جواب|خروجی|نتیجه)\\s+" + json + "\\s*(?:بده|بفرست|برگردان|می خواهم|می خوام|میخوام|باشه|باشد|لطفا|لطفاً)"),
    new RegExp(json + "\\s*(?:می خواهم|می خوام|میخوام)(?=$|[\\s،,.!?؟:؛;])"),
    new RegExp("(?:^|[،,؛;]\\s*)" + json + "\\s+(?:بده|بفرست|برگردان)(?=$|[\\s،,.!?؟:؛;])"),
    // به JSON تبدیل کن / پاسخ را JSON کن
    new RegExp("به\\s+" + json + "\\s+تبدیل\\s*(?:کن|کنید)?"),
    new RegExp("تبدیل[^.!؟\\n]{0,40}?به\\s+" + json + "(?=$|[\\s،,.!?؟:؛;])"),
    new RegExp("(?:پاسخ|جواب|خروجی|نتیجه)\\s+را\\s+" + json + "\\s+کن"),
    // قالب/فرمت JSON بده/استفاده کن
    new RegExp("(?:قالب|فرمت)\\s+" + json + "\\s*(?:بده|بفرست|استفاده کن|باشه|باشد|لطفا|لطفاً)"),
    // Explicit structured-output request (not merely mentioning it).
    /\b(?:give|provide|return|output|respond|use|want|need)\b[^.!?\n]{0,60}?\bstructured\s+(?:json\s+)?output\b/,
    /خروجی\s+ساختاریافته\s*(?:بده|بفرست|برگردان|می خواهم|می خوام|میخوام|باشه|باشد|لطفا|لطفاً)/,
    /به صورت\s+ساختاریافته\s+(?:پاسخ|جواب|خروجی)/
  ];
  if (directPatterns.some((pattern) => pattern.test(normalized))) return true;

  const weakerPatterns = [
    // "..., in JSON" as a trailing format instruction.
    /(?:^|[,;]\s*)(?:in|as)\s+(?:a\s+)?json\s*[.!]?$/,
    /\bstructured\s+(?:json\s+)?output\s+(?:only|please)\b/
  ];
  return weakerPatterns.some((pattern) => pattern.test(normalized));
}

async function generateTextReplyOnce(
  provider: string,
  baseUrl: string,
  apiKey: string,
  modelId: string,
  history: ChatTurn[],
  language: Language,
  maxOutputTokens = 1200,
  // Non-streaming request timeout. Streaming ignores this and uses idle/total
  // streaming timeouts below (streamOptions.idleTimeoutMs / totalTimeoutMs).
  timeoutMs?: number,
  reasoningEffort?: "low" | "medium" | "high",
  // Minimal smoke-test probe: tiny system prompt so verifying many models
  // does not burn provider quota on input tokens.
  probe = false,
  // Whether the selected model/connection actually accepts image input.
  // Only vision-enabled calls get the "inspect attached images" instruction;
  // text-only calls are told plainly that they cannot receive images, so a
  // text-only model never claims it can read a photo.
  supportsImageInput?: boolean,
  // Optional SSE streaming with live delta callbacks and idle/total streaming timeouts.
  streamOptions?: ChatStreamOptions,
  // Configured model identity shown to the model in the system prompt.
  modelIdentity?: ChatModelIdentity,
  apiFormat: ChatApiFormat = "chat_completions"
): Promise<ChatCompletionResult> {
  const imageInstruction = supportsImageInput === true
    ? "Inspect attached images and answer based on their actual content. Image understanding does not imply image generation or sending capability."
    : supportsImageInput === false
      ? "You do NOT have image input on this model or connection. If asked whether you can view or analyze images, clearly say this model is text-only and cannot receive images."
      : "Never claim you can view or analyze images unless an image is actually attached to the conversation. Image understanding does not imply image generation or sending capability.";
  const systemPrompt = buildChatSystemPrompt({ language, imageInstruction, modelIdentity, probe });

  let url: string;
  let headers: Record<string, string>;
  let body: Record<string, unknown>;

  if (provider === "cloudflare") {
    const normalizedAccount = baseUrl.trim();
    const accountPrefix = "https://api.cloudflare.com/client/v4/accounts/";
    const accountId = normalizedAccount.startsWith(accountPrefix)
      ? normalizedAccount.slice(accountPrefix.length)
      : "";
    const modelPath = modelId.startsWith("@") ? modelId.slice(1) : modelId;
    const modelParts = modelPath.split("/");
    if (!/^[a-f0-9]{32}$/i.test(accountId)) {
      throw new Error("The configured Cloudflare account URL is invalid.");
    }
    if (modelParts.length !== 3 || modelParts[0] !== "cf" ||
        !/^[a-z0-9-]+$/i.test(modelParts[1] ?? "") ||
        !/^[a-z0-9._-]+$/i.test(modelParts[2] ?? "")) {
      throw new Error("The selected Cloudflare model ID is invalid.");
    }
    url = normalizedAccount + "/ai/run/@" + modelPath;
    headers = {
      "content-type": "application/json",
      authorization: "Bearer " + apiKey
    };
    body = {
      messages: [
        { role: "system", content: systemPrompt },
        ...history.map((turn) => ({ role: turn.role, content: turn.content }))
      ],
      max_tokens: maxOutputTokens
    };
  } else if (provider === "anthropic") {
    url = "https://api.anthropic.com/v1/messages";
    headers = {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01"
    };
    body = {
      model: modelId,
      max_tokens: maxOutputTokens,
      system: systemPrompt,
      messages: history.map((turn) => ({
        role: turn.role,
        content: turn.attachments?.length
          ? [
              ...(turn.content ? [{ type: "text", text: turn.content }] : []),
              ...turn.attachments.map((attachment) => anthropicAttachmentPart({
                kind: attachment.kind ?? "image",
                mimeType: attachment.mimeType,
                dataBase64: attachment.dataBase64,
                fileName: attachment.fileName
              }))
            ]
          : turn.content
      }))
    };
  } else {
    // Built-in providers use fixed endpoints. Custom providers must pass the same
    // public-HTTPS URL validation used when their Base URL is registered.
    if (!["openai", "gemini", "deepseek", "openrouter", "groq", "custom", "litellm"].includes(provider)) {
      throw new Error("Chat is not enabled for this provider.");
    }
    const normalizedBase = provider === "custom" || provider === "litellm"
      ? validateBaseUrl(baseUrl)
      : baseUrl.replace(/\/+$/, "");
    const allowedBases: Record<string, string[]> = {
      openai: ["https://api.openai.com/v1"],
      gemini: ["https://generativelanguage.googleapis.com/v1beta/openai"],
      deepseek: ["https://api.deepseek.com", "https://api.deepseek.com/v1"],
      openrouter: ["https://openrouter.ai/api/v1"],
      groq: ["https://api.groq.com/openai/v1"]
    };
    if (provider !== "custom" && provider !== "litellm" && !allowedBases[provider]?.includes(normalizedBase)) {
      throw new Error("The configured provider URL does not match the supported endpoint.");
    }
    const useResponses = apiFormat === "responses";
    url = useResponses
      ? normalizedBase + "/responses"
      : provider === "deepseek"
        ? "https://api.deepseek.com/chat/completions"
        : normalizedBase + "/chat/completions";
    headers = {
      "content-type": "application/json",
      authorization: "Bearer " + apiKey
    };
    const usesNewTokenLimit = provider === "openai" && /^(gpt-5|gpt-6|o1|o3|o4)/i.test(modelId);
    const supportsGroqReasoning = provider === "groq" && /qwen3\.8-27b/i.test(modelId);
    const lastTurn = history.at(-1);
    // Only an explicit JSON output/format request from the user enables
    // json_object mode; merely mentioning JSON must not.
    const wantsJson = !!lastTurn && lastTurn.role === "user" &&
      isExplicitJsonOutputRequest(lastTurn.content);
    if (useResponses) {
      // Responses requests build only `input`: the legacy chat/completions
      // `messages` array (and its attachment conversion, which duplicates
      // every base64 payload) is never constructed for this format.
      body = {
        model: modelId,
        input: [
          { role: "system", content: [{ type: "input_text", text: systemPrompt }] },
          ...history.map((turn) => ({
            role: turn.role,
            content: turn.role === "assistant"
              ? [{ type: "output_text", text: turn.content }]
              : [
                  ...(turn.content ? [{ type: "input_text", text: turn.content }] : []),
                  ...(turn.attachments ?? []).map((attachment) => responsesAttachmentPart({
                    kind: attachment.kind ?? "image",
                    mimeType: attachment.mimeType,
                    dataBase64: attachment.dataBase64,
                    fileName: attachment.fileName
                  }))
                ]
          }))
        ],
        max_output_tokens: maxOutputTokens,
        ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
        ...(wantsJson ? { text: { format: { type: "json_object" } } } : {})
      };
    } else {
      const messages = [
        { role: "system", content: systemPrompt },
        ...history.map((turn) => ({
          role: turn.role,
          content: turn.attachments?.length
            ? [
                ...(turn.content ? [{ type: "text", text: turn.content }] : []),
                ...turn.attachments.map((attachment) => openAiAttachmentPart({
                  kind: attachment.kind ?? "image",
                  mimeType: attachment.mimeType,
                  dataBase64: attachment.dataBase64,
                  fileName: attachment.fileName
                }))
              ]
            : turn.content
        }))
      ];
      body = {
        model: modelId,
        messages,
        ...(supportsGroqReasoning
          ? { max_completion_tokens: Math.max(maxOutputTokens, 256) }
          : usesNewTokenLimit
            ? { max_completion_tokens: maxOutputTokens }
            : { max_tokens: maxOutputTokens }),
        ...(supportsGroqReasoning ? { reasoning_effort: reasoningEffort ?? "medium", reasoning_format: "hidden" } : {}),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        ...(supportsGroqReasoning && wantsJson ? { response_format: { type: "json_object" } } : {})
      };
    }
  }

  const wantsStream = streamOptions?.stream === true && !probe &&
    provider !== "anthropic" && provider !== "cloudflare" && supportsStreamingChat(provider);
  if (wantsStream) {
    body.stream = true;
    // LiteLLM and OpenAI report final usage in a trailing chunk when asked.
    if (apiFormat !== "responses" && (provider === "litellm" || provider === "openai")) {
      body.stream_options = { include_usage: true };
    }
  }

  if (!wantsStream) {
    const isAbortError = (error: unknown): boolean =>
      error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(cappedTimeoutMs(timeoutMs, CHAT_JSON_TIMEOUT_MS))
      });
    } catch (error) {
      if (isAbortError(error)) throw new Error(STREAM_TOTAL_ERROR);
      throw new Error("The provider could not be reached. Please try again.");
    }

    if (!response.ok) {
      try {
        throw await readProviderHttpError(response, undefined, isAbortError);
      } catch (error) {
        if (isAbortError(error)) throw new Error(STREAM_TOTAL_ERROR);
        throw error;
      }
    }

    let raw: string;
    try {
      const bounded = await readBoundedResponseText(response, PROVIDER_RESPONSE_BODY_MAX_BYTES);
      if (bounded.truncated) throw providerBodyTooLargeError();
      raw = bounded.text;
    } catch (error) {
      if (isAbortError(error)) throw new Error(STREAM_TOTAL_ERROR);
      if (error instanceof Error && /body too large/.test(error.message)) throw error;
      throw new Error("The provider returned an unreadable response.");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new Error("The provider returned an unreadable response.");
    }
    try {
      return parseChatPayload(provider, payload, response.ok, response.status);
    } catch (error) {
      throw error instanceof Error ? withRetryAfter(error, response.headers) : error;
    }
  }

  const idleTimeoutMs = cappedTimeoutMs(streamOptions?.idleTimeoutMs, STREAM_IDLE_TIMEOUT_MS);
  const totalTimeoutMs = cappedTimeoutMs(streamOptions?.totalTimeoutMs, CHAT_TOTAL_TIMEOUT_MS);
  const controller = new AbortController();
  let abortReason: "idle" | "total" | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const armIdleTimer = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      abortReason = abortReason ?? "idle";
      controller.abort();
    }, idleTimeoutMs);
  };
  const totalTimer = setTimeout(() => {
    abortReason = abortReason ?? "total";
    controller.abort();
  }, totalTimeoutMs);
  armIdleTimer();

  const state: StreamAccumulator = {
    text: "",
    reasoningChars: 0,
    hasReasoning: false,
    finishReason: "",
    reasoningTokens: 0,
    onReasoning: streamOptions?.onReasoning,
    onDelta: streamOptions?.onDelta
  };

  try {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal: controller.signal
      });
    } catch {
      if (abortReason === "idle") throw new Error(STREAM_IDLE_ERROR);
      if (abortReason === "total") throw new Error(STREAM_TOTAL_ERROR);
      throw new Error("The provider could not be reached. Please try again.");
    }
    armIdleTimer();

    if (!response.ok) {
      throw await readProviderHttpError(
        response,
        armIdleTimer,
        () => abortReason !== null
      );
    }

    // Content-Type is not trusted: SSE labelled text/plain is parsed live,
    // and a JSON body labelled text/event-stream is read as JSON. Both are
    // byte-capped inside readStreamingSuccessBody.
    const jsonResult = await readStreamingSuccessBody(response, provider, state, armIdleTimer);
    if (jsonResult) return jsonResult;

    const finalText = state.text.trim();
    if (!finalText) {
      throwReasoningOrEmpty(state.finishReason, state.hasReasoning || state.reasoningChars > 0, state.reasoningTokens);
    }
    return {
      text: finalText,
      ...(state.inputTokens !== undefined ? { inputTokens: state.inputTokens } : {}),
      ...(state.outputTokens !== undefined ? { outputTokens: state.outputTokens } : {})
    };
  } catch (error) {
    if (abortReason === "idle") throw new Error(STREAM_IDLE_ERROR);
    if (abortReason === "total") throw new Error(STREAM_TOTAL_ERROR);
    throw error;
  } finally {
    clearTimeout(totalTimer);
    if (idleTimer !== undefined) clearTimeout(idleTimer);
  }
}

/**
 * Chat entry point with Responses API auto-detection. Providers that work
 * over /chat/completions are untouched; only the specific HTTP 400 that
 * tells the client to use /responses triggers one resend in Responses
 * format, and the caller is told so it can persist the preference for that
 * provider/model. A retry never happens after visible text streamed.
 */
export async function generateTextReply(
  provider: string,
  baseUrl: string,
  apiKey: string,
  modelId: string,
  history: ChatTurn[],
  language: Language,
  maxOutputTokens = 1200,
  timeoutMs?: number,
  reasoningEffort?: "low" | "medium" | "high",
  probe = false,
  supportsImageInput?: boolean,
  streamOptions?: ChatStreamOptions,
  modelIdentity?: ChatModelIdentity,
  apiOptions?: ChatApiOptions
): Promise<ChatCompletionResult> {
  const preferred: ChatApiFormat =
    apiOptions?.apiFormat === "responses" && RESPONSES_PROVIDERS.includes(provider)
      ? "responses"
      : "chat_completions";
  let visibleStreamed = false;
  const guardedStreamOptions: ChatStreamOptions | undefined = streamOptions
    ? {
        ...streamOptions,
        onDelta: (delta: string) => {
          if (delta) visibleStreamed = true;
          streamOptions.onDelta?.(delta);
        }
      }
    : undefined;

  // One shared budget for the first attempt and a possible Responses-format
  // retry: the retry gets only the time remaining from the original
  // timeout/total (and the caller's reply deadline, when supplied), never a
  // fresh full timeout.
  const startedAt = Date.now();
  const willStream = streamOptions?.stream === true && !probe &&
    provider !== "anthropic" && provider !== "cloudflare" && supportsStreamingChat(provider);
  let initialBudgetMs = willStream
    ? Math.min(
        cappedTimeoutMs(streamOptions?.totalTimeoutMs, CHAT_TOTAL_TIMEOUT_MS),
        timeoutMs === undefined
          ? CHAT_TOTAL_TIMEOUT_MS
          : cappedTimeoutMs(timeoutMs, CHAT_TOTAL_TIMEOUT_MS)
      )
    : cappedTimeoutMs(timeoutMs, CHAT_JSON_TIMEOUT_MS);
  const externalDeadline = apiOptions?.deadlineMs ?? apiOptions?.deadline;
  if (externalDeadline !== undefined && Number.isFinite(externalDeadline)) {
    initialBudgetMs = Math.min(initialBudgetMs, Math.max(0, externalDeadline - startedAt));
  }
  const attemptDeadline = startedAt + initialBudgetMs;

  const run = (format: ChatApiFormat, budgetMs: number) => generateTextReplyOnce(
    provider, baseUrl, apiKey, modelId, history, language, maxOutputTokens,
    budgetMs, reasoningEffort, probe, supportsImageInput,
    guardedStreamOptions && willStream
      ? {
          ...guardedStreamOptions,
          idleTimeoutMs: Math.min(
            cappedTimeoutMs(guardedStreamOptions.idleTimeoutMs, STREAM_IDLE_TIMEOUT_MS),
            budgetMs
          ),
          totalTimeoutMs: budgetMs
        }
      : guardedStreamOptions,
    modelIdentity, format
  );
  try {
    const result = await run(preferred, initialBudgetMs);
    return { ...result, apiFormat: preferred };
  } catch (error) {
    if (preferred === "responses" || visibleStreamed ||
        !RESPONSES_PROVIDERS.includes(provider) ||
        !isResponsesRequiredError(error)) {
      throw error;
    }
    const remainingMs = attemptDeadline - Date.now();
    // Do not start a new attempt on negligible time. The floor is
    // MIN_CHAT_ATTEMPT_MS for a full-size attempt, scaled down for a short
    // budget so an immediate 400 during a ~10s probe still retries with
    // essentially its whole remaining budget.
    const minRetryMs = Math.min(MIN_CHAT_ATTEMPT_MS, initialBudgetMs / 4);
    if (remainingMs <= 0 || remainingMs < minRetryMs) throw error;
    const result = await run("responses", remainingMs);
    try {
      await apiOptions?.onApiFormatDetected?.("responses");
    } catch (persistError) {
      // Remembering the preference is an optimisation; the reply already
      // succeeded and must not be lost because persistence failed.
      console.warn("Could not persist Responses API preference:",
        persistError instanceof Error ? persistError.message : "unknown error");
    }
    return { ...result, apiFormat: "responses" };
  }
}
