export interface OptimizableChatTurn {
  role: "user" | "assistant";
  content: string;
  attachments?: readonly unknown[];
}

export interface PromptOptimizationOptions {
  contextWindow?: number;
  maxOutputTokens?: number;
  maxTurns?: number;
}

export interface PromptOptimizationResult<T extends OptimizableChatTurn> {
  history: T[];
  estimatedInputTokens: number;
  originalEstimatedInputTokens: number;
  estimatedTokensSaved: number;
  droppedTurns: number;
  budgetTokens: number;
}

export interface CachedChatReply {
  response_text: string;
  input_tokens: number | null;
  output_tokens: number | null;
}

export interface TokenSavingsInput {
  actualTokensUsed: number;
  cachedTokensSaved: number;
  compactedTokensSaved: number;
  trackedEvents: number;
}

export interface TokenSavingsSummary {
  actualTokensUsed: number;
  cachedTokensSaved: number;
  compactedTokensSaved: number;
  totalTokensSaved: number;
  baselineTokens: number;
  savedPercent: number | null;
  hasTrackingData: boolean;
}

// Token savings only come from metrics that were actually recorded:
// - cached replies: provider-reported input + output tokens of the cached reply
// - history compaction: local estimated tokens trimmed before the provider call
// baseline = actual provider tokens used + saved tokens, so the percentage
// expresses how much of the unoptimized workload was avoided.
export function summarizeTokenSavings(input: TokenSavingsInput): TokenSavingsSummary {
  const toCount = (value: number) => Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  const actualTokensUsed = toCount(input.actualTokensUsed);
  const cachedTokensSaved = toCount(input.cachedTokensSaved);
  const compactedTokensSaved = toCount(input.compactedTokensSaved);
  const trackedEvents = toCount(input.trackedEvents);
  const totalTokensSaved = cachedTokensSaved + compactedTokensSaved;
  const baselineTokens = actualTokensUsed + totalTokensSaved;
  const hasTrackingData = trackedEvents > 0 || totalTokensSaved > 0;
  const savedPercent = hasTrackingData && baselineTokens > 0
    ? Math.min(100, (totalTokensSaved / baselineTokens) * 100)
    : null;
  return {
    actualTokensUsed,
    cachedTokensSaved,
    compactedTokensSaved,
    totalTokensSaved,
    baselineTokens,
    savedPercent,
    hasTrackingData
  };
}

let cacheSchemaReady: Promise<void> | null = null;

function estimateTextTokens(value: string): number {
  let latinLettersAndDigits = 0;
  let persianAndArabic = 0;
  let punctuation = 0;

  // Char-code ranges instead of three regex tests per character: history
  // can hold tens of thousands of characters and this runs every message.
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 32 || (code >= 9 && code <= 13)) continue;
    if ((code >= 0x0600 && code <= 0x06ff) ||
        (code >= 0x0750 && code <= 0x077f) ||
        (code >= 0x08a0 && code <= 0x08ff)) {
      persianAndArabic++;
    } else if ((code >= 48 && code <= 57) ||
               (code >= 65 && code <= 90) ||
               (code >= 97 && code <= 122) ||
               code >= 0x00c0) {
      latinLettersAndDigits++;
    } else {
      punctuation++;
    }
  }

  // This is a conservative estimate, not a provider tokenizer.
  return Math.ceil(latinLettersAndDigits / 3.6 + persianAndArabic / 1.8 + punctuation);
}

function estimateTurnTokens(turn: OptimizableChatTurn): number {
  const textTokens = estimateTextTokens(turn.content);
  const imageTokens = (turn.attachments?.length ?? 0) * 1024;
  return textTokens + imageTokens + 4;
}

function trimToTokenBudget(value: string, tokenBudget: number): string {
  const marker = "[Earlier part omitted.]\n";
  const maxCharacters = Math.max(0, Math.floor(tokenBudget * 1.55));
  if (value.length <= maxCharacters) return value;
  if (maxCharacters <= marker.length) return value.slice(-maxCharacters);
  return marker + value.slice(-(maxCharacters - marker.length));
}

export function compactChatHistory<T extends OptimizableChatTurn>(
  history: T[],
  options: PromptOptimizationOptions = {}
): PromptOptimizationResult<T> {
  if (!history.length) {
    return {
      history: [],
      estimatedInputTokens: 0,
      originalEstimatedInputTokens: 0,
      estimatedTokensSaved: 0,
      droppedTurns: 0,
      budgetTokens: 0
    };
  }

  const contextWindow = Number.isFinite(options.contextWindow) && (options.contextWindow ?? 0) > 0
    ? Math.min(Math.floor(options.contextWindow!), 200000)
    : 8192;
  const requestedOutput = Number.isFinite(options.maxOutputTokens) && (options.maxOutputTokens ?? 0) > 0
    ? Math.floor(options.maxOutputTokens!)
    : 1200;
  const outputReserve = Math.min(requestedOutput, Math.floor(contextWindow * 0.4));
  // Never let the input budget exceed the model's remaining context after output
  // reservation and a safety margin for provider-side message/token overhead.
  const safetyMargin = Math.min(256, Math.max(16, Math.floor(contextWindow * 0.04)));
  const contextBound = contextWindow - outputReserve - safetyMargin;
  const budgetTokens = Math.max(1, Math.min(
    contextBound,
    Math.floor(contextWindow * 0.72) - outputReserve - safetyMargin
  ));
  const maxTurns = Math.max(2, Math.min(20, Math.floor(options.maxTurns ?? 12)));
  const originalEstimatedInputTokens = history.reduce((sum, turn) => sum + estimateTurnTokens(turn), 0);

  const selected: Array<{ index: number; turn: T; tokens: number }> = [];
  let usedTokens = 0;

  for (let index = history.length - 1; index >= 0 && selected.length < maxTurns; index--) {
    const turn = history[index];
    if (!turn) continue;
    let candidate = turn;
    let cost = estimateTurnTokens(candidate);

    if (selected.length === 0 && cost > budgetTokens) {
      const attachmentCost = (candidate.attachments?.length ?? 0) * 1024 + 4;
      const availableForText = Math.max(0, budgetTokens - attachmentCost);
      candidate = {
        ...candidate,
        content: trimToTokenBudget(candidate.content, availableForText)
      } as T;
      cost = estimateTurnTokens(candidate);
    }

    // Keep the newest contiguous context. Once an older turn does not fit,
    // do not skip over it and accidentally produce a misleading conversation.
    if (usedTokens + cost > budgetTokens) {
      // If the newest turn is text-only, retain a strictly bounded tail instead
      // of falling back to an oversized, uncompacted history at the call site.
      if (selected.length === 0 && !(candidate.attachments?.length)) {
        const bounded = {
          ...candidate,
          content: trimToTokenBudget(candidate.content, budgetTokens)
        } as T;
        const boundedCost = estimateTurnTokens(bounded);
        if (boundedCost <= budgetTokens) {
          selected.push({ index, turn: bounded, tokens: boundedCost });
          usedTokens += boundedCost;
        }
      }
      break;
    }
    selected.push({ index, turn: candidate, tokens: cost });
    usedTokens += cost;
  }

  const compacted = selected.reverse().map((entry) => entry.turn);
  return {
    history: compacted,
    estimatedInputTokens: usedTokens,
    originalEstimatedInputTokens,
    estimatedTokensSaved: Math.max(0, originalEstimatedInputTokens - usedTokens),
    droppedTurns: Math.max(0, history.length - compacted.length),
    budgetTokens
  };
}

export async function createChatCacheKey(input: {
  userId: number;
  providerKeyId: string;
  provider: string;
  modelId: string;
  language: string;
  maxOutputTokens: number;
  history: Array<{ role: "user" | "assistant"; content: string }>;
}): Promise<string> {
  const payload = JSON.stringify({
    version: 1,
    userId: input.userId,
    providerKeyId: input.providerKeyId,
    provider: input.provider,
    modelId: input.modelId,
    language: input.language,
    maxOutputTokens: input.maxOutputTokens,
    history: input.history
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function ensureChatCacheSchema(db: D1Database): Promise<void> {
  if (!cacheSchemaReady) {
    cacheSchemaReady = db.prepare(
      "CREATE TABLE IF NOT EXISTS llm_response_cache (" +
      "cache_key TEXT PRIMARY KEY, user_id INTEGER NOT NULL, provider_key_id TEXT NOT NULL, " +
      "response_text TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, expires_at INTEGER NOT NULL, " +
      "created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))"
    ).run().then(() => undefined).catch((error) => {
      cacheSchemaReady = null;
      throw error;
    });
  }
  await cacheSchemaReady;
}

export async function readChatResponseCache(
  db: D1Database,
  cacheKey: string,
  userId: number
): Promise<CachedChatReply | null> {
  try {
    await ensureChatCacheSchema(db);
    const now = Math.floor(Date.now() / 1000);
    const cached = await db.prepare(
      "SELECT response_text, input_tokens, output_tokens FROM llm_response_cache " +
      "WHERE cache_key=? AND user_id=? AND expires_at>? LIMIT 1"
    ).bind(cacheKey, userId, now).first<CachedChatReply>();
    return cached?.response_text ? cached : null;
  } catch (error) {
    console.warn("LLM response cache read skipped:", error instanceof Error ? error.message : "unknown error");
    return null;
  }
}

export async function writeChatResponseCache(
  db: D1Database,
  cacheKey: string,
  userId: number,
  providerKeyId: string,
  reply: { text: string; inputTokens?: number; outputTokens?: number }
): Promise<void> {
  try {
    await ensureChatCacheSchema(db);
    const now = Math.floor(Date.now() / 1000);
    await db.prepare("DELETE FROM llm_response_cache WHERE expires_at<=?").bind(now).run();
    await db.prepare(
      "INSERT INTO llm_response_cache " +
      "(cache_key, user_id, provider_key_id, response_text, input_tokens, output_tokens, expires_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(cache_key) DO UPDATE SET response_text=excluded.response_text, " +
      "input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens, expires_at=excluded.expires_at"
    ).bind(
      cacheKey,
      userId,
      providerKeyId,
      reply.text.slice(0, 100000),
      reply.inputTokens ?? null,
      reply.outputTokens ?? null,
      now + 600
    ).run();
  } catch (error) {
    console.warn("LLM response cache write skipped:", error instanceof Error ? error.message : "unknown error");
  }
}
