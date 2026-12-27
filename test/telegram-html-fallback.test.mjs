import test from "node:test";
import assert from "node:assert/strict";
import {
  TelegramApi,
  TelegramApiError,
  isTelegramParseError
} from "../src/telegram.ts";

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

function jsonTelegram(result) {
  return Response.json(result);
}

test("isTelegramParseError recognizes Telegram HTML parse errors only", () => {
  assert.equal(isTelegramParseError(new TelegramApiError(
    "sendMessage",
    "Bad Request: can't parse entities: Unsupported start tag \"b\" at byte offset 1",
    400
  )), true);
  assert.equal(isTelegramParseError(new TelegramApiError(
    "sendMessage",
    "Bad Request: can't find end of the entity starting at byte offset 12",
    400
  )), true);
  assert.equal(isTelegramParseError(new TelegramApiError(
    "sendMessage",
    "Bad Request: chat not found",
    400
  )), false);
  assert.equal(isTelegramParseError(new TelegramApiError(
    "sendMessage",
    "Too Many Requests: retry after 5",
    429
  )), false);
  assert.equal(isTelegramParseError(new Error("can't parse entities")), false);
});

test("sendMessage retries once as plain text when Telegram rejects HTML entities", async () => {
  const calls = [];
  const api = new TelegramApi("test-token");
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, body });
    if (calls.length === 1) {
      return jsonTelegram({
        ok: false,
        error_code: 400,
        description: "Bad Request: can't parse entities: Unsupported start tag \"span\" at byte offset 3"
      });
    }
    return jsonTelegram({ ok: true, result: { message_id: 11 } });
  };

  const result = await api.sendMessage(
    500,
    "<b>سلام</b> &lt;tag&gt; &amp; <i>متن</i>",
    { inline_keyboard: [[{ text: "ok", callback_data: "ok" }]] },
    "HTML"
  );

  assert.equal(result.message_id, 11);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.parse_mode, "HTML");
  assert.equal(calls[0].body.text, "<b>سلام</b> &lt;tag&gt; &amp; <i>متن</i>");
  assert.equal(calls[1].body.parse_mode, undefined);
  assert.equal(calls[1].body.text, "سلام <tag> & متن");
  assert.deepEqual(calls[1].body.reply_markup, calls[0].body.reply_markup);
});

test("editMessageText with parseMode HTML retries as plain text and caches the fingerprint", async () => {
  const calls = [];
  const api = new TelegramApi("test-token");
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, body });
    if (calls.length === 1) {
      return jsonTelegram({
        ok: false,
        error_code: 400,
        description: "Bad Request: can't parse entities: Unclosed start tag"
      });
    }
    return jsonTelegram({ ok: true, result: { message_id: 77 } });
  };

  const result = await api.editMessageText(
    9001,
    77,
    "<b>پاسخ</b> &amp; &lt;x&gt;",
    undefined,
    { parseMode: "HTML" }
  );
  assert.ok(result);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.parse_mode, "HTML");
  assert.equal(calls[1].body.parse_mode, undefined);
  assert.equal(calls[1].body.text, "پاسخ & <x>");

  // Identical edit attempt is skipped through the remembered edit fingerprint.
  const repeated = await api.editMessageText(
    9001,
    77,
    "<b>پاسخ</b> &amp; &lt;x&gt;",
    undefined,
    { parseMode: "HTML" }
  );
  assert.equal(repeated, undefined);
  assert.equal(calls.length, 2);
});

test("non-parse Telegram errors are not retried as plain text", async () => {
  const calls = [];
  const api = new TelegramApi("test-token");
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return jsonTelegram({
      ok: false,
      error_code: 400,
      description: "Bad Request: chat not found"
    });
  };

  await assert.rejects(
    () => api.editMessageText(9002, 88, "<b>متن</b>", undefined, { parseMode: "HTML" }),
    /chat not found/
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.parse_mode, "HTML");
});
