import { randomBytes } from "node:crypto";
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
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { assertWorkspaceDistribution, distributionHome, INSTANCE_DIRECTORY } from "./distribution.js";

import { packageResources } from "./assets.js";
import { assertLocalInstance } from "./local-instance.js";
import { loadConfig } from "./config.js";
import type { BusinessWikiConfig } from "./contracts.js";
import { Publisher } from "./publisher.js";
import { Store } from "./store.js";
import { atomicWrite, safeSlug, sha256, utcNow, within } from "./util.js";

type JsonObject = Record<string, unknown>;

function privateDirectory(path: string): void {
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`refusing symlinked directory: ${path}`);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function rootId(path: string, used: Set<string>): string {
  const base = basename(path);
  let value = base.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || `root-${sha256(path).slice(0, 10)}`;
  value = value.slice(0, 80);
  let candidate = value;
  let suffix = 2;
  while (used.has(candidate)) {
    const tail = `-${suffix++}`;
    candidate = `${value.slice(0, 80 - tail.length)}${tail}`;
  }
  used.add(candidate);
  return candidate;
}

export function discoverRoots(workspace: string): Array<Record<string, unknown>> {
  const root = realpathSync(workspace);
  const used = new Set<string>();
  if (existsSync(join(root, ".git"))) return [{ id: rootId(".", used), path: ".", kind: "git", watch: true }];
  const result: Array<Record<string, unknown>> = [];
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    const metadata = lstatSync(path);
    if (!metadata.isDirectory() || metadata.isSymbolicLink() || name.startsWith(".") || !existsSync(join(path, ".git"))) continue;
    result.push({ id: rootId(name, used), path: name, kind: "git", watch: true });
    if (result.length >= 128) break;
  }
  return result;
}

function explicitRoots(workspace: string, values: string[]): Array<Record<string, unknown>> {
  const used = new Set<string>();
  return values.map((value) => {
    const path = realpathSync(isAbsolute(value) ? value : resolve(workspace, value));
    if (!within(path, workspace) || !lstatSync(path).isDirectory()) throw new Error(`workspace root is outside or missing: ${value}`);
    const relativePath = relative(workspace, path) || ".";
    return { id: rootId(relativePath, used), path: relativePath, kind: existsSync(join(path, ".git")) ? "git" : "directory", watch: true };
  });
}

export function materializeResources(brainHome: string, replace = false): string[] {
  const resources = packageResources();
  const copied: string[] = [];
  for (const directory of ["prompts", "schema", "automation"]) {
    const sourceRoot = join(resources, directory);
    const targetRoot = join(brainHome, directory);
    privateDirectory(targetRoot);
    const walk = (source: string): void => {
      for (const name of readdirSync(source).sort()) {
        const path = join(source, name);
        const metadata = lstatSync(path);
        if (metadata.isSymbolicLink()) throw new Error(`package resource contains a symlink: ${path}`);
        if (metadata.isDirectory()) walk(path);
        else if (metadata.isFile()) {
          const target = join(targetRoot, relative(sourceRoot, path));
          privateDirectory(resolve(target, ".."));
          if (existsSync(target) && !replace) continue;
          atomicWrite(target, readFileSync(path), 0o600);
          copied.push(target);
        }
      }
    };
    walk(sourceRoot);
  }
  return copied;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function writeLaunchers(brainHome: string): string[] {
  const directory = join(brainHome, "bin");
  privateDirectory(directory);
  const machineLauncher = resolve(distributionHome(), "bin", "business-wiki-oss");
  const command = existsSync(machineLauncher)
    ? `exec ${shellQuote(machineLauncher)} --brain-home ${shellQuote(brainHome)} "$@"`
    : (() => {
        const node = realpathSync(process.execPath);
        const runtime = realpathSync(process.argv[1] ?? "");
        return `exec ${shellQuote(node)} ${shellQuote(runtime)} --brain-home ${shellQuote(brainHome)} "$@"`;
      })();
  const brainctl = join(directory, "brainctl");
  atomicWrite(brainctl, `#!/bin/sh\nset -eu\n${command}\n`, 0o700);
  const collector = join(directory, "collect-lark-autonomous");
  atomicWrite(
    collector,
    `#!/bin/sh\nset -eu\nexport BUSINESS_WIKI_OSS_BRAIN_INTERNAL=1\nexec ${shellQuote(brainctl)} collect-lark --run\n`,
    0o700,
  );
  const legacy = join(directory, "collect-lark-with-traex");
  atomicWrite(legacy, readFileSync(collector), 0o700);
  return [brainctl, collector, legacy];
}

export function ensureLayout(config: BusinessWikiConfig): void {
  for (const path of [
    "state",
    "state/event-spool",
    "state/pending-corrections",
    "raw",
    "raw/sources",
    "raw/events",
    "generations",
    "archives",
    "logs",
    "staging",
    "staging/lark-collector",
    "evals/results",
  ]) privateDirectory(join(config._brain_home, path));
}

function ignoreWorkspaceKnowledge(workspace: string): { path: string; updated: boolean } | null {
  // Git worktrees and submodules use a .git file; nested workspaces inherit Git.
  let ancestor = workspace;
  while (!existsSync(join(ancestor, ".git"))) {
    const parent = dirname(ancestor);
    if (parent === ancestor) return null;
    ancestor = parent;
  }
  const path = join(workspace, ".gitignore");
  const metadata = lstatSync(path, { throwIfNoEntry: false });
  if (metadata && !metadata.isFile()) throw new Error(`refusing non-regular Git ignore file: ${path}`);
  const content = metadata ? readFileSync(path, "utf8") : "";
  const rule = "/.business-wiki-oss/";
  const rules = content.split(/\r?\n/).filter((line) => line.trim() && !line.startsWith("#"));
  // Append after existing negations as well; repeated init is byte-for-byte stable.
  if (rules.at(-1) === rule) return { path, updated: false };
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const separator = content && !content.endsWith("\n") ? newline : "";
  // atomicWrite is for private Wiki storage and chmods its parent to 0700.
  // A repository directory must retain its existing permissions.
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, `${content}${separator}${rule}${newline}`, { flag: "wx", mode: 0o600 });
    chmodSync(temporary, metadata ? metadata.mode & 0o777 : 0o644);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return { path, updated: true };
}

export function initializeWorkspace(
  workspaceInput: string,
  options: {
    name?: string;
    purpose?: string;
    rootsMode?: "auto" | "none";
    roots?: string[];
    enableLark?: boolean;
    agentProvider?: "auto" | "traex" | "codex" | "claude";
  } = {},
): Record<string, unknown> {
  if (options.agentProvider !== undefined && !["auto", "traex", "codex", "claude"].includes(options.agentProvider)) {
    throw new Error("Choose --agent auto, traex, codex or claude for background compilation.");
  }
  const workspace = realpathSync(resolve(workspaceInput));
  if (!lstatSync(workspace).isDirectory()) throw new Error(`workspace is not a directory: ${workspace}`);
  const brainHome = join(workspace, INSTANCE_DIRECTORY);
  assertLocalInstance(brainHome);
  assertWorkspaceDistribution(brainHome);
  const workspaceGitignore = ignoreWorkspaceKnowledge(workspace);
  privateDirectory(brainHome);
  const gitignore = join(brainHome, ".gitignore");
  if (!existsSync(gitignore)) atomicWrite(gitignore, "*\n!.gitignore\n", 0o600);
  const configPath = join(brainHome, "config.json");
  const created = !existsSync(configPath);
  let document: JsonObject;
  if (created) {
    document = JSON.parse(readFileSync(join(packageResources(), "default-config.json"), "utf8")) as JsonObject;
    const mode = options.roots?.length ? (options.rootsMode === "auto" ? "auto" : "manual") : options.rootsMode ?? "auto";
    document.instance_id = randomBytes(8).toString("hex");
    document.workspace = {
      id: safeSlug(basename(workspace) || workspace).slice(0, 64),
      name: options.name ?? basename(workspace) ?? "Workspace",
      purpose: options.purpose ?? "Durable, evidence-backed knowledge for this workspace.",
    };
    document.root_management = { mode };
    document.roots = options.roots?.length ? explicitRoots(workspace, options.roots) : mode === "auto" ? discoverRoots(workspace) : [];
    document.repositories = [];
    document.workspace_root = "..";
    const connectors = object(document.connectors);
    connectors.lark = { ...object(connectors.lark), enabled: options.enableLark ?? false };
    document.connectors = connectors;
    const agent = object(document.agent);
    agent.provider = options.agentProvider ?? "auto";
    document.agent = agent;
    atomicWrite(configPath, `${JSON.stringify(document, null, 2)}\n`, 0o600);
  } else {
    document = JSON.parse(readFileSync(configPath, "utf8")) as JsonObject;
    if (!document.instance_id) document.instance_id = sha256(brainHome).slice(0, 16);
    if (options.name || options.purpose) {
      const workspaceConfig = object(document.workspace);
      if (options.name) workspaceConfig.name = options.name;
      if (options.purpose) workspaceConfig.purpose = options.purpose;
      document.workspace = workspaceConfig;
    }
    if (options.roots) {
      document.roots = explicitRoots(workspace, options.roots);
      document.repositories = [];
      document.root_management = { mode: options.rootsMode === "auto" ? "auto" : "manual" };
    } else if (options.rootsMode) {
      document.roots = options.rootsMode === "auto" ? discoverRoots(workspace) : [];
      document.repositories = [];
      document.root_management = { mode: options.rootsMode };
    }
    if (options.enableLark) {
      const connectors = object(document.connectors);
      connectors.lark = { ...object(connectors.lark), enabled: true };
      document.connectors = connectors;
    }
    if (options.agentProvider) document.agent = { ...object(document.agent), provider: options.agentProvider };
    atomicWrite(configPath, `${JSON.stringify(document, null, 2)}\n`, 0o600);
  }
  const resources = materializeResources(brainHome, false);
  const launchers = writeLaunchers(brainHome);
  const config = loadConfig(brainHome);
  ensureLayout(config);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const publisher = new Publisher(config, store);
  if (!store.getState("current_generation")) publisher.bootstrap();
  if (!store.getState("initialized_at")) store.setState("initialized_at", utcNow());
  return {
    created,
    migrated: !created && Number(document.version ?? 2) < 2,
    brain_home: brainHome,
    git_ignore: workspaceGitignore,
    workspace_root: workspace,
    instance_id: String(document.instance_id),
    roots: document.roots,
    lark_enabled: Boolean(object(object(document.connectors).lark).enabled),
    agent_provider: String(object(document.agent).provider ?? "auto"),
    resources_created: resources,
    launchers,
    initialized_at: utcNow(),
    primary_runtime: "typescript",
  };
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

export function migrateLegacyTraexModelPins(document: JsonObject): string[] {
  const migrations = object(document.config_migrations);
  if (migrations.traex_default_models_v1 === true) return [];
  const changed: string[] = [];
  const traex = object(document.traex);
  // An imported provider can declare its own former defaults. Never guess
  // which user-selected model IDs are safe to clear.
  const formerDefaults = new Set(Array.isArray(traex.legacy_default_models)
    ? traex.legacy_default_models.filter((id): id is string => typeof id === "string" && !!id.trim()) : []);
  const roles = object(traex.roles);
  for (const [roleName, rawRole] of Object.entries(roles)) {
    const role = object(rawRole);
    for (const key of ["preferred_models", "large_context_preferred_models"]) {
      const models = Array.isArray(role[key]) ? (role[key] as unknown[]).map(String).filter(Boolean) : [];
      if (models.length > 0 && models.every((model) => formerDefaults.has(model))) {
        role[key] = [];
        changed.push(`traex.roles.${roleName}.${key}`);
      }
    }
    roles[roleName] = role;
  }
  traex.roles = roles;
  document.traex = traex;
  migrations.traex_default_models_v1 = true;
  document.config_migrations = migrations;
  return changed;
}

export function refreshInstance(config: BusinessWikiConfig): Record<string, unknown> {
  const configPath = join(config._brain_home, "config.json");
  const document = JSON.parse(readFileSync(configPath, "utf8")) as JsonObject;
  const configMigrationNeeded = object(document.config_migrations).traex_default_models_v1 !== true;
  const configMigrations = migrateLegacyTraexModelPins(document);
  if (configMigrationNeeded) {
    atomicWrite(configPath, `${JSON.stringify(document, null, 2)}\n`, 0o600);
    config.traex = document.traex;
    config.config_migrations = document.config_migrations;
  }
  const resources = materializeResources(config._brain_home, true);
  const launchers = writeLaunchers(config._brain_home);
  ensureLayout(config);
  return { brain_home: config._brain_home, resources_updated: resources, launchers, config_migrations: configMigrations, primary_runtime: "typescript" };
}
