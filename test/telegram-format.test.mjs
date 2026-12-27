import test from "node:test";
import assert from "node:assert/strict";
import {
  TELEGRAM_SAFE_MESSAGE_LENGTH,
  escapeTelegramHtml,
  markdownToTelegramHtml,
  renderStreamingTelegramHtml,
  splitTelegramHtml,
  telegramHtmlToPlainText,
  truncateTelegramHtml
} from "../src/telegram-format.ts";

function assertBalancedTags(html, message = "") {
  const stack = [];
  for (const match of html.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?>/g)) {
    const [, closing, name] = match;
    if (closing) {
      assert.equal(stack.pop(), name, "unbalanced closing tag </" + name + "> " + message);
    } else {
      stack.push(name);
    }
  }
  assert.deepEqual(stack, [], "unclosed tags remain " + message);
}

test("escapeTelegramHtml escapes &, < and > only", () => {
  assert.equal(escapeTelegramHtml("a < b & c > d \"q\""), "a &lt; b &amp; c &gt; d \"q\"");
});

test("markdownToTelegramHtml converts bold around Persian and English model names", () => {
  assert.equal(
    markdownToTelegramHtml("من **کلود (Claude)** هستم، ساختهٔ **Anthropic**."),
    "من <b>کلود (Claude)</b> هستم، ساختهٔ <b>Anthropic</b>."
  );
  assert.equal(markdownToTelegramHtml("__مهم__"), "<b>مهم</b>");
  assert.equal(markdownToTelegramHtml("~~حذف‌شده~~"), "<s>حذف‌شده</s>");
  assert.equal(markdownToTelegramHtml("***هر دو***"), "<b><i>هر دو</i></b>");
});

test("italic works for Persian and English text without breaking bullets or math", () => {
  assert.equal(markdownToTelegramHtml("*مورب* و *English italic*"), "<i>مورب</i> و <i>English italic</i>");
  assert.equal(markdownToTelegramHtml("* آیتم اول\n* آیتم دوم"), "* آیتم اول\n* آیتم دوم");
  assert.equal(markdownToTelegramHtml("2 * 3 * 4"), "2 * 3 * 4");
  assert.equal(markdownToTelegramHtml("**bold *italic* text**"), "<b>bold <i>italic</i> text</b>");
});

test("inline code and fenced code blocks are escaped and rendered as <code>/<pre>", () => {
  assert.equal(
    markdownToTelegramHtml("`inline <code> & stuff`"),
    "<code>inline &lt;code&gt; &amp; stuff</code>"
  );
  assert.equal(
    markdownToTelegramHtml("```python\nprint(\"a < b & c\")\n```"),
    "<pre><code class=\"language-python\">print(\"a &lt; b &amp; c\")</code></pre>"
  );
  assert.equal(
    markdownToTelegramHtml("```\nplain & <text>\n```"),
    "<pre><code>plain &amp; &lt;text&gt;</code></pre>"
  );
  assert.equal(
    markdownToTelegramHtml("**bold with `code` inside**"),
    "<b>bold with <code>code</code> inside</b>"
  );
});

test("safe links become <a href> and unsafe schemes stay literal", () => {
  assert.equal(
    markdownToTelegramHtml("[سایت](https://example.com/a?b=1&c=2)"),
    "<a href=\"https://example.com/a?b=1&amp;c=2\">سایت</a>"
  );
  assert.equal(
    markdownToTelegramHtml("[بد](javascript:alert(1))"),
    "[بد](javascript:alert(1))"
  );
  assert.equal(
    markdownToTelegramHtml("[fts](http://example.com/page)"),
    "<a href=\"http://example.com/page\">fts</a>"
  );
});

test("HTML special characters in plain text and mixed RTL lines are escaped safely", () => {
  assert.equal(
    markdownToTelegramHtml("1 < 2 & 3 > 2\nمدل **کلود** پاسخ داد"),
    "1 &lt; 2 &amp; 3 &gt; 2\nمدل <b>کلود</b> پاسخ داد"
  );
  assertBalancedTags(markdownToTelegramHtml("سلام **دنیا** <tag> & دوست"));
});

test("partial or unclosed Markdown stays literal and never emits broken HTML tags", () => {
  for (const partial of [
    "**کلود",
    "*مورب",
    "`کد ناتمام",
    "~~حذف",
    "[label](https://exa"
  ]) {
    const html = markdownToTelegramHtml(partial);
    assertBalancedTags(html, partial);
    assert.doesNotMatch(html, /<(?:b|i|s|code|pre|a)(?:\s|>)/, partial);
  }

  // Closed bold with an unclosed inline-code token keeps the backtick literal.
  const mixed = markdownToTelegramHtml("**bold with `open code**");
  assert.equal(mixed, "<b>bold with `open code</b>");
  assertBalancedTags(mixed);
});

test("unclosed fenced code block during streaming renders as a closed code block", () => {
  const html = markdownToTelegramHtml("```js\nconst x = 1 < 2");
  assert.equal(html, "<pre><code class=\"language-js\">const x = 1 &lt; 2</code></pre>");
  assertBalancedTags(html);
});

test("splitTelegramHtml keeps long bold text under the limit with balanced tags", () => {
  const html = markdownToTelegramHtml("**" + "کلمه ".repeat(2000).trim() + "**");
  const chunks = splitTelegramHtml(html, 500);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 500);
    assertBalancedTags(chunk);
  }
  const joined = chunks.map((chunk) => chunk.replace(/<[^>]*>/g, "")).join("");
  assert.equal(joined.replace(/\s+/g, ""), html.replace(/<[^>]*>/g, "").replace(/\s+/g, ""));
});

test("splitTelegramHtml reopens fenced code tags in every chunk", () => {
  const html = markdownToTelegramHtml("```python\n" + "x = 1 & 2 < 3\n".repeat(100) + "```");
  const chunks = splitTelegramHtml(html, 300);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 300);
    assert.match(chunk, /^<pre><code class="language-python">/);
    assert.match(chunk, /<\/code><\/pre>$/);
    assertBalancedTags(chunk);
  }
});

test("splitTelegramHtml never splits an HTML entity or a surrogate pair", () => {
  const entityChunks = splitTelegramHtml(markdownToTelegramHtml("&".repeat(100)), 70);
  for (const chunk of entityChunks) {
    assert.equal(chunk.replace(/&amp;/g, ""), "", "entity split across chunk: " + chunk);
  }

  const emojiHtml = markdownToTelegramHtml("😀".repeat(40));
  const emojiChunks = splitTelegramHtml(emojiHtml, 65);
  for (const chunk of emojiChunks) {
    assert.ok(chunk.length <= 65);
    const last = chunk.charCodeAt(chunk.length - 1);
    assert.ok(last < 0xd800 || last > 0xdbff, "lone high surrogate at end");
  }
  assert.equal(emojiChunks.join(""), emojiHtml);
});

test("truncateTelegramHtml keeps tags balanced and puts the ellipsis inside formatting", () => {
  const html = markdownToTelegramHtml("**" + "کلمه ".repeat(500).trim() + "**");
  const truncated = truncateTelegramHtml(html, 200);
  assert.ok(truncated.length <= 200);
  assertBalancedTags(truncated);
  assert.match(truncated, /…<\/b>$/);
  assert.doesNotMatch(truncated, /…<\/b>…/);
});

test("renderStreamingTelegramHtml handles partial streaming markdown and the default limit", () => {
  assert.equal(renderStreamingTelegramHtml("**در حال"), "**در حال");
  const long = renderStreamingTelegramHtml("*" + "a ".repeat(3000).trim() + "*");
  assert.ok(long.length <= TELEGRAM_SAFE_MESSAGE_LENGTH);
  assertBalancedTags(long);
  assert.ok(long.endsWith("…</i>"));
});

test("telegramHtmlToPlainText strips formatting and restores escaped characters", () => {
  assert.equal(
    telegramHtmlToPlainText("<b>سلام</b> &lt;tag&gt; &amp; <code>a&lt;b</code>"),
    "سلام <tag> & a<b"
  );
});
