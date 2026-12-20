import { test } from "node:test";
import assert from "node:assert/strict";
import { encryptSecret, decryptSecret, validateBaseUrl } from "../src/security.ts";

const key = Buffer.alloc(32, 7).toString("base64");
const otherKey = Buffer.alloc(32, 9).toString("base64");

test("AES-GCM round-trip recovers the secret", async () => {
  const { ciphertext, iv } = await encryptSecret("sk-test-123", key);
  assert.notEqual(ciphertext, "sk-test-123");
  assert.equal(await decryptSecret(ciphertext, iv, key), "sk-test-123");
});

test("each encryption uses a fresh IV", async () => {
  const a = await encryptSecret("same", key);
  const b = await encryptSecret("same", key);
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ciphertext, b.ciphertext);
});

test("decryption with the wrong key fails", async () => {
  const { ciphertext, iv } = await encryptSecret("secret", key);
  await assert.rejects(decryptSecret(ciphertext, iv, otherKey));
});

test("tampered ciphertext fails authentication", async () => {
  const { ciphertext, iv } = await encryptSecret("secret", key);
  const bytes = Buffer.from(ciphertext, "base64");
  bytes[0] ^= 1;
  await assert.rejects(decryptSecret(bytes.toString("base64"), iv, key));
});

test("master key must decode to exactly 32 bytes", async () => {
  await assert.rejects(encryptSecret("x", Buffer.alloc(16).toString("base64")), /32 bytes/);
});

test("validateBaseUrl accepts public HTTPS endpoints", () => {
  assert.equal(validateBaseUrl("https://api.openai.com/v1/"), "https://api.openai.com/v1");
  assert.equal(validateBaseUrl("https://api.example.com:443/v1"), "https://api.example.com/v1");
});

test("validateBaseUrl rejects SSRF-prone and malformed URLs", () => {
  const bad = [
    "http://api.example.com/v1",            // not HTTPS
    "https://127.0.0.1/v1",                 // loopback IP
    "https://10.0.0.5/v1",                  // private IP
    "https://192.168.1.1/v1",               // private IP
    "https://169.254.169.254/latest",       // cloud metadata IP
    "https://[::1]/v1",                     // IPv6 loopback
    "https://localhost/v1",
    "https://foo.localhost/v1",
    "https://service.internal/v1",
    "https://metadata.google.internal/",
    "https://user:pass@api.example.com/v1", // embedded credentials
    "https://api.example.com:8443/v1",      // non-standard port
    "https://api.example.com/v1?x=1",       // query string
    "not a url",
    ""
  ];
  for (const url of bad) {
    assert.throws(() => validateBaseUrl(url), undefined, url);
  }
});
