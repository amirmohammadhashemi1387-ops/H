import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sanitizeErrorDetail } from "../src/image-verification.ts";

test("HTTP 500 failure keeps a readable reason for the catalog", () => {
  const detail = sanitizeErrorDetail(new Error("HTTP 500: Internal Server Error (upstream worker exception)"));
  assert.match(detail, /HTTP 500/);
  assert.match(detail, /Internal Server Error/);
});

test("probe timeout and empty response get their own readable reasons", () => {
  assert.equal(
    sanitizeErrorDetail(new Error("model_test_timeout")),
    "Timeout: the model did not reply in time"
  );
  assert.equal(
    sanitizeErrorDetail(new Error("image_probe_timeout")),
    "Timeout: the model did not reply in time"
  );
  assert.equal(
    sanitizeErrorDetail(new Error("empty_response")),
    "Empty response from provider"
  );
});

test("key-like text in a provider error is redacted", () => {
  const detail = sanitizeErrorDetail(new Error(
    "HTTP 401: invalid api key sk-1234567890abcdefXYZ for Bearer abcdef1234567890tokenvalue"
  ));
  assert.doesNotMatch(detail, /sk-1234567890abcdefXYZ/);
  assert.doesNotMatch(detail, /abcdef1234567890tokenvalue/);
  assert.match(detail, /\[redacted\]/);
  assert.match(detail, /HTTP 401/);
});

test("final catalog query loads the last test error so the reason is shown", () => {
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const finalize = source.slice(source.indexOf("async function finalizeModelCatalog"));
  assert.match(finalize.slice(0, 1200), /LAST_ERROR_SQL/);
  assert.match(source, /console\.error\("Model test failed:"/);
});
