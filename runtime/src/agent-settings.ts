import { readCodexRoute } from "./codex-route.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import type { BusinessWikiConfig } from "./contracts.js";
import { inheritedTraexModel } from "./traex-model.js";
import { atomicWrite, refreshWakeSignal, utcNow } from "./util.js";

type JsonObject = Record<string, unknown>;
export type AgentAdapter = "traex" | "codex" | "claude";
export type AgentEnvironmentScope = "common" | AgentAdapter;

const ENVIRONMENT_SCOPES: AgentEnvironmentScope[] = ["common", "traex", "codex", "claude"];
const RESERVED_ENVIRONMENT_NAMES = new Set([
  "BUSINESS_WIKI_OSS_BRAIN_INTERNAL",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "__proto__",
  "constructor",
  "HOME",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "LOGNAME",
  "NODE_OPTIONS",
  "NODE_PATH",
  "OLDPWD",
  "PATH",
  "PWD",
  "SHELL",
  "TRAE_HOME",
  "USER",
  "prototype",
]);
const MAX_ENVIRONMENT_VARIABLES = 64;
const MAX_ENVIRONMENT_VALUE_BYTES = 64 * 1024;
const MAX_RESOLVER_OUTPUT_BYTES = 64 * 1024;

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function parseTomlString(value: string): string {
  const trimmed = value.trim();
  const basic = /^("(?:\\.|[^"\\])*")(?:\s+#.*)?$/.exec(trimmed);
  if (basic) {
    try {
      const parsed: unknown = JSON.parse(basic[1]!);
      return typeof parsed === "string" ? parsed : "";
    } catch {
      return "";
    }
  }
  const literal = /^'([^']*)'(?:\s+#.*)?$/.exec(trimmed);
  if (literal) return literal[1]!;
  const bare = trimmed.replace(/\s+#.*$/, "");
  return /^[A-Za-z0-9._:/-]+$/.test(bare) ? bare : "";
}

function topLevelToml(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const result: Record<string, string> = {};
  let insideTable = false;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      insideTable = true;
      continue;
    }
    if (insideTable) continue;
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!match) continue;
    const value = parseTomlString(match[2]!);
    if (value) result[match[1]!] = value;
  }
  return result;
}

function adapterHome(adapter: AgentAdapter, environment: NodeJS.ProcessEnv): string {
  if (adapter === "claude") return environment.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  if (adapter === "traex") return environment.TRAE_HOME || join(homedir(), ".trae");
  return environment.CODEX_HOME || join(homedir(), ".codex");
}

function adapterConfigPath(adapter: AgentAdapter, environment: NodeJS.ProcessEnv): string {
  return join(adapterHome(adapter, environment), adapter === "claude" ? "settings.json" : adapter === "traex" ? "traecli.toml" : "config.toml");
}

export function userAgentDefaults(adapter: AgentAdapter, environment: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const path = adapterConfigPath(adapter, environment);
  if (adapter === "claude") {
    let settings: JsonObject = {};
    try { settings = object(JSON.parse(readFileSync(path, "utf8"))); } catch { /* CLI reports invalid settings. */ }
    const env = object(settings.env);
    return { config_path: path, config_exists: existsSync(path), model: String(environment.ANTHROPIC_MODEL || env.ANTHROPIC_MODEL || settings.model || ""), model_provider: "anthropic-compatible" };
  }
  if (adapter === "codex") {
    try {
      const route = readCodexRoute(path);
      return { config_path: path, config_exists: existsSync(path), model: route.model, model_provider: route.provider };
    } catch {
      // An unusable optional adapter must not break status for other adapters.
      // Execution revalidates the route and reports a safe, actionable error.
      return { config_path: path, config_exists: existsSync(path), model: "", model_provider: "invalid config.toml" };
    }
  }
  const values = topLevelToml(path);
  return {
    config_path: path,
    config_exists: existsSync(path),
    model: String(values.model ?? ""),
    model_provider: String(values.model_provider ?? ""),
  };
}

function codexCatalogDefault(environment: NodeJS.ProcessEnv = process.env): string {
  const path = join(adapterHome("codex", environment), "models_cache.json");
  if (!existsSync(path)) return "";
  try {
    const document = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
    const models = Array.isArray(document.models) ? document.models : [];
    const selected = models
      .map((value) => object(value))
      .filter((value) => String(value.visibility ?? "list") !== "hide" && String(value.slug ?? ""))
      .sort((left, right) => Number(left.priority ?? Number.MAX_SAFE_INTEGER) - Number(right.priority ?? Number.MAX_SAFE_INTEGER))[0];
    return selected ? String(selected.slug) : "";
  } catch {
    return "";
  }
}

function catalogModels(adapter: AgentAdapter, environment: NodeJS.ProcessEnv = process.env): string[] {
  if (adapter === "claude") return [];
  const path = adapter === "codex"
    ? join(adapterHome(adapter, environment), "models_cache.json")
    : join(adapterHome(adapter, environment), "cli", "models_cache.json");
  if (!existsSync(path)) return [];
  try {
    const document = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
    const models = Array.isArray(document.models) ? document.models : Array.isArray(document) ? document : [];
    return [...new Set(models.map((value) => object(value)).filter((value) => String(value.visibility ?? "list") !== "hide").map((value) => String(value.slug ?? value.config_name ?? value.name ?? "")).filter(Boolean))].slice(0, 100);
  } catch {
    return [];
  }
}

export function validateAgentModel(value: string): string {
  const model = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(model)) {
    throw new Error("model must be a 1-200 character Agent model identifier");
  }
  return model;
}

function roleModels(config: BusinessWikiConfig, adapter: AgentAdapter, role: string): string[] {
  const roles = object(object(config[adapter]).roles);
  const preferred = object(roles[role]).preferred_models;
  return Array.isArray(preferred) ? preferred.map(String).filter(Boolean) : [];
}

function configuredModel(config: BusinessWikiConfig, adapter: AgentAdapter): { mode: "inherit" | "explicit"; model: string } {
  const models = object(object(config.agent).models);
  const value = object(models[adapter]);
  const mode = value.mode === "explicit" ? "explicit" : "inherit";
  const model = mode === "explicit" && value.model ? validateAgentModel(String(value.model)) : "";
  return { mode, model };
}

export interface AgentModelSelection {
  candidates: string[];
  mode: "inherit" | "explicit" | "role-override";
  source: "agent-default" | "user-config" | "business-wiki-oss" | "role-override";
  configured_model: string;
  effective_model: string;
  model_provider: string;
  user_config_path: string;
}

export function agentModelSelection(
  config: BusinessWikiConfig,
  adapter: AgentAdapter,
  role: string,
  environment: NodeJS.ProcessEnv = process.env,
): AgentModelSelection {
  const defaults = userAgentDefaults(adapter, environment);
  const userModel = String(defaults.model ?? "");
  const provider = String(defaults.model_provider ?? "");
  const policy = configuredModel(config, adapter);
  if (policy.mode === "explicit") {
    return { candidates: [policy.model], mode: "explicit", source: "business-wiki-oss", configured_model: policy.model, effective_model: policy.model, model_provider: provider, user_config_path: String(defaults.config_path) };
  }
  const overrides = roleModels(config, adapter, role);
  if (overrides.length > 0) {
    return { candidates: overrides, mode: "role-override", source: "role-override", configured_model: overrides[0]!, effective_model: overrides[0]!, model_provider: provider, user_config_path: String(defaults.config_path) };
  }
  if ((adapter === "codex" || adapter === "claude") && userModel) {
    return { candidates: [validateAgentModel(userModel)], mode: "inherit", source: "user-config", configured_model: "", effective_model: userModel, model_provider: provider || "openai", user_config_path: String(defaults.config_path) };
  }
  if (adapter === "traex" && userModel) {
    const model = inheritedTraexModel(String(defaults.config_path), userModel, provider);
    return { candidates: [model ?? "default"], mode: "inherit", source: "user-config", configured_model: "", effective_model: userModel, model_provider: provider, user_config_path: String(defaults.config_path) };
  }
  const catalogDefault = adapter === "codex" ? codexCatalogDefault(environment) : "";
  return { candidates: ["default"], mode: "inherit", source: "agent-default", configured_model: "", effective_model: userModel || catalogDefault || "default", model_provider: provider || (adapter === "codex" ? "openai" : ""), user_config_path: String(defaults.config_path) };
}

export function agentModelStatus(config: BusinessWikiConfig, adapter: AgentAdapter, environment: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const roles = Object.keys(object(object(config[adapter]).roles));
  const selections = Object.fromEntries(roles.map((role) => [role, agentModelSelection(config, adapter, role, environment)]));
  const primary = agentModelSelection(config, adapter, roles[0] ?? "doctor", environment);
  return {
    adapter,
    mode: primary.mode === "role-override" ? "mixed" : primary.mode,
    source: primary.source,
    configured_model: primary.configured_model,
    effective_model: primary.effective_model,
    ...(adapter === "traex" && primary.mode === "inherit" && primary.candidates[0] !== "default"
      ? { catalog_model: primary.candidates[0] } : {}),
    model_provider: primary.model_provider,
    user_config_detected: primary.source === "user-config",
    available_models: catalogModels(adapter, environment),
    role_overrides: Object.fromEntries(Object.entries(selections).filter(([, value]) => value.mode === "role-override").map(([role, value]) => [role, value.candidates])),
  };
}

interface StoredEnvironmentVariable {
  value: string;
  secret: boolean;
  updated_at: string;
}

interface StoredEnvironmentResolver {
  executable: string;
  args: string[];
  timeout_seconds: number;
  updated_at: string;
}

interface StoredEnvironmentScope {
  variables: Record<string, StoredEnvironmentVariable>;
  resolver?: StoredEnvironmentResolver;
}

interface AgentEnvironmentDocument {
  format: 1;
  updated_at: string;
  scopes: Partial<Record<AgentEnvironmentScope, StoredEnvironmentScope>>;
}

export interface ResolvedAgentEnvironment {
  environment: NodeJS.ProcessEnv;
  injected_keys: string[];
  redaction_values: string[];
  resolver_runs: Array<{ scope: AgentEnvironmentScope; duration_ms: number; keys: string[] }>;
}

interface AgentEnvironmentResolutionRecord {
  format: 1;
  adapter: AgentAdapter;
  ok: boolean;
  source: "agent-call" | "manual-test";
  checked_at: string;
  duration_ms: number;
  environment_fingerprint: string;
  injected_keys: string[];
  resolver_runs: ResolvedAgentEnvironment["resolver_runs"];
  error: string | null;
}

function environmentStatePath(config: BusinessWikiConfig): string {
  return join(config._brain_home, "state", "agent-runtime-environment.json");
}

function environmentResolutionPath(config: BusinessWikiConfig, adapter: AgentAdapter): string {
  return join(config._brain_home, "state", `agent-runtime-environment-${adapter}-last.json`);
}

export function legacyAgentProxyStatePath(config: BusinessWikiConfig): string {
  return join(config._brain_home, "state", "agent-environment.json");
}

export function removeLegacyAgentProxyState(config: BusinessWikiConfig): boolean {
  const path = legacyAgentProxyStatePath(config);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export function validateAgentEnvironmentScope(raw: string): AgentEnvironmentScope {
  if (!ENVIRONMENT_SCOPES.includes(raw as AgentEnvironmentScope)) throw new Error("environment scope must be common, traex, codex, or claude");
  return raw as AgentEnvironmentScope;
}

export function validateAgentEnvironmentName(raw: string): string {
  const name = raw.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) throw new Error("environment variable name must match [A-Za-z_][A-Za-z0-9_]*");
  if (RESERVED_ENVIRONMENT_NAMES.has(name) || name.startsWith("DYLD_")) throw new Error(`${name} is reserved by the Agent runtime`);
  return name;
}

function validateEnvironmentValue(name: string, raw: string): string {
  if (Buffer.byteLength(raw, "utf8") > MAX_ENVIRONMENT_VALUE_BYTES || raw.includes("\u0000")) {
    throw new Error(`${name} exceeds the Agent environment value limit or contains NUL`);
  }
  return raw;
}

function emptyEnvironmentDocument(): AgentEnvironmentDocument {
  return { format: 1, updated_at: utcNow(), scopes: {} };
}

function normalizeResolver(raw: unknown): StoredEnvironmentResolver | undefined {
  const value = object(raw);
  if (!value.executable) return undefined;
  const executable = String(value.executable);
  if (!isAbsolute(executable) || executable.includes("\u0000")) throw new Error("Agent environment resolver executable must be an absolute path");
  const args = Array.isArray(value.args) ? value.args.map(String) : [];
  if (args.length > 64 || args.some((item) => Buffer.byteLength(item, "utf8") > 4_096 || item.includes("\u0000"))) throw new Error("Agent environment resolver arguments exceed the limit");
  const timeoutSeconds = Math.max(1, Math.min(Math.trunc(Number(value.timeout_seconds ?? 5)) || 5, 30));
  return { executable, args, timeout_seconds: timeoutSeconds, updated_at: String(value.updated_at ?? "") || utcNow() };
}

function readEnvironmentDocument(config: BusinessWikiConfig): AgentEnvironmentDocument {
  const path = environmentStatePath(config);
  if (!existsSync(path)) return emptyEnvironmentDocument();
  const raw = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
  if (Number(raw.format) !== 1) throw new Error("unsupported Agent environment state format");
  const scopes: AgentEnvironmentDocument["scopes"] = {};
  const rawScopes = object(raw.scopes);
  for (const scope of ENVIRONMENT_SCOPES) {
    const stored = object(rawScopes[scope]);
    const variables: Record<string, StoredEnvironmentVariable> = {};
    for (const [rawName, rawVariable] of Object.entries(object(stored.variables))) {
      const name = validateAgentEnvironmentName(rawName);
      const value = object(rawVariable);
      variables[name] = {
        value: validateEnvironmentValue(name, String(value.value ?? "")),
        secret: value.secret !== false,
        updated_at: String(value.updated_at ?? "") || utcNow(),
      };
    }
    if (Object.keys(variables).length > MAX_ENVIRONMENT_VARIABLES) throw new Error("Agent environment variable limit exceeded");
    const resolver = normalizeResolver(stored.resolver);
    if (Object.keys(variables).length > 0 || resolver) scopes[scope] = { variables, ...(resolver ? { resolver } : {}) };
  }
  return { format: 1, updated_at: String(raw.updated_at ?? "") || utcNow(), scopes };
}

function documentHasContent(document: AgentEnvironmentDocument): boolean {
  return ENVIRONMENT_SCOPES.some((scope) => {
    const value = document.scopes[scope];
    return Boolean(value && (Object.keys(value.variables).length > 0 || value.resolver));
  });
}

function writeEnvironmentDocument(config: BusinessWikiConfig, document: AgentEnvironmentDocument, reason: string): void {
  removeLegacyAgentProxyState(config);
  document.updated_at = utcNow();
  if (documentHasContent(document)) atomicWrite(environmentStatePath(config), `${JSON.stringify(document, null, 2)}\n`, 0o600);
  else rmSync(environmentStatePath(config), { force: true });
  refreshWakeSignal(config._brain_home, reason);
}

function scopeDocument(document: AgentEnvironmentDocument, scope: AgentEnvironmentScope): StoredEnvironmentScope {
  return document.scopes[scope] ?? { variables: {} };
}

function validateResolverExecutable(executable: string): void {
  const metadata = lstatSync(executable);
  if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error("Agent environment resolver must be a regular non-symlink file");
  if ((metadata.mode & 0o022) !== 0) throw new Error("Agent environment resolver must not be group/world writable");
  if ((metadata.mode & 0o111) === 0) throw new Error("Agent environment resolver must be executable");
  if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) throw new Error("Agent environment resolver must be owned by the current user");
}

export function setAgentEnvironmentVariables(
  config: BusinessWikiConfig,
  rawScope: string,
  rawVariables: unknown[],
): Record<string, unknown> {
  const scope = validateAgentEnvironmentScope(rawScope);
  if (rawVariables.length === 0) throw new Error("at least one Agent environment variable is required");
  if (rawVariables.length > MAX_ENVIRONMENT_VARIABLES) throw new Error("Agent environment variable limit exceeded");
  const names = new Set<string>();
  const variables = rawVariables.map((rawVariable) => {
    const raw = object(rawVariable);
    const name = validateAgentEnvironmentName(String(raw.name ?? ""));
    if (names.has(name)) throw new Error(`duplicate Agent environment variable: ${name}`);
    names.add(name);
    return {
      name,
      value: validateEnvironmentValue(name, String(raw.value ?? "")),
      secret: raw.secret !== false,
    };
  });
  const document = readEnvironmentDocument(config);
  const stored = scopeDocument(document, scope);
  const mergedNames = new Set([...Object.keys(stored.variables), ...variables.map((variable) => variable.name)]);
  if (mergedNames.size > MAX_ENVIRONMENT_VARIABLES) throw new Error("Agent environment variable limit exceeded");
  const updatedAt = utcNow();
  for (const variable of variables) {
    stored.variables[variable.name] = { value: variable.value, secret: variable.secret, updated_at: updatedAt };
  }
  document.scopes[scope] = stored;
  writeEnvironmentDocument(config, document, "agent-environment-updated");
  return agentEnvironmentStatus(config);
}

export function setAgentEnvironmentVariable(
  config: BusinessWikiConfig,
  rawScope: string,
  rawName: string,
  rawValue: string,
  secret = true,
): Record<string, unknown> {
  return setAgentEnvironmentVariables(config, rawScope, [{ name: rawName, value: rawValue, secret }]);
}

export function removeAgentEnvironmentVariable(config: BusinessWikiConfig, rawScope: string, rawName: string): Record<string, unknown> {
  const scope = validateAgentEnvironmentScope(rawScope);
  const name = validateAgentEnvironmentName(rawName);
  const document = readEnvironmentDocument(config);
  const stored = scopeDocument(document, scope);
  delete stored.variables[name];
  if (Object.keys(stored.variables).length > 0 || stored.resolver) document.scopes[scope] = stored;
  else delete document.scopes[scope];
  writeEnvironmentDocument(config, document, "agent-environment-updated");
  return agentEnvironmentStatus(config);
}

export function setAgentEnvironmentResolver(
  config: BusinessWikiConfig,
  rawScope: string,
  executable: string,
  args: string[] = [],
  timeoutSeconds = 5,
): Record<string, unknown> {
  const scope = validateAgentEnvironmentScope(rawScope);
  const resolver = normalizeResolver({ executable, args, timeout_seconds: timeoutSeconds, updated_at: utcNow() });
  if (!resolver) throw new Error("Agent environment resolver executable is required");
  validateResolverExecutable(resolver.executable);
  const document = readEnvironmentDocument(config);
  const stored = scopeDocument(document, scope);
  stored.resolver = resolver;
  document.scopes[scope] = stored;
  writeEnvironmentDocument(config, document, "agent-environment-resolver-updated");
  return agentEnvironmentStatus(config);
}

export function clearAgentEnvironmentResolver(config: BusinessWikiConfig, rawScope: string): Record<string, unknown> {
  const scope = validateAgentEnvironmentScope(rawScope);
  const document = readEnvironmentDocument(config);
  const stored = scopeDocument(document, scope);
  delete stored.resolver;
  if (Object.keys(stored.variables).length > 0) document.scopes[scope] = stored;
  else delete document.scopes[scope];
  writeEnvironmentDocument(config, document, "agent-environment-resolver-updated");
  return agentEnvironmentStatus(config);
}

export function clearAgentEnvironmentVariables(config: BusinessWikiConfig, rawScope: string): Record<string, unknown> {
  const scope = validateAgentEnvironmentScope(rawScope);
  const document = readEnvironmentDocument(config);
  const stored = scopeDocument(document, scope);
  if (stored.resolver) document.scopes[scope] = { variables: {}, resolver: stored.resolver };
  else delete document.scopes[scope];
  writeEnvironmentDocument(config, document, "agent-environment-variables-cleared");
  return agentEnvironmentStatus(config);
}

export function clearAgentEnvironmentScope(config: BusinessWikiConfig, rawScope: string): Record<string, unknown> {
  const scope = validateAgentEnvironmentScope(rawScope);
  const document = readEnvironmentDocument(config);
  delete document.scopes[scope];
  writeEnvironmentDocument(config, document, "agent-environment-cleared");
  return agentEnvironmentStatus(config);
}

function resolverAvailability(resolver: StoredEnvironmentResolver): { available: boolean; error: string | null } {
  try {
    validateResolverExecutable(resolver.executable);
    return { available: true, error: null };
  } catch (error) {
    return { available: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function agentEnvironmentStatus(config: BusinessWikiConfig, includeValues = false): Record<string, unknown> {
  const document = readEnvironmentDocument(config);
  const scopes = Object.fromEntries(ENVIRONMENT_SCOPES.map((scope) => {
    const stored = scopeDocument(document, scope);
    const variables = Object.entries(stored.variables).sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => ({
      name,
      ...(includeValues ? { value: value.value } : {}),
      secret: value.secret,
      configured: true,
      updated_at: value.updated_at,
    }));
    const availability = stored.resolver ? resolverAvailability(stored.resolver) : null;
    return [scope, {
      configured: variables.length > 0 || Boolean(stored.resolver),
      variables,
      resolver: stored.resolver ? {
        configured: true,
        executable: stored.resolver.executable,
        args_count: stored.resolver.args.length,
        timeout_seconds: stored.resolver.timeout_seconds,
        updated_at: stored.resolver.updated_at,
        ...availability,
      } : { configured: false },
    }];
  }));
  return {
    configured: ENVIRONMENT_SCOPES.some((scope) => Boolean((scopes[scope] as JsonObject).configured)),
    updated_at: documentHasContent(document) ? document.updated_at : null,
    scopes,
    last_resolution: {
      traex: agentEnvironmentResolutionStatus(config, "traex"),
      codex: agentEnvironmentResolutionStatus(config, "codex"),
      claude: agentEnvironmentResolutionStatus(config, "claude"),
    },
    limits: { variables_per_scope: MAX_ENVIRONMENT_VARIABLES, value_bytes: MAX_ENVIRONMENT_VALUE_BYTES, resolver_output_bytes: MAX_RESOLVER_OUTPUT_BYTES },
    values_redacted: !includeValues,
  };
}

function writeEnvironmentResolution(config: BusinessWikiConfig, record: AgentEnvironmentResolutionRecord): void {
  atomicWrite(environmentResolutionPath(config, record.adapter), `${JSON.stringify(record, null, 2)}\n`, 0o600);
}

export function agentEnvironmentResolutionStatus(config: BusinessWikiConfig, adapter: AgentAdapter): Record<string, unknown> | null {
  const path = environmentResolutionPath(config, adapter);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
    if (Number(raw.format) !== 1 || raw.adapter !== adapter) return null;
    const fingerprint = agentEnvironmentCachePolicy(config, adapter).fingerprint;
    return {
      adapter,
      ok: raw.ok === true,
      source: raw.source === "manual-test" ? "manual-test" : "agent-call",
      checked_at: String(raw.checked_at ?? ""),
      duration_ms: Number(raw.duration_ms ?? 0),
      current: String(raw.environment_fingerprint ?? "") === fingerprint,
      injected_keys: Array.isArray(raw.injected_keys) ? raw.injected_keys.map(String).sort() : [],
      resolver_runs: Array.isArray(raw.resolver_runs) ? raw.resolver_runs.map((value) => {
        const item = object(value);
        return { scope: String(item.scope ?? ""), duration_ms: Number(item.duration_ms ?? 0), keys: Array.isArray(item.keys) ? item.keys.map(String).sort() : [] };
      }) : [],
      error: raw.error ? String(raw.error).slice(0, 1_000) : null,
      values_redacted: true,
    };
  } catch {
    return null;
  }
}

async function executeResolver(
  config: BusinessWikiConfig,
  scope: AgentEnvironmentScope,
  resolver: StoredEnvironmentResolver,
  environment: NodeJS.ProcessEnv,
): Promise<{ variables: Record<string, string>; duration_ms: number }> {
  validateResolverExecutable(resolver.executable);
  const started = performance.now();
  const output = await new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(resolver.executable, resolver.args, {
      cwd: config._brain_home,
      env: environment,
      detached: true,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error?: Error, value = ""): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise(value);
    };
    const killGroup = (): void => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      killGroup();
      finish(new Error(`Agent environment resolver for ${scope} timed out`));
    }, resolver.timeout_seconds * 1_000);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RESOLVER_OUTPUT_BYTES) {
        killGroup();
        finish(new Error(`Agent environment resolver for ${scope} exceeded the output limit`));
      } else chunks.push(chunk);
    });
    child.once("error", (error) => finish(new Error(`Agent environment resolver for ${scope} failed to start: ${error.message}`)));
    child.once("close", (code, signal) => {
      if (code !== 0) finish(new Error(`Agent environment resolver for ${scope} exited unsuccessfully (${signal ?? code ?? "unknown"})`));
      else finish(undefined, Buffer.concat(chunks).toString("utf8"));
    });
  });
  let parsed: JsonObject;
  try {
    parsed = JSON.parse(output) as JsonObject;
  } catch {
    throw new Error(`Agent environment resolver for ${scope} did not return valid JSON; stdout must contain only the JSON object. Send shell startup messages and diagnostics to stderr`);
  }
  if (Number(parsed.version) !== 1) throw new Error(`Agent environment resolver for ${scope} must return version 1`);
  const values = object(parsed.environment);
  if (Object.keys(values).length > MAX_ENVIRONMENT_VARIABLES) throw new Error(`Agent environment resolver for ${scope} returned too many variables`);
  const variables: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(values)) {
    const name = validateAgentEnvironmentName(rawName);
    if (typeof rawValue !== "string") throw new Error(`Agent environment resolver variable ${name} must be a string`);
    variables[name] = validateEnvironmentValue(name, rawValue);
  }
  return { variables, duration_ms: Number((performance.now() - started).toFixed(1)) };
}

export async function resolveAgentEnvironment(
  config: BusinessWikiConfig,
  adapter: AgentAdapter,
  baseEnvironment: NodeJS.ProcessEnv = process.env,
  options: { source?: "agent-call" | "manual-test"; record?: boolean } = {},
): Promise<ResolvedAgentEnvironment> {
  const started = performance.now();
  const source = options.source ?? "agent-call";
  const shouldRecord = options.record !== false;
  const environment: NodeJS.ProcessEnv = { ...baseEnvironment };
  const injected = new Set<string>();
  const redactionValues = new Set<string>();
  const resolverRuns: ResolvedAgentEnvironment["resolver_runs"] = [];
  try {
    removeLegacyAgentProxyState(config);
    const document = readEnvironmentDocument(config);
    for (const scope of ["common", adapter] as AgentEnvironmentScope[]) {
      const stored = scopeDocument(document, scope);
      for (const [name, value] of Object.entries(stored.variables)) {
        environment[name] = value.value;
        injected.add(name);
        redactionValues.add(value.value);
      }
      if (stored.resolver) {
        const result = await executeResolver(config, scope, stored.resolver, environment);
        for (const [name, value] of Object.entries(result.variables)) {
          environment[name] = value;
          injected.add(name);
          redactionValues.add(value);
        }
        resolverRuns.push({ scope, duration_ms: result.duration_ms, keys: Object.keys(result.variables).sort() });
      }
    }
    const result = { environment, injected_keys: [...injected].sort(), redaction_values: [...redactionValues].filter(Boolean).sort((left, right) => right.length - left.length), resolver_runs: resolverRuns };
    if (shouldRecord) writeEnvironmentResolution(config, {
      format: 1,
      adapter,
      ok: true,
      source,
      checked_at: utcNow(),
      duration_ms: Number((performance.now() - started).toFixed(1)),
      environment_fingerprint: agentEnvironmentCachePolicy(config, adapter).fingerprint,
      injected_keys: result.injected_keys,
      resolver_runs: resolverRuns,
      error: null,
    });
    return result;
  } catch (error) {
    if (shouldRecord) {
      let fingerprint = "";
      try { fingerprint = agentEnvironmentCachePolicy(config, adapter).fingerprint; } catch { fingerprint = ""; }
      writeEnvironmentResolution(config, {
        format: 1,
        adapter,
        ok: false,
        source,
        checked_at: utcNow(),
        duration_ms: Number((performance.now() - started).toFixed(1)),
        environment_fingerprint: fingerprint,
        injected_keys: [...injected].sort(),
        resolver_runs: resolverRuns,
        error: error instanceof Error ? error.message.slice(0, 1_000) : String(error).slice(0, 1_000),
      });
    }
    throw error;
  }
}

export async function testAgentEnvironment(config: BusinessWikiConfig, adapter: AgentAdapter): Promise<Record<string, unknown>> {
  const result = await resolveAgentEnvironment(config, adapter, process.env, { source: "manual-test" });
  return { adapter, ok: true, injected_keys: result.injected_keys, resolver_runs: result.resolver_runs, values_redacted: true };
}

export function agentEnvironmentCachePolicy(config: BusinessWikiConfig, adapter: AgentAdapter): { fingerprint: string; dynamic: boolean } {
  const document = readEnvironmentDocument(config);
  const relevant = ["common", adapter].map((scope) => [scope, document.scopes[scope as AgentEnvironmentScope] ?? null]);
  const dynamic = relevant.some(([, value]) => Boolean((value as StoredEnvironmentScope | null)?.resolver));
  return { fingerprint: createHash("sha256").update(JSON.stringify(relevant)).digest("hex"), dynamic };
}
