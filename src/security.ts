const encoder = new TextEncoder();
const decoder = new TextDecoder();

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function encodeBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function importKey(masterKey: string): Promise<CryptoKey> {
  const raw = decodeBase64(masterKey);
  if (raw.byteLength !== 32) {
    throw new Error("ENCRYPTION_MASTER_KEY must decode to exactly 32 bytes.");
  }
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(plainText: string, masterKey: string) {
  const key = await importKey(masterKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const result = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plainText));
  return { ciphertext: encodeBase64(new Uint8Array(result)), iv: encodeBase64(iv) };
}

export async function decryptSecret(ciphertext: string, iv: string, masterKey: string): Promise<string> {
  const key = await importKey(masterKey);
  const result = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: decodeBase64(iv) },
    key,
    decodeBase64(ciphertext)
  );
  return decoder.decode(result);
}

function isPrivateIPv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function validateBaseUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Base URL is invalid."); }
  if (url.protocol !== "https:") throw new Error("Only HTTPS Base URLs are allowed.");
  if (url.username || url.password || url.search || url.hash) throw new Error("Credentials, query strings and fragments are not allowed in Base URLs.");
  const host = url.hostname.toLowerCase().replace(/\\.$/, "");
  const isIpLiteral = /^\\d{1,3}(?:\\.\\d{1,3}){3}$/.test(host) || host.includes(":");
  const blockedSuffixes = [".localhost", ".local", ".internal", ".test", ".invalid", ".example"];
  if (!host || isIpLiteral || host === "localhost" || host === "metadata.google.internal" ||
      host === "metadata" || blockedSuffixes.some((suffix) => host.endsWith(suffix)) ||
      host === "home.arpa" || host.endsWith(".home.arpa") || isPrivateIPv4(host)) {
    throw new Error("This host is not allowed. Use a public DNS hostname over HTTPS.");
  }
  return url.toString().replace(/\/+$/, "");
}
