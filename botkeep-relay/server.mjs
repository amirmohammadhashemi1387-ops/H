import http from "node:http";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

/** Minimum delay between two live edits of the same Telegram message. */
export const STREAM_EDIT_INTERVAL_MS = 1200;
/** Telegram message text stays safely below the 4096-character hard limit. */
export const STREAM_DISPLAY_LIMIT = 3800;
/** Default stream inactivity timeout (reset on every received chunk). */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;
/** Default hard cap for one model attempt (7 minutes). */
export const DEFAULT_TOTAL_TIMEOUT_MS = 420_000;
/** Safety cap for in-flight jobs in one container. */
export const MAX_CONCURRENT_JOBS = 10;
/** Request body limit for POST /jobs. */
export const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_TELEGRAM_TIMEOUT_MS = 15_000;
const DEFAULT_CALLBACK_TIMEOUT_MS = 5_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 8_000;
const FALLBACK_HEADER = "✅ Replied using a fallback model.";
const TELEGRAM_TOKEN_RE = /^\d+:[A-Za-z0-9_-]+$/;

function defaultSleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

class HttpError extends Error {
  constructor(statusCode, message, headers = undefined) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.headers = headers;
  }
}

function getObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : undefined;
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function reasoningStatusText(language) {
  return language === "fa" ? "⏳ در حال فکر کردن..." : "⏳ Thinking...";
}

/**
 * Truncates streamed text for an intermediate Telegram edit without splitting a
 * UTF-16 surrogate pair (emoji or other supplementary-plane characters).
 */
export function truncateForStreamingDisplay(value, limit = STREAM_DISPLAY_LIMIT) {
  if (value.length <= limit) return value;
  let cut = value.slice(0, Math.max(0, limit - 1));
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  return cut + "…";
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Splits final text into Telegram-sized chunks (<= limit) without breaking a
 * surrogate pair. Prefers newline / whitespace boundaries when one is nearby.
 */
export function splitTextForTelegram(text, limit = STREAM_DISPLAY_LIMIT) {
  if (typeof text !== "string") text = String(text ?? "");
  if (!Number.isInteger(limit) || limit < 2) throw new Error("limit must be an integer >= 2");
  if (text.length <= limit) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = limit;
    if (isHighSurrogate(remaining.charCodeAt(cut - 1))) cut -= 1;
    const searchFloor = Math.max(1, Math.floor(limit * 0.6));
    let preferred = -1;
    for (let index = cut - 1; index >= searchFloor; index -= 1) {
      if (remaining[index] === "\n") {
        preferred = index + 1;
        break;
      }
    }
    if (preferred === -1) {
      for (let index = cut - 1; index >= searchFloor; index -= 1) {
        if (remaining[index] === " " || remaining[index] === "\t") {
          preferred = index + 1;
          break;
        }
      }
    }
    if (preferred > 0 && preferred <= limit) cut = preferred;
    if (isHighSurrogate(remaining.charCodeAt(cut - 1))) cut -= 1;
    if (cut < 1) cut = 1;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

function sanitizeErrorMessage(error, secrets = []) {
  let message = error instanceof Error ? error.message : String(error ?? "Unknown error");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      message = message.split(secret).join("[redacted]");
    }
  }
  message = message
    .replace(/bot\d+:[A-Za-z0-9_-]+/gi, "bot[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  return message.trim().slice(0, 500) || "Unknown error";
}

function userFacingError(error, secrets = []) {
  const clean = sanitizeErrorMessage(error, secrets).slice(0, 200);
  return new Error(clean);
}

export function buildStreamInterruptedText(partialText, error, language) {
  const detail = sanitizeErrorMessage(error).slice(0, 200) ||
    (language === "fa" ? "خطای ناشناخته" : "Unknown error");
  const notice = language === "fa"
    ? "⚠️ پاسخ کامل نشد: " + detail
    : "⚠️ The reply was interrupted: " + detail;
  const partial = String(partialText ?? "").trim();
  return partial ? partial + "\n\n" + notice : notice;
}

function timingSafeSecretMatches(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || !expected) return false;
  // Hashing first gives timingSafeEqual two buffers of identical length.
  const providedDigest = crypto.createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function parseBearerSecret(header) {
  if (typeof header !== "string") return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const value = match[1].trim();
  return value.length > 0 ? value : null;
}

function normalizeEndpoint(raw, { allowHttpEndpoints = false, fieldName = "endpoint" } = {}) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new HttpError(400, fieldName + " must be a valid URL.");
  }
  if (url.username || url.password) {
    throw new HttpError(400, fieldName + " must not contain credentials.");
  }
  if (url.protocol !== "https:" && !(allowHttpEndpoints && url.protocol === "http:")) {
    throw new HttpError(400, fieldName + " must use https.");
  }
  const trimmedPath = url.pathname.replace(/\/+$/, "");
  if (!trimmedPath.endsWith("/chat/completions")) {
    url.pathname = trimmedPath + "/chat/completions";
  } else {
    url.pathname = trimmedPath;
  }
  return url.toString();
}

function normalizeCallbackUrl(raw, { allowHttpEndpoints = false } = {}) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new HttpError(400, "callbackUrl must be a valid URL.");
  }
  if (url.username || url.password) {
    throw new HttpError(400, "callbackUrl must not contain credentials.");
  }
  if (url.protocol !== "https:" && !(allowHttpEndpoints && url.protocol === "http:")) {
    throw new HttpError(400, "callbackUrl must use https.");
  }
  return url.toString();
}

function requireString(value, fieldName, { maxLength = 100_000, pattern = null } = {}) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HttpError(400, fieldName + " is required and must be a non-empty string.");
  }
  if (value.length > maxLength) {
    throw new HttpError(400, fieldName + " is too long.");
  }
  if (/[\r\n]/.test(value)) {
    throw new HttpError(400, fieldName + " must not contain control characters.");
  }
  if (pattern && !pattern.test(value)) {
    throw new HttpError(400, fieldName + " has an invalid format.");
  }
  return value;
}

function optionalPositiveInt(value, fieldName, fallback, { min = 1, max = 3_600_000 } = {}) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, fieldName + " must be an integer between " + min + " and " + max + ".");
  }
  return value;
}

function validateMessages(rawMessages) {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new HttpError(400, "messages must be a non-empty array.");
  }
  return rawMessages.map((message, index) => {
    if (!isPlainObject(message)) {
      throw new HttpError(400, "messages[" + index + "] must be an object.");
    }
    if (typeof message.role !== "string" || message.role.trim().length === 0) {
      throw new HttpError(400, "messages[" + index + "].role must be a non-empty string.");
    }
    if (!Object.prototype.hasOwnProperty.call(message, "content")) {
      throw new HttpError(400, "messages[" + index + "].content is required.");
    }
    const content = message.content;
    const validContent = typeof content === "string" ||
      (Array.isArray(content) && content.every((part) => isPlainObject(part)));
    if (!validContent) {
      throw new HttpError(400, "messages[" + index + "].content must be a string or an array of content parts.");
    }
    return { ...message };
  });
}

function validateFallbackModels(rawFallbacks, options) {
  if (rawFallbacks === undefined || rawFallbacks === null) return [];
  if (!Array.isArray(rawFallbacks)) {
    throw new HttpError(400, "fallbackModels must be an array.");
  }
  if (rawFallbacks.length > 10) {
    throw new HttpError(400, "fallbackModels supports at most 10 entries.");
  }
  return rawFallbacks.map((entry, index) => {
    if (typeof entry === "string") {
      return { model: requireString(entry, "fallbackModels[" + index + "]", { maxLength: 300 }) };
    }
    if (!isPlainObject(entry)) {
      throw new HttpError(400, "fallbackModels[" + index + "] must be a model string or object.");
    }
    const modelValue = entry.model ?? entry.id;
    const model = requireString(modelValue, "fallbackModels[" + index + "].model", { maxLength: 300 });
    const result = { model };
    if (entry.endpoint !== undefined) {
      result.endpoint = normalizeEndpoint(entry.endpoint, { ...options, fieldName: "fallbackModels[" + index + "].endpoint" });
    }
    if (entry.apiKey !== undefined) {
      result.apiKey = requireString(entry.apiKey, "fallbackModels[" + index + "].apiKey", { maxLength: 4096 });
    }
    return result;
  });
}

function validateJobPayload(raw, options) {
  if (!isPlainObject(raw)) throw new HttpError(400, "Request body must be a JSON object.");

  const telegramBotToken = requireString(raw.telegramBotToken, "telegramBotToken", {
    maxLength: 512,
    pattern: TELEGRAM_TOKEN_RE
  });
  let chatId;
  if (typeof raw.chatId === "number") {
    if (!Number.isFinite(raw.chatId)) throw new HttpError(400, "chatId must be a valid number or string.");
    chatId = raw.chatId;
  } else if (typeof raw.chatId === "string" && raw.chatId.trim()) {
    chatId = raw.chatId.trim();
  } else {
    throw new HttpError(400, "chatId is required.");
  }
  const messageId = optionalPositiveInt(raw.messageId, "messageId", undefined, { min: 1, max: 2_147_483_647 });
  if (messageId === undefined) throw new HttpError(400, "messageId is required.");
  if (raw.placeholderText !== undefined && typeof raw.placeholderText !== "string") {
    throw new HttpError(400, "placeholderText must be a string.");
  }
  const placeholderText = typeof raw.placeholderText === "string" ? raw.placeholderText : "";
  const endpoint = normalizeEndpoint(raw.endpoint, { ...options, fieldName: "endpoint" });
  const apiKey = requireString(raw.apiKey, "apiKey", { maxLength: 4096 });
  const model = requireString(raw.model, "model", { maxLength: 300 });
  const messages = validateMessages(raw.messages);
  const maxTokens = optionalPositiveInt(raw.maxTokens, "maxTokens", 4096, { min: 1, max: 1_000_000 });

  let reasoningEffort;
  if (raw.reasoningEffort !== undefined && raw.reasoningEffort !== null && raw.reasoningEffort !== "") {
    if (typeof raw.reasoningEffort !== "string") {
      throw new HttpError(400, "reasoningEffort must be low, medium, or high.");
    }
    const normalized = raw.reasoningEffort.toLowerCase();
    if (!["low", "medium", "high"].includes(normalized)) {
      throw new HttpError(400, "reasoningEffort must be low, medium, or high.");
    }
    reasoningEffort = normalized;
  }

  const fallbackModels = validateFallbackModels(raw.fallbackModels, options);
  const language = raw.language === "fa" ? "fa" : "en";
  const streamIdleTimeoutMs = optionalPositiveInt(
    raw.streamIdleTimeoutMs,
    "streamIdleTimeoutMs",
    DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    { min: 10, max: 3_600_000 }
  );
  const totalTimeoutMs = optionalPositiveInt(
    raw.totalTimeoutMs,
    "totalTimeoutMs",
    DEFAULT_TOTAL_TIMEOUT_MS,
    { min: 50, max: 3_600_000 }
  );
  const callbackUrl = normalizeCallbackUrl(raw.callbackUrl, options);

  return {
    telegramBotToken,
    chatId,
    messageId,
    placeholderText,
    endpoint,
    apiKey,
    model,
    messages,
    maxTokens,
    reasoningEffort,
    fallbackModels,
    language,
    streamIdleTimeoutMs,
    totalTimeoutMs,
    callbackUrl
  };
}

// ---------------------------------------------------------------------------
// Provider request / SSE parsing
// ---------------------------------------------------------------------------

function getUsage(payload) {
  const root = getObject(payload);
  if (!root) return {};
  const result = getObject(root.result);
  const usage = getObject(root.usage) ?? getObject(result?.usage) ?? getObject(root.usageMetadata);
  if (!usage) return {};
  const input = [
    usage.prompt_tokens,
    usage.input_tokens,
    usage.promptTokenCount,
    usage.inputTokenCount
  ].find((value) => typeof value === "number" && Number.isFinite(value));
  const output = [
    usage.completion_tokens,
    usage.output_tokens,
    usage.candidatesTokenCount,
    usage.outputTokenCount
  ].find((value) => typeof value === "number" && Number.isFinite(value));
  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {})
  };
}

function getReasoningTokenCount(root) {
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

function getFinishReason(choice, root) {
  const value = [choice?.finish_reason, root?.finish_reason, root?.stop_reason]
    .find((item) => typeof item === "string" && item.length > 0);
  return value ?? "";
}

function extractTextContent(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((part) => {
    if (typeof part === "string") return part;
    const item = getObject(part);
    if (!item) return "";
    if (typeof item.text === "string") return item.text;
    if (typeof item.content === "string") return item.content;
    if (typeof item.thinking === "string") return item.thinking;
    return "";
  }).join("");
}

function getReasoningText(source) {
  if (!source) return "";
  for (const key of ["reasoning_content", "reasoning", "thinking"]) {
    const text = extractTextContent(source[key]);
    if (text) return text;
  }
  return "";
}

function getProviderError(payload, status, rawText = "") {
  const root = getObject(payload);
  const error = getObject(root?.error);
  const cfErrors = Array.isArray(root?.errors) ? root.errors : [];
  const cfFirst = getObject(cfErrors[0]);
  const cfMessage = typeof cfFirst?.message === "string"
    ? (typeof cfFirst.code === "number" ? "[" + cfFirst.code + "] " : "") + cfFirst.message
    : "";
  const errorMessage = typeof root?.error === "string" ? root.error : error?.message;
  const message = typeof errorMessage === "string"
    ? errorMessage
    : cfMessage || (typeof root?.message === "string" ? root.message : "");
  if (message) return "HTTP " + status + ": " + message.slice(0, 330);
  const trimmedRaw = typeof rawText === "string" ? rawText.trim() : "";
  if (trimmedRaw && !trimmedRaw.startsWith("<")) {
    return "HTTP " + status + ": " + trimmedRaw.slice(0, 200);
  }
  return "Provider returned HTTP " + status + ".";
}

function throwReasoningOrEmpty(finishReason, hasReasoning, reasoningTokens) {
  if (hasReasoning || reasoningTokens > 0 ||
      finishReason === "length" || finishReason === "max_tokens") {
    throw new Error("The model ran out of output tokens while reasoning before writing a reply.");
  }
  throw new Error("The model returned no text. It may require a different input format.");
}

class SseParser {
  constructor(onPayload) {
    this.onPayload = onPayload;
    this.buffer = "";
    this.pendingData = [];
    this.done = false;
    this.sawData = false;
  }

  push(text) {
    if (this.done) return;
    this.buffer += text;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (this.handleLine(line)) {
        this.done = true;
        return;
      }
      newlineIndex = this.buffer.indexOf("\n");
    }
  }

  end() {
    if (this.done) return;
    if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = "";
      if (this.handleLine(line)) {
        this.done = true;
        return;
      }
    }
    if (this.pendingData.length > 0) {
      const data = this.pendingData.join("\n");
      this.pendingData = [];
      this.dispatch(data);
    }
  }

  handleLine(rawLine) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      if (this.pendingData.length > 0) {
        const data = this.pendingData.join("\n");
        this.pendingData = [];
        this.dispatch(data);
      }
      return this.done;
    }
    if (line.startsWith(":")) return false;
    if (!line.startsWith("data:")) return false;
    let data = line.slice(5);
    if (data.startsWith(" ")) data = data.slice(1);
    const trimmed = data.trim();
    if (!trimmed) return false;
    this.sawData = true;
    if (trimmed === "[DONE]" && this.pendingData.length === 0) {
      this.done = true;
      return true;
    }
    if (this.pendingData.length === 0) {
      // Most OpenAI-compatible servers send one self-contained JSON data line
      // per event. Dispatch it immediately; only buffer a multi-line event if
      // the first line is not complete JSON yet.
      try {
        const payload = JSON.parse(data);
        this.onPayload(payload);
        return this.done;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        this.pendingData.push(data);
        return false;
      }
    }
    this.pendingData.push(data);
    return false;
  }

  dispatch(data) {
    if (data.trim() === "[DONE]") {
      this.done = true;
      return;
    }
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      throw new Error("The provider returned an unreadable response.");
    }
    this.onPayload(payload);
  }
}

function looksLikeSseText(text) {
  return /(?:^|\n)\s*data:/.test(text.slice(0, 4096));
}

function applyStreamChunk(payload, state, callbacks) {
  const root = getObject(payload);
  if (!root) return;
  if (root.error || root.success === false) {
    throw new Error(getProviderError(root, 502));
  }
  const usage = getUsage(root);
  if (usage.inputTokens !== undefined) state.inputTokens = usage.inputTokens;
  if (usage.outputTokens !== undefined) state.outputTokens = usage.outputTokens;
  const reasoningTokens = getReasoningTokenCount(root);
  if (reasoningTokens > 0) state.reasoningTokens = reasoningTokens;

  const choices = Array.isArray(root.choices) ? root.choices : [];
  const first = getObject(choices[0]);
  if (!first) return;
  const finishReason = getFinishReason(first, root);
  if (finishReason) state.finishReason = finishReason;
  const source = getObject(first.delta) ?? getObject(first.message);
  if (!source) return;

  const reasoning = getReasoningText(source);
  if (reasoning) {
    state.reasoning += reasoning;
    try {
      callbacks.onReasoning?.(reasoning);
    } catch {
      // UI callbacks must never break parsing.
    }
  }
  const content = extractTextContent(source.content);
  if (content) {
    state.text += content;
    try {
      callbacks.onDelta?.(content);
    } catch {
      // UI callbacks must never break parsing.
    }
  }
}

function abortMessageFor(reason) {
  if (reason === "idle") {
    return new Error("The provider timed out because the stream stopped sending data.");
  }
  if (reason === "total") {
    return new Error("The provider request timed out before the reply was complete.");
  }
  if (reason === "shutdown") return new Error("The relay is shutting down.");
  return new Error("The provider request was aborted.");
}

function buildProviderRequestBody(job, attempt) {
  const maxTokens = attempt.maxTokens ?? job.maxTokens;
  const reasoningEffort = attempt.reasoningEffort ?? job.reasoningEffort;
  const usesCompletionTokens = /^(gpt-5|gpt-6|o1|o3|o4)/i.test(attempt.model);
  const body = {
    model: attempt.model,
    messages: job.messages,
    stream: true,
    stream_options: { include_usage: true }
  };
  body[usesCompletionTokens ? "max_completion_tokens" : "max_tokens"] = maxTokens;
  if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  return body;
}

async function readSseBody(body, state, callbacks, onActivity, raceWithAbort) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parser = new SseParser((payload) => applyStreamChunk(payload, state, callbacks));
  try {
    while (!parser.done) {
      const chunk = await raceWithAbort(reader.read());
      onActivity();
      if (chunk.done) {
        const tail = decoder.decode();
        if (tail) parser.push(tail);
        parser.end();
        break;
      }
      if (chunk.value) parser.push(decoder.decode(chunk.value, { stream: true }));
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream may already be closed or errored.
    }
  }
}

async function streamChatAttempt(attempt, job, callbacks, ctx) {
  const body = buildProviderRequestBody(job, attempt);
  const controller = new AbortController();
  let abortReason = null;
  const abort = (reason) => {
    if (abortReason) return;
    abortReason = reason;
    controller.abort();
  };
  const onExternalAbort = () => abort("shutdown");
  if (job.signal) {
    if (job.signal.aborted) abort("shutdown");
    else job.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  let idleTimer;
  const resetIdle = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => abort("idle"), job.streamIdleTimeoutMs);
  };
  const totalTimer = setTimeout(() => abort("total"), job.totalTimeoutMs);
  resetIdle();

  const raceWithAbort = (promise) => new Promise((resolve, reject) => {
    if (controller.signal.aborted) {
      Promise.resolve(promise).catch(() => {});
      reject(abortMessageFor(abortReason));
      return;
    }
    const onAbort = () => reject(abortMessageFor(abortReason));
    controller.signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        controller.signal.removeEventListener("abort", onAbort);
        if (controller.signal.aborted) reject(abortMessageFor(abortReason));
        else resolve(value);
      },
      (error) => {
        controller.signal.removeEventListener("abort", onAbort);
        if (controller.signal.aborted) reject(abortMessageFor(abortReason));
        else reject(error);
      }
    );
  });

  try {
    let response;
    try {
      response = await raceWithAbort(ctx.fetchImpl(attempt.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream, application/json",
          authorization: "Bearer " + attempt.apiKey
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: controller.signal
      }));
    } catch (error) {
      if (abortReason) throw abortMessageFor(abortReason);
      throw new Error("The provider could not be reached. Please try again.");
    }
    if (!response || typeof response !== "object") {
      throw new Error("The provider could not be reached. Please try again.");
    }
    resetIdle();

    if (!response.ok) {
      let rawText = "";
      try {
        rawText = await raceWithAbort(response.text());
      } catch (error) {
        if (abortReason) throw abortMessageFor(abortReason);
      }
      let payload;
      try {
        payload = JSON.parse(rawText);
      } catch {
        payload = undefined;
      }
      throw new Error(getProviderError(payload, response.status, rawText));
    }

    const state = {
      text: "",
      reasoning: "",
      finishReason: "",
      reasoningTokens: 0,
      inputTokens: undefined,
      outputTokens: undefined
    };
    const contentType = (response.headers?.get?.("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream") && response.body) {
      await readSseBody(response.body, state, callbacks, resetIdle, raceWithAbort);
    } else {
      let rawText;
      try {
        rawText = await raceWithAbort(response.text());
      } catch (error) {
        if (abortReason) throw abortMessageFor(abortReason);
        throw new Error("The provider returned an unreadable response.");
      }
      resetIdle();
      if (looksLikeSseText(rawText)) {
        const parser = new SseParser((payload) => applyStreamChunk(payload, state, callbacks));
        parser.push(rawText);
        parser.end();
      } else {
        let payload;
        try {
          payload = JSON.parse(rawText);
        } catch {
          throw new Error("The provider returned an unreadable response.");
        }
        applyStreamChunk(payload, state, callbacks);
      }
    }

    const finalText = state.text.trim();
    if (!finalText) {
      throwReasoningOrEmpty(state.finishReason, state.reasoning.length > 0, state.reasoningTokens);
    }
    const usage = {
      inputTokens: state.inputTokens ?? null,
      outputTokens: state.outputTokens ?? null,
      reasoningTokens: state.reasoningTokens || null
    };
    return { text: finalText, usage };
  } catch (error) {
    if (abortReason) throw abortMessageFor(abortReason);
    throw error;
  } finally {
    clearTimeout(totalTimer);
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (job.signal) job.signal.removeEventListener("abort", onExternalAbort);
  }
}

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

export class TelegramApiError extends Error {
  constructor(method, description, statusCode = 0, retryAfter = undefined) {
    super("Telegram API error (" + method + "): " + description);
    this.name = "TelegramApiError";
    this.method = method;
    this.description = description;
    this.statusCode = statusCode;
    this.retryAfter = retryAfter;
  }
}

function tokenCooldownKey(token, chatId) {
  const digest = crypto.createHash("sha256").update(token, "utf8").digest("hex").slice(0, 12);
  return digest + ":" + String(chatId ?? "");
}

export class TelegramClient {
  constructor({
    fetchImpl = globalThis.fetch,
    baseUrl = "https://api.telegram.org",
    timeoutMs = DEFAULT_TELEGRAM_TIMEOUT_MS,
    sleep = defaultSleep
  } = {}) {
    if (typeof fetchImpl !== "function") throw new Error("fetchImpl must be a function");
    this.fetchImpl = fetchImpl;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
    this.sleep = sleep;
    this.cooldowns = new Map();
  }

  async call(token, method, body, { maxRateLimitRetries = 2 } = {}) {
    const url = this.baseUrl + "/bot" + token + "/" + method;
    const cooldownKey = tokenCooldownKey(token, body?.chat_id);
    let rateLimitRetries = 0;

    for (;;) {
      const cooldownUntil = this.cooldowns.get(cooldownKey) ?? 0;
      const cooldownWait = cooldownUntil - Date.now();
      if (cooldownWait > 0) await this.sleep(cooldownWait);

      let response;
      try {
        response = await this.fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          redirect: "manual",
          signal: AbortSignal.timeout(this.timeoutMs)
        });
      } catch (error) {
        if (error?.name === "TimeoutError" || error?.name === "AbortError") {
          throw new TelegramApiError(method, "Telegram request timed out", 0);
        }
        throw new TelegramApiError(method, "Telegram could not be reached", 0);
      }

      let rawText = "";
      try {
        rawText = await response.text();
      } catch {
        rawText = "";
      }
      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        data = undefined;
      }
      const description = String(
        data?.description ?? response.statusText ?? "Telegram request failed"
      ).trim();
      const errorCode = typeof data?.error_code === "number" ? data.error_code : response.status;
      const lowerDescription = description.toLowerCase();

      if (lowerDescription.includes("message is not modified")) {
        // The message already contains exactly what we tried to write.
        return undefined;
      }

      const retryMatch = description.match(/retry after\s+([0-9]+(?:\.[0-9]+)?)/i);
      if (errorCode === 429 || lowerDescription.includes("too many requests")) {
        const rawRetryAfter = data?.parameters?.retry_after ?? retryMatch?.[1] ?? 1;
        const retryAfter = Number(rawRetryAfter);
        const retryAfterSeconds = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : 1;
        const waitMs = Math.max(0, retryAfterSeconds * 1000);
        this.cooldowns.set(cooldownKey, Date.now() + waitMs);
        if (rateLimitRetries < maxRateLimitRetries) {
          rateLimitRetries += 1;
          await this.sleep(waitMs);
          this.cooldowns.delete(cooldownKey);
          continue;
        }
        throw new TelegramApiError(method, description, errorCode, retryAfterSeconds);
      }

      if (!response.ok || data?.ok === false) {
        throw new TelegramApiError(method, description, errorCode);
      }
      if (!data || data.ok !== true) {
        throw new TelegramApiError(method, "Telegram returned an unreadable response", response.status);
      }
      this.cooldowns.delete(cooldownKey);
      return data.result;
    }
  }
}

export class ThrottledMessageEditor {
  constructor({
    telegram,
    token,
    chatId,
    messageId,
    intervalMs = STREAM_EDIT_INTERVAL_MS,
    displayLimit = STREAM_DISPLAY_LIMIT,
    now = Date.now,
    sleep = defaultSleep,
    initialText = null,
    onLiveError = undefined
  }) {
    this.telegram = telegram;
    this.token = token;
    this.chatId = chatId;
    this.messageId = messageId;
    this.intervalMs = intervalMs;
    this.displayLimit = displayLimit;
    this.now = now;
    this.sleep = sleep;
    this.onLiveError = onLiveError;
    this.latestText = null;
    // The Worker already placed placeholderText in the Telegram message; using
    // it as the initial sent state avoids a redundant identical edit.
    this.lastSentText = typeof initialText === "string" && initialText.length > 0
      ? initialText
      : null;
    this.lastSentAt = 0;
    this.timer = undefined;
    this.sending = false;
    this.currentSend = null;
    this.closed = false;
  }

  update(text) {
    if (this.closed) return;
    const display = truncateForStreamingDisplay(String(text ?? ""), this.displayLimit);
    if (display === this.latestText) return;
    this.latestText = display;
    this.schedule();
  }

  schedule() {
    if (this.closed || this.sending || this.timer !== undefined || this.latestText === null) return;
    if (this.latestText === this.lastSentText) {
      this.latestText = null;
      return;
    }
    const wait = Math.max(0, this.intervalMs - (this.now() - this.lastSentAt));
    if (wait === 0) {
      void this.drain();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, wait);
  }

  async drain() {
    if (this.closed || this.sending || this.latestText === null) return;
    const text = this.latestText;
    this.latestText = null;
    this.sending = true;
    const sendPromise = (async () => {
      let called = false;
      try {
        const wait = Math.max(0, this.intervalMs - (this.now() - this.lastSentAt));
        if (wait > 0) await this.sleep(wait);
        if (this.closed) return;
        called = true;
        await this.telegram.call(this.token, "editMessageText", {
          chat_id: this.chatId,
          message_id: this.messageId,
          text
        });
        this.lastSentText = text;
      } catch (error) {
        try {
          this.onLiveError?.(error);
        } catch {
          // Live-edit failures must not break the job.
        }
      } finally {
        if (called) this.lastSentAt = this.now();
        this.sending = false;
        this.currentSend = null;
        if (!this.closed) this.schedule();
      }
    })();
    this.currentSend = sendPromise;
    await sendPromise;
  }

  discardPending() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.latestText = null;
  }

  async flush(finalText) {
    this.closed = true;
    this.discardPending();
    if (this.currentSend) await this.currentSend;

    const chunks = splitTextForTelegram(String(finalText ?? ""), this.displayLimit);
    const first = chunks[0] ?? "";
    const alreadyShown = chunks.length === 1 && this.lastSentText === first;
    if (!alreadyShown) {
      const wait = Math.max(0, this.intervalMs - (this.now() - this.lastSentAt));
      if (wait > 0) await this.sleep(wait);
      await this.telegram.call(this.token, "editMessageText", {
        chat_id: this.chatId,
        message_id: this.messageId,
        text: first
      });
      this.lastSentText = first;
      this.lastSentAt = this.now();
    }
    for (let index = 1; index < chunks.length; index += 1) {
      await this.telegram.call(this.token, "sendMessage", {
        chat_id: this.chatId,
        text: chunks[index]
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Completion callback
// ---------------------------------------------------------------------------

async function sendCompletionCallback(job, outcome, ctx) {
  if (!job.callbackUrl) return;
  const payload = {
    jobId: job.jobId,
    chatId: job.chatId,
    messageId: job.messageId,
    ok: outcome.ok,
    model: outcome.model,
    requestedModel: job.model,
    fallbackUsed: outcome.fallbackUsed === true,
    attemptCount: outcome.attemptCount,
    usage: outcome.usage ?? { inputTokens: null, outputTokens: null, reasoningTokens: null },
    durationMs: outcome.durationMs,
    partial: outcome.partial === true,
    error: outcome.error ?? null,
    finishedAt: new Date().toISOString()
  };
  const rawBody = JSON.stringify(payload);
  const signature = "sha256=" + crypto
    .createHmac("sha256", ctx.relaySecret)
    .update(rawBody, "utf8")
    .digest("hex");

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await ctx.fetchImpl(job.callbackUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-relay-signature": signature,
          "user-agent": "botkeep-relay/1.0"
        },
        body: rawBody,
        redirect: "manual",
        signal: AbortSignal.timeout(ctx.callbackTimeoutMs)
      });
      try {
        await response.text();
      } catch {
        // Ignore unreadable callback responses.
      }
      if (response.ok) return;
    } catch {
      // Retry once below.
    }
    if (attempt === 0) {
      try {
        await ctx.sleep(250);
      } catch {
        // Ignore sleep failure and try again.
      }
    }
  }
  ctx.log("callback_failed", { jobId: job.jobId });
}

// ---------------------------------------------------------------------------
// Job runner
// ---------------------------------------------------------------------------

function buildAttempts(job) {
  return [
    { model: job.model, endpoint: job.endpoint, apiKey: job.apiKey },
    ...job.fallbackModels.map((fallback) => ({
      model: fallback.model,
      endpoint: fallback.endpoint ?? job.endpoint,
      apiKey: fallback.apiKey ?? job.apiKey
    }))
  ];
}

function allSecretsFor(job) {
  return [
    job.apiKey,
    job.telegramBotToken,
    ...job.fallbackModels.map((entry) => entry.apiKey).filter(Boolean)
  ];
}

function outcomeFrom({
  job,
  startedAt,
  ok,
  model,
  attemptCount,
  usage,
  partial = false,
  error = null,
  fallbackUsed = false
}) {
  return {
    ok,
    model: model ?? null,
    requestedModel: job.model,
    fallbackUsed,
    attemptCount,
    usage: usage ?? { inputTokens: null, outputTokens: null, reasoningTokens: null },
    durationMs: Date.now() - startedAt,
    partial,
    error: error ? userFacingError(error, allSecretsFor(job)).message : null
  };
}

async function executeJob(job, ctx) {
  const startedAt = Date.now();
  const secrets = allSecretsFor(job);
  const editor = new ThrottledMessageEditor({
    telegram: ctx.telegram,
    token: job.telegramBotToken,
    chatId: job.chatId,
    messageId: job.messageId,
    intervalMs: ctx.editIntervalMs,
    now: ctx.now,
    sleep: ctx.sleep,
    initialText: job.placeholderText
  });
  const attempts = buildAttempts(job);
  let lastError = null;
  let lastAttemptedModel = null;
  let attemptsMade = 0;

  ctx.log("job_started", { jobId: job.jobId, model: job.model, attempts: attempts.length });

  const finish = async (outcome) => {
    ctx.log("job_finished", {
      jobId: job.jobId,
      ok: outcome.ok,
      model: outcome.model,
      fallbackUsed: outcome.fallbackUsed,
      attemptCount: outcome.attemptCount,
      partial: outcome.partial,
      durationMs: outcome.durationMs,
      ...(outcome.error ? { error: outcome.error.slice(0, 200) } : {})
    });
    await sendCompletionCallback(job, outcome, ctx);
  };

  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index];
    lastAttemptedModel = attempt.model;
    attemptsMade = index + 1;
    if (job.signal?.aborted) {
      lastError = new Error("The relay is shutting down.");
      break;
    }
    editor.discardPending();
    let attemptText = "";
    const callbacks = {
      onReasoning: () => {
        editor.update(reasoningStatusText(job.language));
      },
      onDelta: (delta) => {
        attemptText += delta;
        editor.update(attemptText);
      }
    };

    let result;
    try {
      result = await streamChatAttempt(attempt, job, callbacks, ctx);
    } catch (error) {
      lastError = error;
      if (attemptText.trim().length > 0) {
        // Visible answer text already reached the stream: never overwrite it
        // with another model. Keep the partial answer plus a concise note.
        const partialText = buildStreamInterruptedText(
          attemptText,
          userFacingError(error, secrets),
          job.language
        );
        let deliveryError = null;
        try {
          await editor.flush(partialText);
        } catch (flushError) {
          deliveryError = flushError;
        }
        const outcome = outcomeFrom({
          job,
          startedAt,
          ok: false,
          model: attempt.model,
          attemptCount: attemptsMade,
          partial: true,
          fallbackUsed: index > 0,
          error: deliveryError
            ? new Error("Telegram delivery failed: " + sanitizeErrorMessage(deliveryError, secrets))
            : error
        });
        await finish(outcome);
        return;
      }
      // Nothing visible was shown for this attempt; cancel any pending
      // "thinking" edit and try the next model.
      editor.discardPending();
      continue;
    }

    const fallbackUsed = index > 0;
    const finalText = (fallbackUsed ? FALLBACK_HEADER + "\n\n" : "") + result.text;
    let deliveryError = null;
    try {
      await editor.flush(finalText);
    } catch (flushError) {
      deliveryError = flushError;
    }
    const outcome = outcomeFrom({
      job,
      startedAt,
      ok: deliveryError === null,
      model: attempt.model,
      attemptCount: attemptsMade,
      usage: result.usage,
      fallbackUsed,
      error: deliveryError
        ? new Error("Telegram delivery failed: " + sanitizeErrorMessage(deliveryError, secrets))
        : null
    });
    await finish(outcome);
    return;
  }

  const failureText = buildStreamInterruptedText(
    "",
    userFacingError(lastError ?? new Error("All models failed."), secrets),
    job.language
  );
  let deliveryError = null;
  try {
    await editor.flush(failureText);
  } catch (flushError) {
    deliveryError = flushError;
  }
  const outcome = outcomeFrom({
    job,
    startedAt,
    ok: false,
    model: lastAttemptedModel,
    attemptCount: attemptsMade,
    fallbackUsed: false,
    error: deliveryError
      ? new Error("Telegram delivery failed: " + sanitizeErrorMessage(deliveryError, secrets))
      : (lastError ?? new Error("All models failed."))
  });
  await finish(outcome);
}

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > limitBytes) {
      req.resume();
      reject(new HttpError(413, "Request body is too large.", { Connection: "close" }));
      return;
    }
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limitBytes) {
        settled = true;
        req.resume();
        reject(new HttpError(413, "Request body is too large.", { Connection: "close" }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        reject(new HttpError(400, "Request body must be valid JSON."));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, "Request body must be valid JSON."));
      }
    });
    req.on("error", () => {
      if (settled) return;
      settled = true;
      reject(new HttpError(400, "Could not read request body."));
    });
  });
}

export function createRelayServer(options = {}) {
  const relaySecret = options.relaySecret ?? process.env.RELAY_SECRET;
  if (typeof relaySecret !== "string" || relaySecret.length === 0) {
    throw new Error("RELAY_SECRET is required.");
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("fetchImpl must be a function");

  const logger = options.logger === undefined ? console : options.logger;
  const log = typeof options.log === "function"
    ? options.log
    : (event, fields = {}) => {
        if (options.logger === false || !logger) return;
        const line = "[botkeep-relay] " + new Date().toISOString() + " " + event +
          (Object.keys(fields).length > 0 ? " " + JSON.stringify(fields) : "");
        if (typeof logger.info === "function") logger.info(line);
        else if (typeof logger.log === "function") logger.log(line);
      };

  const ctx = {
    relaySecret,
    fetchImpl,
    allowHttpEndpoints: options.allowHttpEndpoints === true,
    editIntervalMs: options.editIntervalMs ?? STREAM_EDIT_INTERVAL_MS,
    maxConcurrentJobs: options.maxConcurrentJobs ?? MAX_CONCURRENT_JOBS,
    maxBodyBytes: options.maxBodyBytes ?? MAX_REQUEST_BODY_BYTES,
    telegramTimeoutMs: options.telegramTimeoutMs ?? DEFAULT_TELEGRAM_TIMEOUT_MS,
    callbackTimeoutMs: options.callbackTimeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS,
    shutdownGraceMs: options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
    sleep: options.sleep ?? defaultSleep,
    now: options.now ?? Date.now,
    log
  };
  ctx.telegram = new TelegramClient({
    fetchImpl,
    baseUrl: options.telegramBaseUrl ?? "https://api.telegram.org",
    timeoutMs: ctx.telegramTimeoutMs,
    sleep: ctx.sleep
  });

  const startedAt = ctx.now();
  const jobs = new Map();
  let activeJobs = 0;
  let shuttingDown = false;
  let shutdownPromise = null;

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      const safe = sanitizeErrorMessage(error);
      log("request_error", { error: safe });
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: "Internal server error" });
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // Ignore response cleanup failures.
        }
      }
    });
  });

  async function handleRequest(req, res) {
    const url = new URL(req.url ?? "/", "http://relay.local");
    if (url.pathname === "/health") {
      if (req.method !== "GET") {
        sendJson(res, 405, { ok: false, error: "Method not allowed" }, { Allow: "GET" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        activeJobs,
        uptimeSec: Math.max(0, Math.floor((ctx.now() - startedAt) / 1000))
      });
      return;
    }

    if (url.pathname !== "/jobs") {
      sendJson(res, 404, { ok: false, error: "Not found" });
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" }, { Allow: "POST" });
      return;
    }
    if (shuttingDown) {
      sendJson(res, 503, { ok: false, error: "Relay is shutting down" }, { "Retry-After": "5" });
      return;
    }
    const providedSecret = parseBearerSecret(req.headers.authorization);
    if (!timingSafeSecretMatches(providedSecret, relaySecret)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" }, { "WWW-Authenticate": "Bearer" });
      return;
    }
    if (activeJobs >= ctx.maxConcurrentJobs) {
      req.resume();
      sendJson(res, 429, { ok: false, error: "Too many active jobs" }, { "Retry-After": "5" });
      return;
    }

    let rawBody;
    try {
      rawBody = await readJsonBody(req, ctx.maxBodyBytes);
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.statusCode, { ok: false, error: error.message }, error.headers);
        return;
      }
      throw error;
    }

    let payload;
    try {
      payload = validateJobPayload(rawBody, { allowHttpEndpoints: ctx.allowHttpEndpoints });
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.statusCode, { ok: false, error: error.message });
        return;
      }
      throw error;
    }

    const jobId = crypto.randomUUID();
    const controller = new AbortController();
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const job = {
      jobId,
      ...payload,
      signal: controller.signal,
      done
    };
    jobs.set(jobId, { job, controller });
    activeJobs += 1;

    sendJson(res, 202, { ok: true, jobId });
    setImmediate(() => {
      void executeJob(job, ctx)
        .catch((error) => {
          log("job_unhandled_error", {
            jobId,
            error: sanitizeErrorMessage(error, allSecretsFor(job)).slice(0, 200)
          });
        })
        .finally(() => {
          jobs.delete(jobId);
          activeJobs -= 1;
          resolveDone();
        });
    });
  }

  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = new Promise((resolve) => {
      const runningJobs = [...jobs.values()];
      for (const entry of runningJobs) entry.controller.abort();
      server.closeIdleConnections?.();

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        server.closeAllConnections?.();
        resolve();
      };
      const graceTimer = setTimeout(finish, ctx.shutdownGraceMs);
      Promise.allSettled(runningJobs.map((entry) => entry.job.done)).then(finish);
      server.close(() => {
        if (runningJobs.length === 0) finish();
      });
      if (runningJobs.length === 0) {
        server.closeAllConnections?.();
        finish();
      }
    });
    return shutdownPromise;
  }

  return {
    server,
    shutdown,
    get activeJobs() { return activeJobs; },
    get shuttingDown() { return shuttingDown; }
  };
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

export async function startFromEnv(env = process.env) {
  const relaySecret = env.RELAY_SECRET;
  if (typeof relaySecret !== "string" || relaySecret.length === 0) {
    throw new Error("RELAY_SECRET environment variable is required.");
  }
  const port = env.PORT === undefined || env.PORT === "" ? 3000 : Number(env.PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("PORT must be an integer between 0 and 65535.");
  }
  const relay = createRelayServer({ relaySecret });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      relay.server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      relay.server.off("error", onError);
      resolve();
    };
    relay.server.once("error", onError);
    relay.server.once("listening", onListening);
    relay.server.listen(port, "0.0.0.0");
  });
  const address = relay.server.address();
  const actualPort = address && typeof address === "object" ? address.port : port;
  console.info("[botkeep-relay] listening on 0.0.0.0:" + actualPort);

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.info("[botkeep-relay] received " + signal + ", shutting down");
    await relay.shutdown();
    process.exit(0);
  };
  process.once("SIGTERM", () => { void stop("SIGTERM"); });
  process.once("SIGINT", () => { void stop("SIGINT"); });
  return { ...relay, port: actualPort };
}

const launchedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (launchedDirectly) {
  startFromEnv().catch((error) => {
    console.error("[botkeep-relay] failed to start: " + sanitizeErrorMessage(error));
    process.exit(1);
  });
}

// Exported for focused unit tests.
export { validateJobPayload, SseParser };
