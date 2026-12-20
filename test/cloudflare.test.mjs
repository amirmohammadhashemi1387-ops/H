import { test } from "node:test";
import assert from "node:assert/strict";
import { generateTextReply } from "../src/chat.ts";
import { generateCloudflareImage } from "../src/providers.ts";
import { probeImageModel } from "../src/image-verification.ts";

const ACCOUNT = "https://api.cloudflare.com/client/v4/accounts/" + "a".repeat(32);
const realFetch = globalThis.fetch;

function mockFetch(handler) {
  globalThis.fetch = async (url, options) => handler(String(url), options);
}
test.afterEach(() => { globalThis.fetch = realFetch; });

test("cloudflare chat test parses result.response and sends messages payload", async () => {
  let seen;
  mockFetch(async (url, options) => {
    seen = { url, body: JSON.parse(options.body) };
    return Response.json({ success: true, result: { response: "OK" } });
  });
  const reply = await generateTextReply(
    "cloudflare", ACCOUNT, "token", "@cf/meta/llama-3.1-8b-instruct",
    [{ role: "user", content: "Reply with exactly: OK" }], "en", 64, 5000
  );
  assert.equal(reply.text, "OK");
  assert.equal(seen.url, ACCOUNT + "/ai/run/@cf/meta/llama-3.1-8b-instruct");
  assert.equal(seen.body.messages.at(-1).content, "Reply with exactly: OK");
});

test("cloudflare chat surfaces errors array with HTTP status and code", async () => {
  mockFetch(async () => Response.json(
    { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
    { status: 403 }
  ));
  await assert.rejects(
    generateTextReply("cloudflare", ACCOUNT, "token", "@cf/meta/llama-3.1-8b-instruct",
      [{ role: "user", content: "hi" }], "en", 64, 5000),
    /HTTP 403: \[10000\] Authentication error/
  );
});

test("cloudflare image probe succeeds on JSON base64 and binary responses", async () => {
  mockFetch(async () => Response.json({
    success: true,
    result: { image: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") }
  }));
  const json = await generateCloudflareImage(
    ACCOUNT, "token", "@cf/black-forest-labs/flux-1-schnell", "a red dot");
  assert.equal(json.bytes.length, 4);

  mockFetch(async () => new Response(new Uint8Array([0x89, 0x50]),
    { headers: { "content-type": "image/png" } }));
  const binary = await generateCloudflareImage(
    ACCOUNT, "token", "@cf/black-forest-labs/flux-1-schnell", "a red dot");
  assert.equal(binary.bytes.length, 2);
  assert.equal(binary.contentType, "image/png");
});

test("cloudflare image failure keeps HTTP status in probe error detail", async () => {
  mockFetch(async () => Response.json(
    { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
    { status: 403 }
  ));
  const probe = await probeImageModel(() =>
    generateCloudflareImage(ACCOUNT, "token", "@cf/black-forest-labs/flux-1-schnell", "x"));
  assert.equal(probe.status, "failed");
  assert.equal(probe.errorCode, "auth_error");
  assert.match(probe.errorDetail, /HTTP 403: \[10000\] Authentication error/);
});
