import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const indexSource = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

test("chat path never switches to a fallback model", () => {
  assert.doesNotMatch(indexSource, /Chat fallback triggered/);
  assert.doesNotMatch(indexSource, /Replied using a fallback model/);
  assert.doesNotMatch(indexSource, /پاسخ از مدل جایگزین دریافت شد/);
  assert.doesNotMatch(indexSource, /orderReadyFallbacks/);
  assert.doesNotMatch(indexSource, /usedFallback/);
  // The clear final error names the unavailable primary model instead.
  assert.match(indexSource, /مدل اصلی در دسترس نیست/);
  assert.match(indexSource, /no fallback model was used/);
});
