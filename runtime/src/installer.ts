import { DISTRIBUTION, distributionHome } from "./distribution.js";
import { VERSION } from "./version.js";
import { parse as parseToml } from "smol-toml";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { executable } from "./agent-executable.js";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { packageResource, packageResources } from "./assets.js";
import { providerCircuitStatus, providers } from "./agent.js";
import { agentEnvironmentStatus, agentModelStatus, type AgentAdapter, validateAgentModel } from "./agent-settings.js";
import { refreshInstance } from "./bootstrap.js";
import type { BusinessWikiConfig } from "./contracts.js";
import { activeInstances, instanceId, registeredInstance, registerInstance, unregisterInstance } from "./registry.js";
import { assertSchedulerOwnership, installScheduler, schedulerStatus, uninstallScheduler } from "./scheduler.js";
import { atomicWrite, refreshWakeSignal, sha256, stableJson, utcNow } from "./util.js";
import { ExclusiveLease } from "./lease.js";
import { Store } from "./store.js";
import { activeUpdateIntent } from "./update-intent.js";

type JsonObject = Record<string, unknown>;
type Frontend = "traex" | "codex" | "claude";

const EVENTS = ["UserPromptSubmit", "Stop", "SessionEnd"] as const;
const EVENT_NAMES: Record<string, string> = { UserPromptSubmit: "userPromptSubmit", Stop: "stop", SessionEnd: "sessionEnd" };

function integrationPaths(frontend: Frontend): { hooks: string; config: string; skill: string } {
  if (frontend === "claude") {
    const home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    return { hooks: join(home, "settings.json"), config: join(home, "settings.json"), skill: join(home, "skills", "business-wiki-oss") };
  }
  return frontend === "traex"
    ? { hooks: join(homedir(), ".trae", "cli", "hooks.json"), config: join(homedir(), ".trae", "traecli.toml"), skill: join(homedir(), ".trae", "skills", "business-wiki-oss") }
    : { hooks: join(homedir(), ".codex", "hooks.json"), config: join(homedir(), ".codex", "config.toml"), skill: join(homedir(), ".codex", "skills", "business-wiki-oss") };
}

function providerExecutable(config: BusinessWikiConfig, frontend: Frontend): string | null {
  const section = config[frontend] && typeof config[frontend] === "object" ? (config[frontend] as JsonObject) : {};
  return executable(String(section.executable ?? frontend));
}

function selectFrontends(config: BusinessWikiConfig, requested: string, refreshing = false): Frontend[] {
  if (requested === "none") return [];
  const available = { traex: Boolean(providerExecutable(config, "traex")), codex: Boolean(providerExecutable(config, "codex")), claude: Boolean(providerExecutable(config, "claude")) };
  const requestedNames = requested === "both" ? ["traex", "codex"] : requested === "all" ? ["traex", "codex", "claude"] : requested.split(",");
  if (requested !== "auto" && requestedNames.some((name) => !["traex", "codex", "claude"].includes(name))) throw new Error("frontends must be none, auto, both, all, or comma-separated traex,codex,claude");
  const frontends: Frontend[] = requested === "auto" ? (["traex", "codex", "claude"] as Frontend[]).filter((frontend) => available[frontend]) : [...new Set(requestedNames)] as Frontend[];
  const missing = frontends.filter((frontend) => !available[frontend]);
  if (!refreshing && missing.length > 0) throw new Error(`Agent executable was not found for: ${missing.join(", ")}`);
  if (frontends.length === 0) throw new Error("no supported Agent CLI was found; install TraeX, Codex, or Claude Code. For CLI and Skill access only, run business-wiki-oss install --frontends none --manual-scheduler");
  return frontends;
}

export function integrationFrontends(config: BusinessWikiConfig, requested = "auto"): Frontend[] {
  return selectFrontends(config, requested);
}

const frontendNames = ["traex", "codex", "claude"] as const;
function knownFrontends(value: unknown): Frontend[] {
  return Array.isArray(value) ? frontendNames.filter(name => value.includes(name)) : [];
}

// An updater launched by an older package already supplies an intent, journal
// and the exact list recorded by the owner. A standalone install stays strict.
function isOwnedRefresh(config: BusinessWikiConfig, prior: JsonObject, requested: string): boolean {
  if (prior.owner !== "business-wiki-oss" || prior.instance_id !== instanceId(config) ||
      prior.frontends_mode === "none" || !Array.isArray(prior.frontends) || !prior.frontends.length ||
      prior.frontends.join(",") !== requested || activeUpdateIntent()?.pid !== process.ppid) return false;
  const journal = readJsonDocument(join(machineHome(), "update", "active.json"));
  const candidate = objectModel(journal.candidate);
  if (journal.phase !== "installing" || typeof candidate.bundle !== "string" ||
      typeof candidate.resources !== "string" || !process.argv[1]) return false;
  try {
    return realpathSync(candidate.bundle) === realpathSync(process.argv[1]) &&
      realpathSync(candidate.resources) === realpathSync(packageResources());
  } catch { return false; }
}

function frontendStatus(config: BusinessWikiConfig, manifest: JsonObject) {
  const configured = manifest.owner === "business-wiki-oss" && manifest.frontends_mode !== "none"
    ? knownFrontends(manifest.frontends) : [];
  const unavailable = configured.filter(name => !providerExecutable(config, name));
  const deferred = knownFrontends(manifest.deferred_frontends);
  const refresh_required = configured.filter(name => deferred.includes(name) && !unavailable.includes(name));
  return { configured, unavailable, refresh_required };
}

export function machineHome(): string {
  return distributionHome();
}

export function machineLauncher(): string {
  return join(machineHome(), "bin", "business-wiki-oss");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function treeHash(root: string): string {
  const values: string[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const metadata = lstatSync(path);
      if (metadata.isSymbolicLink()) throw new Error(`runtime resources contain a symlink: ${path}`);
      if (metadata.isDirectory()) walk(path);
      else if (metadata.isFile()) values.push(`${relativePath(root, path)}\u0000${sha256(readFileSync(path))}`);
    }
  };
  walk(root);
  return sha256(values.join("\n"));
}

function relativePath(root: string, path: string): string {
  return path.slice(root.length).replace(/^[/\\]+/, "").split("\\").join("/");
}

export function installMachineLauncher(options: { bundle?: string; resources?: string; version?: string } = {}): Record<string, unknown> {
  const home = machineHome();
  const runtimeDirectory = join(home, "runtime");
  const bin = join(home, "bin");
  const resourcesSource = options.resources ?? packageResources();
  const source = options.bundle ?? join(resourcesSource, "runtime-ts", "business-wiki-oss.mjs");
  const receipt = JSON.parse(readFileSync(join(resourcesSource, "runtime-ts", "runtime-build.json"), "utf8")) as JsonObject;
  if (receipt.distribution !== DISTRIBUTION) throw new Error("runtime belongs to another distribution");
  const bytes = readFileSync(source);
  if (receipt.sha256 !== sha256(bytes)) throw new Error("packaged TypeScript runtime integrity check failed");
  for (const dir of [runtimeDirectory, bin]) {
    const existing = lstatSync(dir, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) throw new Error("unsafe runtime installation directory");
  }
  mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  chmodSync(runtimeDirectory, 0o700);
  chmodSync(bin, 0o700);
  const runtime = join(runtimeDirectory, "business-wiki-oss.mjs");
  atomicWrite(runtime, bytes, 0o600);
  const resources = join(runtimeDirectory, "resources");
  const resourcesTemporary = `${resources}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  rmSync(resourcesTemporary, { recursive: true, force: true });
  cpSync(resourcesSource, resourcesTemporary, { recursive: true, errorOnExist: true });
  secureTree(resourcesTemporary);
  const resourcesBackup = `${resources}.previous-${process.pid}`;
  rmSync(resourcesBackup, { recursive: true, force: true });
  if (existsSync(resources)) renameSync(resources, resourcesBackup);
  renameSync(resourcesTemporary, resources);
  rmSync(resourcesBackup, { recursive: true, force: true });
  const node = realpathSync(process.execPath);
  const launcher = machineLauncher();
  atomicWrite(launcher, `#!/bin/sh\nset -eu\nexport BUSINESS_WIKI_OSS_PACKAGE_RESOURCES=${shellQuote(resources)}\nexec ${shellQuote(node)} --no-warnings ${shellQuote(runtime)} "$@"\n`, 0o700);
  const manifest = {
    format: 3,
    owner: "business-wiki-oss",
    primary_runtime: "typescript",
    node,
    runtime,
    runtime_sha256: sha256(bytes),
    resources,
    resources_sha256: treeHash(resources),
    version: options.version ?? VERSION,
    launcher,
    installed_at: utcNow(),
  };
  atomicWrite(join(home, ".business-wiki-oss-launcher.json"), `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
  return manifest;
}

function businessWikiHook(command: unknown, frontend: Frontend, event: string): boolean {
  if (typeof command !== "string" || !EVENTS.some(name => name === event)) return false;
  const owned = hookCommand(event, frontend);
  return command === owned || command === owned.replace(/ --managed$/, "");
}

function hookCommand(event: string, frontend: Frontend): string {
  return `${shellQuote(machineLauncher())} hook --event ${shellQuote(event)} --agent ${frontend} --managed`;
}

interface JsonRpcResponse { id?: number; result?: unknown; error?: unknown }

class AppServer {
  readonly child: ReturnType<typeof spawn>;
  private id = 0;
  private buffer = "";
  private pending = new Map<number, { resolve: (value: JsonObject) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

  constructor(binary: string, cwd: string, frontend: Frontend) {
    this.child = spawn(binary, ["app-server", "--listen", "stdio://"], {
      cwd,
      env: { ...process.env, BUSINESS_WIKI_OSS_BRAIN_INTERNAL: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (!this.child.stdout || !this.child.stdin) throw new Error(`${frontend} app-server stdio is unavailable`);
    this.child.stderr?.resume();
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      for (;;) {
        const index = this.buffer.indexOf("\n");
        if (index < 0) break;
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        try {
          const message = JSON.parse(line) as JsonRpcResponse;
          if (message.id == null) continue;
          const pending = this.pending.get(message.id);
          if (!pending) continue;
          clearTimeout(pending.timer);
          this.pending.delete(message.id);
          if (message.error) pending.reject(new Error(stableJson(message.error)));
          else if (message.result && typeof message.result === "object" && !Array.isArray(message.result)) pending.resolve(message.result as JsonObject);
          else pending.reject(new Error("app-server returned no object"));
        } catch {
          // Ignore non-protocol output.
        }
      }
    });
    const disconnected = () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`${frontend} app-server exited before responding`));
      }
      this.pending.clear();
    };
    this.child.on("error", disconnected);
    this.child.stdin.on("error", disconnected);
    this.child.on("close", disconnected);
  }

  request(method: string, params: JsonObject, timeoutMs = 15_000): Promise<JsonObject> {
    const id = ++this.id;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`app-server ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      if (!this.child.stdin) throw new Error("app-server stdin is unavailable");
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: JsonObject): void {
    if (!this.child.stdin) throw new Error("app-server stdin is unavailable");
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  close(): void {
    this.child.kill("SIGTERM");
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("app-server closed"));
    }
    this.pending.clear();
  }
}

interface HookSlot {
  command: string;
  key: string;
  added: boolean;
}
type Slots = Record<string, HookSlot>;

function hookFile(path: string): Buffer | null {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return null;
  if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.()) {
    throw new Error("Expected a regular Agent configuration file owned by the current user.");
  }
  return readFileSync(path);
}

function unchanged(path: string, before: Buffer | null): boolean {
  const now = hookFile(path);
  return before === null ? now === null : now !== null && now.equals(before);
}

function hookDocument(original: Buffer | null, frontend: Frontend): { document: JsonObject; hooks: JsonObject } {
  const doc: unknown = original ? JSON.parse(original.toString("utf8")) : {};
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("Invalid Agent settings document.");
  const document = doc as JsonObject;
  if (frontend === "claude" && "disableAllHooks" in document && typeof document.disableAllHooks !== "boolean") {
    throw new Error("Review the disableAllHooks setting before installing Hooks.");
  }
  if (!("hooks" in document)) document.hooks = {};
  if (!document.hooks || typeof document.hooks !== "object" || Array.isArray(document.hooks)) {
    throw new Error("Expected an object of Agent Hook groups.");
  }
  const hooks = document.hooks as JsonObject;
  for (const event of EVENTS) {
    if (event in hooks && !Array.isArray(hooks[event])) throw new Error(`Expected an array of Hook groups for ${event}.`);
  }
  return { document, hooks };
}

function hookKey(target: string, event: string, group: number, index: number): string {
  const name = event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  return `${target}:${name}:${group}:${index}`;
}

function matchingHooks(response: JsonObject, target: string, expected: Slots): Record<string, JsonObject> {
  const matches = new Map<string, JsonObject[]>(Object.keys(expected).map(event => [event, []]));
  const data = Array.isArray(response.data) ? response.data : [];
  for (const item of data) {
    const entry = objectModel(item);
    for (const value of Array.isArray(entry.hooks) ? entry.hooks : []) {
      const hook = objectModel(value);
      for (const [event, slot] of Object.entries(expected)) {
        if (hook.sourcePath !== target || hook.source !== "user" || hook.pluginId != null ||
            hook.eventName !== EVENT_NAMES[event] || hook.handlerType !== "command" || hook.command !== slot.command) continue;
        if (hook.key !== slot.key || hook.timeoutSec !== 2 || hook.isManaged !== false ||
            typeof hook.enabled !== "boolean" || typeof hook.currentHash !== "string" ||
            !/^sha256:[0-9a-f]{64}$/.test(hook.currentHash) ||
            (slot.added && (hook.async === true || hook.matcher != null))) throw new Error("Hook identity changed");
        matches.get(event)!.push(hook);
      }
    }
  }
  if ([...matches.values()].some(values => values.length !== 1)) throw new Error("Ambiguous Hook list");
  return Object.fromEntries([...matches].map(([event, values]) => [event, values[0]!]));
}

// A per-user decision may exist even if its previous handler was removed.
// Never replace a decision on the strength of a client's default status.
function hasDecision(config: JsonObject, key: string): boolean {
  const hooks = config.hooks;
  if (hooks === undefined) return false;
  if (hooks === null || typeof hooks !== "object" || Array.isArray(hooks)) return true;
  const state = (hooks as JsonObject).state;
  return state !== undefined && (state === null || typeof state !== "object" || Array.isArray(state) || Object.hasOwn(state, key));
}

function hookWarning(enabled?: boolean, changed = false): JsonObject {
  return {
    trusted: false, trust_changed: changed, ...(enabled === undefined ? {} : { enabled }),
    trust_warning: enabled === false ? "A Hook is disabled. Review the Agent's Hook settings to enable it."
      : "Review Hook permissions in the Agent. Existing decisions are preserved.",
  };
}

async function trustHooks(config: BusinessWikiConfig, target: string, expected: Slots, frontend: Frontend, installed: Buffer): Promise<JsonObject> {
  const binary = providerExecutable(config, frontend);
  if (!binary) return hookWarning();
  const settings = integrationPaths(frontend).config;
  const original = hookFile(settings);
  const client = new AppServer(binary, config._workspace_root, frontend);
  let changed = false;
  try {
    await client.request("initialize", { clientInfo: { name: "business-wiki-oss-installer", version: "2" }, capabilities: { experimentalApi: true } });
    client.notify("initialized", {});
    const list = async () => matchingHooks(await client.request("hooks/list", { cwds: [config._workspace_root] }), target, expected);
    const hooks = await list();
    if (Object.values(hooks).some(h => h.enabled !== true)) return hookWarning(false);
    const pending = Object.entries(hooks).filter(([, h]) => h.trustStatus !== "trusted");
    if (pending.length) {
      // Only an explicit installation of a new, unresolved handler is allowed
      // to establish trust. Updates and repairs never renew prior decisions.
      if (pending.some(([event, h]) => !expected[event]!.added || h.trustStatus !== "untrusted")) return hookWarning();
      const configRead = await client.request("config/read", { includeLayers: true });
      const layers = (Array.isArray(configRead.layers) ? configRead.layers : []).map(objectModel);
      const user = layers.filter(layer => objectModel(layer.name).type === "user");
      const version = user[0]?.version;
      if (user.length !== 1 || objectModel(user[0]?.name).file !== settings || user[0]?.disabledReason != null ||
          typeof version !== "string" || !/^sha256:[0-9a-f]{64}$/.test(version)) return hookWarning();
      const local = original ? parseToml(original.toString("utf8")) as JsonObject : {};
      for (const [event] of pending) {
        const { key } = expected[event]!;
        if (hasDecision(local, key) || layers.some(layer => hasDecision(objectModel(layer.config), key))) return hookWarning();
      }
      if (!unchanged(target, installed) || !unchanged(settings, original)) return hookWarning();
      const write = await client.request("config/batchWrite", {
        filePath: settings, expectedVersion: version,
        edits: [{
          keyPath: "hooks.state",
          value: Object.fromEntries(pending.map(([event, h]) => [expected[event]!.key, { enabled: true, trusted_hash: h.currentHash }])),
          mergeStrategy: "upsert",
        }],
        reloadUserConfig: true,
      });
      changed = true;
      if (write.status !== "ok" || write.filePath !== settings || write.overriddenMetadata != null) return hookWarning(undefined, changed);
    }
    const verified = await list();
    if (!unchanged(target, installed) || (!changed && !unchanged(settings, original))) return hookWarning(undefined, changed);
    if (Object.values(verified).some(h => h.enabled !== true)) return hookWarning(false, changed);
    if (Object.entries(verified).some(([event, h]) => h.trustStatus !== "trusted" || h.currentHash !== hooks[event]!.currentHash)) {
      return hookWarning(undefined, changed);
    }
    return { trusted: true, enabled: true, trust_changed: changed, keys: Object.fromEntries(Object.entries(expected).map(([event, slot]) => [event, slot.key])) };
  } catch {
    // The response may contain private settings. Keep the local definition
    // usable on clients without a compatible trust API and report review.
    return hookWarning(undefined, changed);
  } finally {
    client.close();
  }
}

export async function installHooks(config: BusinessWikiConfig, frontend: Frontend, refreshing = false): Promise<Record<string, unknown>> {
  const target = integrationPaths(frontend).hooks;
  const original = hookFile(target);
  const { document, hooks } = hookDocument(original, frontend);
  const expected: Slots = {};
  const installed: Array<Record<string, unknown>> = [];
  let changed = false;
  for (const event of EVENTS) {
    const groups = (hooks[event] ?? []) as unknown[];
    const command = hookCommand(event, frontend);
    let key: string | undefined;
    for (const [i, value] of groups.entries()) {
      const group = objectModel(value);
      if (!Array.isArray(group.hooks)) continue;
      for (const [j, item] of group.hooks.entries()) {
        const handler = objectModel(item);
        if (!businessWikiHook(handler.command, frontend, event)) continue;
        if (key || handler.type !== "command") throw new Error(`Review duplicate or custom ${event} Hook definitions before installing.`);
        key = hookKey(target, event, i, j);
        // Retain the exact position, including user-defined matchers and
        // neighbouring commands. An older spelling never receives new trust.
        if (handler.command !== command) { handler.command = command; changed = true; }
      }
    }
    const added = key === undefined;
    if (added) {
      if (refreshing) continue;
      key = hookKey(target, event, groups.length, 0);
      groups.push({ hooks: [{ type: "command", command, timeout: 2 }] });
      hooks[event] = groups;
      changed = true;
    }
    expected[event] = { command, key: key!, added };
    installed.push({ event, command });
  }
  let backup: string | null = null;
  const encoded = !changed && original ? original : Buffer.from(`${JSON.stringify(document, null, 2)}\n`, "utf8");
  if (changed && original) {
    backup = `${target}.business-wiki-oss-backup-${utcNow().replaceAll(":", "")}`;
    atomicWrite(backup, original, 0o600);
  }
  if (changed) {
    if (!unchanged(target, original)) throw new Error("Agent Hooks changed while installing. Review and retry.");
    atomicWrite(target, encoded, 0o600);
  }
  let trust: JsonObject;
  if (installed.length !== EVENTS.length) trust = hookWarning(false);
  else if (frontend === "claude") trust = { trust_required: false, enabled: document.disableAllHooks !== true };
  else {
    try { trust = await trustHooks(config, target, expected, frontend, encoded); }
    catch { trust = hookWarning(); }
  }
  return { target, frontend, changed, backup, installed, ...trust };
}

function hookRemoval(frontend: Frontend) {
  const target = integrationPaths(frontend).hooks;
  const original = hookFile(target);
  const { document, hooks } = hookDocument(original, frontend);
  let changed = false;
  for (const event of EVENTS) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    const kept: unknown[] = [];
    // The two app-server clients use both group and handler indices as
    // preference keys. An empty group reserves a position before a neighbour.
    for (const [index, value] of groups.entries()) {
      const group = objectModel(value);
      const entries = group.hooks;
      if (!Array.isArray(entries)) { kept.push(value); continue; }
      const handlers = entries.filter(item => !businessWikiHook(objectModel(item).command, frontend, event));
      if (handlers.length === entries.length) { kept.push(value); continue; }
      if (frontend !== "claude" && handlers.some((item, i) => entries[i] !== item)) {
        throw new Error(`Review the shared ${event} Hook group before removing commands. A user handler would change position.`);
      }
      changed = true;
      if (handlers.length || (frontend !== "claude" && index < groups.length - 1)) kept.push({ ...group, hooks: handlers });
    }
    hooks[event] = kept;
  }
  return { target, original, changed, document };
}

export function uninstallHooks(frontend: Frontend): Record<string, unknown> {
  const { target, original, changed, document } = hookRemoval(frontend);
  if (changed) {
    if (!unchanged(target, original)) throw new Error("Agent Hooks changed during removal. Review and retry.");
    atomicWrite(target, `${JSON.stringify(document, null, 2)}\n`, 0o600);
  }
  return { changed, target, frontend };
}

function secureTree(path: string): void {
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink()) throw new Error(`refusing symlinked managed tree: ${path}`);
  if (metadata.isDirectory()) {
    chmodSync(path, 0o700);
    for (const name of readdirSync(path)) secureTree(join(path, name));
  } else if (metadata.isFile()) chmodSync(path, 0o600);
}

// Portable ownership is per file, even when the chosen path matches a native
// or shared Skill. Never downgrade an incomplete file manifest to tree ownership.
function fileManagedSkill(receipt: JsonObject): boolean {
  return Object.hasOwn(receipt, "integration") || Object.hasOwn(receipt, "files");
}

function installSkillDirectory(target: string, frontend: Frontend | "shared"): Record<string, unknown> {
  const source = packageResource("skill");
  const marker = join(target, ".business-wiki-oss-managed.json");
  const receipt = readJsonDocument(marker);
  const managed = receipt.owner === DISTRIBUTION;
  if (managed && fileManagedSkill(receipt)) return { ...installPortableSkill(target), frontend };
  if (existsSync(target) && !managed) throw new Error(`refusing to replace unmanaged ${frontend} skill: ${target}`);
  const temporary = `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  rmSync(temporary, { recursive: true, force: true });
  cpSync(source, temporary, { recursive: true, errorOnExist: true });
  atomicWrite(join(temporary, ".business-wiki-oss-managed.json"), `${JSON.stringify({ owner: "business-wiki-oss", installed_at: utcNow() })}\n`, 0o600);
  secureTree(temporary);
  if (existsSync(target)) rmSync(target, { recursive: true, force: true });
  renameSync(temporary, target);
  return { source, target, frontend, changed: true };
}

export function installSkill(frontend: Frontend): Record<string, unknown> {
  return installSkillDirectory(integrationPaths(frontend).skill, frontend);
}

/** Copy the common Skill to any Agent's explicit Skill directory; no hooks or CLI detection. */
export function installPortableSkill(directory: string): Record<string, unknown> {
  if (!isAbsolute(directory)) throw new Error("portable Skill directory must be an absolute path");
  const target = resolve(directory), source = packageResource("skill"), markerName = ".business-wiki-oss-managed.json";
  const files = (root: string): Record<string, string> => {
    const result: Record<string, string> = {};
    const visit = (path: string): void => {
      const metadata = lstatSync(path);
      if (metadata.isSymbolicLink()) throw new Error("refusing a symlink in a portable Skill directory");
      if (metadata.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name));
      else if (metadata.isFile()) result[relativePath(root, path)] = sha256(readFileSync(path));
      else throw new Error("portable Skill directories may contain only regular files and directories");
    };
    visit(root);
    return result;
  };
  const desired = files(source);
  let previous: Record<string, string> = {}, present: Record<string, string> = {};
  if (existsSync(target) || (() => { try { return lstatSync(target).isSymbolicLink(); } catch { return false; } })()) {
    if (!lstatSync(target).isDirectory() || lstatSync(target).isSymbolicLink()) throw new Error("portable Skill target must be a real directory");
    present = files(target);
    let marker: JsonObject = {};
    try { marker = JSON.parse(readFileSync(join(target, markerName), "utf8")) as JsonObject; } catch { /* Unmanaged target. */ }
    if (marker.owner !== "business-wiki-oss" || marker.integration !== "skill-and-cli" || !marker.files || typeof marker.files !== "object" || Array.isArray(marker.files)) throw new Error("refusing to replace an unmanaged portable Skill directory");
    previous = marker.files as Record<string, string>;
    for (const [name, hash] of Object.entries(previous)) {
      if (!name || name.split(/[\\/]/).some(part => !part || part === "." || part === "..") || isAbsolute(name) || name === markerName || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("invalid portable Skill ownership record");
      if (present[name] !== undefined && present[name] !== hash) throw new Error(`refusing to overwrite a locally modified Skill file: ${name}`);
      if (existsSync(join(target, name)) && !lstatSync(join(target, name)).isFile()) throw new Error(`portable Skill file is now a directory: ${name}`);
    }
    for (const name of Object.keys(desired)) {
      if (!(name in previous) && existsSync(join(target, name))) throw new Error(`refusing to overwrite an unrelated Skill file: ${name}`);
    }
  }
  const temporary = `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const backup = `${temporary}.previous`;
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  try {
    if (existsSync(target)) cpSync(target, temporary, { recursive: true, errorOnExist: true });
    else mkdirSync(temporary, { mode: 0o700 });
    for (const name of Object.keys(previous)) if (!(name in desired)) rmSync(join(temporary, name), { force: true });
    for (const name of Object.keys(desired)) {
      const destination = join(temporary, name);
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      atomicWrite(destination, readFileSync(join(source, name)), 0o600);
    }
    atomicWrite(join(temporary, markerName), `${JSON.stringify({ owner: "business-wiki-oss", integration: "skill-and-cli", files: desired, installed_at: utcNow() })}\n`, 0o600);
    if (existsSync(target)) renameSync(target, backup);
    try { renameSync(temporary, target); }
    catch (error) { if (existsSync(backup)) renameSync(backup, target); throw error; }
    rmSync(backup, { recursive: true, force: true });
  } finally { rmSync(temporary, { recursive: true, force: true }); }
  return { source, target, integration: "skill-and-cli", changed: true, hooks_installed: false };
}

/** Explicit install/update refreshes already-owned inactive frontend guides too. */
export function refreshManagedSkills(skip: ReadonlySet<Frontend> = new Set()): Array<Record<string, unknown>> {
  const refreshed: Array<Record<string, unknown>> = [];
  for (const frontend of ["traex", "codex", "claude"] as const) {
    if (skip.has(frontend)) continue;
    const marker = join(integrationPaths(frontend).skill, ".business-wiki-oss-managed.json");
    let owned = false;
    try { owned = JSON.parse(readFileSync(marker, "utf8")).owner === "business-wiki-oss"; } catch { /* No managed installation. */ }
    if (owned) refreshed.push(installSkill(frontend));
  }
  // Shared guides can shadow frontend-specific guides. Refresh an existing owned
  // copy during explicit installation/update; never create or replace a user guide.
  const shared = join(homedir(), ".agents", "skills", "business-wiki-oss");
  let owned = false;
  try { owned = JSON.parse(readFileSync(join(shared, ".business-wiki-oss-managed.json"), "utf8")).owner === "business-wiki-oss"; } catch { /* No owned shared guide. */ }
  if (owned) refreshed.push(installSkillDirectory(shared, "shared"));
  return refreshed;
}

export function uninstallSkill(frontend: Frontend): Record<string, unknown> {
  const target = integrationPaths(frontend).skill;
  const marker = join(target, ".business-wiki-oss-managed.json");
  const receipt = readJsonDocument(marker);
  const managed = receipt.owner === DISTRIBUTION && !fileManagedSkill(receipt);
  if (existsSync(target) && managed) rmSync(target, { recursive: true, force: true });
  return { changed: managed, target, frontend };
}

export function claudeDesktopConfigPath(): string | null {
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json");
  if (process.platform === "win32" && process.env.APPDATA) return join(process.env.APPDATA, "Claude", "claude_desktop_config.json");
  return null;
}

/** Each instance owns only its stable MCP entry; unrelated desktop settings survive. */
export function configureClaudeDesktop(config: BusinessWikiConfig, remove = false): Record<string, unknown> {
  const target = claudeDesktopConfigPath();
  if (!target) {
    if (remove) return { changed: false, supported: false };
    throw new Error("Claude Desktop integration requires macOS or Windows");
  }
  const name = `business-wiki-oss-${instanceId(config)}`;
  if (existsSync(target) && (!lstatSync(target).isFile() || lstatSync(target).isSymbolicLink())) throw new Error("unsafe Claude Desktop config file");
  const original = existsSync(target) ? readFileSync(target, "utf8") : null;
  const document = original ? JSON.parse(original) as JsonObject : {};
  if (!document || typeof document !== "object" || Array.isArray(document)) throw new Error("invalid Claude Desktop config");
  const servers = objectModel(document.mcpServers);
  const desired = { command: machineLauncher(), args: ["--registered-cwd", config._workspace_root, "mcp", "--allow-writes"] };
  const previous = servers[name];
  if (previous && JSON.stringify(previous) !== JSON.stringify(desired)) throw new Error(`refusing to replace unmanaged Claude Desktop server: ${name}`);
  if (remove) delete servers[name];
  else servers[name] = desired;
  if (remove && !previous) return { changed: false, target, name };
  document.mcpServers = servers;
  const encoded = JSON.stringify(document, null, 2) + "\n";
  const changed = encoded !== original;
  if (changed && original) atomicWrite(`${target}.business-wiki-oss-backup-${utcNow().replaceAll(":", "")}`, original, 0o600);
  if (changed) atomicWrite(target, encoded, 0o600);
  return { changed, target, name, restart_required: changed, automatic_capture: false };
}

// Global hooks and guides are shared only by workspaces that requested that
// frontend. Preserve them when another owner's receipt cannot be verified.
function unusedFrontends(requested: Frontend[], exclude: string): Frontend[] {
  const removable = new Set(requested);
  if (removable.size === 0) return [];
  for (const entry of activeInstances()) {
    if (entry.instance_id === exclude) continue;
    const other = readJsonDocument(join(entry.brain_home, "state", "install.json"));
    if (other.owner !== DISTRIBUTION || other.instance_id !== entry.instance_id || !Array.isArray(other.frontends)) return [];
    for (const name of knownFrontends(other.frontends)) removable.delete(name);
  }
  return [...removable];
}

export async function installInstance(
  config: BusinessWikiConfig,
  options: { scheduler?: "managed" | "manual"; frontends?: string; claudeDesktop?: boolean; skillDirectory?: string } = {},
): Promise<Record<string, unknown>> {
  const previousInstall = readJsonDocument(join(config._brain_home, "state", "install.json"));
  if (options.scheduler === "manual" && existsSync(join(config._brain_home, "state", "scheduler.json"))) {
    throw new Error("uninstall the managed scheduler before selecting --manual-scheduler. Workspace data will be retained.");
  }
  const requested = options.frontends ?? "auto";
  if (options.scheduler !== "manual") assertSchedulerOwnership(config);
  const refresh = isOwnedRefresh(config, previousInstall, requested);
  const frontends = selectFrontends(config, requested, refresh);
  const priorDeferred = knownFrontends(previousInstall.deferred_frontends);
  // Keep registration, but never recreate a removed frontend's files. Once a
  // deferred CLI returns, an explicit install can reconnect the integration.
  const deferred = refresh ? frontends.filter(name => priorDeferred.includes(name) || !providerExecutable(config, name)) : [];
  const launcher = installMachineLauncher();
  const instanceRuntime = refreshInstance(config);
  new Store(config, { readOnly: false }).initialize();
  const skillDirectory = options.skillDirectory ?? (typeof previousInstall.skill_directory === "string" ? previousInstall.skill_directory : undefined);
  const hooks = [];
  const skills = [];
  for (const frontend of frontends) {
    if (deferred.includes(frontend)) continue;
    hooks.push(await installHooks(config, frontend, refresh));
    skills.push(installSkill(frontend));
  }
  if (options.frontends !== "none") skills.push(...refreshManagedSkills(new Set(frontends)));
  if (skillDirectory && !skills.some(entry => entry.target === resolve(skillDirectory) && entry.integration === "skill-and-cli")) {
    skills.push(installPortableSkill(skillDirectory));
  }
  const desktop = options.frontends === "none" && !options.claudeDesktop
    ? previousInstall.desktop ?? null
    : options.claudeDesktop || objectModel(previousInstall.desktop).name ? configureClaudeDesktop(config) : null;
  if (previousInstall.owner === DISTRIBUTION && previousInstall.instance_id === instanceId(config)) {
    const removed = knownFrontends(previousInstall.frontends).filter(name => !frontends.includes(name));
    for (const frontend of unusedFrontends(removed, instanceId(config))) {
      uninstallHooks(frontend);
      uninstallSkill(frontend);
    }
  }
  const previousRegistration = registeredInstance(config._brain_home);
  const registration = await registerInstance(config, true);
  let scheduler: JsonObject;
  try {
    scheduler = options.scheduler === "manual" ? { platform: "manual", healthy: true, loaded: false } : installScheduler(config);
  } catch (error) {
    if (!previousRegistration) await unregisterInstance(config);
    else if (!previousRegistration.active) await registerInstance(config, false);
    throw error;
  }
  const manifest = {
    format: 3,
    owner: "business-wiki-oss",
    primary_runtime: "typescript",
    instance_id: instanceId(config),
    installed_at: utcNow(),
    launcher,
    instance_runtime: instanceRuntime,
    frontends,
    ...(deferred.length ? { deferred_frontends: deferred } : {}),
    frontends_mode: options.frontends === "none" ? "none" : "native",
    ...(skillDirectory ? { skill_directory: skillDirectory } : {}),
    desktop,
    hooks,
    // An updater can run from a disposable, verified package checkout.
    // Record the same bundled files in the installed machine resources.
    skills: skills.map(entry => ({ ...entry, source: join(String(launcher.resources), "skill") })),
    registration,
    scheduler,
  };
  atomicWrite(join(config._brain_home, "state", "install.json"), `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
  return manifest;
}

export async function uninstallInstance(config: BusinessWikiConfig): Promise<Record<string, unknown>> {
  const installation = readJsonDocument(join(config._brain_home, "state", "install.json"));
  const owned = installation.owner === DISTRIBUTION && installation.instance_id === instanceId(config);
  const requested = owned ? knownFrontends(installation.frontends) : [];
  const unused = unusedFrontends(requested, instanceId(config));
  for (const frontend of unused) hookRemoval(frontend);
  const scheduler = uninstallScheduler(config);
  const desktop = owned && objectModel(installation.desktop).name
    ? configureClaudeDesktop(config, true) : { changed: false, reason: "desktop-not-managed" };
  const registration = await unregisterInstance(config);
  const hooks: Record<string, unknown>[] = [];
  const skills: Record<string, unknown>[] = [];
  for (const frontend of unused) {
    hooks.push(uninstallHooks(frontend));
    skills.push(uninstallSkill(frontend));
  }
  // A custom directory may also contain the user's own guidance. Explicitly
  // retain it instead of deleting an entire Agent's Skill directory on uninstall.
  if (typeof installation.skill_directory === "string") skills.push({ target: installation.skill_directory, changed: false, retained: true, reason: "portable-skill-retained" });
  rmSync(join(config._brain_home, "state", "install.json"), { force: true });
  return { uninstalled: true, desktop, scheduler, registration, machine_integrations_retained: unused.length < requested.length || !requested.length, hooks, skills };
}

export function installationStatus(config: BusinessWikiConfig): Record<string, unknown> {
  let manifest: JsonObject = {};
  try {
    manifest = JSON.parse(readFileSync(join(config._brain_home, "state", "install.json"), "utf8")) as JsonObject;
  } catch {
    manifest = {};
  }
  return {
    installed: manifest.owner === "business-wiki-oss",
    frontend_status: frontendStatus(config, manifest),
    manifest,
    scheduler: schedulerStatus(config),
    machine_launcher: existsSync(machineLauncher()),
    machine_launcher_path: machineLauncher(),
  };
}

export function agentStatus(config: BusinessWikiConfig): Record<string, unknown> {
  const available = { traex: Boolean(providerExecutable(config, "traex")), codex: Boolean(providerExecutable(config, "codex")), claude: Boolean(providerExecutable(config, "claude")) };
  const configured = String((config.agent as JsonObject | undefined)?.provider ?? "auto");
  const allowed = providers(config);
  const circuits = providerCircuitStatus(config) as Record<string, {status: string; retry_at: string | null}>;
  const installed = allowed.filter(key => available[key]);
  // Match the Worker's next eligible adapter. If none can run yet, show the
  // installed adapter due to retry first so the UI can explain the wait.
  const eligible = installed.filter(key => circuits[key]?.status !== "cooling-down");
  const selected = eligible[0] ?? installed.sort((a, b) =>
    String(circuits[a]?.retry_at).localeCompare(String(circuits[b]?.retry_at)))[0] ?? null;
  const roles = selected ? Object.keys(((config[selected] as JsonObject | undefined)?.roles as JsonObject | undefined) ?? {}) : [];
  return { configured, selected, available, allowed, eligible, fallback_allowed: configured === "auto", roles, models: { traex: agentModelStatus(config, "traex"), codex: agentModelStatus(config, "codex"), claude: agentModelStatus(config, "claude") }, environment: agentEnvironmentStatus(config), provider_circuits: circuits };
}

export async function setAgentModel(config: BusinessWikiConfig, adapter: AgentAdapter, model?: string | null): Promise<Record<string, unknown>> {
  if (!new Set(["traex", "codex", "claude"]).has(adapter)) throw new Error("adapter must be traex, codex, or claude");
  const normalized = model ? validateAgentModel(model) : "";
  const lease = new ExclusiveLease(join(config._brain_home, "state", "worker.lock"), "Business Wiki Worker");
  return lease.run(async () => {
    const path = join(config._brain_home, "config.json");
    const document = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
    const agent = { ...((document.agent as JsonObject | undefined) ?? {}) };
    const models = { ...((agent.models as JsonObject | undefined) ?? {}) };
    const previous = objectModel(models[adapter]);
    models[adapter] = normalized ? { mode: "explicit", model: normalized } : { mode: "inherit" };
    agent.models = models;
    document.agent = agent;
    atomicWrite(path, `${JSON.stringify(document, null, 2)}\n`, 0o600);
    config.agent = agent;
    refreshWakeSignal(config._brain_home, `agent-model-${adapter}-updated`);
    return {
      changed: String(previous.mode ?? "inherit") !== (normalized ? "explicit" : "inherit") || String(previous.model ?? "") !== normalized,
      adapter,
      previous: { mode: String(previous.mode ?? "inherit"), model: String(previous.model ?? "") },
      current: agentModelStatus(config, adapter),
    };
  });
}

function objectModel(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

/** The caller owns the instance Worker lease (including transactional upgrades). */
export function setProviderUnderLease(config: BusinessWikiConfig, provider: "auto" | "traex" | "codex" | "claude"): Record<string, unknown> {
  if (!["auto", "traex", "codex", "claude"].includes(provider)) throw new Error("unsupported background provider");
  const path = join(config._brain_home, "config.json");
  const document = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
  const agent = objectModel(document.agent);
  const previous = String(agent.provider ?? "auto");
  // Policy is independent of executable availability. In particular a missing
  // pinned binary must never keep an older automatic fallback policy active.
  document.agent = { ...agent, provider };
  if (previous !== provider) {
    atomicWrite(path, `${JSON.stringify(document, null, 2)}\n`, 0o600);
    refreshWakeSignal(config._brain_home, `agent-provider-${provider}-updated`);
  }
  config.agent = document.agent;
  const { selected, fallback_allowed } = agentStatus(config);
  return { changed: previous !== provider, previous, configured: provider, selected, fallback_allowed,
    hooks: [], skills: [], scheduler_reconfigured: false };
}

export async function setAgentProvider(config: BusinessWikiConfig, provider: "auto" | "traex" | "codex" | "claude"): Promise<Record<string, unknown>> {
  if (!new Set(["auto", "traex", "codex", "claude"]).has(provider)) throw new Error("provider must be auto, traex, codex, or claude");
  const lease = new ExclusiveLease(join(config._brain_home, "state", "worker.lock"), "Business Wiki Worker");
  return lease.run(async () => setProviderUnderLease(config, provider));
}

function readJsonDocument(path: string): JsonObject {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
  } catch {
    return {};
  }
}
