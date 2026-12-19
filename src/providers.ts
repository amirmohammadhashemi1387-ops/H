export interface DiscoveredModel {
  id: string;
  displayName: string;
}

export type ProviderCheckIssue = "invalid_key" | "rate_limited" | "provider_error" | "invalid_response";

export type ProviderCheckResult =
  | { ok: true; models: DiscoveredModel[] }
  | { ok: false; issue: ProviderCheckIssue; httpStatus?: number };

const MAX_MODELS = 150;

function getString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeModels(payload: unknown, provider: string): DiscoveredModel[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const rawItems = provider === "gemini" ? root.models : root.data;
  if (!Array.isArray(rawItems)) return [];

  const unique = new Map<string, DiscoveredModel>();
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;

    if (provider === "gemini") {
      const methods = Array.isArray(item.supportedGenerationMethods)
        ? item.supportedGenerationMethods
        : [];
      if (methods.length && !methods.includes("generateContent")) continue;
    }

    const rawId = getString(item.id) ?? getString(item.name);
    if (!rawId) continue;
    const id = provider === "gemini" ? rawId.replace(/^models\//, "") : rawId;
    const displayName = getString(item.display_name) ??
      getString(item.displayName) ??
      getString(item.name) ??
      id;
    if (!unique.has(id)) unique.set(id, { id, displayName });
    if (unique.size >= MAX_MODELS) break;
  }
  return [...unique.values()];
}

function endpointFor(provider: string): { url: string; headers: Record<string, string> } | null {
  switch (provider) {
    case "openai":
      return { url: "https://api.openai.com/v1/models", headers: {} };
    case "deepseek":
      return { url: "https://api.deepseek.com/v1/models", headers: {} };
    case "openrouter":
      return { url: "https://openrouter.ai/api/v1/models", headers: {} };
    case "groq":
      return { url: "https://api.groq.com/openai/v1/models", headers: {} };
    case "anthropic":
      return {
        url: "https://api.anthropic.com/v1/models",
        headers: { "anthropic-version": "2023-06-01" }
      };
    case "gemini":
      return {
        url: "https://generativelanguage.googleapis.com/v1beta/models",
        headers: { "x-goog-api-key": "" }
      };
    default:
      return null;
  }
}

/**
 * Checks credentials and discovers models using fixed, official provider hosts.
 * Custom URLs are intentionally excluded until a hardened outbound-URL policy exists.
 */
export async function checkProviderAndDiscoverModels(
  provider: string,
  apiKey: string
): Promise<ProviderCheckResult> {
  const endpoint = endpointFor(provider);
  if (!endpoint) return { ok: false, issue: "provider_error" };

  const headers: Record<string, string> = {
    accept: "application/json",
    ...endpoint.headers
  };

  if (provider === "gemini") {
    headers["x-goog-api-key"] = apiKey;
  } else if (provider === "anthropic") {
    headers["x-api-key"] = apiKey;
  } else {
    headers.authorization = "Bearer " + apiKey;
  }

  const requestOptions: RequestInit = {
    method: "GET",
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(15000)
  };

  // OpenRouter's model catalogue is public, so authenticate against its key
  // endpoint first; the public catalogue alone cannot prove that the key works.
  if (provider === "openrouter") {
    let keyResponse: Response;
    try {
      keyResponse = await fetch("https://openrouter.ai/api/v1/key", requestOptions);
    } catch {
      return { ok: false, issue: "provider_error" };
    }
    if (keyResponse.status === 401 || keyResponse.status === 403) {
      return { ok: false, issue: "invalid_key", httpStatus: keyResponse.status };
    }
    if (keyResponse.status === 429) {
      return { ok: false, issue: "rate_limited", httpStatus: keyResponse.status };
    }
    if (!keyResponse.ok) {
      return { ok: false, issue: "provider_error", httpStatus: keyResponse.status };
    }
  }

  let response: Response;
  try {
    response = await fetch(endpoint.url, requestOptions);
  } catch {
    return { ok: false, issue: "provider_error" };
  }

  if (response.status === 401 || response.status === 403) {
    return { ok: false, issue: "invalid_key", httpStatus: response.status };
  }
  if (response.status === 429) {
    return { ok: false, issue: "rate_limited", httpStatus: response.status };
  }
  if (!response.ok) {
    return { ok: false, issue: "provider_error", httpStatus: response.status };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, issue: "invalid_response", httpStatus: response.status };
  }

  const models = normalizeModels(payload, provider);
  const root = payload as Record<string, unknown>;
  const hasExpectedList = provider === "gemini"
    ? Array.isArray(root.models)
    : Array.isArray(root.data);

  if (!hasExpectedList) {
    return { ok: false, issue: "invalid_response", httpStatus: response.status };
  }

  return { ok: true, models };
}
