import test from "node:test";
import assert from "node:assert/strict";
import {
  CHAT_MAX_OUTPUT_TOKENS,
  generateTextReply,
  resolveChatMaxOutputTokens
} from "../src/chat.ts";

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

const EXHAUSTED = /The model ran out of output tokens while reasoning before writing a reply\./;

function chatArgs(maxOutputTokens, probe = false) {
  return [
    "openai",
    "https://api.openai.com/v1",
    "key",
    "gpt-5",
    [{ role: "user", content: "hi" }],
    "en",
    maxOutputTokens,
    5000,
    undefined,
    probe
  ];
}

function stubReply(payload, seen) {
  globalThis.fetch = async (_url, options) => {
    if (seen) seen.body = JSON.parse(options.body);
    return Response.json(payload);
  };
}

test("chat output token cap allows up to 4096 and respects a lower model limit", () => {
  assert.equal(CHAT_MAX_OUTPUT_TOKENS, 4096);
  assert.equal(resolveChatMaxOutputTokens(undefined), 4096);
  assert.equal(resolveChatMaxOutputTokens({}), 4096);
  assert.equal(resolveChatMaxOutputTokens({ maxOutputTokens: 65536 }), 4096);
  assert.equal(resolveChatMaxOutputTokens({ maxOutputTokens: 4096 }), 4096);
  assert.equal(resolveChatMaxOutputTokens({ maxOutputTokens: 1024 }), 1024);
  assert.equal(resolveChatMaxOutputTokens({ maxOutputTokens: 32 }), 64);
});

test("chat request sends the raised output token limit to the provider", async () => {
  const seen = {};
  stubReply({ choices: [{ message: { content: "hello" }, finish_reason: "stop" }] }, seen);
  const maxOutputTokens = resolveChatMaxOutputTokens({ maxOutputTokens: 65536 });
  const reply = await generateTextReply(...chatArgs(maxOutputTokens));
  assert.equal(seen.body.max_completion_tokens, 4096);
  assert.equal(reply.text, "hello");
});

test("lower model output limit still reaches the provider unchanged", async () => {
  const seen = {};
  stubReply({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }, seen);
  const maxOutputTokens = resolveChatMaxOutputTokens({ maxOutputTokens: 1024 });
  await generateTextReply(...chatArgs(maxOutputTokens));
  assert.equal(seen.body.max_completion_tokens, 1024);
});

test("empty content with finish_reason length reports reasoning-token exhaustion", async () => {
  stubReply({
    choices: [{ message: { content: "" }, finish_reason: "length" }],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 1200,
      completion_tokens_details: { reasoning_tokens: 1200 }
    }
  });
  await assert.rejects(generateTextReply(...chatArgs(4096)), (error) => {
    assert.match(error.message, EXHAUSTED);
    assert.doesNotMatch(error.message, /different input format/);
    return true;
  });
});

test("empty content with reasoning_content reports exhaustion even when finish_reason is stop", async () => {
  stubReply({
    choices: [{
      message: { content: "", reasoning_content: "The user is greeting me..." },
      finish_reason: "stop"
    }],
    usage: { prompt_tokens: 10, completion_tokens: 800 }
  });
  await assert.rejects(generateTextReply(...chatArgs(4096)), EXHAUSTED);
});

test("empty content with only reasoning_tokens reports exhaustion", async () => {
  stubReply({
    choices: [{ message: { content: null }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 1200,
      completion_tokens_details: { reasoning_tokens: 1200 }
    }
  });
  await assert.rejects(generateTextReply(...chatArgs(4096)), EXHAUSTED);
});

test("empty content without reasoning or length finish keeps the input-format error", async () => {
  stubReply({
    choices: [{ message: { content: "" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 5, completion_tokens: 0 }
  });
  await assert.rejects(
    generateTextReply(...chatArgs(4096)),
    /The model returned no text\. It may require a different input format\./
  );
});

test("probe stays lightweight with the unchanged prompt and its small token budget", async () => {
  const seen = {};
  stubReply({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }, seen);
  await generateTextReply(...chatArgs(16, true));
  assert.equal(seen.body.messages[0].content, "Reply with exactly: OK");
  assert.equal(seen.body.max_completion_tokens, 16);
});
