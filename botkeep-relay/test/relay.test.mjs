import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  createRelayServer,
  TelegramClient,
  splitTextForTelegram,
  reasoningStatusText,
  STREAM_EDIT_INTERVAL_MS,
  MAX_CONCURRENT_JOBS
} from "../server.mjs";

const SECRET = "test-relay-secret-0123456789abcdef";
const BOT_TOKEN = "123456789:ABCDEF_test-token_xyz";
const AI_URL = "https://provider.example/v1/chat/completions";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function sseChunks(events, { done = true } = {}) {
  const text = events
    .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
    .join("") + (done ? "data: [DONE]\n\n" : "");
  return new Response(text, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" }
  });
}

function makeFetchMock(handlers = {}) {
  const calls = { ai: [], telegram: [], callback: [] };

  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    const headers = init.headers ?? {};
    const at = Date.now();

    if (target.startsWith("https://api.telegram.org/")) {
      const method = target.split("/").pop();
      const body = init.body ? JSON.parse(init.body) : undefined;
      const record = { url: target, method, body, headers, at };
      calls.telegram.push(record);
      if (handlers.telegram) return handlers.telegram(record, calls);
      return jsonResponse({ ok: true, result: { message_id: 42 } });
    }

    if (target.startsWith("https://worker.example/")) {
      const record = {
        url: target,
        rawBody: typeof init.body === "string" ? init.body : "",
        headers,
        at
      };
      calls.callback.push(record);
      if (handlers.callback) return handlers.callback(record, calls);
      return jsonResponse({ ok: true });
    }

    const body = init.body ? JSON.parse(init.body) : undefined;
    const record = { url: target, body, headers, at };
    calls.ai.push(record);
    if (!handlers.ai) throw new Error("Unexpected AI fetch in test: " + target);
    return handlers.ai(record, calls, init);
  };

  return { fetchImpl, calls };
}

async function startRelay(t, options = {}) {
  const relay = createRelayServer({
    relaySecret: SECRET,
    allowHttpEndpoints: true,
    editIntervalMs: options.editIntervalMs ?? 10,
    telegramTimeoutMs: 2000,
    callbackTimeoutMs: 1000,
    shutdownGraceMs: 1000,
    logger: false,
    ...options
  });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      relay.server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      relay.server.off("error", onError);
      resolve();
    };
    relay.server.once("error", onError);
    relay.server.once("listening", onListening);
    relay.server.listen(0, "127.0.0.1");
  });
  t.after(async () => {
    await relay.shutdown();
  });
  const base = `http://127.0.0.1:${relay.server.address().port}`;
  return { relay, base };
}

function basePayload(overrides = {}) {
  return {
    telegramBotToken: BOT_TOKEN,
    chatId: 777,
    messageId: 42,
    placeholderText: "⏳",
    endpoint: AI_URL,
    apiKey: "sk-test-secret-key",
    model: "primary-model",
    messages: [{ role: "user", content: "سلام" }],
    maxTokens: 2048,
    reasoningEffort: "high",
    fallbackModels: [],
    language: "fa",
    streamIdleTimeoutMs: 1000,
    totalTimeoutMs: 3000,
    ...overrides
  };
}

async function postJob(base, payload, { token = SECRET } = {}) {
  const headers = { "content-type": "application/json" };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return fetch(`${base}/jobs`, {
    method: "POST",
    headers,
    body: typeof payload === "string" ? payload : JSON.stringify(payload)
  });
}

async function waitFor(predicate, { timeoutMs = 4000, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForIdle(base) {
  await waitFor(async () => {
    const response = await fetch(`${base}/health`);
    const health = await response.json();
    return health.activeJobs === 0;
  }, { label: "activeJobs to reach 0" });
}

function editTexts(calls) {
  return calls.telegram
    .filter((call) => call.method === "editMessageText")
    .map((call) => call.body.text);
}

test("GET /health and Bearer authentication rejection", async (t) => {
  const mock = makeFetchMock();
  const { base } = await startRelay(t, { fetchImpl: mock.fetchImpl });

  const healthResponse = await fetch(`${base}/health`);
  assert.equal(healthResponse.status, 200);
  const health = await healthResponse.json();
  assert.equal(health.ok, true);
  assert.equal(health.activeJobs, 0);
  assert.equal(typeof health.uptimeSec, "number");
  assert.ok(health.uptimeSec >= 0);

  const missing = await postJob(base, basePayload(), { token: null });
  assert.equal(missing.status, 401);
  assert.equal((await missing.json()).ok, false);

  const wrong = await postJob(base, basePayload(), { token: "not-the-secret" });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).ok, false);

  // Valid auth but invalid payload must be rejected before any provider call.
  const invalid = await postJob(base, {}, { token: SECRET });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).ok, false);

  const malformed = await postJob(base, "{not-json", { token: SECRET });
  assert.equal(malformed.status, 400);

  const wrongMethod = await fetch(`${base}/health`, { method: "POST" });
  assert.equal(wrongMethod.status, 405);

  const notFound = await fetch(`${base}/unknown`);
  assert.equal(notFound.status, 404);

  assert.equal(mock.calls.ai.length, 0);
  assert.equal(mock.calls.telegram.length, 0);
  assert.equal(STREAM_EDIT_INTERVAL_MS, 1200);
  assert.equal(MAX_CONCURRENT_JOBS, 10);
  assert.throws(() => createRelayServer({ relaySecret: "" }), /RELAY_SECRET/);
});

test("POST /jobs returns 202 immediately while a slow stream runs in the background", async (t) => {
  let releaseAi;
  const gate = new Promise((resolve) => { releaseAi = resolve; });
  let markAiStarted;
  const aiStarted = new Promise((resolve) => { markAiStarted = resolve; });

  const mock = makeFetchMock({
    ai: async () => {
      markAiStarted();
      await gate;
      return sseChunks([
        { choices: [{ delta: { content: "پاسخ " } }] },
        { choices: [{ delta: { content: "سریع" } }] }
      ]);
    }
  });

  const { base } = await startRelay(t, { fetchImpl: mock.fetchImpl, editIntervalMs: 10 });
  const started = Date.now();
  const response = await postJob(base, basePayload());
  const elapsed = Date.now() - started;
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.match(body.jobId, /^[0-9a-f-]{36}$/);
  assert.ok(elapsed < 50, `202 response took ${elapsed}ms`);

  await aiStarted;
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.activeJobs, 1);
  assert.equal(mock.calls.telegram.length, 0, "Telegram should not be touched before model output");

  releaseAi();
  await waitForIdle(base);
  assert.equal(editTexts(mock.calls).at(-1), "پاسخ سریع");
});

test("SSE multi-byte Persian chunks, reasoning separation, and throttled Telegram edits", async (t) => {
  const events = [
    { choices: [{ delta: { reasoning_content: "محرمانه-۱ " } }] },
    { choices: [{ delta: { reasoning: "محرمانه-۲ " } }] },
    { choices: [{ delta: { thinking: "محرمانه-۳ " } }] }
  ];
  const contentPieces = ["سلام ", "دنیای ", "فارسی! ", "این ", "یک ", "آزمایش ", "است."];
  for (const piece of contentPieces) {
    events.push({ choices: [{ delta: { content: piece } }] });
  }
  events.push({
    choices: [{ delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 21, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 4 } }
  });

  const rawSse = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
    "data: [DONE]\n\n";
  const bytes = Buffer.from(rawSse, "utf8");

  // Place chunk boundaries immediately before UTF-8 continuation bytes so
  // Persian characters are deliberately split across network chunks.
  const boundaries = [];
  const step = Math.max(1, Math.floor(bytes.length / 9));
  for (let index = 1; index <= 8; index += 1) {
    let position = index * step;
    while (position < bytes.length && (bytes[position] & 0xc0) !== 0x80) position += 1;
    if (position > 0 && position < bytes.length && position > (boundaries.at(-1) ?? 0)) {
      boundaries.push(position);
    }
  }
  assert.ok(boundaries.length > 0, "test setup must include split multi-byte characters");
  const byteChunks = [];
  let start = 0;
  for (const boundary of boundaries) {
    byteChunks.push(bytes.subarray(start, boundary));
    start = boundary;
  }
  byteChunks.push(bytes.subarray(start));

  const mock = makeFetchMock({
    ai: async () => {
      let index = 0;
      const stream = new ReadableStream({
        async pull(controller) {
          if (index >= byteChunks.length) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(byteChunks[index++]));
          await sleep(22);
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" }
      });
    }
  });

  const intervalMs = 35;
  const { base } = await startRelay(t, { fetchImpl: mock.fetchImpl, editIntervalMs: intervalMs });
  const response = await postJob(base, basePayload());
  assert.equal(response.status, 202);
  await waitForIdle(base);

  const aiCall = mock.calls.ai[0];
  assert.equal(aiCall.url, AI_URL);
  assert.equal(aiCall.headers.authorization, "Bearer sk-test-secret-key");
  assert.equal(aiCall.body.model, "primary-model");
  assert.equal(aiCall.body.stream, true);
  assert.equal(aiCall.body.max_tokens, 2048);
  assert.equal(aiCall.body.reasoning_effort, "high");
  assert.deepEqual(aiCall.body.messages, [{ role: "user", content: "سلام" }]);

  const edits = mock.calls.telegram.filter((call) => call.method === "editMessageText");
  assert.ok(edits.length >= 3, `expected multiple throttled edits, got ${edits.length}`);
  for (let index = 1; index < edits.length; index += 1) {
    const gap = edits[index].at - edits[index - 1].at;
    assert.ok(gap >= intervalMs - 2, `edit gap ${gap}ms is below ${intervalMs}ms`);
  }

  const texts = edits.map((call) => call.body.text);
  assert.ok(texts.some((text) => text === reasoningStatusText("fa")),
    "thinking status should be shown while only reasoning is arriving");
  assert.ok(texts.every((text) => !text.includes("محرمانه")),
    "reasoning text must never leak into Telegram edits");
  assert.equal(texts.at(-1), "سلام دنیای فارسی! این یک آزمایش است.");
  assert.equal(mock.calls.telegram.filter((call) => call.method === "sendMessage").length, 0);
});

test("falls back to next model before visible text on reasoning-only exhaustion", async (t) => {
  const models = [];
  const mock = makeFetchMock({
    ai: async (record) => {
      models.push(record.body.model);
      if (record.body.model === "primary-model") {
        return sseChunks([
          { choices: [{ delta: { reasoning_content: "فکر طولانی" } }] },
          { choices: [{ delta: {}, finish_reason: "length" }] }
        ]);
      }
      if (record.body.model === "fallback-model") {
        return sseChunks([
          { choices: [{ delta: { content: "پاسخ جایگزین" } }] },
          {
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 3 }
          }
        ]);
      }
      throw new Error("Unexpected model " + record.body.model);
    }
  });

  const { base } = await startRelay(t, { fetchImpl: mock.fetchImpl, editIntervalMs: 10 });
  const response = await postJob(base, basePayload({
    model: "primary-model",
    fallbackModels: ["fallback-model"]
  }));
  assert.equal(response.status, 202);
  await waitForIdle(base);

  assert.deepEqual(models, ["primary-model", "fallback-model"]);
  assert.equal(mock.calls.ai[1].url, AI_URL);
  assert.equal(mock.calls.ai[1].headers.authorization, "Bearer sk-test-secret-key");

  const texts = editTexts(mock.calls);
  assert.ok(texts.some((text) => text === reasoningStatusText("fa")));
  assert.ok(texts.every((text) => !text.includes("فکر طولانی")));
  assert.equal(texts.at(-1), "✅ Replied using a fallback model.\n\nپاسخ جایگزین");
});

test("falls back after an early provider HTTP error before visible text", async (t) => {
  const models = [];
  const mock = makeFetchMock({
    ai: async (record) => {
      models.push(record.body.model);
      if (record.body.model === "primary-model") {
        return jsonResponse({
          error: { message: "upstream overloaded" }
        }, 503);
      }
      return sseChunks([{ choices: [{ delta: { content: "از مدل دوم" } }] }]);
    }
  });

  const { base } = await startRelay(t, { fetchImpl: mock.fetchImpl, editIntervalMs: 5 });
  await postJob(base, basePayload({ fallbackModels: ["fallback-model"] }));
  await waitForIdle(base);

  assert.deepEqual(models, ["primary-model", "fallback-model"]);
  assert.equal(editTexts(mock.calls).at(-1),
    "✅ Replied using a fallback model.\n\nاز مدل دوم");
});

test("preserves partial text after visible output and does not call a fallback", async (t) => {
  let fallbackCalled = false;
  const encoder = new TextEncoder();
  const mock = makeFetchMock({
    ai: async (record) => {
      if (record.body.model === "fallback-model") {
        fallbackCalled = true;
        return sseChunks([{ choices: [{ delta: { content: "نباید نمایش داده شود" } }] }]);
      }
      let pullCount = 0;
      const stream = new ReadableStream({
        async pull(controller) {
          pullCount += 1;
          if (pullCount === 1) {
            controller.enqueue(encoder.encode(
              'data: {"choices":[{"delta":{"content":"متن نیمه‌کاره"}}]}\n\n'
            ));
            return;
          }
          await sleep(35);
          controller.error(new Error("socket reset"));
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" }
      });
    }
  });

  const { base } = await startRelay(t, { fetchImpl: mock.fetchImpl, editIntervalMs: 10 });
  await postJob(base, basePayload({
    model: "primary-model",
    fallbackModels: ["fallback-model"]
  }));
  await waitForIdle(base);

  assert.equal(fallbackCalled, false);
  assert.equal(mock.calls.ai.length, 1);
  const finalText = editTexts(mock.calls).at(-1);
  assert.ok(finalText.startsWith("متن نیمه‌کاره"), finalText);
  assert.ok(finalText.includes("⚠️ پاسخ کامل نشد:"), finalText);
  assert.ok(!finalText.includes("✅ Replied using a fallback model."), finalText);
  assert.ok(!finalText.includes("نباید نمایش داده شود"), finalText);
});

test("handles a plain JSON response when provider ignores stream:true and signs the callback", async (t) => {
  let callbackRawBody = "";
  let callbackHeaders = {};
  const mock = makeFetchMock({
    ai: async (record) => {
      assert.equal(record.body.stream, true);
      return jsonResponse({
        choices: [{
          message: {
            role: "assistant",
            content: "پاسخ بدون استریم",
            reasoning_content: "فکر مخفی"
          },
          finish_reason: "stop"
        }],
        usage: {
          prompt_tokens: 11,
          completion_tokens: 7,
          completion_tokens_details: { reasoning_tokens: 3 }
        }
      });
    },
    callback: async (record) => {
      callbackRawBody = record.rawBody;
      callbackHeaders = record.headers;
      return jsonResponse({ ok: true });
    }
  });

  const { base } = await startRelay(t, { fetchImpl: mock.fetchImpl, editIntervalMs: 10 });
  const response = await postJob(base, basePayload({
    fallbackModels: [],
    callbackUrl: "https://worker.example/relay-callback"
  }));
  const { jobId } = await response.json();
  await waitForIdle(base);

  const texts = editTexts(mock.calls);
  assert.ok(texts.every((text) => !text.includes("فکر مخفی")));
  assert.equal(texts.at(-1), "پاسخ بدون استریم");

  assert.ok(callbackRawBody, "completion callback should have been delivered");
  const callbackPayload = JSON.parse(callbackRawBody);
  assert.equal(callbackPayload.jobId, jobId);
  assert.equal(callbackPayload.chatId, 777);
  assert.equal(callbackPayload.messageId, 42);
  assert.equal(callbackPayload.ok, true);
  assert.equal(callbackPayload.model, "primary-model");
  assert.equal(callbackPayload.requestedModel, "primary-model");
  assert.equal(callbackPayload.fallbackUsed, false);
  assert.equal(callbackPayload.attemptCount, 1);
  assert.equal(callbackPayload.partial, false);
  assert.deepEqual(callbackPayload.usage, {
    inputTokens: 11,
    outputTokens: 7,
    reasoningTokens: 3
  });

  const expectedSignature = "sha256=" + crypto
    .createHmac("sha256", SECRET)
    .update(callbackRawBody, "utf8")
    .digest("hex");
  assert.equal(callbackHeaders["x-relay-signature"], expectedSignature);
});

test("splits final messages longer than 3800 characters into follow-up sendMessage calls", async (t) => {
  const longText = Array.from(
    { length: 400 },
    (_, index) => `خط ${index}: متن بلند فارسی 😀`
  ).join("\n");
  assert.ok(longText.length > 3800);

  const mock = makeFetchMock({
    ai: async () => sseChunks([{ choices: [{ delta: { content: longText } }] }])
  });
  const { base } = await startRelay(t, { fetchImpl: mock.fetchImpl, editIntervalMs: 5 });
  await postJob(base, basePayload());
  await waitForIdle(base);

  const edits = mock.calls.telegram.filter((call) => call.method === "editMessageText");
  const sends = mock.calls.telegram.filter((call) => call.method === "sendMessage");
  assert.ok(edits.length >= 1);
  assert.ok(sends.length >= 1, "long final text must use follow-up sendMessage calls");

  const chunks = [edits.at(-1).body.text, ...sends.map((call) => call.body.text)];
  assert.ok(chunks.every((chunk) => chunk.length <= 3800));
  assert.equal(chunks.join(""), longText);

  const surrogateSource = "a".repeat(3799) + "😀bb";
  const surrogateChunks = splitTextForTelegram(surrogateSource);
  assert.equal(surrogateChunks.join(""), surrogateSource);
  for (const chunk of surrogateChunks) {
    assert.ok(chunk.length <= 3800);
    const first = chunk.charCodeAt(0);
    const last = chunk.charCodeAt(chunk.length - 1);
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), "chunk must not end on a high surrogate");
    assert.ok(!(first >= 0xdc00 && first <= 0xdfff), "chunk must not start on a low surrogate");
  }
});

test("Telegram client ignores message-is-not-modified and waits out 429 retry_after", async () => {
  const times = [];
  let calls = 0;
  const client = new TelegramClient({
    timeoutMs: 1000,
    fetchImpl: async () => {
      times.push(Date.now());
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          ok: false,
          error_code: 429,
          description: "Too Many Requests: retry after 0.04",
          parameters: { retry_after: 0.04 }
        }, 429);
      }
      if (calls === 2) {
        return jsonResponse({
          ok: false,
          error_code: 400,
          description: "Bad Request: message is not modified: specified new message content is the same"
        }, 400);
      }
      return jsonResponse({ ok: true, result: { message_id: 1 } });
    }
  });

  const result = await client.call(BOT_TOKEN, "editMessageText", {
    chat_id: 777,
    message_id: 42,
    text: "x"
  });
  assert.equal(result, undefined);
  assert.equal(calls, 2);
  assert.ok(times[1] - times[0] >= 30,
    `429 retry_after was not respected (${times[1] - times[0]}ms)`);

  const result2 = await client.call(BOT_TOKEN, "editMessageText", {
    chat_id: 777,
    message_id: 42,
    text: "y"
  });
  assert.deepEqual(result2, { message_id: 1 });
  assert.equal(calls, 3);
});

test("idle timeout resets on every received chunk", async (t) => {
  const encoder = new TextEncoder();
  const models = [];
  const mock = makeFetchMock({
    ai: async (record) => {
      models.push(record.body.model);
      const events = [
        { choices: [{ delta: { reasoning_content: "۱" } }] },
        { choices: [{ delta: { reasoning_content: "۲" } }] },
        { choices: [{ delta: { reasoning_content: "۳" } }] },
        { choices: [{ delta: { reasoning_content: "۴" } }] },
        { choices: [{ delta: { content: "پاسخ با استریم کند" } }] }
      ];
      let index = 0;
      const stream = new ReadableStream({
        async pull(controller) {
          if (index >= events.length) {
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(events[index++])}\n\n`));
          await sleep(22);
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" }
      });
    }
  });

  const { base } = await startRelay(t, { fetchImpl: mock.fetchImpl, editIntervalMs: 10 });
  await postJob(base, basePayload({
    fallbackModels: ["fallback-model"],
    streamIdleTimeoutMs: 65,
    totalTimeoutMs: 2000
  }));
  await waitForIdle(base);

  // Total stream time (~110ms) exceeds the 65ms idle timeout, but every gap
  // between chunks is shorter; receiving chunks must keep resetting the idle timer.
  assert.deepEqual(models, ["primary-model"]);
  assert.equal(editTexts(mock.calls).at(-1), "پاسخ با استریم کند");
});

test("caps concurrent jobs and rejects excess work with 429", async (t) => {
  let releaseAi;
  const gate = new Promise((resolve) => { releaseAi = resolve; });
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });

  const mock = makeFetchMock({
    ai: async () => {
      markStarted();
      await gate;
      return sseChunks([{ choices: [{ delta: { content: "تمام" } }] }]);
    }
  });

  const { base } = await startRelay(t, {
    fetchImpl: mock.fetchImpl,
    editIntervalMs: 5,
    maxConcurrentJobs: 1
  });

  const first = await postJob(base, basePayload());
  assert.equal(first.status, 202);
  await first.json();

  const second = await postJob(base, basePayload());
  assert.equal(second.status, 429);
  assert.equal((await second.json()).ok, false);

  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.activeJobs, 1);

  await started;
  releaseAi();
  await waitForIdle(base);

  const third = await postJob(base, basePayload());
  assert.equal(third.status, 202);
  await third.json();
  await waitForIdle(base);
});
