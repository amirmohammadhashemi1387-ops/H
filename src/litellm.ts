import { validateBaseUrl } from "./security";

type LiteLLMModel = { id: string; displayName: string };

type LiteLLMConfig = {
  baseUrl: string;
  masterKey: string;
};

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
    // Include the management endpoint and nested validation message, but never log request payloads or credentials.
    throw new Error("LiteLLM " + path + " HTTP " + response.status + ": " + message.slice(0, 700));
  }
  return getObject(parsed) ?? {};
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

export async function provisionLiteLLMModels(
  env: { LITELLM_BASE_URL?: string; LITELLM_MASTER_KEY?: string },
  keyId: string,
  provider: string,
  baseUrl: string,
  upstreamKey: string,
  models: LiteLLMModel[],
  existingTeamId?: string
): Promise<{ teamId: string; virtualKey: string; aliases: Array<{ modelId: string; alias: string }> }> {
  if (provider === "cloudflare" || provider === "litellm") {
    throw new Error("This provider uses a separate routing path and cannot be registered as an upstream credential.");
  }
  const config = proxyConfig(env);
  let teamId = existingTeamId;
  if (!teamId) {
    const team = await managementRequest(config, "/team/new", {
      team_alias: "api-getaway-" + keyId.slice(0, 12),
      models: [],
      max_budget: 20,
      budget_duration: "30d"
    });
    teamId = typeof team.team_id === "string" ? team.team_id : "";
    if (!teamId) throw new Error("LiteLLM did not return a team identifier.");
  }

  const aliases: Array<{ modelId: string; alias: string }> = [];
  for (const item of models) {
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
    aliases.push({ modelId: item.id, alias });
  }

  await managementRequest(config, "/team/update", {
    team_id: teamId,
    models: aliases.map((item) => item.alias)
  });
  // Key aliases are globally unique in LiteLLM. A provisioning retry may reach
  // this step after an earlier attempt created the key but failed before saving
  // it locally, so never reuse a deterministic alias here.
  const keyAlias = "api-getaway-" + keyId.slice(0, 12) + "-" + crypto.randomUUID().slice(0, 8);
  const keyResult = await managementRequest(config, "/key/generate", {
    team_id: teamId,
    models: aliases.map((item) => item.alias),
    key_alias: keyAlias,
    duration: "30d",
    max_budget: 20
  });
  const virtualKey = typeof keyResult.key === "string" ? keyResult.key : "";
  if (!virtualKey) throw new Error("LiteLLM did not return a scoped virtual key.");
  return { teamId, virtualKey, aliases };
}

export async function revokeLiteLLMKey(
  env: { LITELLM_BASE_URL?: string; LITELLM_MASTER_KEY?: string },
  virtualKey: string,
  teamId?: string
): Promise<void> {
  const config = proxyConfig(env);
  await managementRequest(config, "/key/delete", { keys: [virtualKey] });
  if (teamId) await managementRequest(config, "/team/delete", { team_id: teamId });
}
