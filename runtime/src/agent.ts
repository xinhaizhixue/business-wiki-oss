import { disabledTraexServers, privateTraexDirectory } from "./traex-isolation.js";
import { rejectedTraexModel, rejectedTraexSchema, TraexMetadataUnavailable, TraexSchemaUnsupported } from "./traex-model.js";
import { readCodexRoute } from "./codex-route.js";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { AgentBudgetExhausted, reserveAgentCall } from "./agent-budget.js";
import { executable } from "./agent-executable.js";
import { join } from "node:path";
import { spawn } from "node:child_process";

import type { BusinessWikiConfig } from "./contracts.js";
import { agentEnvironmentCachePolicy, agentModelSelection, resolveAgentEnvironment, type AgentAdapter } from "./agent-settings.js";
import { providerFailureCategory, type ProviderFailureSummary } from "./retry-policy.js";
import { atomicWrite, redactText, utcNow } from "./util.js";
import { activeUpdateIntent, isUpdatePreempted, UpdatePreempted, throwIfUpdateRequested } from "./update-intent.js";
import { AgentOutputSyntaxError, agentInputPrompt, assertAgentInputBudget, validationFeedbackPrompt, type AgentInputBudget } from "./agent-output.js";

type JsonObject = Record<string, unknown>;
export type AgentValidator = (value: JsonObject) => void;
export interface AgentRunTrace { operation_id: string; event_id: string; input_sha256: string; window_start: number; window_end: number }
export class AgentInvocationFailure extends Error {
  constructor(readonly role: string, failures: string[], readonly attempts: ProviderFailureSummary[], readonly retryAt?: string) {
    super(`all configured Agent providers failed for role ${role}: ${failures.join(" | ")}`);
    this.name = "AgentInvocationFailure";
  }
}

/** Keep validation debt distinct from network, login and process failures.
 * Wrapper messages may include untrusted model output. Use typed attempts. */
export function invalidAgentOutput(error: unknown): boolean {
  if (error instanceof AgentInvocationFailure)
    return error.attempts.length > 0 && error.attempts.every(item => item.category === "invalid-output");
  return retryableStructuredOutputFailure(error);
}

interface AgentAttempt { schemaName: string; promptSchema?: boolean; started?: boolean; startedAt: number; source: string; alias: string; identity?: JsonObject; logPath?: string; redactionValues?: string[]; trace?: AgentRunTrace }

export class AgentProvidersCoolingDown extends Error {
  readonly retryAt: string;

  constructor(retryAt: string) {
    super(`all configured Agent providers are cooling down until ${retryAt}`);
    this.name = "AgentProvidersCoolingDown";
    this.retryAt = retryAt;
  }
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

// One digest per library. Recheck the native flag after a day or on CLI,
// settings, route or model changes. No prompt or response is cached here.
function traexTransportKey(binary: string, model: string, selection: ReturnType<typeof agentModelSelection>, environment: string): string {
  try {
    const configTime = statSync(selection.user_config_path, { throwIfNoEntry: false })?.mtimeMs;
    return sha256(JSON.stringify([binary, statSync(binary).mtimeMs, model, selection, configTime, environment]));
  } catch {
    return "";
  }
}

function promptSchemaKnown(path: string, key: string): boolean {
  try {
    const info = statSync(path, { throwIfNoEntry: false });
    return !!info && info.size === key.length && Date.now() - info.mtimeMs < 86_400_000 && readFileSync(path, "utf8") === key;
  } catch {
    return false;
  }
}

export function providers(config: BusinessWikiConfig): Array<"traex" | "codex" | "claude"> {
  const requested = String((config.agent as JsonObject | undefined)?.provider ?? "auto");
  if (requested === "traex" || requested === "codex" || requested === "claude") return [requested];
  if (requested !== "auto") throw new Error("Invalid background Agent policy. Choose traex, codex, claude or auto.");
  return ["traex", "codex", "claude"];
}

function providerConfig(config: BusinessWikiConfig, selected: "traex" | "codex" | "claude"): JsonObject {
  const value = config[selected];
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function roleConfig(config: BusinessWikiConfig, selected: "traex" | "codex" | "claude", role: string): JsonObject {
  const roles = providerConfig(config, selected).roles;
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) return {};
  const value = (roles as JsonObject)[role];
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

async function requiredEnvironment(config: BusinessWikiConfig, selected: "traex" | "codex" | "claude"): Promise<{ environment: NodeJS.ProcessEnv; redactionValues: string[] }> {
  const resolved = await resolveAgentEnvironment(config, selected);
  const environment = resolved.environment;
  const required = providerConfig(config, selected).required_environment;
  if (required && typeof required === "object" && !Array.isArray(required)) {
    for (const [key, value] of Object.entries(required as JsonObject)) {
      // Relay routing belongs to the user's environment. Legacy bundled
      // requirements must never force a relay, including a provider-specific one.
      if (/(?:^|_)RELAY_ENABLED$/i.test(key)) continue;
      environment[key] = String(value);
    }
  }
  environment.BUSINESS_WIKI_OSS_BRAIN_INTERNAL = "1";
  return { environment, redactionValues: resolved.redaction_values };
}

function redactEnvironmentValues(value: string, values: string[]): string {
  let redacted = value;
  for (const secret of values) redacted = redacted.split(secret).join("[REDACTED_AGENT_ENV]");
  return redacted;
}

function readCircuitDocument(config: BusinessWikiConfig): JsonObject {
  try {
    const value: unknown = JSON.parse(readFileSync(join(config._brain_home, "state", "provider-circuits.json"), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
  } catch {
    return {};
  }
}

function circuitEntry(config: BusinessWikiConfig, provider: "traex" | "codex" | "claude"): JsonObject {
  const value = readCircuitDocument(config)[provider];
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function openCircuit(config: BusinessWikiConfig, provider: "traex" | "codex" | "claude"): { open: boolean; retryAt: string | null; category: string } {
  const entry = circuitEntry(config, provider);
  const retryAt = String(entry.retry_at ?? "") || null;
  return { open: Boolean(retryAt && Date.parse(retryAt) > Date.now()), retryAt, category: String(entry.category ?? "") };
}

/** Check the same policy as the runner before spending a maintenance turn. */
export function providersCoolingDown(config: BusinessWikiConfig): boolean {
  return providers(config).every(provider => openCircuit(config, provider).open);
}

function pinnedRetrySeconds(consecutive: number): number {
  return Math.min(3600, 60 * 2 ** Math.max(0, Math.min(6, consecutive - 1)));
}

function circuitDelaySeconds(config: BusinessWikiConfig, category: string, consecutive: number): number {
  const worker = config.worker && typeof config.worker === "object" && !Array.isArray(config.worker) ? config.worker as JsonObject : {};
  if (category === "agent-auth") {
    if (worker.provider_auth_cooldown_seconds != null) return Math.max(60, Number(worker.provider_auth_cooldown_seconds));
    // Another maintenance role uses the same login as the waiting queue.
    return providers(config).length === 1 ? Math.max(900, pinnedRetrySeconds(consecutive)) : 900;
  }
  if (category === "model-unavailable") return Math.max(60, Number(worker.provider_model_cooldown_seconds ?? 600));
  if (category === "response-schema-invalid") return Math.max(60, Number(worker.provider_schema_cooldown_seconds ?? 3_600));
  if (category === "provider-transient") return Math.max(60, Number(worker.provider_transient_cooldown_seconds ?? 300));
  if (category === "agent-timeout" && consecutive >= 2) return Math.max(60, Number(worker.provider_timeout_cooldown_seconds ?? 600));
  if (category === "process-failed" && consecutive >= 3) return Math.max(60, Number(worker.provider_process_cooldown_seconds ?? 300));
  return 0;
}

function recordProviderResult(config: BusinessWikiConfig, provider: "traex" | "codex" | "claude", category: string | null): JsonObject {
  const document = readCircuitDocument(config);
  const previous = document[provider] && typeof document[provider] === "object" && !Array.isArray(document[provider])
    ? document[provider] as JsonObject
    : {};
  const now = utcNow();
  if (!category) {
    document[provider] = { status: "closed", category: null, consecutive_failures: 0, retry_at: null, last_success_at: now };
  } else {
    const consecutive = String(previous.category ?? "") === category ? Number(previous.consecutive_failures ?? 0) + 1 : 1;
    const delay = circuitDelaySeconds(config, category, consecutive);
    document[provider] = {
      status: delay > 0 ? "open" : "closed",
      category,
      consecutive_failures: consecutive,
      retry_at: delay > 0 ? new Date(Date.now() + delay * 1_000).toISOString() : null,
      last_failure_at: now,
      ...(previous.last_success_at ? { last_success_at: previous.last_success_at } : {}),
    };
  }
  const path = join(config._brain_home, "state", "provider-circuits.json");
  atomicWrite(path, `${JSON.stringify(document, null, 2)}\n`, 0o600);
  return document[provider] as JsonObject;
}

export function providerCircuitStatus(config: BusinessWikiConfig): Record<string, unknown> {
  const document = readCircuitDocument(config);
  return Object.fromEntries(["traex", "codex", "claude"].map((provider) => {
    const entry = document[provider] && typeof document[provider] === "object" && !Array.isArray(document[provider]) ? document[provider] as JsonObject : {};
    const retryAt = String(entry.retry_at ?? "") || null;
    return [provider, {
      status: retryAt && Date.parse(retryAt) > Date.now() ? "cooling-down" : "available",
      category: entry.category ?? null,
      consecutive_failures: Number(entry.consecutive_failures ?? 0),
      retry_at: retryAt,
      last_failure_at: entry.last_failure_at ?? null,
      last_success_at: entry.last_success_at ?? null,
    }];
  }));
}

function agentFailureSummary(stdout: string, stderr: string, status: number | null): string {
  const messages: string[] = [];
  for (const line of stdout.split(/\r?\n/).slice(-200)) {
    try {
      const value = JSON.parse(line) as JsonObject;
      const type = String(value.type ?? "");
      const error = value.error;
      if (error && typeof error === "object" && !Array.isArray(error) && (error as JsonObject).message) messages.push(String((error as JsonObject).message));
      else if (typeof error === "string") messages.push(error);
      else if (value.is_error === true && Array.isArray(value.errors)) messages.push(value.errors.map(String).join("; "));
      else if (value.is_error === true && value.result) messages.push(String(value.result));
      else if (/error|failed/i.test(type) && value.message) messages.push(String(value.message));
    } catch {
      // Ignore non-JSON progress output; model text is never copied into diagnostics.
    }
  }
  const selected = messages.at(-1) ?? stderr.trim() ?? "";
  return redactText(selected || `Agent exited ${String(status)}`).slice(-2000);
}

function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function nullableSchema(raw: JsonObject): JsonObject {
  const schema = { ...raw };
  if (typeof schema.type === "string") {
    if (schema.type !== "null") schema.type = [schema.type, "null"];
  } else if (Array.isArray(schema.type) && !schema.type.includes("null")) {
    schema.type = [...schema.type, "null"];
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(null)) schema.enum = [...schema.enum, null];
  if (schema.type === undefined && schema.enum === undefined) {
    const alternatives = Array.isArray(schema.anyOf) ? schema.anyOf : [schema];
    return { anyOf: [...alternatives, { type: "null" }] };
  }
  return schema;
}

export function codexStrictResponseSchema(raw: unknown): unknown {
  if (Array.isArray(raw)) return raw.map((value) => codexStrictResponseSchema(value));
  if (!raw || typeof raw !== "object") return raw;
  const source = raw as JsonObject;
  const schema = Object.fromEntries(Object.entries(source).map(([key, value]) => [key, codexStrictResponseSchema(value)])) as JsonObject;
  // The provider accepts an array subset. Keep uniqueness in the canonical AJV
  // schema, but omit this unsupported keyword from the provider-only copy.
  if (source.type === "array" || (Array.isArray(source.type) && source.type.includes("array"))) delete schema.uniqueItems;
  if (!source.properties || typeof source.properties !== "object" || Array.isArray(source.properties)) return schema;
  const required = new Set(Array.isArray(source.required) ? source.required.map(String) : []);
  const properties = Object.fromEntries(Object.entries(source.properties as JsonObject).map(([name, value]) => {
    const transformed = codexStrictResponseSchema(value) as JsonObject;
    return [name, required.has(name) ? transformed : nullableSchema(transformed)];
  }));
  schema.properties = properties;
  schema.required = Object.keys(properties);
  schema.additionalProperties = false;
  return schema;
}

/** Undo only the null placeholders introduced for optional Codex properties.
 * Required values, genuinely nullable fields and unknown keys still reach the
 * canonical validator unchanged. Never coerce an invalid model value. */
export function canonicalCodexResponse(value: unknown, rawSchema: unknown): unknown {
  if (!rawSchema || typeof rawSchema !== "object" || Array.isArray(rawSchema)) return value;
  const schema = rawSchema as JsonObject;
  if (Array.isArray(value)) return value.map(item => canonicalCodexResponse(item, schema.items));
  if (!value || typeof value !== "object") return value;
  const properties = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
    ? schema.properties as JsonObject : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    const property = properties[key];
    if (!property || typeof property !== "object" || Array.isArray(property)) return [[key, item]];
    const declared = property as JsonObject;
    const nonNullable = (typeof declared.type === "string" && declared.type !== "null")
      || (Array.isArray(declared.type) && !declared.type.includes("null"))
      || (Array.isArray(declared.enum) && !declared.enum.includes(null));
    if (item === null && !required.has(key) && nonNullable) return [];
    return [[key, canonicalCodexResponse(item, property)]];
  }));
}

/** Our canonical schemas use draft-07-compatible keywords. Claude's CLI validates
 * its argument with draft-07 AJV, so project only the dialect declaration. The
 * original schema remains authoritative for the Wiki's response validation. */
export function claudeResponseSchema(raw: JsonObject): JsonObject {
  return { ...raw, $schema: "http://json-schema.org/draft-07/schema#" };
}

function schemaPathForProvider(config: BusinessWikiConfig, selected: "traex" | "codex" | "claude", schemaPath: string): string {
  if (selected !== "codex") return schemaPath;
  const source = readFileSync(schemaPath, "utf8");
  const directory = join(config._brain_home, "state", "agent-schema-cache");
  privateDirectory(directory);
  const path = join(directory, `${sha256(`codex-strict-v2\u0000${source}`)}.schema.json`);
  if (!existsSync(path)) {
    const strictSchema = codexStrictResponseSchema(JSON.parse(source));
    atomicWrite(path, `${JSON.stringify(strictSchema, null, 2)}\n`, 0o600);
  }
  return path;
}

function parseAgentOutput(raw: string): JsonObject {
  const trimmed = raw.trim();
  const candidates = [trimmed];
  const fenced = [...trimmed.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```/gi)];
  // TraeX occasionally appends a short explanation after its schema-constrained
  // JSON block. Accept exactly one fenced object and leave multiple blocks
  // ambiguous so deterministic validation still rejects them.
  if (fenced.length === 1 && fenced[0]?.[1]) candidates.push(fenced[0][1].trim());
  let failure: unknown = null;
  for (const candidate of candidates) {
    try {
      const value: unknown = JSON.parse(candidate);
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Agent output must be a JSON object");
      }
      return value as JsonObject;
    } catch (error) {
      failure = error;
    }
  }
  throw new AgentOutputSyntaxError(raw, failure instanceof Error ? failure.message : String(failure));
}

function retryableStructuredOutputFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "ValidationError" || error.message.startsWith("Agent output is not valid JSON:");
}

export class AgentRunner {
  readonly config: BusinessWikiConfig;

  constructor(config: BusinessWikiConfig) {
    this.config = config;
  }

  async run(
    role: string,
    prompt: string,
    schemaName: string,
    options: {
      images?: string[];
      validate?: AgentValidator;
      sensitive?: boolean;
      loginProbe?: boolean;
      beforeAttempt?: () => void;
      inputBudget?: AgentInputBudget;
      fresh?: boolean;
      trace?: AgentRunTrace;
      cacheScope?: (value: JsonObject) => string;
    } = {},
  ): Promise<JsonObject> {
    throwIfUpdateRequested();
    const schemaPath = join(this.config._brain_home, "schema", schemaName);
    if (!existsSync(schemaPath)) throw new Error(`missing output schema: ${schemaPath}`);
    const inputPrompt = agentInputPrompt(this.config, prompt, schemaName);
    assertAgentInputBudget(inputPrompt, options.inputBudget, role);
    const cacheDirectory = join(this.config._brain_home, "state", "agent-cache-ts");
    privateDirectory(cacheDirectory);
    const imageValues = options.images ?? [];
    const failures: string[] = [];
    const coolingUntil: string[] = [];
    const attempts: ProviderFailureSummary[] = [];
    const permitted = providers(this.config);
    const promptHash = sha256(inputPrompt);
    const schemaHash = sha256(readFileSync(schemaPath));
    const binding = (selected: AgentAdapter) => {
      const modelSelection = agentModelSelection(this.config, selected, role);
      let route: ReturnType<typeof readCodexRoute> | Error | undefined;
      if (selected === "codex") {
        try { route = readCodexRoute(modelSelection.user_config_path); }
        catch (error) { route = error instanceof Error ? error : new Error("Invalid Codex route"); }
      }
      const environmentPolicy = agentEnvironmentCachePolicy(this.config, selected);
      const cacheKey = sha256(
        JSON.stringify({ selected, role, modelSelection, route: route instanceof Error ? "invalid" : route?.overrides, environment: environmentPolicy.fingerprint, prompt: promptHash, schema: schemaHash, images: imageValues }),
      );
      const cachePath = join(cacheDirectory, `${cacheKey}.json`);
      return { modelSelection, route, environmentPolicy, cachePath };
    };
    const findBinary = (adapter: AgentAdapter) => executable(String(providerConfig(this.config, adapter).executable ?? adapter));
    let checkedCache = false;
    let eligibleProviderSeen = false;
    for (const [index, selected] of permitted.entries()) {
      const circuit = openCircuit(this.config, selected);
      // Only an explicit first probe may check a renewed pinned login.
      // Keep the circuit intact until a real response passes validation.
      const checkLogin = options.loginProbe && schemaName === "probe.schema.json" && permitted.length === 1 &&
        circuit.category === "agent-auth" && (this.config.worker as JsonObject | undefined)?.provider_auth_cooldown_seconds == null;
      if (circuit.open && circuit.retryAt && !checkLogin) {
        coolingUntil.push(circuit.retryAt);
        failures.push(`${selected}: provider cooling down (${circuit.category})`);
        continue;
      }
      eligibleProviderSeen = true;
      const providerSchemaPath = schemaPathForProvider(this.config, selected, schemaPath);
      const selectedConfig = providerConfig(this.config, selected);
      const binary = findBinary(selected);
      if (!binary) {
        const error = new Error("executable was not found");
        failures.push(`${selected}: ${error.message}`);
        recordProviderResult(this.config, selected, "process-failed");
        this.recordHealth(role, selected, "default", error.message, "process-failed");

        continue;
      }
      const current = binding(selected);
      // Check eligible providers in policy order before paying for another
      // diagnosis. A later live attempt resolves its settings again.
      if (!checkedCache && !options.fresh && !options.sensitive && options.validate) {
        checkedCache = true;
        for (const adapter of permitted.slice(index)) {
          try {
            if (adapter !== selected && (openCircuit(this.config, adapter).open || !findBinary(adapter))) continue;
            const entry = adapter === selected ? current : binding(adapter);
            if (entry.route instanceof Error || entry.environmentPolicy.dynamic || !existsSync(entry.cachePath)) continue;
            const cached = JSON.parse(readFileSync(entry.cachePath, "utf8")) as {
              provider?: string; role?: string; response?: JsonObject; scope?: string;
            };
            if (cached.provider !== adapter || cached.role !== role || !cached.response ||
                cached.scope !== options.cacheScope?.(cached.response)) continue;
            options.validate(cached.response);
            return cached.response;
          } catch {
            // An invalid cache or unavailable optional route cannot block the live request.
          }
        }
      }
      const { modelSelection, route, environmentPolicy, cachePath } = current;
      const candidates = [...modelSelection.candidates];
      const inheritsTraex = selected === "traex" && modelSelection.mode === "inherit" && modelSelection.source === "user-config";
      modelLoop: for (const model of candidates) {
        let attemptPrompt = inputPrompt;
        const transportPath = join(this.config._brain_home, "state", "traex-prompt-schema");
        const transportKey = selected === "traex" && options.validate && !environmentPolicy.dynamic
          ? traexTransportKey(binary, model, modelSelection, environmentPolicy.fingerprint)
          : "";
        let promptSchema = !!transportKey && promptSchemaKnown(transportPath, transportKey);
        const validationRetries = selected === "traex"
          ? Math.max(0, Math.min(Number(selectedConfig.output_validation_retries ?? 1), 2))
          : 0;
        for (let attempt = 0; attempt <= validationRetries;) {
          // A user may revoke permission while waiting for a previous attempt.
          options.beforeAttempt?.();
          const receipt: AgentAttempt = { schemaName, promptSchema, startedAt: Date.now(), source: modelSelection.source,
            alias: model === "default" || inheritsTraex ? modelSelection.effective_model : model, ...(options.trace ? { trace: options.trace } : {}) };
          let previousResponse: JsonObject | undefined;
          let validationStarted = false;
          try {
            throwIfUpdateRequested();
            if (route instanceof Error) throw route;
            const rawResponse = await this.runModel(
              selected,
              binary,
              role,
              model,
              attemptPrompt,
              providerSchemaPath,
              imageValues,
              options.sensitive ?? false,
              receipt,
              route,
            );
            // Evidence alias validation mutates its input. Keep the model's original
            // transport references when presenting a rejected response for correction.
            previousResponse = structuredClone(rawResponse);
            const response = selected === "codex"
              ? canonicalCodexResponse(rawResponse, JSON.parse(readFileSync(schemaPath, "utf8"))) as JsonObject
              : rawResponse;
            throwIfUpdateRequested();
            validationStarted = true;
            options.validate?.(response);
            this.recordAttemptValidation(receipt, options.validate ? "passed" : "not-requested");
            recordProviderResult(this.config, selected, null);
            this.recordHealth(role, selected, model, null, undefined, receipt);
            // A refreshed catalog can change the invocation ID after key selection.
            if (candidates.length === modelSelection.candidates.length &&
                !options.fresh && !environmentPolicy.dynamic && !options.sensitive && options.validate) {
              writeFileSync(
                cachePath,
                `${JSON.stringify({ format: 1, provider: selected, role, model, model_source: modelSelection.source,
                  created_at: new Date().toISOString(), scope: options.cacheScope?.(response), response }, null, 2)}\n`,
                { mode: 0o600 },
              );
              this.trimCache(cacheDirectory);
            }
            return response;
          } catch (error) {
            if (isUpdatePreempted(error) || error instanceof AgentBudgetExhausted) {
              // Budget preflight makes no call. A running process interrupted by
              // the scheduler still counts once, without tripping the adapter circuit.
              if (receipt.started) {
                this.recordAttemptValidation(receipt, "interrupted", error);
                this.recordHealth(role, selected, model, error.message, "interrupted", receipt);
              }
              throw error;
            }
            // The full contract is already in the prompt. Keep the refused
            // call on the budget and retry only with a local validator. A
            // transport negotiation is separate from output correction.
            if (error instanceof TraexSchemaUnsupported && options.validate && !promptSchema && !validationStarted) {
              this.recordAttemptValidation(receipt, "not-run", error);
              if (transportKey) atomicWrite(transportPath, transportKey);
              promptSchema = true;
              continue;
            }
            const message = redactText(redactEnvironmentValues(error instanceof Error ? error.message : String(error), receipt.redactionValues ?? [])).slice(0, 4000);
            // Validation messages can quote model output. Reuse the same classification
            // for the receipt, circuit and retry instead of parsing that text again.
            const invalid = validationStarted || retryableStructuredOutputFailure(error);
            const category = invalid ? "invalid-output" : providerFailureCategory(error);
            if (receipt.started) attempts.push({ provider: selected, model, category, occurrences: 1 });
            // Keep the separator reserved for actual attempts. A value quoted
            // by a validator must not inject an additional fallback into the UI.
            const detail = (invalid ? "Agent output validation failed: " : "") + message.replaceAll(" | ", " ｜ ");
            failures.push(`${selected}/${model}${attempt > 0 ? `#${attempt + 1}` : ""}: ${detail}`);
            this.recordAttemptValidation(receipt, invalid ? "failed" : "not-run", error);
            // A first launch can populate or rotate the native catalog. Only a
            // rejected thread start permits one retry of the same inherited
            // identity. The new attempt repeats permission and budget checks.
            if (inheritsTraex && candidates.length === 1 && attempt === 0 && !validationStarted &&
                error instanceof TraexMetadataUnavailable) {
              const current = agentModelSelection(this.config, selected, role);
              const next = current.candidates[0];
              if (next && next !== "default" && next !== model && current.mode === "inherit" &&
                  current.effective_model === modelSelection.effective_model &&
                  current.model_provider === modelSelection.model_provider &&
                  current.user_config_path === modelSelection.user_config_path) {
                candidates.push(next);
                continue modelLoop;
              }
            }
            recordProviderResult(this.config, selected, category);
            this.recordHealth(role, selected, model, message, category, receipt);
            if (category === "response-schema-invalid" || category === "provider-transient") break modelLoop;
            if (attempt >= validationRetries || !retryableStructuredOutputFailure(error)) break;
            const rejectedResponse = previousResponse ?? (error instanceof AgentOutputSyntaxError ? error.untrustedResponse : undefined);
            const corrected = validationFeedbackPrompt(inputPrompt, error as Error, rejectedResponse, options.inputBudget, schemaName);
            if (!corrected) break;
            attemptPrompt = corrected;
            attempt++;
          }
        }
      }
    }
    if (!eligibleProviderSeen && coolingUntil.length > 0) throw new AgentProvidersCoolingDown([...coolingUntil].sort()[0]!);
    const fixed = permitted.length === 1 ? circuitEntry(this.config, permitted[0]!) : null;
    // A pinned adapter may be offline for days. Don't exhaust a source's
    // processing attempts while waiting for that adapter to recover.
    const delay = pinnedRetrySeconds(Number(fixed?.consecutive_failures ?? 1));
    const retryAt = fixed ? new Date(Math.max(Date.now() + delay * 1000, Date.parse(String(fixed.retry_at)) || 0)).toISOString() : undefined;
    throw new AgentInvocationFailure(role, failures, attempts, retryAt);
  }

  private async runModel(
    selected: "traex" | "codex" | "claude",
    binary: string,
    role: string,
    model: string,
    prompt: string,
    schemaPath: string,
    images: string[],
    sensitive: boolean,
    receipt: AgentAttempt,
    route?: ReturnType<typeof readCodexRoute>,
  ): Promise<JsonObject> {
    throwIfUpdateRequested();
    const started = Date.now();
    const runId = `${new Date().toISOString().replaceAll(/[:.+-]/g, "")}-${role}-${randomUUID().slice(0, 8)}`;
    const staging = join(this.config._brain_home, "staging");
    const logs = join(this.config._brain_home, "logs");
    privateDirectory(staging);
    privateDirectory(logs);
    const outputPath = join(staging, `${runId}.response.json`);
    const logPath = join(logs, `${runId}.json`);
    receipt.logPath = logPath;
    receipt.identity = { run_id: runId, provider: selected, role, model };
    let args = [
      "--ask-for-approval",
      "never",
      "exec",
      "-C",
      this.config._workspace_root,
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--ephemeral",
      "--ignore-rules",
    ];
    // Keep user MCP, hook and tool configuration isolated even when the
    // selected model uses a custom endpoint. Validate before starting Codex.
    if (route) {
      args.push("--ignore-user-config");
      for (const override of route.overrides) args.push("--config", override);
    }
    const disabled =
      selected === "traex"
        ? ["hooks", "plugins", "apps", "multi_agent"]
        : ["hooks", "plugins", "apps", "multi_agent", "shell_tool", "unified_exec"];
    for (const capability of disabled) args.push("--disable", capability);
    // Older TraeX releases have no plugin_hooks feature name. TOML overrides
    // safely ignore that absent key; --disable rejects it before reading stdin.
    // Keep the existing hooks/plugins gates disabled on every supported version.
    if (selected === "traex") args.push("--config", "features.plugin_hooks=false");
    if (model !== "default") args.push("--model", model);
    const reasoning = String(roleConfig(this.config, selected, role).reasoning_effort ?? "medium");
    args.push(
      "--config",
      `model_reasoning_effort="${reasoning}"`,
      ...(receipt.promptSchema ? [] : ["--output-schema", schemaPath]),
      "--output-last-message",
      outputPath,
      "--json",
      "--color",
      "never",
    );
    if (selected === "traex") {
      const tools = providerConfig(this.config, selected).disallowed_tools;
      if (Array.isArray(tools)) for (const tool of tools) args.push("--disallowed-tool", String(tool));
    }
    args.push("-");
    for (const image of images) args.push("--image", image);
    let input = prompt;
    if (selected === "claude") {
      args = ["--print", "--safe-mode", "--setting-sources", "user", "--tools", "", "--strict-mcp-config",
        "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands", "--no-chrome",
        "--no-session-persistence", "--permission-mode", "dontAsk",
        "--settings", '{"disableAllHooks":true}', "--output-format", "json",
        "--json-schema", JSON.stringify(claudeResponseSchema(JSON.parse(readFileSync(schemaPath, "utf8")) as JsonObject))];
      if (model !== "default") args.push("--model", model);
      if (images.length > 0) {
        args[args.indexOf("--output-format") + 1] = "stream-json";
        args.push("--input-format", "stream-json", "--verbose");
        const content: JsonObject[] = [{ type: "text", text: prompt }];
        for (const image of images) {
          const bytes = readFileSync(image);
          const mediaType = bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? "image/png"
            : bytes[0] === 255 && bytes[1] === 216 ? "image/jpeg" : null;
          if (!mediaType || bytes.length > 10 * 1024 * 1024) throw new Error("Claude image must be PNG/JPEG and at most 10 MB");
          content.push({ type: "image", source: { type: "base64", media_type: mediaType, data: bytes.toString("base64") } });
        }
        input = JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
      }
    }
    const configuredTimeout = Number((this.config.worker as JsonObject | undefined)?.agent_timeout_seconds ?? 600);
    const resolvedEnvironment = await requiredEnvironment(this.config, selected);
    receipt.redactionValues = [
      ...resolvedEnvironment.redactionValues,
      ...(route?.endpoints ?? []),
      ...(route?.environmentKeys ?? []).map(key => resolvedEnvironment.environment[key] ?? "").filter(Boolean),
    ].sort((a,b) => b.length - a.length);
    if (selected === "traex") args.splice(args.indexOf("--config"), 0, ...disabledTraexServers(resolvedEnvironment.environment));
    const timeoutSeconds = reserveAgentCall(configuredTimeout);
    const isolated = selected === "traex" ? privateTraexDirectory(this.config._workspace_root) : undefined;
    if (isolated) args[args.indexOf("-C") + 1] = isolated;
    const result = await new Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
      (resolvePromise, rejectPromise) => {
        const child = spawn(binary, args, {
          cwd: isolated ?? this.config._workspace_root,
          env: resolvedEnvironment.environment,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
        child.once("spawn", () => {
          receipt.started = true;
          // Timeouts and interruptions skip the normal process receipt.
          receipt.identity = { ...receipt.identity, input_chars: input.length };
        });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let size = 0;
        let timedOut = false;
        let inputError: NodeJS.ErrnoException | null = null;
        let preempted: UpdatePreempted | null = null;
        let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
        let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
        const killGroup = (signal: NodeJS.Signals): void => {
          try {
            if (child.pid) process.kill(-child.pid, signal);
          } catch {
            child.kill(signal);
          }
        };
        const updatePoll = setInterval(() => {
          const intent = activeUpdateIntent();
          if (!intent || preempted) return;
          preempted = new UpdatePreempted(intent);
          killGroup("SIGTERM");
          forceKillTimer = setTimeout(() => killGroup("SIGKILL"), 2_000);
        }, 100);
        const clearTimers = (): void => {
          clearInterval(updatePoll);
          if (timeoutTimer) clearTimeout(timeoutTimer);
          if (forceKillTimer) clearTimeout(forceKillTimer);
        };
        const append = (target: Buffer[], value: Buffer): void => {
          size += value.length;
          if (size > 16 * 1024 * 1024) {
            try {
              if (child.pid) process.kill(-child.pid, "SIGKILL");
            } catch {
              child.kill("SIGKILL");
            }
            rejectPromise(new Error("Agent output exceeded the 16 MB limit"));
            return;
          }
          target.push(value);
        };
        child.stdout.on("data", (value: Buffer) => append(stdout, value));
        child.stderr.on("data", (value: Buffer) => append(stderr, value));
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          killGroup("SIGKILL");
        }, Math.max(1, timeoutSeconds) * 1000);
        child.on("error", (error) => {
          clearTimers();
          rejectPromise(error);
        });
        child.on("close", (status, signal) => {
          clearTimers();
          if (preempted) {
            rejectPromise(preempted);
            return;
          }
          if (timedOut) {
            rejectPromise(timeoutSeconds < configuredTimeout ? new AgentBudgetExhausted("deadline") : new Error(`Agent timed out after ${timeoutSeconds} seconds`));
            return;
          }
          if (inputError && status === 0) {
            rejectPromise(new Error(`Agent closed input before the complete prompt was delivered: ${inputError.code ?? inputError.message}`));
            return;
          }
          resolvePromise({
            status,
            signal,
            stdout: Buffer.concat(stdout).toString("utf8"),
            stderr: Buffer.concat(stderr).toString("utf8"),
          });
        });
        // A CLI can reject its model/arguments before reading a large prompt.
        // EPIPE must not crash the Worker and strand its claimed queue rows.
        // Preserve a nonzero child's real diagnostic; never accept success when
        // delivery of the complete prompt failed.
        child.stdin.on("error", (error: NodeJS.ErrnoException) => { inputError = error; });
        child.stdin.end(input);
      },
    ).finally(() => {
      if (isolated) rmSync(isolated, { recursive: true, force: true });
    });
    // Configuration parser diagnostics may print entire lines from a private file.
    const safeStderr = /^(?:error loading|failed to load) config(?:uration)?:/im.test(result.stderr)
      ? "Could not load the Agent configuration."
      : redactEnvironmentValues(result.stderr, receipt.redactionValues);
    const safeStdout = redactEnvironmentValues(result.stdout, receipt.redactionValues);
    const failureSummary = result.status === 0 ? "" : agentFailureSummary(safeStdout, safeStderr, result.status);
    writeFileSync(
      logPath,
      `${JSON.stringify(
        {
          run_id: runId,
          ...(receipt.trace ? { trace: receipt.trace } : {}),
          cache_hit: false,
          provider: selected,
          role,
          model,
          status: result.status,
          model_source: receipt.source,
          model_alias: receipt.alias,
          backend_model: null,
          process_status: result.status === 0 ? "succeeded" : "failed",
          validation_status: "pending",
          output_schema: receipt.schemaName,
          ...(receipt.promptSchema ? { schema_transport: "prompt" } : {}),
          schema_sha256: sha256(readFileSync(schemaPath)),
          input_chars: input.length,
          input_sha256: sha256(input),
          duration_ms: Date.now() - started,
          signal: result.signal,
          sensitive_input: sensitive,
          stderr: safeStderr.slice(-4000),
          failure_summary: failureSummary,
          output_exists: existsSync(outputPath),
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    if (result.status !== 0) {
      const category = providerFailureCategory(failureSummary);
      if (selected === "traex" && !receipt.promptSchema && !result.signal && !existsSync(outputPath) &&
          category === "response-schema-invalid" && rejectedTraexSchema(failureSummary)) {
        throw new TraexSchemaUnsupported(failureSummary);
      }
      if (selected === "traex" && !result.signal && !result.stdout.trim() && !existsSync(outputPath) &&
          rejectedTraexModel(result.stderr, model === "default" ? receipt.alias : model)) {
        throw new TraexMetadataUnavailable(failureSummary);
      }
      // Preserve the original summary in the receipt. An unfamiliar diagnostic
      // must not hide the nonzero exit from the provider's process cooldown.
      throw new Error(category === "other"
        ? `Agent exited ${String(result.status)}: ${failureSummary}` : failureSummary);
    }
    if (selected === "claude") {
      const envelope = images.length > 0
        ? result.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => parseAgentOutput(line)).reverse().find((value) => value.type === "result")
        : parseAgentOutput(result.stdout);
      if (!envelope) throw new Error("Claude stream did not contain a result envelope");
      if (envelope.type !== "result" || envelope.is_error || envelope.subtype !== "success") throw new Error(`Claude request failed: ${redactText(redactEnvironmentValues(String(envelope.subtype ?? "missing result status") + ": " + String(envelope.result ?? (Array.isArray(envelope.errors) ? envelope.errors.join("; ") : "")), resolvedEnvironment.redactionValues))}`);
      const response = envelope.structured_output;
      if (!response || typeof response !== "object" || Array.isArray(response)) throw new Error("Claude did not return required structured JSON output");
      return response as JsonObject;
    }
    if (!existsSync(outputPath)) throw new Error("Agent did not write the required JSON output");
    return parseAgentOutput(readFileSync(outputPath, "utf8"));
  }

  private recordAttemptValidation(receipt: AgentAttempt, status: string, error?: unknown): void {
    if (!receipt.logPath) return;
    const message = error instanceof Error ? error.message : error === undefined ? "" : String(error);
    const record = existsSync(receipt.logPath) ? JSON.parse(readFileSync(receipt.logPath, "utf8")) as JsonObject : {
      process_status: receipt.started ? "failed" : "not-started", output_schema: receipt.schemaName, cache_hit: false,
      model_source: receipt.source, model_alias: receipt.alias, backend_model: null, duration_ms: Date.now() - receipt.startedAt,
      ...receipt.identity, ...(receipt.trace ? { trace: receipt.trace } : {}),
    };
    atomicWrite(receipt.logPath, `${JSON.stringify({ ...record, validation_status: status,
      outcome: status === "interrupted" ? "interrupted" : status === "passed" ? "validated" : status === "failed" ? "invalid-output" : status === "not-run" ? "process-failed" : "unvalidated",
      validation_error_category: error === undefined ? null : status === "interrupted" ? "interrupted" : status === "failed" ? "invalid-output" : providerFailureCategory(error),
      validation_error: message ? redactText(redactEnvironmentValues(message, receipt.redactionValues ?? [])).slice(0, 4000) : null,
      validation_checked_at: new Date().toISOString(),
    }, null, 2)}\n`, 0o600);
  }

  private recordHealth(role: string, selected: string, model: string, error: string | null, category?: string, receipt?: AgentAttempt): void {
    const path = join(this.config._brain_home, "state", "model-health.json");
    let document: JsonObject = {};
    try {
      document = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
    } catch {
      // Start a fresh health document.
    }
    const previous = document[role] && typeof document[role] === "object" ? document[role] as JsonObject : {};
    document[role] = {
      ...previous,
      model_source: receipt?.source ?? null, model_alias: receipt?.alias ?? null, backend_model: null,
      invocation_started: receipt?.started ?? false,
      last_outcome: category === "interrupted" ? "interrupted" : error ? "failed" : "healthy",
      duration_ms: receipt ? Date.now() - receipt.startedAt : null,
      invocations: Number(previous.invocations ?? 0) + Number(Boolean(receipt?.started)),
      failed_invocations: Number(previous.failed_invocations ?? 0) + Number(Boolean(receipt?.started && error && category !== "interrupted")),
      interrupted_invocations: Number(previous.interrupted_invocations ?? 0) + Number(Boolean(receipt?.started && category === "interrupted")),
      provider: selected,
      ...(category === "interrupted" ? { last_interruption_at: new Date().toISOString() } : error ? { last_failure: model, last_failure_provider: selected, last_failure_category: category ?? providerFailureCategory(error),
        last_failure_at: new Date().toISOString(), error } : { last_good: model, last_good_provider: selected, last_success_at: new Date().toISOString(), error: null }),
      checked_at: new Date().toISOString(),
    };
    atomicWrite(path, `${JSON.stringify(document, null, 2)}\n`, 0o600);
  }

  private trimCache(directory: string): void {
    const entries = readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({ name, modified: statSync(join(directory, name)).mtimeMs }))
      .sort((left, right) => right.modified - left.modified);
    for (const entry of entries.slice(200)) unlinkSync(join(directory, entry.name));
  }
}
