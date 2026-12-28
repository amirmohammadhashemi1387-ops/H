import test from "node:test";
import assert from "node:assert/strict";
import {
  CHAT_TOTAL_TIMEOUT_MS,
  CHAT_JSON_TIMEOUT_MS,
  CHAT_REPLY_BUDGET_MS,
  MIN_CHAT_ATTEMPT_MS,
  PROVIDER_ERROR_BODY_MAX_BYTES,
  PROVIDER_RESPONSE_BODY_MAX_BYTES,
  STREAM_IDLE_TIMEOUT_MS,
  generateTextReply,
  remainingAttemptTimeoutMs,
  shouldRetrySameModel
} from "../src/chat.ts";
import {
  STREAM_EDIT_INTERVAL_MS,
  ThrottledMessageEditor,
  buildStreamInterruptedText,
  canFallbackAfterStreaming,
  reasoningStatusText,
  truncateForStreamingDisplay
} from "../src/streaming.ts";

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

const encoder = new TextEncoder();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sseData(payload) {
  return "data: " + JSON.stringify(payload) + "\n\n";
}

function streamArgs(streamOptions, timeoutMs = undefined) {
  return [
    "litellm",
    "https://proxy.example.com/v1",
    "key",
    "test-alias",
    [{ role: "user", content: "سلام" }],
    "fa",
    4096,
    timeoutMs,
    undefined,
    false,
    false,
    streamOptions
  ];
}

function sseResponseFromText(text, splitPattern = [1, 3, 7]) {
  const bytes = encoder.encode(text);
  const chunks = [];
  let offset = 0;
  let index = 0;
  while (offset < bytes.length) {
    const size = splitPattern[index % splitPattern.length];
    chunks.push(bytes.slice(offset, offset + size));
    offset += size;
    index++;
  }
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  }), { headers: { "content-type": "text/event-stream" } });
}

test("chat timeout caps fit the reply budget and remaining time never borrows past the deadline", () => {
  assert.equal(STREAM_IDLE_TIMEOUT_MS, 60_000);
  assert.equal(CHAT_TOTAL_TIMEOUT_MS, 240_000);
  assert.equal(CHAT_JSON_TIMEOUT_MS, 120_000);
  assert.equal(CHAT_REPLY_BUDGET_MS, 300_000);
  assert.equal(MIN_CHAT_ATTEMPT_MS, 20_000);
  assert.ok(CHAT_REPLY_BUDGET_MS < 15 * 60 * 1000);

  const now = 1_000_000;
  // Far deadline: capped at one attempt's total.
  assert.equal(remainingAttemptTimeoutMs(now + 10 * 60_000, now), CHAT_TOTAL_TIMEOUT_MS);
  assert.equal(remainingAttemptTimeoutMs(now + 45_000, now), 45_000);
  assert.equal(remainingAttemptTimeoutMs(now, now), 0);
  // Past the deadline: exactly zero, no minimum allowance is borrowed.
  assert.equal(remainingAttemptTimeoutMs(now - 1, now), 0);
  assert.equal(remainingAttemptTimeoutMs(now - 60_000, now), 0);
  assert.equal(remainingAttemptTimeoutMs(Number.POSITIVE_INFINITY, now), CHAT_TOTAL_TIMEOUT_MS);
});

test("chunked SSE parsing handles split UTF-8/Persian bytes, line boundaries and [DONE]", async () => {
  const seen = {};
  const sse =
    ": keep-alive\n\n" +
    sseData({ choices: [{ delta: { reasoning_content: "فکر پنهان" }, finish_reason: null }] }) +
    sseData({ choices: [{ delta: { content: "سلام " }, finish_reason: null }] }) +
    sseData({ choices: [{ delta: { content: "دنیا 👋" }, finish_reason: null }] }) +
    sseData({ choices: [{ delta: {}, finish_reason: "stop" }] }) +
    sseData({
      choices: [],
      usage: {
        prompt_tokens: 12,
        completion_tokens: 34,
        completion_tokens_details: { reasoning_tokens: 5 }
      }
    }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async (_url, options) => {
    seen.body = JSON.parse(options.body);
    // Split at odd byte offsets so multi-byte Persian/emoji sequences and JSON
    // lines are cut mid-character and mid-line across chunks.
    return sseResponseFromText(sse, [1, 2, 3, 5, 1, 7, 4]);
  };

  const reasoning = [];
  const deltas = [];
  const reply = await generateTextReply(...streamArgs({
    stream: true,
    onReasoning: (delta) => reasoning.push(delta),
    onDelta: (delta) => deltas.push(delta)
  }));

  assert.equal(seen.body.stream, true);
  assert.deepEqual(seen.body.stream_options, { include_usage: true });
  assert.equal(reply.text, "سلام دنیا 👋");
  assert.equal(reply.inputTokens, 12);
  assert.equal(reply.outputTokens, 34);
  assert.equal(deltas.join(""), "سلام دنیا 👋");
  assert.equal(reasoning.join(""), "فکر پنهان");
});

test("reasoning deltas stay separate from visible content and never leak into the answer", async () => {
  const sse =
    sseData({ choices: [{ delta: { reasoning_content: "secret thought " } }] }) +
    sseData({ choices: [{ delta: { reasoning: "more hidden reasoning" } }] }) +
    sseData({ choices: [{ delta: { content: "پاسخ " } }] }) +
    sseData({ choices: [{ delta: { content: "واقعی" }, finish_reason: "stop" }] }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async () => sseResponseFromText(sse);

  const reasoning = [];
  const deltas = [];
  const reply = await generateTextReply(...streamArgs({
    stream: true,
    onReasoning: (delta) => reasoning.push(delta),
    onDelta: (delta) => deltas.push(delta)
  }));

  assert.equal(reply.text, "پاسخ واقعی");
  assert.doesNotMatch(reply.text, /secret|hidden/);
  assert.equal(reasoning.join(""), "secret thought more hidden reasoning");
  assert.equal(deltas.join(""), "پاسخ واقعی");
});

test("reasoning-only stream exhaustion throws the exact reasoning-exhaustion error", async () => {
  const sse =
    sseData({ choices: [{ delta: { reasoning_content: "thinking forever" } }] }) +
    sseData({ choices: [{ delta: {}, finish_reason: "length" }] }) +
    sseData({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 4096 } }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async () => sseResponseFromText(sse);

  const deltas = [];
  await assert.rejects(
    generateTextReply(...streamArgs({ stream: true, onDelta: (delta) => deltas.push(delta) })),
    /The model ran out of output tokens while reasoning before writing a reply\./
  );
  assert.deepEqual(deltas, []);
});

test("reasoning-only stream without finish_reason still reports reasoning exhaustion", async () => {
  const sse =
    sseData({ choices: [{ delta: { reasoning: "only thinking" } }] }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async () => sseResponseFromText(sse);

  await assert.rejects(
    generateTextReply(...streamArgs({ stream: true })),
    /The model ran out of output tokens while reasoning before writing a reply\./
  );
});

test("provider that ignores stream:true and returns plain JSON works transparently", async () => {
  const seen = {};
  globalThis.fetch = async (_url, options) => {
    seen.body = JSON.parse(options.body);
    return Response.json({
      choices: [{ message: { content: "پاسخ معمولی" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 7, completion_tokens: 9 }
    });
  };

  const deltas = [];
  const reasoning = [];
  const reply = await generateTextReply(...streamArgs({
    stream: true,
    onDelta: (delta) => deltas.push(delta),
    onReasoning: (delta) => reasoning.push(delta)
  }));

  assert.equal(seen.body.stream, true);
  assert.equal(reply.text, "پاسخ معمولی");
  assert.equal(reply.inputTokens, 7);
  assert.equal(reply.outputTokens, 9);
  assert.deepEqual(deltas, []);
  assert.deepEqual(reasoning, []);
});

test("idle timeout resets on each incoming chunk so a slow but healthy stream succeeds", async () => {
  const pieces = [
    sseData({ choices: [{ delta: { reasoning_content: "فکر" } }] }),
    sseData({ choices: [{ delta: { content: "یک " } }] }),
    sseData({ choices: [{ delta: { content: "دو " } }] }),
    sseData({ choices: [{ delta: { content: "سه" }, finish_reason: "stop" }] }),
    "data: [DONE]\n\n"
  ];
  const delayMs = 70;
  // Total stream time (~4 * 70 = 280 ms) far exceeds the 180 ms idle timeout,
  // but every gap between chunks (70 ms) is below it, so the timer keeps resetting.
  globalThis.fetch = async () => new Response(new ReadableStream({
    async start(controller) {
      for (let index = 0; index < pieces.length; index++) {
        if (index > 0) await sleep(delayMs);
        controller.enqueue(encoder.encode(pieces[index]));
      }
      controller.close();
    }
  }), { headers: { "content-type": "text/event-stream" } });

  const deltas = [];
  const reply = await generateTextReply(...streamArgs({
    stream: true,
    idleTimeoutMs: 180,
    totalTimeoutMs: 5000,
    onDelta: (delta) => deltas.push(delta)
  }));

  assert.equal(reply.text, "یک دو سه");
  assert.equal(deltas.join(""), "یک دو سه");
});

test("a stalled stream aborts after the idle timeout and is retry-eligible", async () => {
  globalThis.fetch = async (_url, options) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sseData({ choices: [{ delta: { reasoning_content: "فکر" } }] })));
      options.signal.addEventListener("abort", () => {
        try {
          controller.error(new DOMException("Aborted", "AbortError"));
        } catch {
          // Stream already closed.
        }
      });
    }
  }), { headers: { "content-type": "text/event-stream" } });

  let error;
  try {
    await generateTextReply(...streamArgs({
      stream: true,
      idleTimeoutMs: 40,
      totalTimeoutMs: 5000
    }));
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof Error);
  assert.match(error.message, /timed out/);
  assert.equal(shouldRetrySameModel(error), true);
});

test("upstream failure before visible text keeps same-model retry eligible", async () => {
  globalThis.fetch = async () => Response.json(
    { error: { message: "upstream unavailable" } },
    { status: 503 }
  );

  const deltas = [];
  let error;
  try {
    await generateTextReply(...streamArgs({ stream: true, onDelta: (delta) => deltas.push(delta) }));
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof Error);
  assert.match(error.message, /HTTP 503: upstream unavailable/);
  assert.deepEqual(deltas, []);
  assert.equal(canFallbackAfterStreaming(deltas.join("")), true);
  assert.equal(shouldRetrySameModel(error), true);
});

test("failure after visible text blocks retry and preserves the partial answer", async () => {
  const sse =
    sseData({ choices: [{ delta: { content: "پاسخ ناقص " } }] }) +
    sseData({ choices: [{ delta: { content: "تا اینجا" } }] }) +
    sseData({ error: { message: "upstream reset the connection" } });
  globalThis.fetch = async () => sseResponseFromText(sse);

  const deltas = [];
  let error;
  try {
    await generateTextReply(...streamArgs({ stream: true, onDelta: (delta) => deltas.push(delta) }));
  } catch (caught) {
    error = caught;
  }
  const partialText = deltas.join("");
  assert.ok(error instanceof Error);
  assert.match(error.message, /HTTP 502: upstream reset the connection/);
  assert.equal(partialText, "پاسخ ناقص تا اینجا");
  assert.equal(canFallbackAfterStreaming(partialText), false);
  assert.equal(
    buildStreamInterruptedText(partialText, error, "en"),
    "پاسخ ناقص تا اینجا\n\n⚠️ The reply was interrupted: HTTP 502: upstream reset the connection"
  );
  assert.match(
    buildStreamInterruptedText(partialText, error, "fa"),
    /^پاسخ ناقص تا اینجا\n\n⚠️ پاسخ کامل نشد: HTTP 502: upstream reset the connection$/
  );
});

test("truncateForStreamingDisplay stays under the Telegram limit and never splits a surrogate pair", () => {
  const limit = 10;
  const text = "abcdefgh😀tail";
  const truncated = truncateForStreamingDisplay(text, limit);
  assert.ok(truncated.length <= limit);
  assert.ok(truncated.endsWith("…"));
  // No lone high surrogate at the truncation point.
  const beforeEllipsis = truncated.slice(0, -1);
  const lastCode = beforeEllipsis.charCodeAt(beforeEllipsis.length - 1);
  assert.ok(lastCode < 0xd800 || lastCode > 0xdbff);
  assert.equal(truncateForStreamingDisplay("short", limit), "short");
});

test("throttled editor coalesces live updates and writes the final text last", async () => {
  assert.ok(STREAM_EDIT_INTERVAL_MS >= 2000);
  const calls = [];
  const editor = new ThrottledMessageEditor(async (text) => { calls.push(text); }, 60);
  editor.update("پاسخ");
  editor.update("پاسخ کامل");
  // The second update lands inside the throttle window and is coalesced: flush writes the final text directly.
  await editor.flush("پاسخ کامل نهایی");
  assert.deepEqual(calls, ["پاسخ", "پاسخ کامل نهایی"]);
  editor.update("ignored after flush");
  await sleep(80);
  assert.deepEqual(calls, ["پاسخ", "پاسخ کامل نهایی"]);
});

test("throttled editor caps live edits so a long stream cannot blow the subrequest budget", async () => {
  const calls = [];
  let clock = 0;
  const editor = new ThrottledMessageEditor(
    async (text) => { calls.push(text); }, 100, () => clock, 3
  );
  for (let i = 1; i <= 10; i++) {
    clock += 200;
    editor.update("chunk " + i);
    await sleep(10);
  }
  assert.equal(calls.length, 3);
  await editor.flush("final answer");
  assert.deepEqual(calls, ["chunk 1", "chunk 2", "chunk 3", "final answer"]);
});

test("reasoning status text follows the bot language", () => {
  assert.match(reasoningStatusText("en"), /Thinking/);
  assert.match(reasoningStatusText("fa"), /در حال فکر کردن/);
});

test("SSE labelled text/plain is parsed live, before the body ends", async () => {
  let controller;
  const body = new ReadableStream({
    start(c) { controller = c; }
  });
  globalThis.fetch = async () => new Response(body, {
    headers: { "content-type": "text/plain; charset=utf-8" }
  });

  const reasoning = [];
  const deltas = [];
  const replyPromise = generateTextReply(...streamArgs({
    stream: true,
    onReasoning: (delta) => reasoning.push(delta),
    onDelta: (delta) => deltas.push(delta)
  }));
  await sleep(20);
  controller.enqueue(encoder.encode(
    sseData({ choices: [{ delta: { reasoning_content: "فکر" } }] }) +
    sseData({ choices: [{ delta: { content: "زنده " } }] })
  ));
  await sleep(30);
  // The stream is still open, yet the deltas have already been delivered:
  // the body was sniffed as SSE and parsed incrementally, not buffered.
  assert.deepEqual(reasoning, ["فکر"]);
  assert.deepEqual(deltas, ["زنده "]);

  controller.enqueue(encoder.encode(
    sseData({ choices: [{ delta: { content: "رسید" }, finish_reason: "stop" }] }) +
    "data: [DONE]\n\n"
  ));
  controller.close();
  const reply = await replyPromise;
  assert.equal(reply.text, "زنده رسید");
});

test("SSE and JSON bodies are read by content, not by their declared content-type", async () => {
  const sse =
    sseData({ choices: [{ delta: { content: "از SSE" }, finish_reason: "stop" }] }) +
    "data: [DONE]\n\n";
  globalThis.fetch = async () => new Response(sse, {
    headers: { "content-type": "application/json" }
  });
  const sseReply = await generateTextReply(...streamArgs({ stream: true }));
  assert.equal(sseReply.text, "از SSE");

  for (const contentType of ["text/plain", "text/event-stream", "application/octet-stream"]) {
    globalThis.fetch = async () => new Response(JSON.stringify({
      choices: [{ message: { content: "از JSON" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 3 }
    }), { headers: { "content-type": contentType } });
    const deltas = [];
    const reply = await generateTextReply(...streamArgs({
      stream: true,
      onDelta: (delta) => deltas.push(delta)
    }));
    assert.equal(reply.text, "از JSON", contentType);
    assert.equal(reply.outputTokens, 3, contentType);
    assert.deepEqual(deltas, [], contentType);
  }
});

function endlessBody(firstChunk, fillerChunk, stats) {
  return new ReadableStream({
    pull(controller) {
      stats.pulls++;
      const chunk = stats.pulls === 1 ? firstChunk : fillerChunk;
      stats.bytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel() { stats.cancelled = true; }
  });
}

test("provider error bodies are capped at 64 KiB and the stream is cancelled", async () => {
  assert.equal(PROVIDER_ERROR_BODY_MAX_BYTES, 64 * 1024);
  for (const streamOptions of [{ stream: true }, undefined]) {
    const stats = { pulls: 0, bytes: 0, cancelled: false };
    const first = encoder.encode(
      '{"error":{"message":"free queue full","pad":"' + "x".repeat(16_000)
    );
    const filler = encoder.encode("x".repeat(16_384));
    globalThis.fetch = async () => new Response(endlessBody(first, filler, stats), {
      status: 429,
      headers: { "content-type": "text/plain", "retry-after": "60" }
    });
    await assert.rejects(
      generateTextReply(...streamArgs(streamOptions)),
      /HTTP 429: free queue full/
    );
    assert.equal(stats.cancelled, true);
    // Reading stopped at the cap (plus at most the chunk that crossed it
    // and one look-ahead pull), instead of draining an endless body.
    assert.ok(stats.bytes <= PROVIDER_ERROR_BODY_MAX_BYTES + 2 * 16_384,
      "bytes read: " + stats.bytes);
  }
});

test("streamed success bodies are byte-capped instead of accumulating without bound", async () => {
  assert.equal(PROVIDER_RESPONSE_BODY_MAX_BYTES, 4 * 1024 * 1024);
  const stats = { pulls: 0, bytes: 0, cancelled: false };
  const chunk = encoder.encode(sseData({
    choices: [{ delta: { reasoning_content: "x".repeat(60_000) } }]
  }));
  globalThis.fetch = async () => new Response(endlessBody(chunk, chunk, stats), {
    headers: { "content-type": "text/plain" }
  });

  let reasoningCalls = 0;
  await assert.rejects(
    generateTextReply(...streamArgs({
      stream: true,
      onReasoning: () => { reasoningCalls++; }
    })),
    /unreadable response \(body too large\)/
  );
  assert.ok(reasoningCalls > 0);
  assert.equal(stats.cancelled, true);
  assert.ok(stats.bytes <= PROVIDER_RESPONSE_BODY_MAX_BYTES + 2 * chunk.byteLength,
    "bytes read: " + stats.bytes);
});

test("non-streaming JSON success bodies are byte-capped too", async () => {
  const stats = { pulls: 0, bytes: 0, cancelled: false };
  const first = encoder.encode(
    '{"choices":[{"message":{"content":"' + "x".repeat(60_000)
  );
  const filler = encoder.encode("x".repeat(65_536));
  globalThis.fetch = async () => new Response(endlessBody(first, filler, stats), {
    headers: { "content-type": "text/plain" }
  });
  await assert.rejects(
    generateTextReply(...streamArgs(undefined)),
    /unreadable response \(body too large\)/
  );
  assert.equal(stats.cancelled, true);
  assert.ok(stats.bytes <= PROVIDER_RESPONSE_BODY_MAX_BYTES + 2 * 65_536,
    "bytes read: " + stats.bytes);
});

test("every reasoning delta is reported while only its presence is retained", async () => {
  const pieces = [];
  for (let i = 0; i < 200; i++) {
    pieces.push(sseData({ choices: [{ delta: { reasoning_content: "فکر " + i + " " } }] }));
  }
  pieces.push(sseData({ choices: [{ delta: {}, finish_reason: "length" }] }));
  pieces.push("data: [DONE]\n\n");
  globalThis.fetch = async () => sseResponseFromText(pieces.join(""), [4096]);

  const reasoning = [];
  await assert.rejects(
    generateTextReply(...streamArgs({
      stream: true,
      onReasoning: (delta) => reasoning.push(delta)
    })),
    /ran out of output tokens while reasoning/
  );
  assert.equal(reasoning.length, 200);
  assert.equal(reasoning[0], "فکر 0 ");
  assert.equal(reasoning[199], "فکر 199 ");
});
