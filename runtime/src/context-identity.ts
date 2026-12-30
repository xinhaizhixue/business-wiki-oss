import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

import type { BusinessWikiConfig, ContextSubject, ContextAction, EvidenceRecord } from "./contracts.js";
import type { Store } from "./store.js";
import { pathContains } from "./config.js";
import { linkedWorktree } from "./linked-worktree.js";

export interface ContextIdentity extends ContextSubject {
  root: string;
  relative_path: string;
  kind: "repository" | "workspace";
}

export function normalizedName(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

export function mentioned(value: string, query: string): boolean {
  return mentionedInNormalizedQuery(value, normalizedName(query));
}

function mentionedInNormalizedQuery(value: string, query: string): boolean {
  return mentionedLiteral(normalizedName(value), query);
}

const alternateCase = /[^\x00-\x7f\p{Script=Han}\p{Punctuation}\p{Separator}\p{Symbol}]/u;
export function mentionedLiteral(name: string, query: string): boolean {
  return literalMatch(name, query, alternateCase.test(query));
}

/** Classify a query once when checking a large spelling dictionary. */
export function literalMatcher(query: string): (name: string) => boolean {
  const fold = alternateCase.test(query);
  return name => literalMatch(name, query, fold);
}

function literalMatch(name: string, query: string, fold: boolean): boolean {
  if (!name || name.length < 2) return false;
  // NFKC/lowercase output containing only ASCII, Han, spaces, symbols and
  // punctuation has no alternative case forms within that alphabet. Other
  // scripts (e.g. final sigma) still need full Unicode regexp folding.
  if (!fold && !query.includes(name) && !alternateCase.test(name)) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9._-])${escaped}($|[^a-z0-9._-])`, "iu").test(query);
}

export function canonicalRepositoryId(remote: string): string | null {
  const value = remote.trim();
  if (!value || value.startsWith("/") || value.startsWith(".")) return null;
  try {
    const scp = /^[^/@\s]+@([^/:\s]+):(.+)$/.exec(value);
    const url = scp ? new URL(`ssh://${scp[1]}/${scp[2]}`) : new URL(value);
    if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return null;
    const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    if (!url.hostname || !path || /[?#\s]/.test(path)) return null;
    return `repo:${url.hostname.toLowerCase()}/${path}`;
  } catch { return null; }
}

export function workspaceSubject(config: BusinessWikiConfig): ContextIdentity {
  const root = realpathSync(config._workspace_root);
  const id = `workspace:${String(config.instance_id ?? config.workspace?.id ?? basename(root))}`;
  return { id, aliases: [...new Set([config.workspace?.name, config.workspace?.id, basename(root)].filter((value): value is string => Boolean(value)))], root, relative_path: "", kind: "workspace" };
}

function hasGitMarker(directory: string): boolean {
  try {
    return Boolean(lstatSync(join(directory, ".git"), { throwIfNoEntry: false }));
  } catch (error) {
    // Imported evidence may point at a file. Continue from its parent.
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw new Error("Cannot verify repository identity. Check directory access and retry.");
  }
}

function repositoryId(directory: string): string | null {
  const environment: NodeJS.ProcessEnv = {
    ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
    // A damaged .git marker must never redirect a lookup to a parent checkout.
    GIT_CEILING_DIRECTORIES: dirname(directory),
  };
  for (const key of Object.keys(environment)) if (["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"].includes(key) || /^GIT_CONFIG_(KEY|VALUE)_/.test(key)) delete environment[key];
  // An explicit default makes an absent origin a successful, empty record.
  // Never infer local scope from a failed process or forward private Git diagnostics.
  const args = ["--no-optional-locks", "-C", directory, "config", "--local", "--default", "", "--get", "remote.origin.url"];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = spawnSync("git", args, { encoding: "utf8", timeout: attempt ? 6000 : 2000, maxBuffer: 16_384, env: environment });
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
      if (attempt === 0) continue;
      throw new Error("Repository identity lookup timed out. Retry when Git is responsive.");
    }
    if (!result.error && !result.signal && result.status === 0 && !result.stderr && result.stdout.endsWith("\n")) {
      return canonicalRepositoryId(result.stdout);
    }
    break;
  }
  throw new Error("Cannot verify repository identity. Check Git availability, permissions and local configuration, then retry.");
}

export function contextIdentity(config: BusinessWikiConfig, cwd: string): ContextIdentity | null {
  return resolveIdentity(config, cwd, repositoryId);
}

function resolveIdentity(config: BusinessWikiConfig, cwd: string, lookup: typeof repositoryId): ContextIdentity | null {
  let workspace: ContextIdentity;
  let directory: string;
  let current: string;
  let persistentRepository: string | undefined;
  try { workspace = workspaceSubject(config); directory = current = realpathSync(cwd); } catch { return null; }
  if (!pathContains(workspace.root, directory)) {
    const linked = linkedWorktree(directory);
    if (!linked || !pathContains(workspace.root, linked.commonDir)) return null;
    directory = linked.root;
    persistentRepository = basename(linked.commonDir) === ".git" ? dirname(linked.commonDir) : linked.commonDir;
  }
  while (!hasGitMarker(directory)) {
    if (directory === workspace.root) return { ...workspace, relative_path: relative(workspace.root, current).replaceAll("\\", "/") };
    if (persistentRepository) throw new Error("Cannot verify linked repository identity. Retry after checking the worktree.");
    directory = dirname(directory);
  }
  const canonical = lookup(directory);
  // Unpublished repositories remain scoped to their persistent workspace and relative path.
  const id = canonical ?? `${workspace.id}#${relative(workspace.root, persistentRepository ?? directory).replaceAll("\\", "/") || "."}`;
  return { id, aliases: [...new Set([basename(directory), ...(canonical ? [canonical.slice(5), canonical.split("/").at(-1)!] : [])])], root: directory, relative_path: relative(directory, current).replaceAll("\\", "/"), kind: "repository" };
}

export function evidenceContextSubjects(config: BusinessWikiConfig, records: EvidenceRecord[], cwd?: string): ContextIdentity[] {
  const paths = [config._workspace_root, ...(cwd ? [cwd] : [])];
  for (const root of config.roots ?? config.repositories ?? []) {
    const path = typeof root === "string" ? root : typeof root.path === "string" ? root.path : "";
    if (path) paths.push(resolve(config._workspace_root, path));
  }
  // Share only the Git probe within this synchronous packet. Every path
  // still checks workspace containment and resolves its own relative path.
  const repositories = new Map<string, string | null>();
  const lookup = (root: string) => {
    if (!repositories.has(root)) repositories.set(root, repositoryId(root));
    return repositories.get(root)!;
  };
  const identities = new Map<string, ContextIdentity>();
  function add(path: string) {
    const identity = resolveIdentity(config, path, lookup);
    if (identity) identities.set(identity.id, identity);
  }
  for (const path of paths) add(path);
  const workspace = workspaceSubject(config);
  identities.set(workspace.id, workspace);
  for (const record of records) {
    for (const path of [record.metadata.cwd, record.original_uri]) {
      if (typeof path === "string" && path.startsWith("/")) add(path);
    }
  }
  return [...identities.values()];
}

export function subjectContains(scope: string, subject: string): boolean {
  return scope === subject || subject.startsWith(`${scope}#`) || (scope.includes("#") && subject.startsWith(`${scope}/`));
}

export type AliasIndex = Map<string, Set<string>>;

export function aliases(descriptors: Iterable<ContextSubject | ContextAction>): AliasIndex {
  const values: AliasIndex = new Map();
  for (const descriptor of descriptors) for (const name of [descriptor.id, ...descriptor.aliases]) {
    const key = normalizedName(name);
    if (!key) continue;
    let ids = values.get(key);
    if (!ids) values.set(key, ids = new Set());
    ids.add(descriptor.id);
  }
  return values;
}

/** An indexed ID wins even if another page lists it as an alias. A component
 * below a known repository can also be supplied without its own descriptor. */
export function explicitChoices(value: string, dictionary: AliasIndex, kind: "subject" | "action"): string[] {
  const matched = dictionary.get(normalizedName(value));
  if (matched?.has(value)) return [value];
  const identifier = kind === "subject" && /^(repo|workspace):/i.test(value);
  if (identifier && matched) {
    // Normalized IDs are usable, but an alias alone must not impersonate an ID.
    const ids = [...matched].filter(id => normalizedName(id) === normalizedName(value));
    if (ids.length) return ids;
  }
  if (kind === "subject" && (!matched || identifier)) {
    for (const ids of dictionary.values()) {
      for (const id of ids) if (subjectContains(id, value)) return [value];
    }
    if (identifier) return [];
  }
  return matched ? [...matched] : [];
}

type ActionReader = Pick<Store, "contextCatalog"> & Partial<Pick<Store, "contextDirectory">>;
export function knownContextActions(store: ActionReader, maxActions = 256): ContextAction[] {
  const values = new Map<string, { aliases: Set<string>; count: number }>();
  const directory = store.contextDirectory?.();
  // Reuse the compact action list. Exclusions in the task directory
  // participate in matching but must not be suggested as positive actions.
  function* actionLists(): Iterable<ContextAction[]> {
    if (!directory || directory.actions.some(([, , count]) => !Number.isSafeInteger(count))) {
      for (const page of store.contextCatalog()) yield Array.isArray(page.applicability?.actions) ? page.applicability.actions : [];
      return;
    }
    for (const [, actions, positiveCount] of directory.actions) {
      if (positiveCount) yield actions.slice(0, positiveCount);
    }
  }
  for (const list of actionLists()) for (const action of list) {
    if (!action || typeof action.id !== "string" || !Array.isArray(action.aliases)) continue;
    const value = values.get(action.id) ?? { aliases: new Set<string>(), count: 0 };
    for (const alias of action.aliases) if (typeof alias === "string") value.aliases.add(alias);
    value.count += 1; values.set(action.id, value);
  }
  return [...values].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0])).slice(0, maxActions)
    .map(([id, value]) => ({ id, aliases: [...value.aliases].slice(0, 24) }));
}

/** Naming suggestions, not evidence or an exhaustive list of permitted actions. */
export function contextActionHints(store: ActionReader, query: string, maxChars = 6000): {
  actions: ContextAction[]; coverage: { supplied: number; total: number; complete: boolean; meaning: string };
} {
  const catalog = knownContextActions(store, Number.MAX_SAFE_INTEGER);
  const normalizedQuery = normalizedName(query);
  const ranked = catalog.map((action, index) => ({ action, index,
    score: [action.id, ...action.aliases].filter(alias => mentionedInNormalizedQuery(alias, normalizedQuery)).length,
  })).sort((a, b) => b.score - a.score || a.index - b.index);
  const actions: ContextAction[] = [];
  let chars = 2;
  for (const { action } of ranked) {
    const cost = JSON.stringify(action).length + (actions.length ? 1 : 0);
    if (chars + cost > maxChars) continue;
    actions.push(action); chars += cost;
  }
  return { actions, coverage: { supplied: actions.length, total: catalog.length, complete: actions.length === catalog.length,
    meaning: "Bounded naming suggestions selected for this packet, not source evidence, permissions, required context or a fixed action enum. Preserve source-backed scope; define another action when needed." } };
}
