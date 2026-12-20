import { test } from "node:test";
import assert from "node:assert/strict";
import { inferCapabilities } from "../src/model-capabilities.ts";

test("unknown-family models are chat candidates with inferred text modalities", () => {
  for (const id of [
    "oc/muse-spark-1.2-contributor-free",
    "oc/muse-spark-1.3-contributor-free",
    "oc/union-alpha",
    "some-brand/new-model-v2"
  ]) {
    const caps = inferCapabilities("custom", id, id);
    assert.equal(caps.canChat, true, id);
    assert.deepEqual(caps.inputModalities, ["text"], id);
    assert.deepEqual(caps.outputModalities, ["text"], id);
    assert.ok(caps.categories.includes("chat"), id);
    assert.ok(caps.useCases.includes("chat"), id);
  }
});

test("specialized models stay excluded from chat even with unknown brands", () => {
  for (const id of [
    "acme/text-embedding-3",
    "acme/rerank-v2",
    "acme/flux-pro",
    "acme/whisper-large",
    "acme/tts-1",
    "acme/moderation-1",
    "acme/veo-3",
    "acme/gemini-2.5-flash-image"
  ]) {
    const caps = inferCapabilities("custom", id, id);
    assert.equal(caps.canChat, false, id);
    assert.ok(!caps.categories.includes("chat"), id);
  }
});

test("known chat families unchanged", () => {
  const gpt = inferCapabilities("openai", "gpt-5", "GPT-5");
  assert.equal(gpt.canChat, true);
  assert.equal(gpt.confidence, "inferred");
  const gemini = inferCapabilities("gemini", "gemini-2.5-flash", "Gemini 2.5 Flash");
  assert.equal(gemini.canChat, true);
  assert.deepEqual(gemini.inputModalities, ["text", "image"]);
});
