import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  normalizeChatApiEndpoint,
  litellmChatEndpoint,
  persistChatApiPreference,
  DIRECT_RESPONSES_SQL,
  LITELLM_RESPONSES_SQL
} from "../src/chat-api-preferences.ts";
import { modelSupportsRequiredAttachments, orderReadyFallbacks } from "../src/model-ranking.ts";

test("Responses preference is keyed by route and exact endpoint", async () => {
  const calls = [];
  const db = { prepare(sql) { return { bind(...args) { calls.push({ sql, args }); return { run: async () => ({ meta: { changes: 1 } }) }; } }; } };
  await persistChatApiPreference(db, {
    providerKeyId: "key-1", modelId: "gpt-6.3-astra", route: "litellm",
    endpoint: "https://proxy.example.com/v1/"
  });
  assert.match(calls[0].sql, /model_chat_api_preferences/);
  assert.deepEqual(calls[0].args.slice(0, 4), ["key-1", "gpt-6.3-astra", "litellm", "https://proxy.example.com/v1"]);
  assert.match(DIRECT_RESPONSES_SQL, /route='direct'/);
  assert.match(DIRECT_RESPONSES_SQL, /rtrim\(k\.base_url/);
  assert.match(LITELLM_RESPONSES_SQL, /route='litellm'/);
  assert.equal(normalizeChatApiEndpoint("https://Provider.Example.com/v1///"), "https://provider.example.com/v1");
  assert.equal(litellmChatEndpoint("https://proxy.example.com/"), "https://proxy.example.com/v1");
  const migration = readFileSync(new URL("../migrations/0018_model_chat_api_preferences.sql", import.meta.url), "utf8");
  assert.match(migration, /PRIMARY KEY \(provider_key_id, model_id, route, endpoint\)/);
  assert.match(migration, /'direct', rtrim\(k\.base_url/);
});

function caps(inputs) {
  return JSON.stringify({ inputModalities: inputs, outputModalities: ["text"], canChat: true, maxImagesPerRequest: 2 });
}

test("fallback ranking checks the real attachment kinds", () => {
  assert.equal(modelSupportsRequiredAttachments(caps(["text", "image"]), "custom",
    [{ kind: "video", mimeType: "video/mp4" }]), false);
  assert.equal(modelSupportsRequiredAttachments(caps(["text", "video"]), "custom",
    [{ kind: "video", mimeType: "video/mp4" }]), true);
  assert.equal(modelSupportsRequiredAttachments(caps(["text", "audio"]), "custom",
    [{ kind: "audio", mimeType: "audio/ogg" }]), true);
  assert.equal(modelSupportsRequiredAttachments(caps(["text", "file"]), "anthropic",
    [{ kind: "file", mimeType: "application/zip" }]), false);
  assert.equal(modelSupportsRequiredAttachments(caps(["text", "image"]), "cloudflare",
    [{ kind: "image", mimeType: "image/png" }]), false);
  assert.equal(modelSupportsRequiredAttachments(caps(["text", "image"]), "custom",
    [1, 2, 3].map(() => ({ kind: "image", mimeType: "image/png" }))), false);
});

test("ready fallbacks are tried before ones needing provisioning", () => {
  const ordered = orderReadyFallbacks(
    [{ id: "a", ready: false }, { id: "b", ready: true }, { id: "c", ready: false }, { id: "d", ready: true }],
    (item) => item.ready
  );
  assert.deepEqual(ordered.map((item) => item.id), ["b", "d", "a", "c"]);
});
