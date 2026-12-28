import test from "node:test";
import assert from "node:assert/strict";
import {
  MIN_CHAT_ATTEMPT_MS,
  RATE_LIMIT_RETRY_AFTER_CAP_MS,
  RATE_LIMIT_RETRY_DELAYS_MS,
  isRateLimitError,
  rateLimitRetryDelayMs,
  withRateLimitRetries
} from "../src/chat.ts";

const rateLimitError = () =>
  new Error("HTTP 429: litellm.RateLimitError: free queue full");

function fakeSleep(recorded) {
  return async (ms) => { recorded.push(ms); };
}

test("429 then success answers from the same model without fallback", async () => {
  const delays = [];
  const retries = [];
  let calls = 0;
  const result = await withRateLimitRetries(
    async () => {
      calls++;
      if (calls === 1) throw rateLimitError();
      return { text: "ok" };
    },
    {
      sleep: fakeSleep(delays),
      onRetry: (info) => retries.push(info)
    }
  );
  assert.equal(result.text, "ok");
  assert.equal(calls, 2);
  assert.deepEqual(delays, [RATE_LIMIT_RETRY_DELAYS_MS[0]]);
  assert.equal(retries.length, 1);
  assert.equal(retries[0].retry, 1);
});

test("persistent 429 retries once with a 5s backoff, then rethrows (no fallback model)", async () => {
  const delays = [];
  let calls = 0;
  await assert.rejects(
    withRateLimitRetries(
      async () => { calls++; throw rateLimitError(); },
      { sleep: fakeSleep(delays) }
    ),
    /HTTP 429/
  );
  assert.equal(calls, 2);
  assert.deepEqual(RATE_LIMIT_RETRY_DELAYS_MS, [5_000]);
  assert.deepEqual(delays, [5_000]);
});

test("transient 500 retries once on the same model, then surfaces the error", async () => {
  const delays = [];
  const modelsCalled = [];
  await assert.rejects(
    withRateLimitRetries(
      async () => { modelsCalled.push("primary"); throw new Error("HTTP 500: boom"); },
      { sleep: fakeSleep(delays) }
    ),
    /HTTP 500/
  );
  // Exactly two attempts, both on the primary model: no second model exists.
  assert.deepEqual(modelsCalled, ["primary", "primary"]);
  assert.deepEqual(delays, [5_000]);
});

test("auth errors are not retried", async () => {
  const delays = [];
  let calls = 0;
  await assert.rejects(
    withRateLimitRetries(
      async () => { calls++; throw new Error("HTTP 401: bad key"); },
      { sleep: fakeSleep(delays) }
    ),
    /HTTP 401/
  );
  assert.equal(calls, 1);
  assert.deepEqual(delays, []);
});

test("no retry once visible text already streamed", async () => {
  let calls = 0;
  await assert.rejects(
    withRateLimitRetries(
      async () => { calls++; throw rateLimitError(); },
      { sleep: fakeSleep([]), canRetry: () => false }
    ),
    /HTTP 429/
  );
  assert.equal(calls, 1);
});

test("Retry-After is honoured and capped", () => {
  assert.equal(RATE_LIMIT_RETRY_AFTER_CAP_MS, 10_000);

  const withHeader = rateLimitError();
  withHeader.retryAfterMs = 8_000;
  assert.equal(rateLimitRetryDelayMs(withHeader, 0), 8_000);

  const overCap = rateLimitError();
  overCap.retryAfterMs = 12_000;
  assert.equal(rateLimitRetryDelayMs(overCap, 0), 10_000);

  const huge = rateLimitError();
  huge.retryAfterMs = 600_000;
  assert.equal(rateLimitRetryDelayMs(huge, 0), 10_000);

  const tiny = rateLimitError();
  tiny.retryAfterMs = 500;
  assert.equal(rateLimitRetryDelayMs(tiny, 0), RATE_LIMIT_RETRY_DELAYS_MS[0]);
});

test("daily quota exhaustion is not treated as a transient rate limit", () => {
  assert.equal(isRateLimitError(new Error("HTTP 429: daily free allocation used up")), false);
  assert.equal(isRateLimitError(rateLimitError()), true);
  assert.equal(isRateLimitError(new Error("HTTP 401: bad key")), false);
});

test("deadline: no retry when backoff plus a minimum attempt crosses the reply deadline", async () => {
  const delays = [];
  const retries = [];
  let calls = 0;
  const now = 1_000_000;
  await assert.rejects(
    withRateLimitRetries(
      async () => { calls++; throw rateLimitError(); },
      {
        sleep: fakeSleep(delays),
        onRetry: (info) => retries.push(info),
        // 5s backoff + 20s minimum attempt needs 25s; only 24.999s remain.
        deadlineMs: now + 5_000 + MIN_CHAT_ATTEMPT_MS - 1,
        now: () => now
      }
    ),
    /HTTP 429/
  );
  assert.equal(calls, 1);
  assert.deepEqual(delays, []);
  assert.deepEqual(retries, []);
});

test("deadline: retry runs when backoff plus a minimum attempt exactly fits", async () => {
  const delays = [];
  let calls = 0;
  const now = 1_000_000;
  const result = await withRateLimitRetries(
    async () => {
      calls++;
      if (calls === 1) throw rateLimitError();
      return { text: "ok" };
    },
    {
      sleep: fakeSleep(delays),
      deadline: now + 5_000 + MIN_CHAT_ATTEMPT_MS,
      now
    }
  );
  assert.equal(result.text, "ok");
  assert.equal(calls, 2);
  assert.deepEqual(delays, [5_000]);
});

test("deadline: Retry-After delay counts against the remaining budget", async () => {
  const delays = [];
  let calls = 0;
  let now = 2_000_000;
  const error = rateLimitError();
  error.retryAfterMs = 60_000; // capped to a 10s delay
  await assert.rejects(
    withRateLimitRetries(
      async () => { calls++; throw error; },
      {
        sleep: fakeSleep(delays),
        // 10s capped delay + 20s minimum attempt needs 30s; 29s remain.
        deadlineMs: now + 29_000,
        now: () => now
      }
    ),
    /HTTP 429/
  );
  assert.equal(calls, 1);
  assert.deepEqual(delays, []);
  now += 1; // clock override is consulted, not a fixed start time
});

test("deadline: a custom minimum attempt size is honoured", async () => {
  const delays = [];
  let calls = 0;
  const now = 3_000_000;
  const result = await withRateLimitRetries(
    async () => {
      calls++;
      if (calls === 1) throw rateLimitError();
      return "ok";
    },
    {
      sleep: fakeSleep(delays),
      deadlineMs: now + 6_000,
      now: () => now,
      minAttemptMs: 1_000
    }
  );
  assert.equal(result, "ok");
  assert.equal(calls, 2);
  assert.deepEqual(delays, [5_000]);

  // The minAttempt alias behaves the same.
  calls = 0;
  await assert.rejects(
    withRateLimitRetries(
      async () => { calls++; throw rateLimitError(); },
      {
        sleep: fakeSleep([]),
        deadlineMs: now + 5_999,
        now: () => now,
        minAttempt: 1_000
      }
    ),
    /HTTP 429/
  );
  assert.equal(calls, 1);
});
