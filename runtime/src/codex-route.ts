import { existsSync, readFileSync } from "node:fs";
import { parse } from "smol-toml";

type Table = Record<string, unknown>;
interface CodexRoute {
  model: string;
  provider: string;
  overrides: string[];
  environmentKeys: string[];
  endpoints: string[];
}

function table(value: unknown): Table {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a Codex configuration table.");
  return value as Table;
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new Error("Check the Codex model provider ID in config.toml.");
  }
  return value;
}

// Only the route is inherited. Do not enable the user's tools or pass tokens,
// arbitrary headers, auth commands or unknown fields through process arguments.
export function readCodexRoute(path: string): CodexRoute {
  let config: Table = {};
  if (existsSync(path)) {
    try { config = parse(readFileSync(path, "utf8")); }
    catch { throw new Error("Cannot parse Codex config.toml. Repair it before running a background model."); }
  }
  const profiles = table(config.profiles);
  const profile = typeof config.profile === "string" ? profiles[config.profile] : undefined;
  if (config.profile !== undefined && !profile) throw new Error("Missing active Codex profile in config.toml.");
  const active = { ...config, ...table(profile) };
  const provider = identifier(active.model_provider ?? "openai");
  const route: CodexRoute = { provider, model: typeof active.model === "string" ? active.model : "",
    overrides: [], environmentKeys: [], endpoints: [] };
  const endpoint = (value: unknown) => {
    const error = new Error("Use an HTTPS or loopback Codex endpoint without credentials, queries or fragments.");
    if (typeof value !== "string" || /[\s?#\\]/.test(value)) throw error;
    let url: URL;
    try { url = new URL(value); } catch { throw error; }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.username || url.password || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) throw error;
    route.endpoints.push(value);
    return value;
  };
  const envName = (value: unknown) => {
    if (typeof value !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)) throw new Error("Invalid Codex provider environment variable name.");
    route.environmentKeys.push(value);
    return value;
  };
  const set = (key: string, value: unknown) => route.overrides.push(key + "=" + JSON.stringify(value));
  if (active.openai_base_url !== undefined) set("openai_base_url", endpoint(active.openai_base_url));
  if (active.model_provider !== undefined) set("model_provider", provider);
  const providers = table(active.model_providers);
  if (!Object.hasOwn(providers, provider)) return route; // The native CLI validates built-in IDs.
  const providerConfig = table(providers[provider]);
  const prefix = "model_providers." + provider + ".";
  const invalid = new Error("Unsupported Codex provider settings for isolated execution. Use a Responses endpoint and env_key or env_http_headers instead of embedded credentials.");
  for (const [key, value] of Object.entries(providerConfig)) {
    if (key === "name") set(prefix + key, provider);
    else if (key === "base_url") set(prefix + key, endpoint(value));
    else if (key === "env_key") set(prefix + key, envName(value));
    else if (key === "env_http_headers") {
      const pairs = Object.entries(table(value)).map(([header, name]) => {
        if (!/^[A-Za-z0-9_-]+$/.test(header)) throw invalid;
        return JSON.stringify(header) + "=" + JSON.stringify(envName(name));
      });
      route.overrides.push(prefix + key + "={" + pairs.join(",") + "}");
    } else if (key === "wire_api" && value === "responses") set(prefix + key, value);
    else if (["requires_openai_auth", "supports_websockets", "supports_standalone_web_search"].includes(key) && typeof value === "boolean") set(prefix + key, value);
    else if (["request_max_retries", "stream_max_retries", "stream_idle_timeout_ms", "websocket_connect_timeout_ms"].includes(key) && Number.isSafeInteger(value) && Number(value) >= 0) set(prefix + key, value);
    else if (key !== "env_key_instructions") throw invalid;
  }
  return route;
}
