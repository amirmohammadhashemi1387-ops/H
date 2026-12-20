import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isVerifiedImageModel,
  filterVerifiedImageModels,
  selectVerifiedImageModel,
  probeImageModel,
  classifyImageProbeError
} from "../src/image-verification.ts";
import { generateImage, ImageGenerationError } from "../src/image-generation.ts";

const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");

test("only image models with a passed probe are verified/listed", () => {
  const rows = [
    { model_id: "nano-banana", status: "unavailable", image_verified: 0 },
    { model_id: "flux", status: "available", image_verified: 1 },
    { model_id: "imagen", status: "not_chat", image_verified: 0 },
    { model_id: "untested", status: "untested", image_verified: null },
    { model_id: "legacy", status: "not_chat" }
  ];
  assert.deepEqual(filterVerifiedImageModels(rows).map((r) => r.model_id), ["flux"]);
  assert.equal(isVerifiedImageModel(rows[1]), true);
  assert.equal(isVerifiedImageModel(rows[0]), false);
});

test("preference pointing at an unverified model is ignored", () => {
  const rows = [
    { model_id: "nano-banana", image_verified: 0, is_selected: 1 },
    { model_id: "flux", image_verified: 1, is_selected: 0 }
  ];
  // Single verified model becomes the default despite stale preference.
  assert.equal(selectVerifiedImageModel(rows)?.model_id, "flux");
  const two = [
    { model_id: "nano-banana", image_verified: 0, is_selected: 1 },
    { model_id: "flux", image_verified: 1, is_selected: 0 },
    { model_id: "dall-e-3", image_verified: 1, is_selected: 0 }
  ];
  assert.equal(selectVerifiedImageModel(two), undefined);
  const chosen = [
    { model_id: "flux", image_verified: 1, is_selected: 0 },
    { model_id: "dall-e-3", image_verified: 1, is_selected: 1 }
  ];
  assert.equal(selectVerifiedImageModel(chosen)?.model_id, "dall-e-3");
  assert.equal(selectVerifiedImageModel([{ model_id: "x", image_verified: 0, is_selected: 1 }]), undefined);
});

test("probe records pass only when image bytes come back", async () => {
  const ok = await probeImageModel(async () => ({ bytes: new Uint8Array([1, 2, 3]) }));
  assert.equal(ok.status, "passed");
  assert.equal(ok.errorCode, null);

  const empty = await probeImageModel(async () => ({ bytes: new Uint8Array() }));
  assert.equal(empty.status, "failed");
  assert.equal(empty.errorCode, "empty_response");
});

test("probe failure reasons are classified, incl. free-tier billing", async () => {
  const billing = await probeImageModel(async () => {
    throw new ImageGenerationError("billing", "Free tier does not cover image generation");
  });
  assert.equal(billing.status, "failed");
  assert.equal(billing.errorCode, "billing");

  assert.equal(classifyImageProbeError(new ImageGenerationError("unsupported", "no route")), "unsupported");
  assert.equal(classifyImageProbeError(new Error("Provider returned HTTP 401.")), "auth_error");
  assert.equal(classifyImageProbeError(new Error("HTTP 404 model_not_found")), "model_not_found");
  assert.equal(classifyImageProbeError(new Error("image_probe_timeout")), "timeout_or_network");
});

test("probe through real dispatch: free-tier Gemini key fails, paid succeeds", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Free-tier style rejection from generativelanguage.googleapis.com.
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: { message: "PERMISSION_DENIED: billing is not enabled for image generation on the free tier" }
    }), { status: 403, headers: { "content-type": "application/json" } });
    const failed = await probeImageModel(() => generateImage({
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "free-key",
      modelId: "gemini-2.5-flash-image",
      prompt: "test"
    }));
    assert.equal(failed.status, "failed");
    assert.equal(failed.errorCode, "billing");

    globalThis.fetch = async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: PNG_B64 } }] } }]
    }), { status: 200, headers: { "content-type": "application/json" } });
    const passed = await probeImageModel(() => generateImage({
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "paid-key",
      modelId: "gemini-2.5-flash-image",
      prompt: "test"
    }));
    assert.equal(passed.status, "passed");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
