/**
 * A Responses-API preference belongs to the exact route that proved it:
 * the provider endpoint reached directly, or the central LiteLLM endpoint.
 * Success through LiteLLM must not force the direct provider route (and its
 * key) into Responses, and vice versa.
 */
export type ChatApiRoute = "direct" | "litellm";

export function normalizeChatApiEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  try {
    const url = new URL(trimmed);
    url.hash = "";
    url.search = "";
    return (url.origin + url.pathname).replace(/\/+$/, "");
  } catch {
    return trimmed;
  }
}

/** SQL boolean (1/0) for a direct-route Responses preference on model alias m/key alias k. */
export const DIRECT_RESPONSES_SQL =
  "(SELECT CASE WHEN EXISTS (SELECT 1 FROM model_chat_api_preferences p " +
  "WHERE p.provider_key_id=m.provider_key_id AND p.model_id=m.model_id " +
  "AND p.route='direct' AND p.endpoint=rtrim(k.base_url, '/') " +
  "AND p.api_format='responses') THEN 1 ELSE 0 END)";

/** SQL boolean (1/0) for a LiteLLM-route preference; bind the normalized LiteLLM /v1 endpoint. */
export const LITELLM_RESPONSES_SQL =
  "(SELECT CASE WHEN EXISTS (SELECT 1 FROM model_chat_api_preferences p " +
  "WHERE p.provider_key_id=m.provider_key_id AND p.model_id=m.model_id " +
  "AND p.route='litellm' AND p.endpoint=? AND p.api_format='responses') THEN 1 ELSE 0 END)";

export function litellmChatEndpoint(baseUrl: string | undefined): string {
  if (!baseUrl) return "";
  return normalizeChatApiEndpoint(baseUrl.replace(/\/+$/, "") + "/v1");
}

export async function persistChatApiPreference(
  db: D1Database,
  preference: {
    providerKeyId: string;
    modelId: string;
    route: ChatApiRoute;
    endpoint: string;
  }
): Promise<void> {
  await db.prepare(
    "INSERT INTO model_chat_api_preferences " +
    "(provider_key_id, model_id, route, endpoint, api_format, updated_at) " +
    "VALUES (?, ?, ?, ?, 'responses', ?) " +
    "ON CONFLICT(provider_key_id, model_id, route, endpoint) " +
    "DO UPDATE SET api_format='responses', updated_at=excluded.updated_at"
  ).bind(
    preference.providerKeyId,
    preference.modelId,
    preference.route,
    normalizeChatApiEndpoint(preference.endpoint),
    Date.now()
  ).run();
}
