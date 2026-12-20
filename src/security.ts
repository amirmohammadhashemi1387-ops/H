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

function isPrivateOrReservedIPv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 203 && b === 0);
}

/**
 * Validates user-supplied provider endpoints before any outbound request.
 * Workers cannot pin DNS answers through this API, so this is hostname/URL
 * hardening rather than a complete DNS-rebinding defense.
 */
export function validateBaseUrl(raw: string): string {
  if (typeof raw !== "string" || raw.length > 2048) {
    throw new Error("Base URL is invalid.");
  }

  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Base URL is invalid.");
  }

  if (url.protocol !== "https:") throw new Error("Only HTTPS Base URLs are allowed.");
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Credentials, query strings and fragments are not allowed in Base URLs.");
  }
  if (url.port && url.port !== "443") {
    throw new Error("Only the standard HTTPS port is allowed.");
  }

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const isIpLiteral = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
  const blockedSuffixes = [".localhost", ".local", ".internal", ".test", ".invalid", ".example", ".home.arpa"];
  const labels = host.split(".");
  const invalidHostname = labels.length < 2 ||
    labels.some((label) => !label || label.length > 63 ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));

  if (!host || invalidHostname || isIpLiteral ||
      host === "localhost" || host === "metadata.google.internal" || host === "metadata" ||
      blockedSuffixes.some((suffix) => host.endsWith(suffix)) ||
      isPrivateOrReservedIPv4(host)) {
    throw new Error("This host is not allowed. Use a public DNS hostname over HTTPS.");
  }

  url.hostname = host;
  return url.toString().replace(/\/+$/, "");
}
