import test from "node:test";
import assert from "node:assert/strict";
import {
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

test("persistent 429 retries twice with backoff, then rethrows for fallback", async () => {
  const delays = [];
  let calls = 0;
  await assert.rejects(
    withRateLimitRetries(
      async () => { calls++; throw rateLimitError(); },
      { sleep: fakeSleep(delays) }
    ),
    /HTTP 429/
  );
  assert.equal(calls, 3);
  assert.deepEqual(delays, [...RATE_LIMIT_RETRY_DELAYS_MS]);
});

test("non-429 errors are not retried", async () => {
  const delays = [];
  let calls = 0;
  await assert.rejects(
    withRateLimitRetries(
      async () => { calls++; throw new Error("HTTP 500: boom"); },
      { sleep: fakeSleep(delays) }
    ),
    /HTTP 500/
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
  const withHeader = rateLimitError();
  withHeader.retryAfterMs = 12_000;
  assert.equal(rateLimitRetryDelayMs(withHeader, 0), 12_000);

  const huge = rateLimitError();
  huge.retryAfterMs = 600_000;
  assert.equal(rateLimitRetryDelayMs(huge, 0), 30_000);

  const tiny = rateLimitError();
  tiny.retryAfterMs = 500;
  assert.equal(rateLimitRetryDelayMs(tiny, 0), RATE_LIMIT_RETRY_DELAYS_MS[0]);
});

test("daily quota exhaustion is not treated as a transient rate limit", () => {
  assert.equal(isRateLimitError(new Error("HTTP 429: daily free allocation used up")), false);
  assert.equal(isRateLimitError(rateLimitError()), true);
  assert.equal(isRateLimitError(new Error("HTTP 401: bad key")), false);
});
