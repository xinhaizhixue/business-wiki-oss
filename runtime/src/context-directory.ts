import type { DatabaseSync } from "node:sqlite";
import type { ContextAction, ContextSubject, PageRecord } from "./contracts.js";
import { contextMetadata } from "./context-metadata.js";
import { literalMatcher, normalizedName, subjectContains, type AliasIndex } from "./context-identity.js";
import { sha256 } from "./util.js";

type DirectoryPage = Pick<
  PageRecord,
  "slug" | "applicability" | "validity_scope" | "title" | "aliases" | "status" | "retention_until"
>;
interface LegacyPage {
  slug: string;
  scope: string;
  title: string;
  status: string;
  until: string;
}
export interface ContextDirectory {
  version: 1;
  subjects: ContextSubject[];
  members: [string, string[]][];
  actions: Array<[slug: string, actions: ContextAction[], positiveCount: number]>;
  links: [string, string[]][];
  legacy: LegacyPage[];
  indexed: number;
  /** Missing in older directories. All scoped pages remain candidates then. */
  roots?: { required: string[]; optionalCount: number };
}

export function buildDirectory(pages: Iterable<DirectoryPage>): ContextDirectory {
  const subjectNames = new Map<string, Set<string>>();
  const members = new Map<string, string[]>(),
    links = new Map<string, string[]>();
  const actions: ContextDirectory["actions"] = [],
    legacy: LegacyPage[] = [];
  const required: string[] = [];
  let indexed = 0;
  function add(map: Map<string, string[]>, key: string, value: string): void {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  }
  for (const page of pages) {
    const app = contextMetadata(page.applicability);
    if (!app) {
      legacy.push({
        slug: page.slug,
        scope: normalizedName(page.validity_scope),
        title: normalizedName([page.title, ...page.aliases].join(" ")),
        status: page.status,
        until: page.retention_until,
      });
      continue;
    }
    indexed++;
    if (app.required) required.push(page.slug);
    for (const subject of [...app.subjects, ...app.excluded_subjects.map((id) => ({ id, aliases: [] }))]) {
      let names = subjectNames.get(subject.id);
      if (!names) subjectNames.set(subject.id, (names = new Set<string>()));
      for (const name of subject.aliases) names.add(name);
    }
    for (const scope of app.subjects) add(members, scope.id, page.slug);
    if (app.actions.length || app.excluded_actions.length)
      actions.push([
        page.slug,
        [...app.actions, ...app.excluded_actions.map((id) => ({ id, aliases: [] }))],
        app.actions.length,
      ]);
    for (const target of [...app.requires, ...app.conflicts]) add(links, page.slug, target);
    // Incoming successors matter even when they have no matching project name.
    for (const previous of app.supersedes) add(links, previous, page.slug);
  }
  return {
    version: 1,
    subjects: [...subjectNames].map(([id, aliases]) => ({ id, aliases: [...aliases] })),
    members: [...members],
    links: [...links],
    actions,
    legacy,
    indexed,
    roots: { required, optionalCount: indexed - required.length },
  };
}

// No model decisions, freshness, authority or query answers are cached here.
// Missing, incomplete or invalidated indices always fall back to canonical rows.
export function readDirectory(db: DatabaseSync, generation: string | null): ContextDirectory | null {
  if (!generation) return null;
  try {
    const row = db.prepare("SELECT payload,digest FROM context_directory WHERE id=1 AND generation=?").get(generation);
    if (!row || typeof row.payload !== "string" || sha256(row.payload) !== row.digest) return null;
    const data = JSON.parse(row.payload) as ContextDirectory;
    return data.version === 1 && [data.subjects, data.members, data.links, data.actions, data.legacy].every(Array.isArray)
      ? data
      : null;
  } catch {
    return null;
  }
}

export function rebuildDirectory(db: DatabaseSync, generation: string): void {
  function* metadata(): Generator<DirectoryPage> {
    for (const row of db
      .prepare(
        "SELECT slug,validity_scope,title,aliases_json,status,retention_until,applicability_json FROM pages ORDER BY slug",
      )
      .iterate()) {
      let applicability;
      try {
        applicability = JSON.parse(String(row.applicability_json ?? "null"));
      } catch {
        /* Legacy row. */
      }
      yield {
        slug: String(row.slug),
        applicability,
        validity_scope: String(row.validity_scope),
        title: String(row.title),
        aliases: JSON.parse(String(row.aliases_json)),
        status: String(row.status),
        retention_until: String(row.retention_until),
      };
    }
  }
  const payload = JSON.stringify(buildDirectory(metadata()));
  db.prepare("INSERT OR REPLACE INTO context_directory(id,generation,payload,digest) VALUES(1,?,?,?)").run(
    generation,
    payload,
    sha256(payload),
  );
  db.prepare(`INSERT OR REPLACE INTO state(key,value,updated_at) VALUES('context_directory.roots',?,?)`)
    .run(generation, new Date().toISOString());
}

export function scopedMembers(directory: ContextDirectory, subjects: string[]): Set<string> {
  const result = new Set<string>();
  for (const [scope, pages] of directory.members) {
    if (subjects.some((id) => subjectContains(scope, id) || subjectContains(id, scope)))
      for (const slug of pages) result.add(slug);
  }
  return result;
}

/** Cache only a literal spelling test for this request. A publication may
 * change which pages and action IDs correspond to the same spelling. */
export function actionMatcher(query: string, explicit?: string[]): (raw: string) => string {
  const wanted = explicit?.length ? new Set(explicit.map(normalizedName)) : null;
  const mentioned = literalMatcher(query);
  const spellings = new Map<string, string>();
  return raw => {
    let key = spellings.get(raw);
    if (key === undefined) {
      key = normalizedName(raw);
      if (!(wanted ? wanted.has(key) : mentioned(key))) key = "";
      spellings.set(raw, key);
    }
    return key;
  };
}

/** Include optional pages and exclusions. Keep matching IDs in encounter
 * order and recompute ambiguity and membership from the current snapshot. */
export function scopedActions(
  directory: ContextDirectory, scoped: Set<string>, match: (raw: string) => string,
): AliasIndex {
  const matches: AliasIndex = new Map();
  function add(raw: string, id: string) {
    const key = match(raw);
    if (!key) return;
    const ids = matches.get(key);
    if (ids) ids.add(id);
    else matches.set(key, new Set([id]));
  }
  for (const [slug, items] of directory.actions) {
    if (!scoped.has(slug)) continue;
    for (const action of items) {
      add(action.id, action.id);
      for (const alias of action.aliases) add(alias, action.id);
    }
  }
  return matches;
}

/** Only required pages can start a task rule. Follow every prerequisite,
 * conflict and incoming successor even if optional or in a different scope.
 * Missing or inconsistent hints revert to the full set of scoped pages. */
export function taskCandidates(directory: ContextDirectory, scoped: Set<string>): Set<string> {
  const roots = directory.roots;
  if (!roots || !Array.isArray(roots.required) || !Number.isSafeInteger(roots.optionalCount) ||
      roots.optionalCount < 0 || roots.required.length + roots.optionalCount !== directory.indexed ||
      !roots.required.every(slug => typeof slug === "string") || new Set(roots.required).size !== roots.required.length)
    return expandDirectory(directory, scoped);
  return expandDirectory(directory, new Set(roots.required.filter(slug => scoped.has(slug))));
}

/** This is a superset. Task selection must still enforce applicability, status,
 * filters and exclusions on the authoritative records. Traverse the entire
 * dependency closure, including links to a slug absent from the current corpus. */
export function expandDirectory(directory: ContextDirectory, roots: Set<string>): Set<string> {
  const links = new Map(directory.links);
  const result = new Set(roots);
  for (const slug of result) for (const other of links.get(slug) ?? []) result.add(other);
  return result;
}

/** Compile literals once for all legacy titles/scopes. Chunking limits regexp
 * size without dropping any alternative. Preserve Unicode folding and the same
 * identifier boundaries as explicit query mentions. */
export function nameMatcher(names: Iterable<string>): (normalizedText: string) => boolean {
  const unique = [...new Set([...names].map(normalizedName))].filter((name) => name.length >= 2);
  const patterns: RegExp[] = [];
  for (let i = 0; i < unique.length; i += 128) {
    const alternatives = unique
      .slice(i, i + 128)
      .map((v) => v.replace(/[.*+?^$()|[\]\\]/g, "\\$&"))
      .join("|");
    patterns.push(new RegExp("(^|[^a-z0-9._-])(?:" + alternatives + ")($|[^a-z0-9._-])", "iu"));
  }
  return (value) => patterns.some((pattern) => pattern.test(value));
}
