import type { Language } from "./i18n.ts";

/** Minimum delay between two live edits of the same Telegram message while a reply streams. */
export const STREAM_EDIT_INTERVAL_MS = 2000;

/**
 * Hard cap on live edits per reply. Every editMessageText is a Worker
 * subrequest and the free plan allows 50 per invocation; a long stream
 * editing every interval would blow that budget (observed in production:
 * "Too many subrequests by single Worker invocation"). After the cap the
 * live view simply stops updating; flush() still writes the final answer.
 */
export const STREAM_MAX_LIVE_EDITS = 15;

/** Intermediate live edits stay safely below Telegram's 4096-character message limit. */
export const STREAM_DISPLAY_LIMIT = 3800;

/** Concise status shown while the model is only producing hidden reasoning tokens. */
export function reasoningStatusText(language: Language): string {
  return language === "fa" ? "⏳ در حال فکر کردن..." : "⏳ Thinking...";
}

/**
 * Truncates streamed text for an intermediate Telegram edit without splitting a
 * UTF-16 surrogate pair (emoji or other supplementary-plane characters).
 */
export function truncateForStreamingDisplay(value: string, limit = STREAM_DISPLAY_LIMIT): string {
  if (value.length <= limit) return value;
  let cut = value.slice(0, Math.max(0, limit - 1));
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut = cut.slice(0, -1);
  return cut + "…";
}

/**
 * Fallback to another model is only safe while zero visible text has reached
 * the user. Once visible text has been streamed, a second model's answer must
 * never overwrite it.
 */
export function canFallbackAfterStreaming(emittedVisibleText: string): boolean {
  return emittedVisibleText.trim().length === 0;
}

/**
 * Final text when a streamed reply fails after visible text was already sent:
 * preserve the partial answer and append a short error note.
 */
export function buildStreamInterruptedText(
  partialText: string,
  error: unknown,
  language: Language
): string {
  const rawDetail = error instanceof Error ? error.message : String(error ?? "");
  const detail = rawDetail.trim().slice(0, 200) ||
    (language === "fa" ? "خطای ناشناخته" : "Unknown error");
  const notice = language === "fa"
    ? "⚠️ پاسخ کامل نشد: " + detail
    : "⚠️ The reply was interrupted: " + detail;
  const partial = partialText.trim();
  return partial ? partial + "\n\n" + notice : notice;
}

/**
 * Coalesces streaming updates into throttled editMessageText calls: at most one
 * edit per `intervalMs`, always sending the latest text, and never overlapping
 * two edits to the same message. Edit errors are ignored so live updates can
 * never break the reply itself.
 */
export class ThrottledMessageEditor {
  private latestText: string | null = null;
  private lastSentText = "";
  private lastSentAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly editText: (text: string) => Promise<unknown>;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly maxLiveEdits: number;
  private liveEditsSent = 0;

  constructor(
    editText: (text: string) => Promise<unknown>,
    intervalMs = STREAM_EDIT_INTERVAL_MS,
    now: () => number = Date.now,
    maxLiveEdits = STREAM_MAX_LIVE_EDITS
  ) {
    this.editText = editText;
    this.intervalMs = intervalMs;
    this.now = now;
    this.maxLiveEdits = maxLiveEdits;
  }

  /** Queue the latest text; it is sent immediately when the interval has elapsed, otherwise coalesced. */
  update(text: string): void {
    if (this.closed || this.liveEditsSent >= this.maxLiveEdits) return;
    this.latestText = text;
    this.kick();
  }

  private kick(): void {
    if (this.timer !== undefined || this.latestText === null || this.closed) return;
    const delay = Math.max(0, this.intervalMs - (this.now() - this.lastSentAt));
    if (delay === 0) {
      void this.sendLatest();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sendLatest();
    }, delay);
  }

  private sendLatest(): Promise<void> {
    if (this.latestText === null) return this.chain;
    const text = this.latestText;
    this.latestText = null;
    if (text === this.lastSentText) return this.chain;
    this.lastSentAt = this.now();
    this.liveEditsSent++;
    this.chain = this.chain.then(async () => {
      try {
        await this.editText(text);
        this.lastSentText = text;
      } catch {
        // Best-effort live edits: finalization still writes the complete answer.
      }
      if (!this.closed) this.kick();
    });
    return this.chain;
  }

  /** Stop live updates and write the final message text immediately. */
  async flush(finalText: string): Promise<void> {
    this.closed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.latestText = null;
    await this.chain;
    await this.editText(finalText);
    this.lastSentText = finalText;
  }

  /** Discard pending updates without editing (used when an error message is written instead). */
  cancel(): void {
    this.closed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.latestText = null;
  }
}
