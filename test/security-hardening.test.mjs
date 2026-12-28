import test from "node:test";
import assert from "node:assert/strict";
import {
  CHAT_RATE_LIMIT_LONG_WINDOW_MAX,
  CHAT_RATE_LIMIT_LONG_WINDOW_SECONDS,
  CHAT_RATE_LIMIT_SHORT_WINDOW_MAX,
  CHAT_RATE_LIMIT_SHORT_WINDOW_SECONDS,
  buildRateLimitNotice,
  consumeChatRateLimit,
  consumeImageRateLimit,
  IMAGE_RATE_LIMIT_LONG_WINDOW_MAX,
  IMAGE_RATE_LIMIT_SHORT_WINDOW_MAX
} from "../src/rate-limit.ts";
import {
  API_KEY_SESSION_TTL_MS,
  isUserSessionExpired,
  resolveUserSetupSession
} from "../src/session.ts";
import { PROCESSED_UPDATE_RETENTION_MS, cleanupStaleState } from "../src/cleanup.ts";
import {
  CHAT_UPDATE_STATUS_DONE,
  CHAT_UPDATE_STATUS_PROCESSING,
  CHAT_UPDATE_STATUS_QUEUED,
  CHAT_UPDATE_STATUS_RATE_LIMITED,
  claimChatUpdate,
  claimWebhookUpdate,
  reserveQueuedChatUpdate,
  routeIncomingMessage
} from "../src/chat-queue.ts";

function createHardeningDb({ sessions = {}, activeUsers = [], languages = {} } = {}) {
  const processed = new Map();
  const rateLimits = new Map();
  const sessionMap = new Map();
  for (const [key, value] of Object.entries(sessions)) {
    sessionMap.set(String(key), typeof value === "string"
      ? { step: value, provider: "openai", baseUrl: "https://api.openai.com/v1", updatedAt: new Date().toISOString() }
      : value);
  }
  const active = new Set(activeUsers.map(String));

  function execute(sql, args) {
    if (sql.includes("SELECT step FROM user_sessions WHERE telegram_id=?")) {
      const row = sessionMap.get(String(args[0]));
      return { first: row ? { step: row.step } : null };
    }
    if (sql.includes("SELECT step, provider, base_url AS baseUrl, updated_at AS updatedAt FROM user_sessions")) {
      const row = sessionMap.get(String(args[0]));
      return {
        first: row
          ? { step: row.step, provider: row.provider, baseUrl: row.baseUrl ?? null, updatedAt: row.updatedAt ?? null }
          : null
      };
    }
    if (sql.includes("DELETE FROM user_sessions WHERE telegram_id=?")) {
      const deleted = sessionMap.delete(String(args[0])) ? 1 : 0;
      return { run: { meta: { changes: deleted } } };
    }
    if (sql.includes("SELECT COALESCE(p.language, u.language, 'fa') AS language FROM users")) {
      const language = languages[String(args[0])] ?? "fa";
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
        if (row.telegram_user_id !== userId) continue;
        if (kind !== undefined && row.kind !== kind) continue;
        results.push({
          window_seconds: row.window_seconds,
          window_start: row.window_start,
          count: row.count
        });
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
    if (sql.includes("DELETE FROM user_rate_limits WHERE window_start + (window_seconds * 1000) <= ?")) {
      const cutoff = args[0];
      let changes = 0;
      for (const [key, row] of [...rateLimits.entries()]) {
        if (row.window_start + row.window_seconds * 1000 <= cutoff) {
          rateLimits.delete(key);
          changes++;
        }
      }
      return { run: { meta: { changes } } };
    }
    if (sql.includes("INSERT OR IGNORE INTO processed_chat_updates")) {
      const [updateId, chatId, status, leaseToken, createdAt, updatedAt] = args;
      if (processed.has(updateId)) return { run: { meta: { changes: 0 } } };
      processed.set(updateId, {
        chat_id: chatId,
        status,
        lease_token: leaseToken ?? null,
        reply_stage: null,
        created_at: createdAt,
        updated_at: updatedAt
      });
      return { run: { meta: { changes: 1 } } };
    }
    if (sql.includes("status IN ('queued','failed')")) {
      const [leaseToken, updatedAt, updateId] = args;
      const row = processed.get(updateId);
      if (!row || !["queued", "failed"].includes(row.status)) return { run: { meta: { changes: 0 } } };
      row.status = CHAT_UPDATE_STATUS_PROCESSING;
      row.lease_token = leaseToken;
      row.updated_at = updatedAt;
      return { run: { meta: { changes: 1 } } };
    }
    if (sql.includes("status='processing' AND updated_at<=?")) {
      const [leaseToken, updatedAt, updateId, staleBefore] = args;
      const row = processed.get(updateId);
      if (!row || row.status !== "processing" || row.updated_at > staleBefore) {
        return { run: { meta: { changes: 0 } } };
      }
      row.lease_token = leaseToken;
      row.updated_at = updatedAt;
      return { run: { meta: { changes: 1 } } };
    }
    if (sql.includes("SELECT status, reply_stage FROM processed_chat_updates")) {
      const row = processed.get(args[0]);
      return { first: row ? { status: row.status, reply_stage: row.reply_stage ?? null } : null };
    }
    if (sql.includes("SELECT reply_stage FROM processed_chat_updates")) {
      const row = processed.get(args[0]);
      return { first: row ? { reply_stage: row.reply_stage ?? null } : null };
    }
    if (sql.includes("SET reply_stage=?")) {
      const [stage, updatedAt, updateId] = args;
      const row = processed.get(updateId);
      if (!row) return { run: { meta: { changes: 0 } } };
      const current = row.reply_stage ?? null;
      const allowed = current === null ||
        (current === "generated" && ["sending", "sent"].includes(stage)) ||
        (current === "sending" && stage === "sent");
      if (!allowed) return { run: { meta: { changes: 0 } } };
      row.reply_stage = stage;
      row.updated_at = updatedAt;
      return { run: { meta: { changes: 1 } } };
    }
    if (sql.includes("status='processing' AND lease_token=?")) {
      const [status, updatedAt, updateId, leaseToken] = args;
      const row = processed.get(updateId);
      if (!row || row.status !== "processing" || row.lease_token !== leaseToken) {
        return { run: { meta: { changes: 0 } } };
      }
      row.status = status;
      row.updated_at = updatedAt;
      return { run: { meta: { changes: 1 } } };
    }
    if (sql.includes("WHERE update_id=? AND status='queued'")) {
      const [status, updatedAt, updateId] = args;
      const row = processed.get(updateId);
      if (!row || row.status !== "queued") return { run: { meta: { changes: 0 } } };
      row.status = status;
      row.updated_at = updatedAt;
      return { run: { meta: { changes: 1 } } };
    }
    if (sql.includes("DELETE FROM processed_chat_updates WHERE created_at < ? AND updated_at < ?")) {
      const [cutoffCreated, cutoffUpdated] = args;
      let changes = 0;
      for (const [updateId, row] of [...processed.entries()]) {
        if (row.created_at < cutoffCreated && row.updated_at < cutoffUpdated) {
          processed.delete(updateId);
          changes++;
        }
      }
      return { run: { meta: { changes } } };
    }
    throw new Error("Unexpected SQL in hardening fake DB: " + sql);
  }

  return {
    processed,
    rateLimits,
    sessions: sessionMap,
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

function makeUpdate({ update_id = 9001, ...overrides } = {}) {
  return {
    update_id,
    message: {
      message_id: 12,
      from: { id: 777, first_name: "Lyc", username: "lyc6", language_code: "fa" },
      chat: { id: 777, type: "private" },
      text: "سلام، این یک پیام آزمایشی است",
      ...overrides
    }
  };
}

test("rate-limit defaults stay tunable at the documented personal-bot values", () => {
  assert.equal(CHAT_RATE_LIMIT_SHORT_WINDOW_SECONDS, 60);
  assert.equal(CHAT_RATE_LIMIT_SHORT_WINDOW_MAX, 12);
  assert.equal(CHAT_RATE_LIMIT_LONG_WINDOW_SECONDS, 3600);
  assert.equal(CHAT_RATE_LIMIT_LONG_WINDOW_MAX, 120);
});

test("chat rate limit allows under-limit messages and blocks the 13th per minute with a polite notice and zero queue sends", async () => {
  const t0 = 1_800_000_000_000;
  const db = createHardeningDb({ activeUsers: ["777"], languages: { 777: "fa" } });
  const sent = [];
  const notices = [];
  const env = {
    DB: db,
    TELEGRAM_BOT_TOKEN: "token",
    CHAT_QUEUE: { send: async (body) => { sent.push(body); } }
  };
  const options = {
    now: () => t0,
    notify: async (chatId, text) => { notices.push({ chatId, text }); }
  };

  for (let i = 0; i < 12; i++) {
    const route = await routeIncomingMessage(
      env,
      makeUpdate({ update_id: 5000 + i, text: "پیام " + i }),
      () => { assert.fail("queued chat must not run synchronously"); },
      options
    );
    assert.equal(route, "enqueued");
  }
  assert.equal(sent.length, 12);
  assert.equal(notices.length, 0);

  const blocked = await routeIncomingMessage(
    env,
    makeUpdate({ update_id: 6000, text: "پیام اضافه" }),
    () => { assert.fail("rate-limited message must not call the model synchronously"); },
    options
  );
  assert.equal(blocked, "rate_limited");
  assert.equal(sent.length, 12, "rate-limited message must not be enqueued");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].chatId, 777);
  assert.equal(notices[0].text, "پیام‌ها خیلی سریع رسیدند. لطفاً 60 ثانیه دیگر دوباره امتحان کن.");
  assert.equal(db.processed.get(6000).status, CHAT_UPDATE_STATUS_RATE_LIMITED);

  // A denied attempt must not extend the block; after the short window a new message passes.
  const stillBlocked = await consumeChatRateLimit(db, "777", t0 + 1_000);
  assert.equal(stillBlocked.allowed, false);
  const afterWindow = await routeIncomingMessage(
    env,
    makeUpdate({ update_id: 7000, text: "بعد از پنجره" }),
    () => { assert.fail("queued chat must not run synchronously"); },
    { now: () => t0 + 60_000, notify: async () => { assert.fail("should not notify after window reset"); } }
  );
  assert.equal(afterWindow, "enqueued");
  assert.equal(sent.length, 13);
});

test("chat rate limit enforces the hourly cap per user independently of the minute window", async () => {
  const t0 = 1_800_000_000_000;
  const db = createHardeningDb();
  for (let minute = 0; minute < 10; minute++) {
    for (let i = 0; i < 12; i++) {
      const decision = await consumeChatRateLimit(db, "777", t0 + minute * 60_000 + i);
      assert.equal(decision.allowed, true, "minute " + minute + " message " + i + " should be allowed");
    }
  }
  const blocked = await consumeChatRateLimit(db, "777", t0 + 10 * 60_000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.limit, 120);
  assert.equal(blocked.windowSeconds, 3600);
  assert.equal(blocked.retryAfterSeconds, 50 * 60);

  // Repeating while blocked leaves the counters untouched.
  const again = await consumeChatRateLimit(db, "777", t0 + 10 * 60_000 + 1_000);
  assert.equal(again.allowed, false);
  assert.equal(db.rateLimits.get("777:chat:3600").count, 120);

  // Another Telegram user has an independent bucket.
  const otherUser = await consumeChatRateLimit(db, "888", t0 + 10 * 60_000);
  assert.equal(otherUser.allowed, true);
});

test("rate limit also blocks synchronous AI chat when CHAT_QUEUE is absent", async () => {
  const t0 = 1_800_000_000_000;
  const db = createHardeningDb({ activeUsers: ["777"], languages: { 777: "en" } });
  const env = { DB: db, TELEGRAM_BOT_TOKEN: "token" };
  const syncCalls = [];
  const notices = [];
  const options = {
    now: () => t0,
    notify: async (chatId, text) => { notices.push({ chatId, text }); }
  };
  for (let i = 0; i < 12; i++) {
    const route = await routeIncomingMessage(
      env,
      makeUpdate({ update_id: 8000 + i }),
      () => { syncCalls.push(i); },
      options
    );
    assert.equal(route, "synchronous");
  }
  assert.equal(syncCalls.length, 12);
  const blocked = await routeIncomingMessage(
    env,
    makeUpdate({ update_id: 9000 }),
    () => { assert.fail("sync runner must not run when rate limited"); },
    options
  );
  assert.equal(blocked, "rate_limited");
  assert.equal(syncCalls.length, 12);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].text, "Too many messages at once. Please try again in 60 seconds.");
});

test("duplicate update_id is skipped quietly for queued chat messages and never enqueued or charged twice", async () => {
  const db = createHardeningDb({ activeUsers: ["777"] });
  const sent = [];
  const env = {
    DB: db,
    CHAT_QUEUE: { send: async (body) => { sent.push(body); } }
  };
  const update = makeUpdate({ update_id: 424242 });
  const first = await routeIncomingMessage(
    env,
    update,
    () => { assert.fail("queued chat must not run synchronously"); },
    { now: () => 1000 }
  );
  const duplicate = await routeIncomingMessage(
    env,
    update,
    () => { assert.fail("duplicate update must not run synchronously"); },
    { now: () => 1500 }
  );
  assert.equal(first, "enqueued");
  assert.equal(duplicate, "duplicate");
  assert.equal(sent.length, 1);
  assert.equal(db.processed.get(424242).status, CHAT_UPDATE_STATUS_QUEUED);
  assert.equal(db.rateLimits.get("777:chat:60").count, 1, "duplicate must not consume another rate-limit slot");

  // The queue consumer promotes the webhook reservation once (minting a
  // lease token); a redelivery is skipped with null.
  const leaseToken = await claimChatUpdate(db, 424242, 777, 2000);
  assert.equal(typeof leaseToken, "string");
  assert.equal(db.processed.get(424242).lease_token, leaseToken);
  assert.equal(await claimChatUpdate(db, 424242, 777, 2100), null);
  assert.equal(db.processed.get(424242).status, CHAT_UPDATE_STATUS_PROCESSING);
});

test("duplicate update_id is skipped for synchronous commands such as /start", async () => {
  const db = createHardeningDb();
  const env = { DB: db };
  const runs = [];
  const update = makeUpdate({ update_id: 555, text: "/start" });
  const first = await routeIncomingMessage(env, update, () => { runs.push("first"); }, { now: () => 1000 });
  const duplicate = await routeIncomingMessage(env, update, () => { runs.push("duplicate"); }, { now: () => 1200 });
  assert.equal(first, "synchronous");
  assert.equal(duplicate, "duplicate");
  assert.deepEqual(runs, ["first"]);
  assert.equal(db.processed.get(555).status, CHAT_UPDATE_STATUS_PROCESSING);

  // The same guard marks completion; a repeated delivery afterwards is still ignored.
  assert.equal(await claimWebhookUpdate(db, 555, 777, 1300), null);
  assert.equal(db.processed.get(555).status, CHAT_UPDATE_STATUS_PROCESSING);
});

test("callback updates are claimed by update_id so Telegram retries do not replay button actions", async () => {
  const db = createHardeningDb();
  const first = await claimWebhookUpdate(db, 777001, 777, 1000);
  const retry = await claimWebhookUpdate(db, 777001, 777, 1200);
  assert.equal(typeof first, "string");
  assert.equal(db.processed.get(777001).lease_token, first);
  assert.equal(retry, null);
  assert.equal(db.processed.get(777001).status, CHAT_UPDATE_STATUS_PROCESSING);
  assert.equal(db.processed.get(777001).chat_id, 777);

  // A distinct button press carries a distinct update_id and is processed normally.
  assert.equal(typeof await claimWebhookUpdate(db, 777002, 777, 1300), "string");
  // A queued chat reservation shares the same namespace and cannot be reused.
  assert.equal(await reserveQueuedChatUpdate(db, 777002, 777, 1400), false);
  assert.equal(db.processed.get(777002).status, CHAT_UPDATE_STATUS_PROCESSING);
});

test("cleanupStaleState deletes only stale processed updates and expired rate-limit buckets", async () => {
  const now = 2_000_000_000_000;
  const day = 24 * 60 * 60 * 1000;
  assert.equal(PROCESSED_UPDATE_RETENTION_MS, 7 * day);
  const db = createHardeningDb();
  db.processed.set(1, { chat_id: 10, status: CHAT_UPDATE_STATUS_DONE, created_at: now - 8 * day, updated_at: now - 8 * day });
  db.processed.set(2, { chat_id: 10, status: CHAT_UPDATE_STATUS_DONE, created_at: now - 8 * day, updated_at: now - 1 * day });
  db.processed.set(3, { chat_id: 10, status: CHAT_UPDATE_STATUS_DONE, created_at: now - 6 * day, updated_at: now - 6 * day });
  db.processed.set(4, { chat_id: 10, status: CHAT_UPDATE_STATUS_PROCESSING, created_at: now - 9 * day, updated_at: now - 1 * day });
  db.rateLimits.set("777:60", {
    telegram_user_id: "777", window_seconds: 60, window_start: now - 61_000, count: 3, updated_at: now - 61_000
  });
  db.rateLimits.set("777:3600", {
    telegram_user_id: "777", window_seconds: 3600, window_start: now - 3_400_000, count: 5, updated_at: now - 1000
  });

  const result = await cleanupStaleState(db, now);
  assert.deepEqual(result, { processedUpdatesDeleted: 1, rateLimitBucketsDeleted: 1 });
  assert.equal(db.processed.has(1), false, "row older than 7 days must be deleted");
  assert.equal(db.processed.has(2), true, "recently updated row must be kept");
  assert.equal(db.processed.has(3), true, "recent row must be kept");
  assert.equal(db.processed.has(4), true, "active processing row must be kept");
  assert.equal(db.rateLimits.has("777:60"), false, "expired minute bucket must be deleted");
  assert.equal(db.rateLimits.has("777:3600"), true, "still-active hourly bucket must be kept");
});

test("expired API key entry sessions are rejected and cleared cleanly", async () => {
  const now = Date.parse("2026-12-27T15:00:00.000Z");
  const fresh = new Date(now - 5 * 60_000).toISOString();
  const stale = new Date(now - (API_KEY_SESSION_TTL_MS + 60_000)).toISOString();

  assert.equal(API_KEY_SESSION_TTL_MS, 15 * 60_000);
  assert.equal(isUserSessionExpired(fresh, now), false);
  assert.equal(isUserSessionExpired(stale, now), true);
  assert.equal(isUserSessionExpired(new Date(now - API_KEY_SESSION_TTL_MS).toISOString(), now), false);
  assert.equal(isUserSessionExpired("not-a-date", now), true);

  const db = createHardeningDb();
  db.sessions.set("777", {
    step: "awaiting_key", provider: "openai", baseUrl: "https://api.openai.com/v1", updatedAt: stale
  });
  db.sessions.set("888", {
    step: "awaiting_base_url", provider: "custom", baseUrl: null, updatedAt: fresh
  });

  assert.deepEqual(await resolveUserSetupSession(db, "777", now), { status: "expired" });
  assert.equal(db.sessions.has("777"), false, "expired session must be deleted");
  assert.deepEqual(await resolveUserSetupSession(db, "777", now), { status: "none" });

  const active = await resolveUserSetupSession(db, "888", now);
  assert.equal(active.status, "active");
  assert.equal(active.session.provider, "custom");
  assert.equal(active.session.step, "awaiting_base_url");

  assert.deepEqual(await resolveUserSetupSession(db, "999", now), { status: "none" });
});

test("buildRateLimitNotice gives a short polite message in Persian and English", () => {
  assert.equal(
    buildRateLimitNotice("fa", 45),
    "پیام‌ها خیلی سریع رسیدند. لطفاً 45 ثانیه دیگر دوباره امتحان کن."
  );
  assert.equal(
    buildRateLimitNotice("en", 45),
    "Too many messages at once. Please try again in 45 seconds."
  );
  assert.equal(
    buildRateLimitNotice("fa", 45, "image"),
    "درخواست‌های ساخت تصویر خیلی سریع رسیدند. لطفاً 45 ثانیه دیگر دوباره امتحان کن."
  );
  assert.equal(
    buildRateLimitNotice("en", 45, "image"),
    "Too many image requests at once. Please try again in 45 seconds."
  );
});

test("image rate limit enforces 3/minute and 30/hour in its own bucket", async () => {
  const t0 = 1_800_000_000_000;
  const db = createHardeningDb();
  assert.equal(IMAGE_RATE_LIMIT_SHORT_WINDOW_MAX, 3);
  assert.equal(IMAGE_RATE_LIMIT_LONG_WINDOW_MAX, 30);

  for (let minute = 0; minute < 10; minute++) {
    for (let i = 0; i < 3; i++) {
      const decision = await consumeImageRateLimit(db, "777", t0 + minute * 60_000 + i);
      assert.equal(decision.allowed, true, "minute " + minute + " image " + i + " should be allowed");
    }
    const minuteBlocked = await consumeImageRateLimit(db, "777", t0 + minute * 60_000 + 3);
    assert.equal(minuteBlocked.allowed, false);
    if (minute < 9) {
      assert.equal(minuteBlocked.limit, 3);
      assert.equal(minuteBlocked.windowSeconds, 60);
    }
  }

  const hourBlocked = await consumeImageRateLimit(db, "777", t0 + 10 * 60_000);
  assert.equal(hourBlocked.allowed, false);
  assert.equal(hourBlocked.limit, 30);
  assert.equal(hourBlocked.windowSeconds, 3600);
  assert.equal(db.rateLimits.get("777:image:3600").count, 30);

  // Chat quota is untouched by a full image bucket, and vice versa.
  const chat = await consumeChatRateLimit(db, "777", t0 + 10 * 60_000);
  assert.equal(chat.allowed, true);
  const otherUser = await consumeImageRateLimit(db, "888", t0 + 10 * 60_000);
  assert.equal(otherUser.allowed, true);
});
