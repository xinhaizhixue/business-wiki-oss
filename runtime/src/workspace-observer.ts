import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { SQLInputValue } from "node:sqlite";

import { discoverRoots } from "./bootstrap.js";
import type { BusinessWikiConfig } from "./contracts.js";
import { addPath } from "./ingest.js";
import { writeEventRaw } from "./spool.js";
import { Store } from "./store.js";
import { atomicWrite, sha256, stableJson, utcNow, within } from "./util.js";

type JsonObject = Record<string, unknown>;
type Row = Record<string, SQLInputValue>;

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

export function rootSpecs(config: BusinessWikiConfig): Array<{ id: string; path: string; kind: string; watch: boolean }> {
  const values = Array.isArray(config.roots) ? config.roots : Array.isArray(config.repositories) ? config.repositories : [];
  const result: Array<{ id: string; path: string; kind: string; watch: boolean }> = [];
  for (const [index, raw] of values.entries()) {
    if (typeof raw === "string") result.push({ id: basename(raw) || `root-${index + 1}`, path: raw, kind: "auto", watch: true });
    else if (raw && typeof raw === "object") {
      const value = raw as Record<string, unknown>;
      result.push({ id: String(value.id ?? basename(String(value.path ?? "")) ?? `root-${index + 1}`), path: String(value.path ?? ""), kind: String(value.kind ?? "auto"), watch: value.watch !== false });
    }
  }
  return result.slice(0, 128);
}

function rootPath(config: BusinessWikiConfig, path: string): string {
  const candidate = resolve(config._workspace_root, path);
  if (!within(candidate, config._workspace_root)) throw new Error("configured root is outside workspace");
  return candidate;
}

export function reconcileRoots(config: BusinessWikiConfig): Record<string, unknown> {
  const management = object(config.root_management);
  const mode = new Set(["auto", "manual", "none"]).has(String(management.mode)) ? String(management.mode) : rootSpecs(config).length > 0 ? "manual" : "none";
  if (mode !== "auto") return { changed: false, mode, added: [], removed: [], roots: rootSpecs(config) };
  const before = rootSpecs(config);
  const after = discoverRoots(config._workspace_root) as Array<{ id: string; path: string; kind: string; watch: boolean }>;
  const beforePaths = new Set(before.map((item) => item.path));
  const afterPaths = new Set(after.map((item) => item.path));
  const changed = stableJson(before) !== stableJson(after);
  if (changed) {
    const path = join(config._brain_home, "config.json");
    const document = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
    document.root_management = { mode: "auto" };
    document.roots = after;
    document.repositories = [];
    atomicWrite(path, `${JSON.stringify(document, null, 2)}\n`, 0o600);
    config.roots = after;
    config.repositories = [];
  }
  return {
    changed,
    mode,
    added: [...afterPaths].filter((path) => !beforePaths.has(path)).sort(),
    removed: [...beforePaths].filter((path) => !afterPaths.has(path)).sort(),
    roots: after,
  };
}

function git(path: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("git", ["--no-optional-locks", "-C", path, ...args], {
    encoding: "utf8",
    timeout: 8_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return { status: result.status ?? 1, stdout: (result.stdout ?? "").slice(0, 8192), stderr: (result.stderr ?? "").slice(0, 8192) };
}

export function repositorySnapshots(config: BusinessWikiConfig): JsonObject[] {
  return rootSpecs(config).filter((spec) => spec.watch).map((spec) => {
    let path: string;
    try {
      path = rootPath(config, spec.path);
    } catch (error) {
      return { repository: spec.id, configured_path: spec.path, exists: false, is_git: false, branch: "", commit: "", dirty: false, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!existsSync(path)) return { repository: spec.id, configured_path: spec.path, exists: false, is_git: false, branch: "", commit: "", dirty: false, ok: true };
    const inside = git(path, ["rev-parse", "--is-inside-work-tree"]);
    if (inside.status !== 0 || inside.stdout.trim() !== "true") return { repository: spec.id, configured_path: spec.path, exists: true, is_git: false, branch: "", commit: "", dirty: false, ok: true };
    const branch = git(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const commit = git(path, ["rev-parse", "--verify", "HEAD"]);
    const status = git(path, ["status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=dirty"]);
    const ok = [0, 1].includes(branch.status) && [0, 128].includes(commit.status) && status.status === 0;
    return { repository: spec.id, configured_path: spec.path, exists: true, is_git: true, branch: branch.stdout.trim(), commit: commit.stdout.trim(), dirty: Boolean(status.stdout), ok, ...(ok ? {} : { error: branch.stderr || commit.stderr || status.stderr }) };
  });
}

function snapshotFact(value: JsonObject): JsonObject {
  return Object.fromEntries(["repository", "configured_path", "exists", "is_git", "branch", "commit", "dirty"].map((key) => [key, value[key] ?? (typeof value[key] === "boolean" ? false : "")]));
}

export function watchRepositories(config: BusinessWikiConfig, store: Store): Record<string, unknown> {
  const observed = repositorySnapshots(config);
  type WatchState = { version: number; revision: number; repositories: JsonObject[] };
  let previous: WatchState | null = null;
  try {
    previous = JSON.parse(store.getState("repository-watch.v1") ?? "null") as WatchState | null;
  } catch {
    previous = null;
  }
  if (!previous || previous.version !== 1 || !Array.isArray(previous.repositories)) {
    store.setState("repository-watch.v1", stableJson({ version: 1, revision: 0, repositories: observed.map(snapshotFact) }));
    return { initialized: true, revision: 0, changes: [], event_enqueued: false };
  }
  const before = new Map(previous.repositories.map((item) => [String(item.repository), item]));
  const effective: JsonObject[] = observed.map((item) => item.ok === false && before.has(String(item.repository)) ? before.get(String(item.repository))! : snapshotFact(item));
  const after = new Map(effective.map((item) => [String(item.repository), item]));
  const names = [...new Set([...before.keys(), ...after.keys()])];
  const changes = names.filter((name) => stableJson(before.get(name) ?? null) !== stableJson(after.get(name) ?? null)).map((name) => ({ repository: name, before: before.get(name) ?? null, after: after.get(name) ?? null }));
  if (changes.length === 0) return { initialized: false, revision: previous.revision, changes: [], event_enqueued: false };
  const revision = previous.revision + 1;
  const identity = stableJson({ version: 1, revision, changes });
  const event = { id: `evt-${sha256(identity).slice(0, 24)}`, event_type: "RepositorySnapshotChanged", session_id: null, cwd: config._workspace_root, payload: { schema_version: 1, revision, changes }, priority: 10, created_at: utcNow() };
  const inserted = store.enqueueEvent(event);
  if (inserted) writeEventRaw(config, event);
  store.setState("repository-watch.v1", stableJson({ version: 1, revision, repositories: effective }));
  return { initialized: false, revision, changes, event_enqueued: inserted, event_id: event.id };
}

const REFERENCE = /(?<![A-Za-z0-9_.-])((?:\/|(?:\.\.?\/)?)[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)*\/(?:AGENTS\.md|agent\.md|README\.md|SKILL\.md))/g;
const DOC_NAMES = new Set(["AGENTS.md", "agent.md", "README.md", "SKILL.md"]);

export async function discoverReferencedSources(config: BusinessWikiConfig, store: Store): Promise<Record<string, unknown>> {
  const discovery = object(config.discovery);
  if (discovery.enabled === false) return { enabled: false, inserted: 0 };
  const scanLimit = Math.max(1, Math.min(1000, Number(discovery.max_sources_scanned ?? 200)));
  const referenceLimit = Math.max(1, Math.min(200, Number(discovery.max_references_per_run ?? 32)));
  const maximumBytes = Number(discovery.max_file_bytes ?? 2_000_000);
  const database = store.connect();
  let rows: Row[];
  try {
    rows = database.prepare("SELECT s.id,s.extracted_text,o.original_uri FROM sources s LEFT JOIN source_origins o ON o.source_id=s.id ORDER BY s.created_at DESC,s.id LIMIT ?").all(scanLimit * 8) as Row[];
  } finally {
    database.close();
  }
  const grouped = new Map<string, { text: string; origins: string[] }>();
  for (const row of rows) {
    const id = String(row.id);
    const item = grouped.get(id) ?? { text: String(row.extracted_text ?? ""), origins: [] };
    if (row.original_uri) item.origins.push(String(row.original_uri));
    grouped.set(id, item);
    if (grouped.size >= scanLimit) break;
  }
  const paths = new Set<string>();
  const unresolved: string[] = [];
  for (const item of grouped.values()) {
    const localOrigins = item.origins.filter((origin) => !origin.includes("://") && existsSync(origin) && within(resolve(origin), config._workspace_root));
    for (const origin of localOrigins) if (lstatSync(origin).isFile()) paths.add(realpathSync(origin));
    for (const match of item.text.matchAll(REFERENCE)) {
      const reference = match[1];
      if (!reference) continue;
      const candidates = [resolve(config._workspace_root, reference), ...localOrigins.map((origin) => resolve(join(origin, ".."), reference)), ...rootSpecs(config).map((spec) => resolve(rootPath(config, spec.path), reference))];
      const found = candidates.find((candidate) => within(candidate, config._workspace_root) && existsSync(candidate) && lstatSync(candidate).isFile() && DOC_NAMES.has(basename(candidate)));
      if (found) paths.add(realpathSync(found));
      else if (unresolved.length < 20) unresolved.push(reference);
      if (paths.size >= scanLimit + referenceLimit) break;
    }
  }
  let state: Record<string, { mtime_ms: number; size: number }> = {};
  try {
    state = JSON.parse(store.getState("referenced-source-discovery.v1") ?? "{}") as typeof state;
  } catch {
    state = {};
  }
  const next = { ...state };
  let inserted = 0;
  let refreshed = 0;
  let skipped = 0;
  const errors: string[] = [];
  for (const path of [...paths].slice(0, scanLimit + referenceLimit)) {
    try {
      const metadata = statSync(path);
      if (metadata.size > maximumBytes) {
        skipped += 1;
        continue;
      }
      const signature = { mtime_ms: metadata.mtimeMs, size: metadata.size };
      if (stableJson(state[path]) === stableJson(signature)) {
        skipped += 1;
        continue;
      }
      const receipts = await addPath(config, store, path, { kind: "referenced-document", title: basename(path).replace(/\.[^.]+$/, "") });
      inserted += receipts.filter((receipt) => receipt.inserted).length;
      refreshed += 1;
      next[path] = signature;
    } catch (error) {
      if (errors.length < 20) errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const bounded = Object.fromEntries(Object.entries(next).sort().slice(-500));
  store.setState("referenced-source-discovery.v1", stableJson(bounded));
  return { enabled: true, sources_scanned: grouped.size, paths_considered: paths.size, refreshed, inserted, skipped, unresolved, errors };
}
