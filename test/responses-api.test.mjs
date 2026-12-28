import test from "node:test";
import assert from "node:assert/strict";
import { generateTextReply, isResponsesRequiredError } from "../src/chat.ts";

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

const CHINESE_400 =
  "本站已停用 /v1/chat/completions 接口，请改用 /v1/responses（Responses API），例如 Codex CLI 或在客户端里把接口类型选为 Responses。";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function sseResponse(events) {
  const text = events.map((event) =>
    "event: " + event.type + "\n" + "data: " + JSON.stringify(event) + "\n\n"
  ).join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

test("the observed Chinese 400 is recognised as Responses-required", () => {
  assert.equal(isResponsesRequiredError(new Error("HTTP 400: " + CHINESE_400)), true);
  assert.equal(isResponsesRequiredError(new Error("HTTP 400: bad request")), false);
  assert.equal(isResponsesRequiredError(new Error("HTTP 500: use /v1/responses")), false);
});

test("400 pointing at Responses retries once on /responses and reports the preference", async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    if (calls.length === 1) {
      return jsonResponse({ error: { message: CHINESE_400 } }, 400);
    }
    return jsonResponse({
      id: "resp_1",
      status: "completed",
      output: [{
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "OK" }]
      }],
      usage: { input_tokens: 9, output_tokens: 1 }
    });
  };

  const detected = [];
  const reply = await generateTextReply(
    "custom", "https://provider.example.com/v1", "key", "gpt-6.3-astra",
    [{ role: "user", content: "Reply with exactly: OK" }],
    "en", 16, 5000, undefined, true, false, undefined, undefined,
    { onApiFormatDetected: async (format) => detected.push(format) }
  );

  assert.equal(reply.text, "OK");
  assert.equal(reply.apiFormat, "responses");
  assert.equal(reply.inputTokens, 9);
  assert.equal(reply.outputTokens, 1);
  assert.deepEqual(detected, ["responses"]);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.endsWith("/chat/completions"));
  assert.ok(calls[1].url.endsWith("/responses"));
  assert.equal(calls[1].body.model, "gpt-6.3-astra");
  assert.equal(calls[1].body.max_output_tokens, 16);
  assert.equal(calls[1].body.input[0].role, "system");
  assert.equal(calls[1].body.input[1].content[0].type, "input_text");
});

test("a stored Responses preference goes straight to /responses with reasoning effort", async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    return jsonResponse({ status: "completed", output_text: "سلام", usage: { input_tokens: 3, output_tokens: 2 } });
  };

  const reply = await generateTextReply(
    "custom", "https://provider.example.com/v1", "key", "gpt-6.3-astra",
    [
      { role: "user", content: "سلام" },
      { role: "assistant", content: "سلام! چطوری؟" },
      { role: "user", content: "خوبم" }
    ],
    "fa", 4096, undefined, "high", false, false, undefined, undefined,
    { apiFormat: "responses" }
  );

  assert.equal(reply.text, "سلام");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith("/responses"));
  assert.deepEqual(calls[0].body.reasoning, { effort: "high" });
  assert.equal(calls[0].body.input[2].content[0].type, "output_text");
});

test("Responses streaming deltas, reasoning and completion usage are parsed", async () => {
  globalThis.fetch = async (url, options) => {
    assert.ok(String(url).endsWith("/responses"));
    assert.equal(JSON.parse(options.body).stream, true);
    return sseResponse([
      { type: "response.created", response: { id: "resp_2", status: "in_progress" } },
      { type: "response.reasoning_summary_text.delta", delta: "فکر پنهان" },
      { type: "response.output_text.delta", delta: "سلام " },
      { type: "response.output_text.delta", delta: "دنیا" },
      {
        type: "response.completed",
        response: {
          id: "resp_2",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "سلام دنیا" }] }],
          usage: { input_tokens: 11, output_tokens: 7 }
        }
      }
    ]);
  };

  const deltas = [];
  const reasoning = [];
  const reply = await generateTextReply(
    "custom", "https://provider.example.com/v1", "key", "gpt-6.3-astra",
    [{ role: "user", content: "سلام" }],
    "fa", 4096, undefined, "low", false, false,
    { stream: true, onDelta: (d) => deltas.push(d), onReasoning: (d) => reasoning.push(d) },
    undefined,
    { apiFormat: "responses" }
  );

  assert.equal(reply.text, "سلام دنیا");
  assert.equal(deltas.join(""), "سلام دنیا");
  assert.equal(reasoning.join(""), "فکر پنهان");
  assert.equal(reply.inputTokens, 11);
  assert.equal(reply.outputTokens, 7);
});

test("image and file attachments use Responses input_image/input_file parts", async () => {
  let seenBody;
  globalThis.fetch = async (_url, options) => {
    seenBody = JSON.parse(options.body);
    return jsonResponse({ status: "completed", output_text: "دیدمش" });
  };

  const reply = await generateTextReply(
    "custom", "https://provider.example.com/v1", "key", "gpt-6.3-astra",
    [{
      role: "user",
      content: "این چیه؟",
      attachments: [
        { kind: "image", mimeType: "image/png", dataBase64: "aGVsbG8=" },
        { kind: "file", mimeType: "application/pdf", dataBase64: "cGRm", fileName: "a.pdf" }
      ]
    }],
    "fa", 4096, undefined, undefined, false, true, undefined, undefined,
    { apiFormat: "responses" }
  );

  assert.equal(reply.text, "دیدمش");
  const parts = seenBody.input[1].content;
  assert.equal(parts[0].type, "input_text");
  assert.equal(parts[1].type, "input_image");
  assert.ok(parts[1].image_url.startsWith("data:image/png;base64,"));
  assert.equal(parts[2].type, "input_file");
  assert.equal(parts[2].filename, "a.pdf");
  assert.ok(parts[2].file_data.startsWith("data:application/pdf;base64,"));
});

test("a normal chat/completions provider is unchanged and never retried", async () => {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    return jsonResponse({
      choices: [{ message: { content: "پاسخ معمولی" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 4 }
    });
  };

  const reply = await generateTextReply(
    "custom", "https://provider.example.com/v1", "key", "some-model",
    [{ role: "user", content: "سلام" }],
    "fa", 4096
  );

  assert.equal(reply.text, "پاسخ معمولی");
  assert.equal(reply.apiFormat, "chat_completions");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith("/chat/completions"));
  assert.ok(Array.isArray(calls[0].body.messages));
  assert.equal(calls[0].body.input, undefined);
});

test("Responses failure and incomplete reasoning surface as errors", async () => {
  globalThis.fetch = async () => jsonResponse({
    status: "failed",
    error: { message: "upstream exploded" },
    output: []
  });
  await assert.rejects(
    generateTextReply(
      "custom", "https://provider.example.com/v1", "key", "gpt-6.3-astra",
      [{ role: "user", content: "سلام" }],
      "fa", 4096, undefined, undefined, false, false, undefined, undefined,
      { apiFormat: "responses" }
    ),
    /upstream exploded/
  );

  globalThis.fetch = async () => jsonResponse({
    status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" },
    output: [{ type: "reasoning", summary: [{ type: "summary_text", text: "…" }] }],
    usage: { input_tokens: 5, output_tokens: 4096, output_tokens_details: { reasoning_tokens: 4096 } }
  });
  await assert.rejects(
    generateTextReply(
      "custom", "https://provider.example.com/v1", "key", "gpt-6.3-astra",
      [{ role: "user", content: "سلام" }],
      "fa", 4096, undefined, undefined, false, false, undefined, undefined,
      { apiFormat: "responses" }
    ),
    /ran out of output tokens/
  );
});
