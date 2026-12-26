import { validateBaseUrl } from "./security.ts";
import { languageName, type Language } from "./i18n.ts";
export interface ChatAttachment {
  mimeType: string;
  dataBase64: string;
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
  attachments?: ChatAttachment[];
}

export interface ChatCompletionResult {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
}

// Upper bound for a chat reply. Reasoning models can spend most of the budget
// on hidden reasoning before writing visible text, so 1200 was too low.
export const CHAT_MAX_OUTPUT_TOKENS = 4096;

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

export async function generateTextReply(
  provider: string,
  baseUrl: string,
  apiKey: string,
  modelId: string,
  history: ChatTurn[],
  language: Language,
  maxOutputTokens = 1200,
  timeoutMs = 45000,
  reasoningEffort?: "low" | "medium" | "high",
  // Minimal smoke-test probe: tiny system prompt so verifying many models
  // does not burn provider quota on input tokens.
  probe = false,
  // Whether the selected model/connection actually accepts image input.
  // Only vision-enabled calls get the "inspect attached images" instruction;
  // text-only calls are told plainly that they cannot receive images, so a
  // text-only model never claims it can read a photo.
  supportsImageInput?: boolean
): Promise<ChatCompletionResult> {
  const imageInstruction = supportsImageInput === true
    ? "Inspect attached images and answer based on their actual content. Image understanding does not imply image generation or sending capability."
    : supportsImageInput === false
      ? "You do NOT have image input on this model or connection. If asked whether you can view or analyze images, clearly say this model is text-only and cannot receive images."
      : "Never claim you can view or analyze images unless an image is actually attached to the conversation. Image understanding does not imply image generation or sending capability.";
  const systemPrompt = probe ? "Reply with exactly: OK" :
    "You are a helpful and accurate assistant. Always reply in the same language as the user's latest message, regardless of the bot or app interface language. If the latest message contains Persian, reply in Persian; if it contains English, reply in English; otherwise match the language the user is using. If the message is multilingual, prefer the language used for the actual request. Only use " +
    languageName(language) +
    " when the latest user message contains no readable language (for example, an image-only message). " +
    imageInstruction +
    " Never claim unsupported abilities. Explain unsupported inputs briefly and be honest when uncertain.";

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
              ...turn.attachments.map((attachment) => ({
                type: "image",
                source: {
                  type: "base64",
                  media_type: attachment.mimeType,
                  data: attachment.dataBase64
                }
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
    url = provider === "deepseek"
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
              ...turn.attachments.map((attachment) => ({
                type: "image_url",
                image_url: {
                  url: "data:" + attachment.mimeType + ";base64," + attachment.dataBase64
                }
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

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs)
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

  const rootEarly = getObject(payload);
  if (!response.ok || rootEarly?.success === false) {
    throw new Error(getProviderError(payload, response.status));
  }

  const root = getObject(payload);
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
  } else {
    const choices = Array.isArray(root.choices) ? root.choices : [];
    const first = getObject(choices[0]);
    const message = getObject(first?.message);
    finishReason = getFinishReason(first, root);
    reasoning = getReasoningText(message);
    text = getText(message?.content);
  }

  if (!text) {
    // A reasoning model can spend the whole output budget on hidden reasoning
    // and return empty visible content. Say that accurately instead of blaming
    // the input format; shouldTryFallback() keeps this error fallback-eligible.
    if (reasoning || getReasoningTokenCount(root) > 0 ||
        finishReason === "length" || finishReason === "max_tokens") {
      throw new Error("The model ran out of output tokens while reasoning before writing a reply.");
    }
    throw new Error("The model returned no text. It may require a different input format.");
  }
  return { text, ...getUsage(root) };
}
