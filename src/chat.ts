import { validateBaseUrl } from "./security";
import { languageName, type Language } from "./i18n";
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
  const usage = getObject(payload.usage);
  if (!usage) return {};
  const input = typeof usage.prompt_tokens === "number"
    ? usage.prompt_tokens
    : typeof usage.input_tokens === "number" ? usage.input_tokens : undefined;
  const output = typeof usage.completion_tokens === "number"
    ? usage.completion_tokens
    : typeof usage.output_tokens === "number" ? usage.output_tokens : undefined;
  return {
    inputTokens: input,
    outputTokens: output
  };
}

function getProviderError(payload: unknown, status: number): string {
  const root = getObject(payload);
  const error = getObject(root?.error);
  const message = typeof error?.message === "string"
    ? error.message
    : typeof root?.message === "string" ? root.message : "";
  return message ? message.slice(0, 350) : "Provider returned HTTP " + status + ".";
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
  reasoningEffort?: "low"
): Promise<ChatCompletionResult> {
  const systemPrompt = language === "fa"
    ? "دستیار مفید و دقیق باش و فقط به زبان فارسی پاسخ بده. اگر تصویر به پیام ضمیمه شده، آن را بررسی کن و بر اساس محتوای واقعی تصویر پاسخ بده. قابلیت دیدن تصویر به معنی توانایی ساخت یا ارسال تصویر نیست؛ درباره توانایی‌های خود ادعای نادرست نکن. اگر ورودی یا کاری توسط مدل پشتیبانی نمی‌شود، محدودیت را کوتاه و روشن توضیح بده. اگر چیزی را نمی‌دانی، صادقانه بگو."
    : "You are a helpful and accurate assistant. Reply exclusively in " + languageName(language) + " unless the user explicitly requests another language. Inspect attached images and answer based on their actual content. Image understanding does not imply image generation or sending capability. Never claim unsupported abilities. Explain unsupported inputs briefly and be honest when uncertain.";

  let url: string;
  let headers: Record<string, string>;
  let body: Record<string, unknown>;

  if (provider === "anthropic") {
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
    if (!["openai", "gemini", "deepseek", "openrouter", "groq", "custom"].includes(provider)) {
      throw new Error("Chat is not enabled for this provider.");
    }
    const normalizedBase = provider === "custom"
      ? validateBaseUrl(baseUrl)
      : baseUrl.replace(/\\/+$/, "");
    const allowedBases: Record<string, string[]> = {
      openai: ["https://api.openai.com/v1"],
      gemini: ["https://generativelanguage.googleapis.com/v1beta/openai"],
      deepseek: ["https://api.deepseek.com", "https://api.deepseek.com/v1"],
      openrouter: ["https://openrouter.ai/api/v1"],
      groq: ["https://api.groq.com/openai/v1"]
    };
    if (provider !== "custom" && !allowedBases[provider]?.includes(normalizedBase)) {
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
      ...(reasoningEffort === "low" && usesNewTokenLimit ? { reasoning_effort: "low" } : {}),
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

  if (!response.ok) throw new Error(getProviderError(payload, response.status));

  const root = getObject(payload);
  if (!root) throw new Error("The provider returned an invalid response.");

  let text = "";
  if (provider === "anthropic") {
    text = getText(root.content);
  } else {
    const choices = Array.isArray(root.choices) ? root.choices : [];
    const first = getObject(choices[0]);
    const message = getObject(first?.message);
    text = getText(message?.content);
  }

  if (!text) throw new Error("The model returned no text. It may require a different input format.");
  return { text, ...getUsage(root) };
}
