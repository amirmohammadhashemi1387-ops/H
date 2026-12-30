import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolveChatRoute, shouldUseCentralLiteLLM } from "../src/litellm.ts";
import { generateTextReply } from "../src/chat.ts";

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

const indexSource = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const encoder = new TextEncoder();

test("central LiteLLM is opt-in: only USE_CENTRAL_LITELLM=\"true\" enables it", () => {
  assert.equal(shouldUseCentralLiteLLM({}), false);
  // Legacy LiteLLM secrets alone must not turn central routing on.
  assert.equal(shouldUseCentralLiteLLM({
    LITELLM_BASE_URL: "https://litellm.altare.example",
    LITELLM_MASTER_KEY: "sk-master"
  }), false);
  assert.equal(shouldUseCentralLiteLLM({ USE_CENTRAL_LITELLM: "false" }), false);
  assert.equal(shouldUseCentralLiteLLM({ USE_CENTRAL_LITELLM: "TRUE" }), false);
  assert.equal(shouldUseCentralLiteLLM({ USE_CENTRAL_LITELLM: "1" }), false);
  assert.equal(shouldUseCentralLiteLLM({ USE_CENTRAL_LITELLM: "true" }), true);
});

test("default route calls every non-Cloudflare provider directly even when LiteLLM secrets exist", () => {
  const legacyEnv = {
    LITELLM_BASE_URL: "https://litellm.altare.example",
    LITELLM_MASTER_KEY: "sk-master"
  };
  for (const provider of ["openai", "gemini", "deepseek", "openrouter", "groq", "custom", "anthropic", "litellm"]) {
    // Even with a stored LiteLLM-route preference, the default route is direct.
    const route = resolveChatRoute(legacyEnv, {
      provider_name: provider,
      chat_api_direct: 0,
      chat_api_litellm: 1
    });
    assert.equal(route.useDirectProvider, true, provider);
    assert.equal(route.useDirectResponses, false, provider);
    assert.equal(route.useLiteLLMResponses, false, provider);
  }
  // Cloudflare is always direct.
  const cloudflare = resolveChatRoute(legacyEnv, {
    provider_name: "cloudflare",
    chat_api_direct: 0,
    chat_api_litellm: 1
  });
  assert.equal(cloudflare.useDirectProvider, true);
  assert.equal(cloudflare.useLiteLLMResponses, false);
});

test("USE_CENTRAL_LITELLM=\"true\" keeps the legacy central proxy path", () => {
  const centralEnv = {
    LITELLM_BASE_URL: "https://litellm.altare.example",
    LITELLM_MASTER_KEY: "sk-master",
    USE_CENTRAL_LITELLM: "true"
  };
  const central = resolveChatRoute(centralEnv, {
    provider_name: "custom",
    chat_api_direct: 0,
    chat_api_litellm: 0
  });
  assert.equal(central.useDirectProvider, false);
  assert.equal(central.useLiteLLMResponses, false);

  const centralResponses = resolveChatRoute(centralEnv, {
    provider_name: "custom",
    chat_api_direct: 0,
    chat_api_litellm: 1
  });
  assert.equal(centralResponses.useDirectProvider, false);
  assert.equal(centralResponses.useLiteLLMResponses, true);

  const direct = resolveChatRoute(centralEnv, {
    provider_name: "custom",
    chat_api_direct: 1,
    chat_api_litellm: 1
  });
  assert.equal(direct.useDirectProvider, true);
  assert.equal(direct.useDirectResponses, true);
  assert.equal(direct.useLiteLLMResponses, false);

  const cloudflare = resolveChatRoute(centralEnv, {
    provider_name: "cloudflare",
    chat_api_direct: 0,
    chat_api_litellm: 1
  });
  assert.equal(cloudflare.useDirectProvider, true);
  assert.equal(cloudflare.useLiteLLMResponses, false);
});

async function captureDirectCall(provider, baseUrl, modelId, apiKey = "sk-provider-direct") {
  let seen;
  globalThis.fetch = async (url, options) => {
    seen = { url: String(url), headers: options.headers, body: JSON.parse(options.body) };
    return Response.json({
      choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1 }
    });
  };
  const reply = await generateTextReply(
    provider, baseUrl, apiKey, modelId,
    [{ role: "user", content: "سلام" }], "fa", 128, 10_000
  );
  assert.equal(reply.text, "OK");
  return seen;
}

test("direct provider calls use the stored base_url, API key and raw model_id", async () => {
  const cases = [
    ["custom", "https://api.blazeapi.org/paid/v1", "deepseek/deepseek-v4.1-flash-1214", "https://api.blazeapi.org/paid/v1/chat/completions"],
    ["custom", "https://api.dl.new/v1", "deepseek/deepseek-v4.1-flash-1214", "https://api.dl.new/v1/chat/completions"],
    ["openai", "https://api.openai.com/v1", "gpt-6.3-astra", "https://api.openai.com/v1/chat/completions"],
    ["gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-2.5-flash", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"],
    ["groq", "https://api.groq.com/openai/v1", "qwen/qwen3.8-27b", "https://api.groq.com/openai/v1/chat/completions"],
    ["openrouter", "https://openrouter.ai/api/v1", "deepseek/deepseek-r1:free", "https://openrouter.ai/api/v1/chat/completions"],
    ["deepseek", "https://api.deepseek.com/v1", "deepseek-chat", "https://api.deepseek.com/chat/completions"],
    ["litellm", "https://my-litellm.example.com/v1", "my-model", "https://my-litellm.example.com/v1/chat/completions"]
  ];
  for (const [provider, baseUrl, modelId, expectedUrl] of cases) {
    const seen = await captureDirectCall(provider, baseUrl, modelId);
    assert.equal(seen.url, expectedUrl, provider);
    assert.equal(seen.headers.authorization, "Bearer sk-provider-direct", provider);
    assert.equal(seen.body.model, modelId, provider);
  }
});

test("streaming direct call streams to the provider endpoint without a LiteLLM hop", async () => {
  const sse =
    "data: " + JSON.stringify({ choices: [{ delta: { content: "سلام " }, finish_reason: null }] }) + "\n\n" +
    "data: " + JSON.stringify({ choices: [{ delta: { content: "دنیا" }, finish_reason: "stop" }] }) + "\n\n" +
    "data: [DONE]\n\n";
  const bytes = encoder.encode(sse);
  let seenUrl;
  let seenBody;
  globalThis.fetch = async (url, options) => {
    seenUrl = String(url);
    seenBody = JSON.parse(options.body);
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 13));
        controller.enqueue(bytes.slice(13));
        controller.close();
      }
    }), { headers: { "content-type": "text/event-stream" } });
  };
  const deltas = [];
  const reply = await generateTextReply(
    "custom", "https://api.blazeapi.org/paid/v1", "sk-direct", "deepseek/deepseek-v4.1-flash-1214",
    [{ role: "user", content: "سلام" }], "fa", 256, 10_000, undefined, false, false,
    { stream: true, onDelta: (delta) => deltas.push(delta) }
  );
  assert.equal(reply.text, "سلام دنیا");
  assert.equal(deltas.join(""), "سلام دنیا");
  assert.equal(seenUrl, "https://api.blazeapi.org/paid/v1/chat/completions");
  assert.equal(seenBody.model, "deepseek/deepseek-v4.1-flash-1214");
  assert.equal(seenBody.stream, true);
});

test("key verification skips central LiteLLM provisioning unless USE_CENTRAL_LITELLM is true", () => {
  assert.match(indexSource, /if \(provider !== "cloudflare" && shouldUseCentralLiteLLM\(env\)\) \{/);
  const guardAt = indexSource.indexOf("if (provider !== \"cloudflare\" && shouldUseCentralLiteLLM(env)) {");
  const provisionAt = indexSource.indexOf("centralRouting = await provisionLiteLLMModels(");
  const blockEnd = indexSource.indexOf("await updateLiveReport(", provisionAt);
  assert.ok(guardAt > 0 && provisionAt > guardAt);
  assert.ok(blockEnd > provisionAt);
  // No LiteLLM call happens before the guarded block.
  assert.doesNotMatch(
    indexSource.slice(0, guardAt),
    /provisionLiteLLMModels\(|revokeLiteLLMKey\(|LITELLM_BASE_URL/
  );
});

test("lazy LiteLLM provisioning, key revocation and chat pre-provisioning are disabled by default", () => {
  assert.match(indexSource, /if \(!shouldUseCentralLiteLLM\(env\)\) return result;/);
  assert.match(indexSource, /if \(shouldUseCentralLiteLLM\(env\) && proxyCiphertext && proxyIv && env\.LITELLM_BASE_URL && env\.LITELLM_MASTER_KEY\) \{/);
  assert.match(indexSource, /if \(shouldUseCentralLiteLLM\(env\) && model\.provider_name !== "cloudflare"/);
});

test("chat requests route directly with the provider name, base_url and raw model_id by default", () => {
  assert.match(indexSource, /const route = resolveChatRoute\(env, conversation\);/);
  assert.match(
    indexSource,
    /useDirectProvider \? conversation\.provider_name : "litellm",\s*useDirectProvider \? conversation\.base_url : env\.LITELLM_BASE_URL!\.replace/
  );
  const chatStart = indexSource.indexOf("async function handleActiveChatMessage");
  const chatEnd = indexSource.indexOf("async function sendImageModelCatalog", chatStart);
  const chatSource = indexSource.slice(chatStart, chatEnd);
  // LITELLM_BASE_URL appears only in: the SQL preference bind, the central-only
  // config guard, the central-only request URL ternary and the central-only
  // preference endpoint; every direct request uses conversation.base_url.
  assert.equal((chatSource.match(/LITELLM_BASE_URL/g) ?? []).length, 4);
  assert.match(chatSource, /route: useDirectProvider \? "direct" : "litellm",\s*endpoint: useDirectProvider\s*\? conversation\.base_url/);
});

test("LiteLLM D1 columns stay unchanged for backward compatibility", () => {
  const migration = readFileSync(new URL("../migrations/0005_litellm_routing.sql", import.meta.url), "utf8");
  for (const column of ["litellm_team_id", "litellm_key_ciphertext", "litellm_key_iv", "litellm_model_alias"]) {
    assert.match(migration, new RegExp(column));
    assert.match(indexSource, new RegExp(column));
  }
  for (const file of readdirSync(new URL("../migrations/", import.meta.url))) {
    if (!file.endsWith(".sql")) continue;
    const sql = readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8");
    assert.doesNotMatch(sql, /DROP\s+COLUMN\s+litellm_/i, file);
    assert.doesNotMatch(sql, /DROP\s+TABLE\s+.*litellm/i, file);
  }
});
