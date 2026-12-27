import test from "node:test";
import assert from "node:assert/strict";
import {
  buildChatSystemPrompt,
  formatModelIdentityInstruction,
  generateTextReply
} from "../src/chat.ts";

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

function chatArgs(modelIdentity, streamOptions = undefined) {
  return [
    "litellm",
    "https://proxy.example.com/v1",
    "key",
    "some-litellm-alias",
    [{ role: "user", content: "مدلت چیه؟" }],
    "fa",
    256,
    5000,
    undefined,
    false,
    false,
    streamOptions,
    modelIdentity
  ];
}

async function captureRequestBody(modelIdentity, streamOptions = undefined) {
  let seenBody;
  globalThis.fetch = async (_url, options) => {
    seenBody = JSON.parse(options.body);
    return Response.json({
      choices: [{ message: { content: "پاسخ" }, finish_reason: "stop" }]
    });
  };
  const reply = await generateTextReply(...chatArgs(modelIdentity, streamOptions));
  assert.equal(reply.text, "پاسخ");
  return seenBody;
}

test("formatModelIdentityInstruction includes the configured display name and model ID", () => {
  const instruction = formatModelIdentityInstruction({
    displayName: "DeepSeek V4.1 Flash 1214",
    modelId: "deepseek/deepseek-v4.1-flash-1214"
  });
  assert.match(instruction, /DeepSeek V4\.1 Flash 1214/);
  assert.match(instruction, /deepseek\/deepseek-v4\.1-flash-1214/);
  assert.match(instruction, /configured model name and ID/);
  assert.match(instruction, /do not claim to be a different model or provider/);
});

test("formatModelIdentityInstruction sanitizes quotes/newlines and falls back to the model ID", () => {
  const instruction = formatModelIdentityInstruction({
    displayName: "  Model \"X\"\nnext line  ",
    modelId: "vendor/model\nid"
  });
  assert.equal(instruction.includes("\n"), false);
  assert.match(instruction, /Model 'X' next line/);
  assert.match(instruction, /vendor\/model id/);

  const onlyId = formatModelIdentityInstruction({ modelId: "acme/only-id" });
  assert.match(onlyId, /"acme\/only-id" \(model ID: acme\/only-id\)/);
  assert.equal(formatModelIdentityInstruction(undefined), "");
  assert.equal(formatModelIdentityInstruction({ modelId: "   " }), "");
});

test("buildChatSystemPrompt puts the model identity in the prompt and keeps probes tiny", () => {
  const prompt = buildChatSystemPrompt({
    language: "fa",
    imageInstruction: "Image instruction.",
    modelIdentity: { displayName: "DeepSeek V4.1 Flash 1214", modelId: "deepseek/deepseek-v4.1-flash-1214" }
  });
  assert.match(prompt, /You are currently answering through the model "DeepSeek V4\.1 Flash 1214"/);
  assert.match(prompt, /model ID: deepseek\/deepseek-v4\.1-flash-1214/);
  assert.match(prompt, /Always reply in the same language/);
  assert.match(prompt, /Image instruction\./);

  assert.equal(buildChatSystemPrompt({
    language: "fa",
    imageInstruction: "Image instruction.",
    modelIdentity: { displayName: "DeepSeek", modelId: "deepseek" },
    probe: true
  }), "Reply with exactly: OK");

  const withoutIdentity = buildChatSystemPrompt({ language: "en", imageInstruction: "Image instruction." });
  assert.doesNotMatch(withoutIdentity, /currently answering through the model/);
});

test("non-streaming chat requests include the selected model identity in the system prompt", async () => {
  const body = await captureRequestBody({
    displayName: "DeepSeek V4.1 Flash 1214",
    modelId: "deepseek/deepseek-v4.1-flash-1214"
  });
  const systemPrompt = body.messages[0].content;
  assert.equal(body.messages[0].role, "system");
  assert.match(systemPrompt, /"DeepSeek V4\.1 Flash 1214"/);
  assert.match(systemPrompt, /deepseek\/deepseek-v4\.1-flash-1214/);
  assert.doesNotMatch(systemPrompt, /Claude|Anthropic/);
});

test("streaming chat requests include the model identity and fallback switches update it", async () => {
  const primary = await captureRequestBody(
    { displayName: "DeepSeek V4.1 Flash 1214", modelId: "deepseek/deepseek-v4.1-flash-1214" },
    { stream: true }
  );
  assert.equal(primary.stream, true);
  assert.match(primary.messages[0].content, /"DeepSeek V4\.1 Flash 1214"/);
  assert.match(primary.messages[0].content, /deepseek\/deepseek-v4\.1-flash-1214/);

  const fallback = await captureRequestBody(
    { displayName: "Qwen 3.8 27B", modelId: "qwen/qwen3.8-27b" },
    { stream: true }
  );
  const fallbackPrompt = fallback.messages[0].content;
  assert.match(fallbackPrompt, /"Qwen 3\.8 27B"/);
  assert.match(fallbackPrompt, /qwen\/qwen3\.8-27b/);
  assert.doesNotMatch(fallbackPrompt, /DeepSeek V4\.1 Flash 1214/);
  assert.doesNotMatch(fallbackPrompt, /deepseek\/deepseek-v4\.1-flash-1214/);
});
