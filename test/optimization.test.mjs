import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeTokenSavings, compactChatHistory, createChatCacheKey } from "../src/optimization.ts";

test("summarizeTokenSavings computes baseline and percent", () => {
  const s = summarizeTokenSavings({ actualTokensUsed: 800, cachedTokensSaved: 150, compactedTokensSaved: 50, trackedEvents: 3 });
  assert.equal(s.totalTokensSaved, 200);
  assert.equal(s.baselineTokens, 1000);
  assert.equal(s.savedPercent, 20);
  assert.equal(s.hasTrackingData, true);
});

test("summarizeTokenSavings sanitizes bad input", () => {
  const s = summarizeTokenSavings({ actualTokensUsed: -5, cachedTokensSaved: NaN, compactedTokensSaved: 10.9, trackedEvents: 0 });
  assert.equal(s.actualTokensUsed, 0);
  assert.equal(s.cachedTokensSaved, 0);
  assert.equal(s.compactedTokensSaved, 10);
});

test("compactChatHistory keeps short history intact", () => {
  const history = [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }];
  const r = compactChatHistory(history, { contextWindow: 8192 });
  assert.equal(r.history.length, 2);
  assert.equal(r.droppedTurns, 0);
});

test("compactChatHistory drops oldest turns over budget, keeps newest", () => {
  const history = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "word ".repeat(200) + i }));
  const r = compactChatHistory(history, { contextWindow: 4096, maxTurns: 20 });
  assert.ok(r.droppedTurns > 0);
  assert.ok(r.estimatedInputTokens <= r.budgetTokens);
  assert.ok(r.history.at(-1).content.endsWith("29"));
});

test("compactChatHistory handles empty history", () => {
  assert.deepEqual(compactChatHistory([]).history, []);
});

test("createChatCacheKey is deterministic and input-sensitive", async () => {
  const base = { userId: 1, providerKeyId: "k", provider: "openai", modelId: "m", language: "fa", maxOutputTokens: 100, history: [{ role: "user", content: "hi" }] };
  const a = await createChatCacheKey(base);
  assert.equal(a, await createChatCacheKey(base));
  assert.notEqual(a, await createChatCacheKey({ ...base, history: [{ role: "user", content: "bye" }] }));
  assert.notEqual(a, await createChatCacheKey({ ...base, userId: 2 }));
});
