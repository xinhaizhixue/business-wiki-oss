import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { assertDistribution, DISTRIBUTION, distributionRegistry, independentPath } from "./distribution.js";
import { basename, dirname } from "node:path";

import type { BusinessWikiConfig } from "./contracts.js";
import { ExclusiveLease } from "./lease.js";
import { atomicWrite, safeSlug, sha256, utcNow } from "./util.js";

export interface RegistryEntry {
  instance_id: string;
  workspace_id: string;
  brain_home: string;
  workspace_root: string;
  active: boolean;
  registered_at: string;
  updated_at: string;
}

interface RegistryDocument {
  version: 1;
  instances: RegistryEntry[];
}

export function registryPath(): string {
  return distributionRegistry();
}

function prepare(create: boolean): void {
  const parent = dirname(registryPath());
  if (create) mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!existsSync(parent)) return;
  const metadata = lstatSync(parent);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("unsafe Business Wiki registry directory");
  if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) throw new Error("Business Wiki registry directory is not owned by this user");
  if (create) chmodSync(parent, 0o700);
}

export function readRegistry(): RegistryDocument {
  prepare(false);
  const path = registryPath();
  if (!existsSync(path)) return { version: 1, instances: [] };
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0) throw new Error("unsafe Business Wiki instance registry");
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as { version?: unknown }).version !== 1 || !Array.isArray((parsed as { instances?: unknown }).instances)) {
    throw new Error("invalid Business Wiki instance registry");
  }
  assertDistribution((parsed as { distribution?: unknown }).distribution);
  const instances = (parsed as RegistryDocument).instances.filter((item) => item && typeof item === "object");
  for (const item of instances) if (typeof item.brain_home === "string") independentPath(item.brain_home);
  return { version: 1, instances };
}

function writeRegistry(value: RegistryDocument): void {
  prepare(true);
  atomicWrite(registryPath(), `${JSON.stringify({ ...value, distribution: DISTRIBUTION }, null, 2)}\n`, 0o600);
}

export function workspaceId(config: BusinessWikiConfig): string {
  const configured = String(config.workspace?.id ?? "").trim();
  if (/^[a-z0-9][a-z0-9._-]{0,63}$/.test(configured)) return configured;
  return safeSlug(basename(config._workspace_root) || config._workspace_root).slice(0, 64);
}

export function instanceId(config: BusinessWikiConfig): string {
  const configured = String(config.instance_id ?? "").trim();
  if (configured) {
    if (!/^[0-9a-f]{16,32}$/.test(configured)) throw new Error("instance_id must be 16-32 lowercase hexadecimal characters");
    return configured;
  }
  return sha256(realpathSync(config._brain_home)).slice(0, 16);
}

export async function registerInstance(config: BusinessWikiConfig, active = true): Promise<RegistryEntry> {
  const lease = new ExclusiveLease(`${registryPath()}.lock`, "Business Wiki registry");
  return lease.run(async () => {
    const value = readRegistry();
    const brainHome = realpathSync(config._brain_home);
    const workspaceRoot = realpathSync(config._workspace_root);
    const identifier = instanceId(config);
    const conflict = value.instances.find((item) => item.instance_id === identifier && item.brain_home !== brainHome);
    if (conflict) throw new Error("instance_id is already registered to another workspace");
    const previous = value.instances.find((item) => item.brain_home === brainHome);
    if (previous?.instance_id && previous.instance_id !== identifier) throw new Error("instance_id differs from the previously installed instance");
    const now = utcNow();
    const entry: RegistryEntry = {
      instance_id: identifier,
      workspace_id: workspaceId(config),
      brain_home: brainHome,
      workspace_root: workspaceRoot,
      active,
      registered_at: previous?.registered_at ?? now,
      updated_at: now,
    };
    value.instances = [...value.instances.filter((item) => item.brain_home !== brainHome), entry].sort((left, right) => left.brain_home.localeCompare(right.brain_home));
    writeRegistry(value);
    return entry;
  });
}

export async function unregisterInstance(config: BusinessWikiConfig): Promise<Record<string, unknown>> {
  const lease = new ExclusiveLease(`${registryPath()}.lock`, "Business Wiki registry");
  return lease.run(async () => {
    const value = readRegistry();
    const brainHome = realpathSync(config._brain_home);
    const before = value.instances.length;
    value.instances = value.instances.filter((item) => item.brain_home !== brainHome);
    writeRegistry(value);
    return { changed: value.instances.length !== before, brain_home: brainHome };
  });
}

export function registeredInstance(brainHome: string): RegistryEntry | null {
  const expected = realpathSync(brainHome);
  return readRegistry().instances.find((item) => item.brain_home === expected) ?? null;
}

export function activeInstances(): RegistryEntry[] {
  return readRegistry().instances.filter((item) => item.active);
}
