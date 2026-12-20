import { test } from "node:test";
import assert from "node:assert/strict";
import { splitTelegramText, safeEqual } from "../src/text-utils.ts";
import { readCapabilities, joinLabels } from "../src/model-labels.ts";
import { buildLiveReport } from "../src/live-report.ts";
import { detectLanguage } from "../src/i18n.ts";

test("splitTelegramText chunks long text within the limit", () => {
  const chunks = splitTelegramText("line\n".repeat(2000), 3800);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 3800);
});

test("splitTelegramText never returns an empty array", () => {
  assert.deepEqual(splitTelegramText("   "), [" "]);
  assert.deepEqual(splitTelegramText("hello"), ["hello"]);
});

test("safeEqual compares strings", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
});

test("readCapabilities parses stored JSON and falls back safely", () => {
  const caps = readCapabilities(JSON.stringify({ inputModalities: ["text"], outputModalities: ["text"], canChat: true }));
  assert.equal(caps.canChat, true);
  assert.deepEqual(caps.inputModalities, ["text"]);
  const fallback = readCapabilities("not json");
  assert.equal(typeof fallback.canChat, "boolean");
  assert.ok(Array.isArray(fallback.categories));
});

test("joinLabels localizes the separator", () => {
  assert.equal(joinLabels(["a", "b"], false), "a\u060c b");
  assert.ok(joinLabels(["a", "b"], true).includes("a"));
});

test("buildLiveReport marks RTL for Persian only", () => {
  assert.equal(buildLiveReport("fa", "done", "running", "waiting", "x").is_rtl, true);
  assert.equal(buildLiveReport("en", "done", "running", "waiting", "x", 5).is_rtl, false);
});

test("detectLanguage falls back to Persian for unknown codes", () => {
  assert.equal(detectLanguage("en-US"), "en");
  assert.equal(detectLanguage("xx"), "fa");
  assert.equal(detectLanguage(undefined), "fa");
});
