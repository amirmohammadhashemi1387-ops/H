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
export const STREAM_IDLE_TIMEOUT_MS = 120_000;
/** Hard wall-clock cap for one streamed chat request; heavy reasoning models can take minutes. */
export const CHAT_TOTAL_TIMEOUT_MS = 420_000;
/**
 * Overall budget for a whole chat reply (primary attempt + up to three fallback
 * attempts). Kept under the 15-minute Cloudflare Queue consumer wall clock.
 */
export const CHAT_REPLY_BUDGET_MS = 780_000;
/** Timeout for a plain (non-streaming) chat request. */
export const CHAT_JSON_TIMEOUT_MS = 120_000;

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
 * Whether a failed model attempt may be retried with a fallback model. Auth and
 * bad-request errors are not retried; transient/network/timeout/provider errors and
 * reasoning-budget exhaustion are. An error after visible text was already streamed
 * must still be filtered by the caller (see canFallbackAfterStreaming).
 */
export function shouldTryFallback(error: unknown): boolean {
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
 * Extra same-model attempts after a provider rate limit (HTTP 429) before
 * giving up to a fallback model. A provider's free queue often drains within
 * seconds, so retrying the selected model is better than silently switching
 * models on the first 429. Two extra attempts cost at most two subrequests.
 */
export const RATE_LIMIT_RETRY_DELAYS_MS = [5_000, 15_000];
/** Cap for a provider-supplied Retry-After so one reply cannot stall for minutes. */
export const RATE_LIMIT_RETRY_AFTER_CAP_MS = 30_000;

/**
 * Whether this failure is a transient provider rate limit worth retrying on
 * the same model. A daily-quota exhaustion (e.g. Cloudflare Workers AI free
 * allocation) is excluded: waiting seconds cannot refill it.
 */
export function isRateLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/daily free allocation|daily.*quota|quota.*exhausted/i.test(message)) return false;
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

/**
 * Run `attempt`, retrying the same call after a rate-limit failure with
 * backoff (RATE_LIMIT_RETRY_DELAYS_MS) before rethrowing. Non-429 errors and
 * errors after visible output already reached the user (`canRetry` false)
 * are never retried, so a partial streamed answer is never duplicated.
 */
export async function withRateLimitRetries<T>(
  attempt: (attemptIndex: number) => Promise<T>,
  options: {
    canRetry?: () => boolean;
    sleep?: (ms: number) => Promise<void>;
    onRetry?: (info: RateLimitRetryInfo) => void;
  } = {}
): Promise<T> {
  const sleep = options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attemptIndex = 0; ; attemptIndex++) {
    try {
      return await attempt(attemptIndex);
    } catch (error) {
      const retryIndex = attemptIndex;
      if (retryIndex >= RATE_LIMIT_RETRY_DELAYS_MS.length ||
          !isRateLimitError(error) ||
          (options.canRetry && !options.canRetry())) {
        throw error;
      }
      const delayMs = rateLimitRetryDelayMs(error, retryIndex);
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

function getReasoningText(message: Record<string, unknown> | undefined): string {
  if (!message) return "";
  for (const key of ["reasoning_content", "reasoning", "thinking"]) {
    const value = message[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const joined = getText(value);
      if (joined) return joined;
    }
  }
  return "";
}

function getThinkingBlockText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  for (const part of content) {
    const item = getObject(part);
    if (!item) continue;
    if ((item.type === "thinking" || item.type === "reasoning") &&
        typeof item.thinking === "string" && item.thinking.trim()) {
      return item.thinking.trim();
    }
  }
  return "";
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
  // the input format; shouldTryFallback() keeps this error fallback-eligible.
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

function getResponsesReasoning(root: Record<string, unknown>): string {
  const output = Array.isArray(root.output) ? root.output : [];
  for (const item of output) {
    const entry = getObject(item);
    if (!entry || entry.type !== "reasoning") continue;
    const summary = Array.isArray(entry.summary) ? entry.summary : [];
    const text = summary.map((part) => {
      const block = getObject(part);
      return block && typeof block.text === "string" ? block.text : "";
    }).filter(Boolean).join("\n").trim();
    if (text) return text;
  }
  return "";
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
  let reasoning = "";
  if (provider === "anthropic") {
    text = getText(root.content);
    finishReason = getFinishReason(undefined, root);
    reasoning = getThinkingBlockText(root.content);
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
      reasoning = getReasoningText(message);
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
    reasoning = getResponsesReasoning(root);
    text = getResponsesText(root);
  } else {
    const choices = Array.isArray(root.choices) ? root.choices : [];
    const first = getObject(choices[0]);
    const message = getObject(first?.message);
    finishReason = getFinishReason(first, root);
    reasoning = getReasoningText(message);
    text = getText(message?.content);
  }

  if (!text) {
    throwReasoningOrEmpty(finishReason, !!reasoning, getReasoningTokenCount(root));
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
  reasoning: string;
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
      state.reasoning += root.delta;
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
        if (!state.reasoning) state.reasoning = getResponsesReasoning(response);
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
    state.reasoning += reasoning;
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
  const normalized = line.replace(/\r$/, "");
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

async function readSseResponse(
  body: ReadableStream<Uint8Array>,
  state: StreamAccumulator,
  onActivity: () => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let done = false;
  try {
    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) {
        buffer += decoder.decode();
        if (buffer.trim()) processSseLine(buffer, state);
        break;
      }
      onActivity();
      buffer += decoder.decode(chunk.value, { stream: true });
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        if (processSseLine(line, state)) {
          done = true;
          break;
        }
        onActivity();
        newlineIndex = buffer.indexOf("\n");
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream may already be closed or errored.
    }
  }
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
    const wantsJson = !!lastTurn &&
      /(?:\bjson\b|جیسون|خروجی\s+ساختاریافته)/i.test(lastTurn.content);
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
    if (useResponses) {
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
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs ?? CHAT_JSON_TIMEOUT_MS)
      });
    } catch {
      throw new Error("The provider could not be reached. Please try again.");
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new Error("The provider returned an unreadable response.");
    }
    try {
      return parseChatPayload(provider, payload, response.ok, response.status);
    } catch (error) {
      throw error instanceof Error ? withRetryAfter(error, response.headers) : error;
    }
  }

  const idleTimeoutMs = streamOptions?.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  const totalTimeoutMs = streamOptions?.totalTimeoutMs ?? CHAT_TOTAL_TIMEOUT_MS;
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
    reasoning: "",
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
      let payload: unknown;
      try {
        const raw = await response.text();
        try {
          payload = JSON.parse(raw);
        } catch {
          payload = undefined;
        }
      } catch {
        payload = undefined;
      }
      if (payload !== undefined) {
        throw withRetryAfter(new Error(getProviderError(payload, response.status)), response.headers);
      }
      throw withRetryAfter(
        new Error("Provider returned HTTP " + response.status + "."), response.headers
      );
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream") && response.body) {
      await readSseResponse(response.body, state, armIdleTimer);
    } else {
      let raw: string;
      try {
        raw = await response.text();
      } catch {
        throw new Error("The provider returned an unreadable response.");
      }
      armIdleTimer();
      if (looksLikeSseText(raw)) {
        processSseText(raw, state);
      } else {
        let payload: unknown;
        try {
          payload = JSON.parse(raw);
        } catch {
          throw new Error("The provider returned an unreadable response.");
        }
        // The provider ignored stream:true and answered with a plain JSON completion.
        return parseChatPayload(provider, payload, true, response.status);
      }
    }

    const finalText = state.text.trim();
    if (!finalText) {
      throwReasoningOrEmpty(state.finishReason, state.reasoning.length > 0, state.reasoningTokens);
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
  const run = (format: ChatApiFormat) => generateTextReplyOnce(
    provider, baseUrl, apiKey, modelId, history, language, maxOutputTokens,
    timeoutMs, reasoningEffort, probe, supportsImageInput, guardedStreamOptions,
    modelIdentity, format
  );
  try {
    const result = await run(preferred);
    return { ...result, apiFormat: preferred };
  } catch (error) {
    if (preferred === "responses" || visibleStreamed ||
        !RESPONSES_PROVIDERS.includes(provider) ||
        !isResponsesRequiredError(error)) {
      throw error;
    }
    const result = await run("responses");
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
