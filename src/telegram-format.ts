/**
 * Zero-dependency Markdown → Telegram HTML formatting helpers.
 *
 * The bot receives Markdown from chat models and sends it to Telegram with
 * `parse_mode: "HTML"`. This module keeps every emitted tag balanced even while
 * a reply is still streaming, escapes user-visible HTML characters, and splits
 * long messages without breaking an open HTML tag across two messages.
 */

/** Intermediate live edits and split chunks stay safely below Telegram's 4096-char limit. */
export const TELEGRAM_SAFE_MESSAGE_LENGTH = 3800;

export function escapeTelegramHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeTelegramHtmlAttribute(value: string): string {
  return escapeTelegramHtml(value).replace(/"/g, "&quot;");
}

interface FenceSegment {
  kind: "fence";
  lang: string;
  content: string;
}

interface TextSegment {
  kind: "text";
  content: string;
}

type MarkdownSegment = FenceSegment | TextSegment;

function normalizeCodeLanguage(raw: string): string {
  const first = raw.trim().split(/\s+/)[0] ?? "";
  return /^[a-zA-Z0-9_+-]{1,24}$/.test(first) ? first : "";
}

/**
 * Splits Markdown into plain text segments and fenced code blocks. An unclosed
 * fence (common mid-stream) consumes the rest of the text as a code block so
 * the rendered HTML stays closed and valid.
 */
function parseMarkdownSegments(markdown: string): MarkdownSegment[] {
  const input = markdown.replace(/\r\n?/g, "\n");
  const segments: MarkdownSegment[] = [];
  let textBuffer = "";
  let pos = 0;

  while (pos < input.length) {
    const lineEnd = input.indexOf("\n", pos);
    const lineStop = lineEnd === -1 ? input.length : lineEnd;
    const line = input.slice(pos, lineStop);
    const fenceMatch = /^[ \t]{0,3}```(.*)$/.exec(line);
    const fenceInfo = fenceMatch?.[1] ?? "";
    if (fenceMatch && !fenceInfo.includes("`")) {
      if (textBuffer) {
        segments.push({ kind: "text", content: textBuffer });
        textBuffer = "";
      }
      const lang = normalizeCodeLanguage(fenceInfo);
      const contentStart = lineEnd === -1 ? input.length : lineEnd + 1;
      let contentEnd = input.length;
      let afterFence = input.length;
      let closed = false;

      if (lineEnd !== -1) {
        let scan = contentStart;
        while (scan < input.length) {
          const nextNewline = input.indexOf("\n", scan);
          const stop = nextNewline === -1 ? input.length : nextNewline;
          const candidate = input.slice(scan, stop);
          if (/^[ \t]{0,3}```[ \t]*$/.test(candidate)) {
            contentEnd = scan;
            afterFence = nextNewline === -1 ? input.length : nextNewline + 1;
            closed = true;
            break;
          }
          if (nextNewline === -1) break;
          scan = nextNewline + 1;
        }
      }

      let content = input.slice(contentStart, contentEnd);
      if (closed && content.endsWith("\n")) content = content.slice(0, -1);
      segments.push({ kind: "fence", lang, content });
      pos = afterFence;
      continue;
    }

    textBuffer += input.slice(pos, lineEnd === -1 ? input.length : lineEnd + 1);
    pos = lineEnd === -1 ? input.length : lineEnd + 1;
  }

  if (textBuffer) segments.push({ kind: "text", content: textBuffer });
  return segments;
}

function isWhitespaceChar(char: string | undefined): boolean {
  return char === undefined || /\s/.test(char);
}

function findClosingDelimiter(
  text: string,
  from: number,
  delimiter: string,
  options: { singleAsterisk?: boolean } = {}
): number {
  let index = from;
  while (index < text.length) {
    if (text[index] === "\\") {
      index += 2;
      continue;
    }
    if (text[index] === "\n" && text[index + 1] === "\n") return -1;
    if (options.singleAsterisk && text.startsWith("**", index)) {
      index += 2;
      continue;
    }
    if (text.startsWith(delimiter, index)) {
      if (delimiter === "__") {
        const nextChar = text[index + delimiter.length];
        if (nextChar !== undefined && /[\p{L}\p{N}_]/u.test(nextChar)) {
          index += 1;
          continue;
        }
      }
      if (!isWhitespaceChar(text[index - 1])) return index;
    }
    index++;
  }
  return -1;
}

function matchLinkAt(text: string, start: number): { label: string; url: string; length: number } | null {
  const closeBracket = text.indexOf("]", start + 1);
  if (closeBracket === -1) return null;
  const label = text.slice(start + 1, closeBracket);
  if (!label || label.includes("\n") || label.includes("[")) return null;
  if (text[closeBracket + 1] !== "(") return null;
  const closeParen = text.indexOf(")", closeBracket + 2);
  if (closeParen === -1) return null;
  const url = text.slice(closeBracket + 2, closeParen).trim();
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(url)) return null;
  return { label, url, length: closeParen - start + 1 };
}

const ESCAPABLE_MARKDOWN_CHARS = new Set([
  "\\", "*", "_", "~", "`", "[", "]", "(", ")", "#", "-", "+", ".", "!", "|"
]);

function renderInline(text: string, allowLinks = true): string {
  let output = "";
  let index = 0;

  while (index < text.length) {
    const char = text[index]!;

    if (char === "\\" && index + 1 < text.length && ESCAPABLE_MARKDOWN_CHARS.has(text[index + 1]!)) {
      output += escapeTelegramHtml(text[index + 1]!);
      index += 2;
      continue;
    }

    if (text.startsWith("```", index)) {
      const close = text.indexOf("```", index + 3);
      if (close > index + 3) {
        output += "<code>" + escapeTelegramHtml(text.slice(index + 3, close)) + "</code>";
        index = close + 3;
        continue;
      }
    }

    if (char === "`") {
      // Inline code stays on one line; an unclosed backtick remains literal mid-stream.
      const close = text.indexOf("`", index + 1);
      const newline = text.indexOf("\n", index + 1);
      if (close > index + 1 && (newline === -1 || close < newline)) {
        output += "<code>" + escapeTelegramHtml(text.slice(index + 1, close)) + "</code>";
        index = close + 1;
        continue;
      }
      output += "`";
      index++;
      continue;
    }

    if (char === "[" && allowLinks) {
      const link = matchLinkAt(text, index);
      if (link) {
        output += `<a href="${escapeTelegramHtmlAttribute(link.url)}">` +
          renderInline(link.label, false) + "</a>";
        index += link.length;
        continue;
      }
    }

    if (text.startsWith("***", index) && !isWhitespaceChar(text[index + 3])) {
      const close = findClosingDelimiter(text, index + 3, "***");
      if (close > index + 3) {
        output += "<b><i>" + renderInline(text.slice(index + 3, close)) + "</i></b>";
        index = close + 3;
        continue;
      }
    }

    if (text.startsWith("**", index) && !isWhitespaceChar(text[index + 2]) && text[index + 2] !== "*") {
      const close = findClosingDelimiter(text, index + 2, "**");
      if (close > index + 2) {
        output += "<b>" + renderInline(text.slice(index + 2, close)) + "</b>";
        index = close + 2;
        continue;
      }
      output += "**";
      index += 2;
      continue;
    }

    if (text.startsWith("__", index) && !isWhitespaceChar(text[index + 2])) {
      const previous = text[index - 1];
      const previousIsWord = previous !== undefined && /[\p{L}\p{N}_]/u.test(previous);
      if (!previousIsWord) {
        const close = findClosingDelimiter(text, index + 2, "__");
        if (close > index + 2) {
          output += "<b>" + renderInline(text.slice(index + 2, close)) + "</b>";
          index = close + 2;
          continue;
        }
      }
      output += "__";
      index += 2;
      continue;
    }

    if (text.startsWith("~~", index) && !isWhitespaceChar(text[index + 2])) {
      const close = findClosingDelimiter(text, index + 2, "~~");
      if (close > index + 2) {
        output += "<s>" + renderInline(text.slice(index + 2, close)) + "</s>";
        index = close + 2;
        continue;
      }
      output += "~~";
      index += 2;
      continue;
    }

    if (char === "*" && text[index + 1] !== "*" && !isWhitespaceChar(text[index + 1])) {
      const close = findClosingDelimiter(text, index + 1, "*", { singleAsterisk: true });
      if (close > index + 1) {
        output += "<i>" + renderInline(text.slice(index + 1, close)) + "</i>";
        index = close + 1;
        continue;
      }
      output += "*";
      index++;
      continue;
    }

    output += escapeTelegramHtml(char);
    index++;
  }

  return output;
}

/** Converts common model Markdown into Telegram-safe HTML (always balanced tags). */
export function markdownToTelegramHtml(markdown: string): string {
  if (!markdown) return "";
  return parseMarkdownSegments(markdown).map((segment) => {
    if (segment.kind === "fence") {
      const languageClass = segment.lang
        ? ` class="language-${escapeTelegramHtmlAttribute(segment.lang)}"`
        : "";
      return `<pre><code${languageClass}>${escapeTelegramHtml(segment.content)}</code></pre>`;
    }
    return renderInline(segment.content);
  }).join("");
}

interface HtmlTagToken {
  type: "tag";
  name: string;
  closing: boolean;
  raw: string;
}

interface HtmlTextToken {
  type: "text";
  raw: string;
}

type HtmlToken = HtmlTagToken | HtmlTextToken;

const HTML_TAG_PATTERN = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?>/g;

function tokenizeTelegramHtml(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  let cursor = 0;
  HTML_TAG_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_TAG_PATTERN.exec(html)) !== null) {
    if (match.index > cursor) tokens.push({ type: "text", raw: html.slice(cursor, match.index) });
    tokens.push({
      type: "tag",
      name: (match[2] ?? "").toLowerCase(),
      closing: match[1] === "/",
      raw: match[0]
    });
    cursor = match.index + match[0].length;
  }
  if (cursor < html.length) tokens.push({ type: "text", raw: html.slice(cursor) });
  return tokens;
}

function closeTags(stack: ReadonlyArray<{ name: string; open: string }>): string {
  let closing = "";
  for (let index = stack.length - 1; index >= 0; index--) {
    closing += "</" + stack[index]!.name + ">";
  }
  return closing;
}

function reopenTags(stack: ReadonlyArray<{ name: string; open: string }>): string {
  return stack.map((tag) => tag.open).join("");
}

function safeTextCutIndex(text: string, cut: number): number {
  if (cut <= 0) return text.length > 0 ? 1 : 0;
  if (cut >= text.length) return text.length;
  let index = cut;
  const code = text.charCodeAt(index - 1);
  if (code >= 0xd800 && code <= 0xdbff) index -= 1;
  const amp = text.lastIndexOf("&", index - 1);
  if (amp >= 0 && index - amp <= 12) {
    const semicolon = text.indexOf(";", amp);
    if (semicolon === -1 || semicolon >= index) index = amp;
  }
  return index > 0 ? index : 1;
}

/**
 * Splits already-rendered Telegram HTML into chunks no longer than `limit`
 * characters. Every chunk is balanced: open tags are closed at the cut and
 * reopened in the next chunk, and tags/entities/surrogate pairs are never cut.
 */
export function splitTelegramHtml(html: string, limit = TELEGRAM_SAFE_MESSAGE_LENGTH): string[] {
  const maxLength = Math.max(64, Math.floor(limit));
  const tokens = tokenizeTelegramHtml(html);
  const chunks: string[] = [];
  const stack: Array<{ name: string; open: string }> = [];
  let chunk = "";
  let chunkHasContent = false;

  const flush = () => {
    if (chunkHasContent) chunks.push(chunk + closeTags(stack));
    chunk = reopenTags(stack);
    chunkHasContent = false;
  };

  const appendOpeningTag = (raw: string, name: string) => {
    const closingForNewTag = name.length + 3; // </name>
    if (chunk.length + raw.length + closingForNewTag + closeTags(stack).length > maxLength && chunkHasContent) {
      flush();
    }
    chunk += raw;
    stack.push({ name, open: raw });
  };

  const appendClosingTag = (name: string) => {
    const matchIndex = stack.map((tag) => tag.name).lastIndexOf(name);
    if (matchIndex === -1) return;
    for (let index = stack.length - 1; index > matchIndex; index--) {
      chunk += "</" + stack[index]!.name + ">";
    }
    chunk += "</" + name + ">";
    stack.length = matchIndex;
  };

  const appendText = (rawText: string) => {
    let text = rawText;
    while (text.length > 0) {
      let available = maxLength - chunk.length - closeTags(stack).length;
      if (available <= 0) {
        if (chunkHasContent) {
          flush();
          continue;
        }
        // Pathological tiny limit with long open tags: still make progress.
        available = 1;
      }
      if (text.length <= available) {
        chunk += text;
        chunkHasContent = true;
        return;
      }

      const window = text.slice(0, available);
      const newlineIndex = window.lastIndexOf("\n");
      const spaceIndex = window.lastIndexOf(" ");
      let cut = available;
      let skipSeparator = false;
      if (newlineIndex > 0 && newlineIndex >= Math.floor(available * 0.4)) {
        cut = newlineIndex;
        skipSeparator = true;
      } else if (spaceIndex > 0 && spaceIndex >= Math.floor(available * 0.4)) {
        cut = spaceIndex;
        skipSeparator = true;
      } else {
        cut = safeTextCutIndex(text, available);
      }
      if (cut <= 0) cut = 1;
      chunk += text.slice(0, cut);
      if (text.slice(0, cut).trim().length > 0) chunkHasContent = true;
      text = text.slice(cut + (skipSeparator ? 1 : 0));
      flush();
    }
  };

  for (const token of tokens) {
    if (token.type === "text") {
      appendText(token.raw);
    } else if (token.closing) {
      appendClosingTag(token.name);
    } else {
      appendOpeningTag(token.raw, token.name);
    }
  }

  if (chunkHasContent) chunks.push(chunk + closeTags(stack));
  return chunks.length ? chunks : [" "];
}

/**
 * Truncates rendered HTML for a live streaming edit without breaking tags:
 * the first chunk is kept and an ellipsis is inserted before its closing tags.
 */
export function truncateTelegramHtml(html: string, limit = TELEGRAM_SAFE_MESSAGE_LENGTH): string {
  const maxLength = Math.max(64, Math.floor(limit));
  if (html.length <= maxLength) return html;
  const chunks = splitTelegramHtml(html, maxLength - 1);
  const first = chunks[0] ?? " ";
  if (chunks.length <= 1) return first;
  const trailingClosers = first.match(/(?:<\/(?:b|i|s|code|pre|a)>)+$/);
  if (trailingClosers) {
    return first.slice(0, first.length - trailingClosers[0].length) + "…" + trailingClosers[0];
  }
  return first + "…";
}

/** Renders Markdown for a throttled live streaming edit, safely truncated. */
export function renderStreamingTelegramHtml(
  markdown: string,
  limit = TELEGRAM_SAFE_MESSAGE_LENGTH
): string {
  return truncateTelegramHtml(markdownToTelegramHtml(markdown.trimStart()), limit);
}

/** Converts Telegram HTML back into readable plain text for parse-error fallbacks. */
export function telegramHtmlToPlainText(html: string): string {
  return html
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>]*)?>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}
