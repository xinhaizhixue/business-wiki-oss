import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import type { BusinessWikiConfig } from "./contracts.js";
import { assertLocalInstance } from "./local-instance.js";
import { linkedWorktree } from "./linked-worktree.js";

import { assertWorkspaceDistribution, distributionRegistry, INSTANCE_DIRECTORY, DISTRIBUTION } from "./distribution.js";
export { INSTANCE_DIRECTORY };
export const CONFIG_NAME = "config.json";

function isPrivateMode(mode: number, expectedDirectory: boolean): boolean {
  const permissions = mode & 0o777;
  if (permissions & 0o077) return false;
  return expectedDirectory ? (mode & 0o170000) === 0o040000 : (mode & 0o170000) === 0o100000;
}

function safeRealpath(path: string): string | null {
  try {
    const metadata = lstatSync(path);
    if (metadata.isSymbolicLink()) return null;
    return realpathSync(path);
  } catch {
    return null;
  }
}

export function pathContains(parent: string, candidate: string): boolean {
  const value = relative(resolve(parent), resolve(candidate));
  return value === "" || (!value.startsWith("..") && !isAbsolute(value));
}

export function findBrainHome(start = process.cwd()): string | null {
  const configured = process.env.BUSINESS_WIKI_OSS_HOME;
  if (configured) {
    const home = safeRealpath(configured);
    return home && existsSync(join(home, CONFIG_NAME)) ? home : null;
  }
  let current = resolve(start);
  try {
    if (!lstatSync(current).isDirectory()) current = dirname(current);
  } catch {
    return null;
  }
  for (;;) {
    const direct = current.endsWith(INSTANCE_DIRECTORY) ? current : join(current, INSTANCE_DIRECTORY);
    const home = safeRealpath(direct);
    if (home && existsSync(join(home, CONFIG_NAME))) return home;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

interface RegistryInstance {
  active?: boolean;
  brain_home?: string;
  workspace_root?: string;
}

export function resolveActiveBrainHome(cwd: string, userHome = homedir(), options: { linkedWorktrees?: boolean } = {}): string | null {
  const registryPath = distributionRegistry(userHome);
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(registryPath, "utf8"));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;
  if ("distribution" in payload && payload.distribution !== DISTRIBUTION) return null;
  const instances = (payload as { instances?: unknown }).instances;
  if (!Array.isArray(instances)) return null;
  const resolvedCwd = realpathSync(resolve(cwd));
  const instancesWithPaths = instances
    .filter((item): item is RegistryInstance => Boolean(item && typeof item === "object"))
    .filter((item) => item.active === true && typeof item.workspace_root === "string" && typeof item.brain_home === "string")
    .map((item) => ({
      workspace: safeRealpath(item.workspace_root as string),
      brainHome: safeRealpath(item.brain_home as string),
    }))
    .filter((item): item is { workspace: string; brainHome: string } => Boolean(item.workspace && item.brainHome));
  const matches = instancesWithPaths.filter((item) => pathContains(item.workspace, resolvedCwd))
    .sort((left, right) => right.workspace.length - left.workspace.length);
  if (matches[0]) return matches[0].brainHome;
  if (!options.linkedWorktrees) return null;
  const linked = linkedWorktree(resolvedCwd);
  if (!linked) return null;
  return instancesWithPaths.filter(item => dirname(item.brainHome) === item.workspace && pathContains(item.workspace, linked.commonDir))
    .sort((left, right) => right.workspace.length - left.workspace.length)[0]?.brainHome ?? null;
}

export function loadConfig(brainHome?: string): BusinessWikiConfig {
  const rawHome = brainHome ?? findBrainHome();
  if (!rawHome) throw new Error("no Business Wiki instance found for this directory; run business-wiki-oss instances to locate an existing workspace, then use --registered-cwd with its workspace_root. This does not establish that the machine has no installed Wiki.");
  const home = safeRealpath(rawHome);
  if (!home) throw new Error("unsafe Business Wiki instance path");
  assertLocalInstance(home);
  const homeMetadata = lstatSync(home);
  if (!isPrivateMode(homeMetadata.mode, true)) {
    throw new Error(`unsafe Business Wiki instance permissions: ${home}`);
  }
  const configPath = join(home, CONFIG_NAME);
  const configMetadata = lstatSync(configPath);
  if (configMetadata.isSymbolicLink() || !isPrivateMode(configMetadata.mode, false)) {
    throw new Error(`unsafe Business Wiki config permissions: ${configPath}`);
  }
  const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
  assertWorkspaceDistribution(home, parsed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Business Wiki config must be an object");
  }
  const config = parsed as Omit<BusinessWikiConfig, "_brain_home" | "_workspace_root">;
  if (![1, 2].includes(Number(config.version))) {
    throw new Error(`unsupported Business Wiki config version: ${String(config.version)}`);
  }
  const configuredRoot = String(config.workspace_root ?? "..");
  const workspaceRoot = realpathSync(
    isAbsolute(configuredRoot) ? configuredRoot : resolve(home, configuredRoot),
  );
  const expectedWorkspace = realpathSync(dirname(home));
  if (workspaceRoot !== expectedWorkspace) {
    throw new Error("workspace_root must resolve to the instance parent");
  }
  return {
    ...config,
    _brain_home: home,
    _workspace_root: workspaceRoot,
  } as BusinessWikiConfig;
}
