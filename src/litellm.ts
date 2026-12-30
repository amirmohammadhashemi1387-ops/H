import { validateBaseUrl } from "./security.ts";

type LiteLLMModel = { id: string; displayName?: string };

type LiteLLMConfig = {
  baseUrl: string;
  masterKey: string;
};

export interface ChatRouteInput {
  provider_name: string;
  chat_api_direct?: number | null;
  chat_api_litellm?: number | null;
}

export interface ChatRouteDecision {
  /** Call the provider itself with its stored base_url, decrypted API key and raw model_id. */
  useDirectProvider: boolean;
  /** A direct-route Responses API preference applies to this request. */
  useDirectResponses: boolean;
  /** A central LiteLLM-route Responses API preference applies to this request. */
  useLiteLLMResponses: boolean;
}

/**
 * Central LiteLLM routing is opt-in. By default every non-Cloudflare provider
 * is called directly with its stored API key and base_url, so the bot does not
 * depend on the central proxy at runtime. Set USE_CENTRAL_LITELLM="true"
 * (together with LITELLM_BASE_URL and LITELLM_MASTER_KEY) to route through it.
 */
export function shouldUseCentralLiteLLM(env: { USE_CENTRAL_LITELLM?: string }): boolean {
  return env.USE_CENTRAL_LITELLM === "true";
}

/**
 * Decides how one chat request is sent. Cloudflare Workers AI is always called
 * directly. Every other provider is called directly unless central LiteLLM is
 * explicitly enabled and the model has no direct-route preference.
 */
export function resolveChatRoute(
  env: { USE_CENTRAL_LITELLM?: string },
  conversation: ChatRouteInput
): ChatRouteDecision {
  const isCloudflare = conversation.provider_name === "cloudflare";
  const centralEnabled = shouldUseCentralLiteLLM(env);
  const useDirectProvider = isCloudflare || !centralEnabled || conversation.chat_api_direct === 1;
  return {
    useDirectProvider,
    useDirectResponses: !isCloudflare && conversation.chat_api_direct === 1,
    useLiteLLMResponses: centralEnabled && !isCloudflare && !useDirectProvider &&
      conversation.chat_api_litellm === 1
  };
}

export interface LiteLLMProvisionOptions {
  teamId?: string;
  virtualKey?: string;
  existingAliases?: Array<{ modelId: string; alias: string }>;
  maxNewModels?: number;
  verifyExisting?: boolean;
}

export interface LiteLLMProvisionResult {
  teamId: string;
  virtualKey: string;
  keyChanged: boolean;
  registeredAliases: Array<{ modelId: string; alias: string }>;
  pendingModelIds: string[];
}

export interface LiteLLMPartialState {
  teamId?: string;
  registeredAliases: Array<{ modelId: string; alias: string }>;
}

export class LiteLLMProvisionError extends Error {
  readonly partial: LiteLLMPartialState;

  constructor(message: string, partial: LiteLLMPartialState) {
    super(message);
    this.name = "LiteLLMProvisionError";
    this.partial = partial;
  }
}

// Keep the number of management calls per Worker invocation strictly bounded.
// Cloudflare Workers can stop an invocation once its subrequest budget is spent.
const DEFAULT_MAX_NEW_MODELS = 8;
const MAX_NEW_MODELS_HARD_LIMIT = 25;

function getObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function proxyConfig(env: { LITELLM_BASE_URL?: string; LITELLM_MASTER_KEY?: string }): LiteLLMConfig {
  if (!env.LITELLM_BASE_URL || !env.LITELLM_MASTER_KEY) {
    throw new Error("Central LiteLLM routing is not configured.");
  }
  const baseUrl = validateBaseUrl(env.LITELLM_BASE_URL).replace(/\/+$/, "").replace(/\/v1$/i, "");
  return { baseUrl, masterKey: env.LITELLM_MASTER_KEY };
}

function extractErrorMessage(parsed: unknown, raw: string): string {
  const root = getObject(parsed);
  const errorObject = getObject(root?.error);
  const detail = getObject(root?.detail);
  const message = (typeof root?.error === "string" ? root.error : undefined)
    ?? (typeof errorObject?.message === "string" ? errorObject.message : undefined)
    ?? (typeof root?.message === "string" ? root.message : undefined)
    ?? (typeof detail?.message === "string" ? detail.message : undefined)
    ?? (typeof root?.detail === "string" ? root.detail : undefined)
    ?? (typeof errorObject?.detail === "string" ? errorObject.detail : undefined)
    ?? (raw.trim() ? raw.trim() : "LiteLLM management request failed.");
  return message.slice(0, 700);
}

async function managementRequest(
  config: LiteLLMConfig,
  path: string,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const response = await fetch(config.baseUrl + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + config.masterKey
    },
    body: JSON.stringify(payload),
    redirect: "manual",
    signal: AbortSignal.timeout(20000)
  });
  const raw = await response.text();
  let parsed: unknown;
  try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = {}; }
  if (!response.ok) {
    const message = extractErrorMessage(parsed, raw);
    // Include the management endpoint and nested validation message, but never log request payloads or credentials.
    throw new Error("LiteLLM " + path + " HTTP " + response.status + ": " + message);
  }
  return getObject(parsed) ?? {};
}

async function managementGet(
  config: LiteLLMConfig,
  path: string
): Promise<{ ok: boolean; status: number; data: Record<string, unknown>; message?: string }> {
  try {
    const response = await fetch(config.baseUrl + path, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: "Bearer " + config.masterKey
      },
      redirect: "manual",
      signal: AbortSignal.timeout(10000)
    });
    const raw = await response.text();
    let parsed: unknown;
    try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = {}; }
    const data = getObject(parsed) ?? {};
    if (!response.ok) {
      return { ok: false, status: response.status, data, message: extractErrorMessage(parsed, raw) };
    }
    return { ok: true, status: response.status, data };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      data: {},
      message: error instanceof Error ? error.message : "network error"
    };
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function fetchKeyInfo(
  config: LiteLLMConfig,
  virtualKey: string
): Promise<{ state: "valid" | "invalid" | "unknown"; models?: string[] }> {
  const hashedKey = await sha256Hex(virtualKey);
  let response = await managementGet(config, "/key/info?key=" + hashedKey);
  if (!response.ok && (response.status === 400 || response.status === 404)) {
    // Older LiteLLM deployments only accept the plaintext key in the query string.
    response = await managementGet(config, "/key/info?key=" + encodeURIComponent(virtualKey));
  }
  if (!response.ok) {
    if (response.status === 400 || response.status === 404) {
      const message = (response.message ?? "").toLowerCase();
      if (message.includes("not found") || message.includes("does not exist") ||
          message.includes("invalid") || message.includes("no key")) {
        return { state: "invalid" };
      }
    }
    return { state: "unknown" };
  }
  const info = getObject(response.data.info) ?? response.data;
  if (info.blocked === true) return { state: "invalid" };
  if (typeof info.expires === "string") {
    const expiresAt = Date.parse(info.expires);
    if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) return { state: "invalid" };
  }
  const models = Array.isArray(info.models)
    ? info.models.filter((value): value is string => typeof value === "string")
    : undefined;
  return models ? { state: "valid", models } : { state: "valid" };
}

async function fetchTeamInfo(
  config: LiteLLMConfig,
  teamId: string
): Promise<{ state: "found" | "missing" | "unknown"; models?: string[] }> {
  const response = await managementGet(
    config,
    "/team/info?team_id=" + encodeURIComponent(teamId) + "&include_members=false"
  );
  if (!response.ok) {
    if (response.status === 404 || /team not found/i.test(response.message ?? "")) {
      return { state: "missing" };
    }
    return { state: "unknown" };
  }
  const teamInfo = getObject(response.data.team_info) ?? response.data;
  const models = Array.isArray(teamInfo.models)
    ? teamInfo.models.filter((value): value is string => typeof value === "string")
    : undefined;
  return models ? { state: "found", models } : { state: "found" };
}

function aliasFor(keyId: string, modelId: string): string {
  // A stable opaque namespace avoids exposing Telegram IDs or provider secrets.
  const safeKey = keyId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16).toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < modelId.length; i++) hash = Math.imul(hash ^ modelId.charCodeAt(i), 16777619);
  return "ag_" + safeKey + "_" + (hash >>> 0).toString(16);
}

function providerModel(provider: string, modelId: string): { model: string; apiBase?: string } {
  switch (provider) {
    case "openai": return { model: "openai/" + modelId };
    case "gemini": return { model: "gemini/" + modelId };
    case "anthropic": return { model: "anthropic/" + modelId };
    case "deepseek": return { model: "deepseek/" + modelId };
    case "openrouter": return { model: "openrouter/" + modelId };
    case "groq": return { model: "groq/" + modelId };
    case "custom": return { model: "openai/" + modelId };
    default: throw new Error("This provider cannot be provisioned through central LiteLLM routing.");
  }
}

function sameStringSet(left: Set<string>, rightSorted: string[]): boolean {
  if (left.size !== rightSorted.length) return false;
  for (const value of rightSorted) {
    if (!left.has(value)) return false;
  }
  return true;
}

export async function provisionLiteLLMModels(
  env: { LITELLM_BASE_URL?: string; LITELLM_MASTER_KEY?: string },
  keyId: string,
  provider: string,
  baseUrl: string,
  upstreamKey: string,
  models: LiteLLMModel[],
  options: LiteLLMProvisionOptions = {}
): Promise<LiteLLMProvisionResult> {
  if (provider === "cloudflare" || provider === "litellm") {
    throw new Error("This provider uses a separate routing path and cannot be registered as an upstream credential.");
  }
  const config = proxyConfig(env);
  const requestedMaxNew = Number.isFinite(options.maxNewModels)
    ? Math.floor(options.maxNewModels!)
    : DEFAULT_MAX_NEW_MODELS;
  const maxNewModels = Math.max(0, Math.min(requestedMaxNew, MAX_NEW_MODELS_HARD_LIMIT));
  const verifyExisting = options.verifyExisting !== false;
  const registeredAliases: Array<{ modelId: string; alias: string }> = [];
  let teamId = options.teamId || undefined;
  let virtualKey = options.virtualKey || undefined;
  let teamCreated = false;
  let teamModels: Set<string> | undefined;
  let keyModels: Set<string> | undefined;

  const aliasMap = new Map<string, string>();
  for (const entry of options.existingAliases ?? []) {
    if (entry.modelId && entry.alias) aliasMap.set(entry.modelId, entry.alias);
  }

  try {
    if (verifyExisting && teamId) {
      const teamInfo = await fetchTeamInfo(config, teamId);
      if (teamInfo.state === "missing") {
        teamId = undefined;
        virtualKey = undefined;
        keyModels = undefined;
      } else if (teamInfo.state === "found" && teamInfo.models) {
        teamModels = new Set(teamInfo.models);
      }
    }
    if (verifyExisting && virtualKey) {
      const keyInfo = await fetchKeyInfo(config, virtualKey);
      if (keyInfo.state === "invalid") {
        virtualKey = undefined;
      } else if (keyInfo.state === "valid" && keyInfo.models) {
        keyModels = new Set(keyInfo.models);
      }
    }

    if (!teamId) {
      const team = await managementRequest(config, "/team/new", {
        // Team aliases are display labels; a short suffix avoids collisions with a partial prior attempt.
        team_alias: "api-getaway-" + keyId.slice(0, 12) + "-" + crypto.randomUUID().slice(0, 6),
        models: [],
        max_budget: 20,
        budget_duration: "30d"
      });
      teamId = typeof team.team_id === "string" ? team.team_id : "";
      if (!teamId) throw new Error("LiteLLM did not return a team identifier.");
      teamCreated = true;
    }

    const missingModels = models.filter((item) => !aliasMap.has(item.id));
    const toRegister = missingModels.slice(0, maxNewModels);
    const pendingModelIds = missingModels.slice(maxNewModels).map((item) => item.id);
    for (const item of toRegister) {
      const alias = aliasFor(keyId, item.id);
      const mapped = providerModel(provider, item.id);
      const params: Record<string, unknown> = {
        model: mapped.model,
        api_key: upstreamKey
      };
      if (provider === "custom") {
        params.model = "openai/" + item.id;
        params.api_base = baseUrl.replace(/\/+$/, "");
      }
      await managementRequest(config, "/model/new", {
        model_name: alias,
        litellm_params: params,
        model_info: { mode: "chat", access_groups: [teamId] }
      });
      aliasMap.set(item.id, alias);
      registeredAliases.push({ modelId: item.id, alias });
    }

    const desiredAliases: string[] = [];
    const seenAliases = new Set<string>();
    for (const item of models) {
      const alias = aliasMap.get(item.id);
      if (alias && !seenAliases.has(alias)) {
        seenAliases.add(alias);
        desiredAliases.push(alias);
      }
    }
    const desiredSorted = [...desiredAliases].sort();

    if (teamCreated || !teamModels || !sameStringSet(teamModels, desiredSorted)) {
      await managementRequest(config, "/team/update", {
        team_id: teamId,
        models: desiredAliases
      });
    }

    let keyChanged = false;
    if (!virtualKey) {
      // Key aliases are globally unique in LiteLLM. A provisioning retry may reach
      // this step after an earlier attempt created the key but failed before saving
      // it locally, so never reuse a deterministic alias here.
      const keyAlias = "api-getaway-" + keyId.slice(0, 12) + "-" + crypto.randomUUID().slice(0, 8);
      const keyResult = await managementRequest(config, "/key/generate", {
        team_id: teamId,
        models: desiredAliases,
        key_alias: keyAlias,
        duration: "30d",
        max_budget: 20
      });
      virtualKey = typeof keyResult.key === "string" ? keyResult.key : "";
      if (!virtualKey) throw new Error("LiteLLM did not return a scoped virtual key.");
      keyChanged = true;
    } else if (!keyModels || !sameStringSet(keyModels, desiredSorted)) {
      await managementRequest(config, "/key/update", {
        key: virtualKey,
        models: desiredAliases
      });
    }

    return {
      teamId,
      virtualKey,
      keyChanged,
      registeredAliases,
      pendingModelIds
    };
  } catch (error) {
    if (error instanceof LiteLLMProvisionError) throw error;
    const partial: LiteLLMPartialState = {
      registeredAliases: [...registeredAliases]
    };
    if (teamId) partial.teamId = teamId;
    throw new LiteLLMProvisionError(
      error instanceof Error ? error.message : "LiteLLM provisioning failed.",
      partial
    );
  }
}

export async function revokeLiteLLMKey(
  env: { LITELLM_BASE_URL?: string; LITELLM_MASTER_KEY?: string },
  virtualKey: string,
  teamId?: string
): Promise<void> {
  const config = proxyConfig(env);
  let firstError: unknown;
  try {
    await managementRequest(config, "/key/delete", { keys: [virtualKey] });
  } catch (error) {
    firstError = error;
  }
  if (teamId) {
    try {
      await managementRequest(config, "/team/delete", { team_id: teamId });
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  }
  if (firstError !== undefined) throw firstError;
}
