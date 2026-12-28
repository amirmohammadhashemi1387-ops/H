// Verified-only image models: a discovered image model is usable only after
// a real image-generation probe through the user's own API key succeeds.
// Unverified or failed image models stay hidden from the catalog, selection
// and /image until a re-test of the connection probes them successfully.

export interface ImageModelRowLike {
  status?: string;
  /** 1 when the latest recorded image probe for this model passed. */
  image_verified?: number | null;
  is_selected?: number;
}

/** True only when the latest image probe for this model passed. */
export function isVerifiedImageModel(row: ImageModelRowLike): boolean {
  return row.image_verified === 1;
}

export function filterVerifiedImageModels<T extends ImageModelRowLike>(rows: T[]): T[] {
  return rows.filter(isVerifiedImageModel);
}

/**
 * Picks the model /image should use: the saved preference only counts when
 * that model is verified; otherwise a single verified model is the default.
 */
export function selectVerifiedImageModel<T extends ImageModelRowLike>(rows: T[]): T | undefined {
  const verified = filterVerifiedImageModels(rows);
  return verified.find((row) => row.is_selected === 1) ??
    (verified.length === 1 ? verified[0] : undefined);
}

export type ImageProbeErrorCode =
  | "billing"
  | "unsupported"
  | "auth_error"
  | "model_not_found"
  | "rate_limited"
  | "timeout_or_network"
  | "empty_response"
  | "request_failed";

export interface ImageProbeResult {
  status: "passed" | "failed";
  errorCode: ImageProbeErrorCode | null;
  /** Short sanitized provider message (no keys), for the test report. */
  errorDetail: string | null;
  latencyMs: number;
}

/**
 * Truncates a provider error to a report-safe one-liner: internal probe
 * codes become readable reasons and anything key-like is redacted, so the
 * detail can be shown to the user and written to the Worker log.
 */
export function sanitizeErrorDetail(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const message = raw.replace(/\s+/g, " ").trim();
  if (message === "model_test_timeout" || message === "image_probe_timeout") {
    return "Timeout: the model did not reply in time";
  }
  if (message === "empty_response") return "Empty response from provider";
  const redacted = message
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(api[_-]?key|access[_-]?token|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/\b[A-Za-z0-9+/=_-]{40,}\b/g, "[redacted]");
  return redacted.slice(0, 220) || "unknown_error";
}

export function classifyImageProbeError(error: unknown): ImageProbeErrorCode {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "billing") return "billing";
  if (code === "unsupported") return "unsupported";
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/HTTP 401|HTTP 403|unauthorized|invalid api key/i.test(message)) return "auth_error";
  if (/HTTP 404|model_not_found|not found/i.test(message)) return "model_not_found";
  if (/HTTP 429|rate.?limit/i.test(message)) return "rate_limited";
  if (/timed out|timeout|could not be reached|could not reach/i.test(message)) return "timeout_or_network";
  if (/no image|empty/i.test(message)) return "empty_response";
  return "request_failed";
}

/**
 * Runs one minimal image-generation probe. `generate` performs the actual
 * dispatch (same route /image uses) and must resolve with image bytes.
 * The probe image is discarded; only the outcome is recorded.
 */
export async function probeImageModel(
  generate: () => Promise<{ bytes: Uint8Array }>,
  now: () => number = Date.now
): Promise<ImageProbeResult> {
  const startedAt = now();
  try {
    const image = await generate();
    if (!image.bytes.length) throw new Error("Provider returned no image data.");
    return { status: "passed", errorCode: null, errorDetail: null, latencyMs: Math.max(0, now() - startedAt) };
  } catch (error) {
    return {
      status: "failed",
      errorCode: classifyImageProbeError(error),
      errorDetail: sanitizeErrorDetail(error),
      latencyMs: Math.max(0, now() - startedAt)
    };
  }
}

/** Minimal probe prompt: cheapest valid request that still returns an image. */
export const IMAGE_PROBE_PROMPT = "A single red dot on a white background, minimal test image.";
