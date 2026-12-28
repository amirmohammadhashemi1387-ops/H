import test from "node:test";
import assert from "node:assert/strict";
import {
  CHAT_QUEUE_MAX_PAYLOAD_BYTES,
  CHAT_QUEUE_NAME,
  CHAT_QUEUE_RETRY_DELAY_SECONDS,
  buildChatQueuePayload,
  chatQueuePayloadByteLength,
  claimChatUpdate,
  isChatQueuePayloadWithinLimit,
  isSynchronousOnlyText,
  isValidChatQueuePayload,
  processChatQueueBatch,
  routeIncomingMessage,
  shouldEnqueueChatMessage
} from "../src/chat-queue.ts";
import { generateTextReply } from "../src/chat.ts";
import { ThrottledMessageEditor } from "../src/streaming.ts";

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

function createFakeDb({ sessions = {}, activeUsers = [], language = "fa", imageModeUsers = [] } = {}) {
  const processed = new Map();
  const sessionMap = new Map(Object.entries(sessions));
  const active = new Set(activeUsers.map(String));
  const rateLimits = new Map();
  const imageMode = new Set(imageModeUsers.map(String));

  function execute(sql, args) {
    if (sql.includes("SELECT step FROM user_sessions")) {
      const step = sessionMap.get(String(args[0]));
      return { first: step ? { step } : null };
    }
    if (sql.includes("pref.image_mode")) {
      return { first: imageMode.has(String(args[0])) ? { image_mode: 1 } : null };
    }
    if (sql.includes("SELECT COALESCE(p.language")) {
      return { first: { language } };
    }
    if (sql.includes("FROM conversations c")) {
      return { first: active.has(String(args[0])) ? { active: 1 } : null };
    }
    if (sql.includes("FROM user_rate_limits WHERE telegram_user_id=?")) {
      const userId = String(args[0]);
      const kind = typeof args[1] === "string" ? args[1] : undefined;
      const results = [];
      for (const row of rateLimits.values()) {
        if (row.telegram_user_id === userId && (kind === undefined || row.kind === kind)) {
          results.push({
            window_seconds: row.window_seconds,
            window_start: row.window_start,
            count: row.count
          });
        }
      }
      return { all: { results } };
    }
    if (sql.includes("INSERT INTO user_rate_limits")) {
      const hasKind = typeof args[1] === "string";
      const [userId, kind, windowSeconds, windowStart, count, updatedAt] = hasKind
        ? args
        : [args[0], "chat", args[1], args[2], args[3], args[4]];
      rateLimits.set(String(userId) + ":" + kind + ":" + windowSeconds, {
        telegram_user_id: String(userId),
        kind,
        window_seconds: windowSeconds,
        window_start: windowStart,
        count,
        updated_at: updatedAt
      });
      return { run: { meta: { changes: 1 } } };
    }
    if (sql.includes("INSERT OR IGNORE INTO processed_chat_updates")) {
      const [updateId, chatId, status, createdAt, updatedAt] = args;
      if (processed.has(updateId)) return { run: { meta: { changes: 0 } } };
      processed.set(updateId, {
        chat_id: chatId,
        status,
        created_at: createdAt,
        updated_at: updatedAt
      });
      return { run: { meta: { changes: 1 } } };
    }
    if (sql.includes("SET status='processing', updated_at=? WHERE update_id=? AND status IN ('queued','failed')")) {
      const [updatedAt, updateId] = args;
      const row = processed.get(updateId);
      if (!row || !["queued", "failed"].includes(row.status)) return { run: { meta: { changes: 0 } } };
      row.status = "processing";
      row.updated_at = updatedAt;
      return { run: { meta: { changes: 1 } } };
    }
    if (sql.includes("status='processing' AND updated_at<=?")) {
      const [updatedAt, updateId, staleBefore] = args;
      const row = processed.get(updateId);
      if (!row || row.status !== "processing" || row.updated_at > staleBefore) {
        return { run: { meta: { changes: 0 } } };
      }
      row.updated_at = updatedAt;
      return { run: { meta: { changes: 1 } } };
    }
    if (sql.includes("SELECT status FROM processed_chat_updates")) {
      const row = processed.get(args[0]);
      return { first: row ? { status: row.status } : null };
    }
    if (sql.includes("UPDATE processed_chat_updates SET status=?, updated_at=? WHERE update_id=?")) {
      const [status, updatedAt, updateId] = args;
      const row = processed.get(updateId);
      if (!row) return { run: { meta: { changes: 0 } } };
      row.status = status;
      row.updated_at = updatedAt;
      return { run: { meta: { changes: 1 } } };
    }
    throw new Error("Unexpected SQL in fake DB: " + sql);
  }

  return {
    processed,
    active,
    sessionMap,
    rateLimits,
    imageMode,
    prepare(sql) {
      return {
        bind(...args) {
          let result;
          let executedError;
          try {
            result = execute(sql, args);
          } catch (error) {
            executedError = error;
          }
          return {
            run: async () => {
              if (executedError) throw executedError;
              return result.run ?? { meta: { changes: 0 } };
            },
            first: async () => {
              if (executedError) throw executedError;
              return result.first ?? null;
            },
            all: async () => {
              if (executedError) throw executedError;
              return result.all ?? { results: [] };
            }
          };
        }
      };
    }
  };
}

function makeUpdate(overrides = {}) {
  return {
    update_id: 9001,
    message: {
      message_id: 12,
      from: { id: 777, first_name: "Lyc", username: "lyc6", language_code: "fa" },
      chat: { id: 777, type: "private" },
      text: "سلام، این یک پیام آزمایشی است",
      ...overrides
    }
  };
}

function makePayload(overrides = {}) {
  const payload = buildChatQueuePayload(makeUpdate(overrides), 1_700_000_000_000);
  assert.ok(payload, "expected a valid payload");
  return payload;
}

function makeQueueMessage(body, { attempts = 1 } = {}) {
  const calls = { ack: 0, retry: 0, retryOptions: [] };
  return {
    body,
    attempts,
    calls,
    ack() { calls.ack++; },
    retry(options) { calls.retry++; calls.retryOptions.push(options); }
  };
}

async function withSilencedConsole(fn) {
  const originalError = console.error;
  const originalLog = console.log;
  console.error = () => {};
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
}

test("queue configuration uses the dedicated chat queue and bounded payloads", () => {
  assert.equal(CHAT_QUEUE_NAME, "api-getaway-chat-queue");
  assert.ok(CHAT_QUEUE_MAX_PAYLOAD_BYTES < 128 * 1024, "payload cap must stay below Cloudflare's 128 KB limit");
});

test("enqueue payload keeps update_id and metadata but strips heavy/unknown fields", () => {
  const longText = "سلام دنیا ".repeat(420); // ~4,600 chars, Telegram's practical maximum
  const update = makeUpdate({
    text: longText,
    photo: [
      { file_id: "AgAC_small_file_id", file_unique_id: "unique-1", width: 90, height: 90, file_size: 1234 },
      { file_id: "AgAC_large_file_id", file_unique_id: "unique-2", width: 1280, height: 720, file_size: 250_000 }
    ],
    document: undefined,
    dataBase64: "A".repeat(80_000),
    extraHeavyField: "B".repeat(80_000)
  });
  const payload = buildChatQueuePayload(update, 1_700_000_000_000);

  assert.ok(payload);
  assert.equal(payload.updateId, 9001);
  assert.equal(payload.chatId, 777);
  assert.equal(payload.userId, 777);
  assert.equal(payload.message.message_id, 12);
  assert.equal(payload.message.from.id, 777);
  assert.equal(payload.message.chat.id, 777);
  assert.equal(payload.message.chat.type, "private");
  assert.equal(payload.message.text, longText);
  assert.deepEqual(payload.message.photo, [
    { file_id: "AgAC_small_file_id", width: 90, height: 90, file_size: 1234 },
    { file_id: "AgAC_large_file_id", width: 1280, height: 720, file_size: 250_000 }
  ]);
  assert.equal(payload.message.document, undefined);
  assert.equal(payload.queuedAt, 1_700_000_000_000);

  const serialized = JSON.stringify(payload);
  assert.ok(!serialized.includes("file_unique_id"));
  assert.ok(!serialized.includes("dataBase64"));
  assert.ok(!serialized.includes("extraHeavyField"));
  assert.ok(!serialized.includes("base64"));
  const bytes = chatQueuePayloadByteLength(payload);
  assert.ok(bytes < CHAT_QUEUE_MAX_PAYLOAD_BYTES, "payload should stay well below 100 KB: " + bytes);
  assert.ok(bytes < 128 * 1024);
  assert.equal(isChatQueuePayloadWithinLimit(payload), true);
  assert.equal(isValidChatQueuePayload(payload), true);
});

test("image/document payloads keep only file_id and descriptors", () => {
  const update = makeUpdate({ text: undefined, caption: "این چیه؟", photo: undefined });
  update.message.document = {
    file_id: "BQAC_document_file_id",
    file_unique_id: "doc-unique",
    file_name: "photo.png",
    mime_type: "image/png",
    file_size: 4000,
    thumbnail: { file_id: "thumb", file_unique_id: "t" }
  };
  const payload = buildChatQueuePayload(update, 42);
  assert.ok(payload);
  assert.equal(payload.message.caption, "این چیه؟");
  assert.equal(payload.message.text, undefined);
  assert.deepEqual(payload.message.document, {
    file_id: "BQAC_document_file_id",
    file_name: "photo.png",
    mime_type: "image/png",
    file_size: 4000
  });
  assert.ok(!JSON.stringify(payload).includes("thumbnail"));
  assert.equal(isValidChatQueuePayload(payload), true);
});

test("payload validation rejects malformed or non-private queue bodies", () => {
  const payload = makePayload();
  assert.equal(isValidChatQueuePayload(payload), true);
  assert.equal(isValidChatQueuePayload(null), false);
  assert.equal(isValidChatQueuePayload({}), false);
  assert.equal(isValidChatQueuePayload({ ...payload, updateId: "9001" }), false);
  assert.equal(isValidChatQueuePayload({ ...payload, chatId: 5 }), false);
  assert.equal(isValidChatQueuePayload({ ...payload, message: { ...payload.message, chat: { id: 777, type: "group" } } }), false);
  assert.equal(isValidChatQueuePayload({ ...payload, message: { ...payload.message, text: undefined, caption: undefined, photo: undefined, document: undefined } }), false);
  assert.equal(isValidChatQueuePayload({ ...payload, message: { ...payload.message, from: { id: 5 } } }), false);
});

test("only active-chat messages are routed to the queue; fast commands and setup flows stay synchronous", async () => {
  const db = createFakeDb({ sessions: { 778: "awaiting_key", 779: "awaiting_base_url" }, activeUsers: ["777", "778", "779"] });

  assert.equal(await shouldEnqueueChatMessage({ DB: db }, makeUpdate().message), true);
  assert.equal(await shouldEnqueueChatMessage({ DB: db }, makeUpdate({ text: undefined, photo: [{ file_id: "f", width: 1, height: 1 }] }).message), true);
  assert.equal(await shouldEnqueueChatMessage({ DB: db }, makeUpdate({ text: "/start" }).message), false);
  assert.equal(await shouldEnqueueChatMessage({ DB: db }, makeUpdate({ text: "/exit" }).message), false);
  assert.equal(await shouldEnqueueChatMessage({ DB: db }, makeUpdate({ text: "/stop" }).message), false);
  assert.equal(await shouldEnqueueChatMessage({ DB: db }, makeUpdate({ text: "/image a cat" }).message), false);
  assert.equal(await shouldEnqueueChatMessage({ DB: db }, makeUpdate({ text: "/IMAGE@Book_translatorbot a cat" }).message), false);
  assert.equal(isSynchronousOnlyText("  /Start "), true);
  assert.equal(isSynchronousOnlyText("hello"), false);

  // A user in an API-key setup flow must never have their message queued.
  const awaitingKey = makeUpdate({ from: { id: 778 }, chat: { id: 778, type: "private" }, text: "sk-secret-api-key" });
  assert.equal(await shouldEnqueueChatMessage({ DB: db }, awaitingKey.message), false);
  const awaitingUrl = makeUpdate({ from: { id: 779 }, chat: { id: 779, type: "private" }, text: "https://provider.example.com/v1" });
  assert.equal(await shouldEnqueueChatMessage({ DB: db }, awaitingUrl.message), false);

  // Groups are answered synchronously.
  assert.equal(await shouldEnqueueChatMessage({ DB: db }, makeUpdate({ chat: { id: -100, type: "group" } }).message), false);
  // No active conversation -> synchronous "send /start" reply.
  const other = makeUpdate({ from: { id: 555 }, chat: { id: 555, type: "private" } });
  assert.equal(await shouldEnqueueChatMessage({ DB: db }, other.message), false);
});

test("routeIncomingMessage falls back to the synchronous path when CHAT_QUEUE is undefined", async () => {
  const db = createFakeDb({ activeUsers: ["777"] });
  const env = { DB: db, TELEGRAM_BOT_TOKEN: "token" };
  const update = makeUpdate();
  const syncCalls = [];

  const route = await routeIncomingMessage(env, update, (u) => { syncCalls.push(u); });
  assert.equal(route, "synchronous");
  assert.equal(syncCalls.length, 1);
  assert.equal(syncCalls[0], update);
});

test("routeIncomingMessage enqueues a small active-chat payload and returns without running the LLM path synchronously", async () => {
  const db = createFakeDb({ activeUsers: ["777"] });
  const sent = [];
  const env = {
    DB: db,
    TELEGRAM_BOT_TOKEN: "token",
    CHAT_QUEUE: { send: async (body) => { sent.push(body); } }
  };
  const update = makeUpdate({
    text: "تصویر را بررسی کن",
    photo: [{ file_id: "AgAC_photo_id", file_unique_id: "u", width: 100, height: 100, file_size: 900 }]
  });
  const syncCalls = [];

  const route = await routeIncomingMessage(env, update, (u) => { syncCalls.push(u); });
  assert.equal(route, "enqueued");
  assert.equal(syncCalls.length, 0);
  assert.equal(sent.length, 1);
  const payload = sent[0];
  assert.equal(payload.updateId, 9001);
  assert.equal(payload.chatId, 777);
  assert.equal(payload.userId, 777);
  assert.equal(payload.message.text, "تصویر را بررسی کن");
  assert.equal(payload.message.photo[0].file_id, "AgAC_photo_id");
  assert.ok(!JSON.stringify(payload).includes("base64"));
  assert.ok(chatQueuePayloadByteLength(payload) < 128 * 1024);
});

test("routeIncomingMessage keeps commands synchronous even when the queue is available", async () => {
  const db = createFakeDb({ activeUsers: ["777"] });
  const sent = [];
  const env = {
    DB: db,
    TELEGRAM_BOT_TOKEN: "token",
    CHAT_QUEUE: { send: async (body) => { sent.push(body); } }
  };
  const syncCalls = [];
  const route = await routeIncomingMessage(env, makeUpdate({ text: "/start" }), (u) => { syncCalls.push(u); });
  assert.equal(route, "synchronous");
  assert.equal(sent.length, 0);
  assert.equal(syncCalls.length, 1);
});

test("routeIncomingMessage falls back synchronously if the queue send fails", async () => {
  const db = createFakeDb({ activeUsers: ["777"] });
  const env = {
    DB: db,
    TELEGRAM_BOT_TOKEN: "token",
    CHAT_QUEUE: { send: async () => { throw new Error("queue unavailable"); } }
  };
  const syncCalls = [];
  const route = await withSilencedConsole(() =>
    routeIncomingMessage(env, makeUpdate(), (u) => { syncCalls.push(u); })
  );
  assert.equal(route, "synchronous");
  assert.equal(syncCalls.length, 1);
});

test("claimChatUpdate atomically claims an update_id once and skips duplicates", async () => {
  const db = createFakeDb();
  assert.equal(await claimChatUpdate(db, 1234, 777, 100), true);
  assert.equal(await claimChatUpdate(db, 1234, 777, 200), false);
  assert.equal(db.processed.get(1234).status, "processing");
  assert.equal(db.processed.get(1234).chat_id, 777);
  assert.equal(db.processed.get(1234).created_at, 100);
  assert.equal(db.processed.get(1234).updated_at, 100);

  // Only an explicitly failed row can be reclaimed (for the single retry).
  db.processed.get(1234).status = "failed";
  assert.equal(await claimChatUpdate(db, 1234, 777, 300), true);
  assert.equal(db.processed.get(1234).status, "processing");
  assert.equal(db.processed.get(1234).updated_at, 300);
});

test("consumer claims update_id once and skips duplicate deliveries without calling the LLM again", async () => {
  const db = createFakeDb();
  const env = { DB: db, TELEGRAM_BOT_TOKEN: "secret-token" };
  const payload = makePayload();
  const llmCalls = [];
  const deps = {
    handleMessage: async (update, queuedEnv, tg, ctx, origin) => {
      llmCalls.push({ update, token: tg.token, origin, ctx });
    },
    createTelegram: (token) => ({ token }),
    now: () => 5000,
    origin: "https://origin.example"
  };

  const first = makeQueueMessage(payload);
  const secondSameBatch = makeQueueMessage(payload);
  const firstSummary = await processChatQueueBatch({ messages: [first, secondSameBatch] }, env, { marker: "ctx" }, deps);
  assert.deepEqual(firstSummary, { processed: 1, duplicates: 1, failed: 0, dropped: 0 });
  assert.equal(llmCalls.length, 1);
  assert.equal(first.calls.ack, 1);
  assert.equal(secondSameBatch.calls.ack, 1);
  assert.equal(first.calls.retry, 0);
  assert.equal(db.processed.get(9001).status, "done");

  // A later duplicate delivery (e.g. queue at-least-once redelivery) is a no-op.
  const third = makeQueueMessage(payload);
  const secondSummary = await processChatQueueBatch({ messages: [third] }, env, { marker: "ctx" }, deps);
  assert.deepEqual(secondSummary, { processed: 0, duplicates: 1, failed: 0, dropped: 0 });
  assert.equal(llmCalls.length, 1);
  assert.equal(third.calls.ack, 1);
  assert.equal(third.calls.retry, 0);

  // The consumer reconstructs the Telegram update and passes the bot token/origin.
  assert.equal(llmCalls[0].update.update_id, 9001);
  assert.equal(llmCalls[0].update.message.chat.id, 777);
  assert.equal(llmCalls[0].update.message.text, "سلام، این یک پیام آزمایشی است");
  assert.equal(llmCalls[0].token, "secret-token");
  assert.equal(llmCalls[0].origin, "https://origin.example");
});

test("consumer re-checks (does not ack) a delivery whose update_id is freshly processing", async () => {
  const db = createFakeDb();
  db.processed.set(9001, { chat_id: 777, status: "processing", created_at: 1, updated_at: 1 });
  const env = { DB: db, TELEGRAM_BOT_TOKEN: "token" };
  let llmCalls = 0;
  const msg = makeQueueMessage(makePayload());
  const summary = await withSilencedConsole(() => processChatQueueBatch(
    { messages: [msg] },
    env,
    {},
    { handleMessage: async () => { llmCalls++; }, createTelegram: () => ({}), now: () => 2 }
  ));
  assert.deepEqual(summary, { processed: 0, duplicates: 1, failed: 0, dropped: 0 });
  assert.equal(llmCalls, 0);
  // Not acked: if the owner was killed, a later redelivery must be able to
  // reclaim the stale row instead of the message being lost as a duplicate.
  assert.equal(msg.calls.ack, 0);
  assert.equal(msg.calls.retry, 1);
  assert.equal(db.processed.get(9001).status, "processing");
});

test("consumer reclaims a stale processing row left by a killed invocation", async () => {
  const db = createFakeDb();
  // Heartbeat stopped long ago: previous invocation died (exceededCpu)
  // before marking done/failed.
  db.processed.set(9001, { chat_id: 777, status: "processing", created_at: 1, updated_at: 1 });
  const env = { DB: db, TELEGRAM_BOT_TOKEN: "token" };
  let llmCalls = 0;
  const msg = makeQueueMessage(makePayload(), { attempts: 2 });
  const summary = await withSilencedConsole(() => processChatQueueBatch(
    { messages: [msg] },
    env,
    {},
    {
      handleMessage: async () => { llmCalls++; },
      createTelegram: () => ({}),
      now: () => 1 + 121_000
    }
  ));
  assert.deepEqual(summary, { processed: 1, duplicates: 0, failed: 0, dropped: 0 });
  assert.equal(llmCalls, 1, "the lost message is processed, not dropped");
  assert.equal(msg.calls.ack, 1);
  assert.equal(db.processed.get(9001).status, "done");
});

test("consumer streams the reply through the Telegram editor and acks after the handler completes", async () => {
  const encoder = new TextEncoder();
  const sse =
    "data: " + JSON.stringify({ choices: [{ delta: { content: "سلام " } }] }) + "\n\n" +
    "data: " + JSON.stringify({ choices: [{ delta: { content: "دنیا" }, finish_reason: "stop" }] }) + "\n\n" +
    "data: [DONE]\n\n";
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sse));
      controller.close();
    }
  }), { headers: { "content-type": "text/event-stream" } });

  const db = createFakeDb();
  const env = { DB: db, TELEGRAM_BOT_TOKEN: "token" };
  const edits = [];
  const acksSeenInsideHandler = [];
  let ackCount = 0;
  const msg = {
    body: makePayload({ text: "سلام" }),
    attempts: 1,
    ack() { ackCount++; },
    retry() { assert.fail("retry should not be called on success"); }
  };
  const fakeTelegram = {
    token: "token",
    sent: [],
    async sendMessage(chatId, text) {
      this.sent.push({ chatId, text });
      return { message_id: 1 };
    },
    async editMessageText(chatId, messageId, text) {
      edits.push({ chatId, messageId, text });
    }
  };
  let seenUpdate;
  let seenOrigin;

  const summary = await processChatQueueBatch({ messages: [msg] }, env, {}, {
    createTelegram: (token) => ({ ...fakeTelegram, token }),
    origin: "https://queue.internal",
    now: () => 10_000,
    handleMessage: async (update, queuedEnv, tg, ctx, origin) => {
      seenUpdate = update;
      seenOrigin = origin;
      acksSeenInsideHandler.push(ackCount);
      await tg.sendMessage(update.message.chat.id, "⏳ Waiting for the model...");
      const state = { visibleText: "" };
      const editor = new ThrottledMessageEditor(
        async (text) => { await tg.editMessageText(update.message.chat.id, 1, text); },
        10
      );
      const reply = await generateTextReply(
        "litellm",
        "https://proxy.example.com/v1",
        "key",
        "test-alias",
        [{ role: "user", content: update.message.text }],
        "fa",
        4096,
        420_000,
        undefined,
        false,
        false,
        {
          stream: true,
          onDelta: (delta) => {
            state.visibleText += delta;
            editor.update(state.visibleText);
          }
        }
      );
      await editor.flush(reply.text);
    }
  });

  assert.deepEqual(summary, { processed: 1, duplicates: 0, failed: 0, dropped: 0 });
  assert.equal(seenUpdate.update_id, 9001);
  assert.equal(seenOrigin, "https://queue.internal");
  assert.deepEqual(acksSeenInsideHandler, [0], "message must be acked only after the reply finishes");
  assert.equal(ackCount, 1);
  assert.ok(edits.length >= 1);
  assert.equal(edits.at(-1).text, "سلام دنیا");
  assert.equal(edits.at(-1).chatId, 777);
  assert.equal(edits.at(-1).messageId, 1);
  assert.equal(db.processed.get(9001).status, "done");
});

test("consumer acks invalid payloads and never calls the handler", async () => {
  const db = createFakeDb();
  const env = { DB: db, TELEGRAM_BOT_TOKEN: "token" };
  let llmCalls = 0;
  const msg = makeQueueMessage({ nonsense: true });
  const summary = await withSilencedConsole(() => processChatQueueBatch(
    { messages: [msg] },
    env,
    {},
    { handleMessage: async () => { llmCalls++; }, createTelegram: () => ({}) }
  ));
  assert.deepEqual(summary, { processed: 0, duplicates: 0, failed: 0, dropped: 1 });
  assert.equal(msg.calls.ack, 1);
  assert.equal(msg.calls.retry, 0);
  assert.equal(llmCalls, 0);
});

test("consumer retries a failed delivery once and then acks it cleanly", async () => {
  const db = createFakeDb();
  const env = { DB: db, TELEGRAM_BOT_TOKEN: "token" };
  const payload = makePayload();
  let llmCalls = 0;
  const deps = {
    handleMessage: async () => { llmCalls++; throw new Error("transient infrastructure error"); },
    createTelegram: () => ({}),
    now: () => 20_000
  };

  const firstAttempt = makeQueueMessage(payload, { attempts: 1 });
  const firstSummary = await withSilencedConsole(() => processChatQueueBatch({ messages: [firstAttempt] }, env, {}, deps));
  assert.deepEqual(firstSummary, { processed: 0, duplicates: 0, failed: 1, dropped: 0 });
  assert.equal(firstAttempt.calls.retry, 1);
  assert.deepEqual(firstAttempt.calls.retryOptions[0], { delaySeconds: CHAT_QUEUE_RETRY_DELAY_SECONDS });
  assert.equal(firstAttempt.calls.ack, 0);
  assert.equal(db.processed.get(9001).status, "failed");

  // The retry reclaims the failed row and runs once more; after the final attempt it is acked.
  const secondAttempt = makeQueueMessage(payload, { attempts: 2 });
  const secondSummary = await withSilencedConsole(() => processChatQueueBatch({ messages: [secondAttempt] }, env, {}, deps));
  assert.deepEqual(secondSummary, { processed: 0, duplicates: 0, failed: 1, dropped: 0 });
  assert.equal(llmCalls, 2);
  assert.equal(secondAttempt.calls.retry, 0);
  assert.equal(secondAttempt.calls.ack, 1);
  assert.equal(db.processed.get(9001).status, "failed");
});

test("a failed delivery that succeeds on retry is marked done and acked", async () => {
  const db = createFakeDb();
  const env = { DB: db, TELEGRAM_BOT_TOKEN: "token" };
  const payload = makePayload();
  let attemptNumber = 0;
  const deps = {
    handleMessage: async () => {
      attemptNumber++;
      if (attemptNumber === 1) throw new Error("temporary Telegram failure");
    },
    createTelegram: () => ({}),
    now: () => 30_000
  };

  const first = makeQueueMessage(payload, { attempts: 1 });
  await withSilencedConsole(() => processChatQueueBatch({ messages: [first] }, env, {}, deps));
  assert.equal(first.calls.retry, 1);

  const second = makeQueueMessage(payload, { attempts: 2 });
  const summary = await processChatQueueBatch({ messages: [second] }, env, {}, deps);
  assert.deepEqual(summary, { processed: 1, duplicates: 0, failed: 0, dropped: 0 });
  assert.equal(attemptNumber, 2);
  assert.equal(second.calls.ack, 1);
  assert.equal(db.processed.get(9001).status, "done");
});

function updateWithId(updateId, overrides = {}) {
  const update = makeUpdate(overrides);
  update.update_id = updateId;
  return update;
}

test("routeIncomingMessage enqueues /image without an active chat and deduplicates it", async () => {
  const db = createFakeDb();
  const sent = [];
  const notices = [];
  const env = {
    DB: db,
    TELEGRAM_BOT_TOKEN: "token",
    CHAT_QUEUE: { send: async (body) => { sent.push(body); } }
  };
  const update = updateWithId(9101, {text: "/image یک شهر آینده‌نگر در شب" });
  const options = { now: () => 1_800_000_000_000, notify: async (chatId, text) => { notices.push({ chatId, text }); } };

  const route = await routeIncomingMessage(env, update, () => {
    assert.fail("/image must not run synchronously when the queue is available");
  }, options);
  assert.equal(route, "enqueued");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].updateId, 9101);
  assert.equal(sent[0].message.text, "/image یک شهر آینده‌نگر در شب");
  assert.equal(db.processed.get(9101).status, "queued");
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /صف/);

  const duplicate = await routeIncomingMessage(env, update, () => {
    assert.fail("duplicate /image must not run synchronously");
  }, options);
  assert.equal(duplicate, "duplicate");
  assert.equal(sent.length, 1, "duplicate /image must not be enqueued twice");
});

test("image rate limit allows 3 per minute, then blocks without touching the chat bucket", async () => {
  const db = createFakeDb({ activeUsers: ["777"] });
  const sent = [];
  const notices = [];
  const env = {
    DB: db,
    TELEGRAM_BOT_TOKEN: "token",
    CHAT_QUEUE: { send: async (body) => { sent.push(body); } }
  };
  const options = { now: () => 1_800_000_000_000, notify: async (chatId, text) => { notices.push({ chatId, text }); } };

  for (let i = 0; i < 3; i++) {
    const route = await routeIncomingMessage(
      env,
      updateWithId(9200 + i, {text: "/image منظره " + i }),
      () => { assert.fail("queued /image must not run synchronously"); },
      options
    );
    assert.equal(route, "enqueued");
  }
  const blocked = await routeIncomingMessage(
    env,
    updateWithId(9210, {text: "/image یکی دیگر" }),
    () => { assert.fail("rate-limited /image must not run synchronously"); },
    options
  );
  assert.equal(blocked, "rate_limited");
  assert.equal(sent.length, 3, "rate-limited /image must not be enqueued");
  assert.equal(db.processed.get(9210).status, "rate_limited");
  assert.ok(notices.some((notice) => /ساخت تصویر/.test(notice.text) && /60 ثانیه/.test(notice.text)));

  // The chat bucket is separate: a normal active-chat message still passes.
  const chatRoute = await routeIncomingMessage(
    env,
    updateWithId(9211, {text: "سلام" }),
    () => { assert.fail("queued chat must not run synchronously"); },
    options
  );
  assert.equal(chatRoute, "enqueued");
  assert.equal(sent.length, 4);
});

test("/image never falls back to the synchronous path when the queue is absent or fails", async () => {
  for (const env of [
    { DB: createFakeDb(), TELEGRAM_BOT_TOKEN: "token" },
    {
      DB: createFakeDb(),
      TELEGRAM_BOT_TOKEN: "token",
      CHAT_QUEUE: { send: async () => { throw new Error("queue unavailable"); } }
    }
  ]) {
    const notices = [];
    const route = await withSilencedConsole(() => routeIncomingMessage(
      env,
      updateWithId(9301, {text: "/image یک گربه" }),
      () => { assert.fail("/image must not run synchronously without the queue"); },
      { now: () => 1_800_000_000_000, notify: async (chatId, text) => { notices.push({ chatId, text }); } }
    ));
    assert.equal(route, "queue_unavailable");
    assert.equal(env.DB.processed.get(9301).status, "failed");
    assert.equal(notices.length, 1);
    assert.match(notices[0].text, /صف ساخت تصویر/);
  }
});

test("empty /image and setup-flow /image stay synchronous and consume no image quota", async () => {
  const db = createFakeDb({ sessions: { 778: "awaiting_key" } });
  const sent = [];
  const env = {
    DB: db,
    TELEGRAM_BOT_TOKEN: "token",
    CHAT_QUEUE: { send: async (body) => { sent.push(body); } }
  };
  const syncCalls = [];
  const options = { now: () => 1_800_000_000_000, notify: async () => {} };

  assert.equal(
    await routeIncomingMessage(env, updateWithId(9401, {text: "/image" }), (u) => { syncCalls.push(u); }, options),
    "synchronous"
  );
  assert.equal(
    await routeIncomingMessage(
      env,
      updateWithId(9402, {from: { id: 778 }, chat: { id: 778, type: "private" }, text: "/image یک گربه" }),
      (u) => { syncCalls.push(u); },
      options
    ),
    "synchronous"
  );
  assert.equal(sent.length, 0);
  assert.equal(syncCalls.length, 2);
  assert.equal(db.rateLimits.size, 0, "synchronous /image replies must not consume image quota");
});

test("image mode: plain text is queued as an image request, not chat", async () => {
  const db = createFakeDb({ activeUsers: ["777"], imageModeUsers: ["777"] });
  const sent = [];
  const notices = [];
  const env = {
    DB: db,
    TELEGRAM_BOT_TOKEN: "token",
    CHAT_QUEUE: { send: async (body) => { sent.push(body); } }
  };
  const options = { now: () => 1_800_000_000_000, notify: async (chatId, text) => { notices.push({ chatId, text }); } };
  const route = await routeIncomingMessage(
    env,
    updateWithId(9501, { text: "یک عکس از یک موز روی آب یخی بساز" }),
    () => { assert.fail("image-mode text must not run synchronously"); },
    options
  );
  assert.equal(route, "enqueued");
  assert.equal(sent.length, 1);
  assert.ok(notices.some((n) => /صف/.test(n.text)), "queued-image notice expected");
  assert.ok([...db.rateLimits.values()].some((r) => r.kind === "image"), "image rate-limit bucket expected");
  assert.ok(![...db.rateLimits.values()].some((r) => r.kind === "chat"), "chat bucket must stay untouched");
});

test("image mode off: plain text goes back to chat queue", async () => {
  const db = createFakeDb({ activeUsers: ["777"] });
  const sent = [];
  const env = {
    DB: db,
    TELEGRAM_BOT_TOKEN: "token",
    CHAT_QUEUE: { send: async (body) => { sent.push(body); } }
  };
  const route = await routeIncomingMessage(
    env,
    updateWithId(9502, { text: "سلام، خوبی؟" }),
    () => { assert.fail("active chat must be queued"); },
    { now: () => 1_800_000_000_000, notify: async () => {} }
  );
  assert.equal(route, "enqueued");
  assert.ok([...db.rateLimits.values()].some((r) => r.kind === "chat"));
  assert.ok(![...db.rateLimits.values()].some((r) => r.kind === "image"));
});

test("image mode: commands and setup-flow text are never image prompts", async () => {
  const db = createFakeDb({
    activeUsers: ["777", "778"],
    imageModeUsers: ["777", "778"],
    sessions: { 778: "awaiting_key" }
  });
  const sent = [];
  const syncCalls = [];
  const env = {
    DB: db,
    TELEGRAM_BOT_TOKEN: "token",
    CHAT_QUEUE: { send: async (body) => { sent.push(body); } }
  };
  const options = { now: () => 1_800_000_000_000, notify: async () => {} };
  for (const [id, text] of [[9511, "/start"], [9512, "/exit"]]) {
    const route = await routeIncomingMessage(env, updateWithId(id, { text }), (u) => { syncCalls.push(u); }, options);
    assert.equal(route, "synchronous", text + " must stay synchronous in image mode");
  }
  const keyRoute = await routeIncomingMessage(
    env,
    updateWithId(9514, { from: { id: 778 }, chat: { id: 778, type: "private" }, text: "sk-some-key-value" }),
    (u) => { syncCalls.push(u); },
    options
  );
  assert.equal(keyRoute, "synchronous", "setup-flow key entry must stay synchronous");
  // An unknown slash command may still reach the chat model, but it must
  // never consume image quota or be treated as an image prompt.
  const helpRoute = await routeIncomingMessage(
    env, updateWithId(9515, { text: "/help" }), (u) => { syncCalls.push(u); }, options
  );
  assert.ok(["enqueued", "synchronous"].includes(helpRoute));
  assert.ok(![...db.rateLimits.values()].some((r) => r.kind === "image"), "no image quota may be consumed");
});
