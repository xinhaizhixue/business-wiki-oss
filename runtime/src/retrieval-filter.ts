import { normalizedName, subjectContains, mentionedLiteral } from "./context-identity.js";
import { contextMetadata } from "./context-metadata.js";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { BusinessWikiConfig, KnowledgeApplicability, PageRecord, SearchFilters } from "./contracts.js";

function normalize(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

/** A version embedded in the body can be surrounded by punctuation, but a
 * longer numeric component (v10, release-210) is not a match for v1 or release-21. */
export function versionMatches(text: string, normalized: string): boolean {
  if (!normalized) return true;
  let pos = text.indexOf(normalized);
  while (pos >= 0) {
    if (
      !(pos > 0 && /^\d/.test(normalized) && /\d/.test(text[pos - 1]!)) &&
      !(/\d$/.test(normalized) && /\d/.test(text[pos + normalized.length] ?? ""))
    )
      return true;
    pos = text.indexOf(normalized, pos + 1);
  }
  return false;
}

/** On legacy pages, don't mistake "nonprod" or "pre-prod" for "prod".
 * Dots separating a sentence are allowed, unlike identifier continuations. */
function environmentMatches(text: string, name: string): boolean {
  if (!name) return true;
  for (let pos = text.indexOf(name); pos >= 0; pos = text.indexOf(name, pos + 1)) {
    const end = pos + name.length;
    if (/^[a-z0-9]/.test(name) && /[a-z0-9_-]/.test(text[pos - 1] ?? "")) continue;
    if (/[a-z0-9]$/.test(name) && /[a-z0-9_-]/.test(text[end] ?? "")) continue;
    return true;
  }
  return false;
}

function workspaceMatches(config: BusinessWikiConfig, expected?: string): boolean {
  return (
    !expected ||
    [config.workspace?.id, config.workspace?.name, config._workspace_root].some(
      (value) => typeof value === "string" && normalize(value) === normalize(expected),
    )
  );
}

export interface ProjectFilter {
  name: string;
  choices: string[];
}

function projectMatches(
  filter: ProjectFilter,
  scope: string,
  title: string,
  meta: KnowledgeApplicability | undefined,
): boolean {
  // An ambiguous filter has no safe target. The task receipt lists all
  // matching IDs so the caller can choose one and retry.
  if (filter.choices.length > 1) return false;
  const project = filter.choices[0] ?? filter.name;
  const app = contextMetadata(meta);
  if (app?.excluded_subjects.some((subject) => subjectContains(subject, project))) return false;
  if (app?.subjects.length)
    return app.subjects.some((subject) => subjectContains(subject.id, project) || subjectContains(project, subject.id));
  // Legacy prose has no verified identity. Keep the caller's literal match.
  return mentionedLiteral(normalizedName(filter.name), normalizedName(scope + " " + title));
}

function searchable(scope: string, tags: string[], sources: string, body: string): string {
  return normalize([scope, tags.join(" "), sources, body].join("\n"));
}

export function matchesPageFilters(config: BusinessWikiConfig, page: PageRecord, filters: SearchFilters, project: ProjectFilter | null): boolean {
  if (!workspaceMatches(config, filters.workspace)) return false;
  if (project && !projectMatches(project, page.validity_scope, page.title, page.applicability))
    return false;
  const envs = contextMetadata(page.applicability)?.environments;
  const value =
    filters.version || (filters.environment && !envs?.length)
      ? searchable(page.validity_scope, page.tags, JSON.stringify(page.sources), page.body)
      : "";
  return (
    (!filters.environment ||
      (envs?.length
        ? envs.some((v) => normalize(v) === normalize(filters.environment!))
        : environmentMatches(value, normalize(filters.environment)))) &&
    (!filters.version || versionMatches(value, normalize(filters.version))) &&
    (!filters.since || page.updated_at >= filters.since) &&
    (!filters.until || page.updated_at <= filters.until) &&
    (!filters.status || page.status === filters.status) &&
    (!filters.scope || page.memory_scope === filters.scope)
  );
}

/** Apply the same predicate before either retrieval stream spends its candidate budget. */
export function pageFilterSql(
  database: DatabaseSync,
  config: BusinessWikiConfig,
  filters: SearchFilters,
  project: ProjectFilter | null,
  includeEphemeral = false,
  now = Date.now(),
): { sql: string; values: SQLInputValue[] } {
  const clauses: string[] = [];
  const values: SQLInputValue[] = [];
  if (!workspaceMatches(config, filters.workspace)) clauses.push("0");
  for (const [key, column, operator] of [
    ["scope", "memory_scope", "="],
    ["status", "status", "="],
    ["since", "updated_at", ">="],
    ["until", "updated_at", "<="],
  ] as const) {
    if (filters[key]) {
      clauses.push(`p.${column} ${operator} ?`);
      values.push(filters[key]);
    }
  }
  if (project) {
    const typed = database.prepare("SELECT 1 FROM pragma_table_info('pages') WHERE name='applicability_json'").get();
    database.function("bw_project", { deterministic: true }, (scope, title, value) => {
      let meta;
      try {
        meta = JSON.parse(String(value));
      } catch {
        /* legacy page */
      }
      return Number(projectMatches(project, String(scope), String(title), meta));
    });
    clauses.push(`bw_project(p.validity_scope,p.title,${typed ? "p.applicability_json" : "NULL"})=1`);
  }
  if (filters.environment || filters.version) {
    const environment = filters.environment && normalize(filters.environment);
    const version = filters.version && normalize(filters.version);
    const typed =
      environment && database.prepare("SELECT 1 FROM pragma_table_info('pages') WHERE name='applicability_json'").get();
    database.function("bw_filter_text", { deterministic: true }, (scope, tags, sources, body, meta) => {
      let envs: string[] | undefined;
      if (environment && meta) {
        try {
          envs = contextMetadata(JSON.parse(String(meta)) as KnowledgeApplicability)?.environments;
        } catch {
          /* Pre-index legacy metadata. */
        }
        if (envs?.length && !envs.some((v) => normalize(v) === environment)) return 0;
      }
      if (!version && (!environment || envs?.length)) return 1;
      const parsed: unknown = JSON.parse(String(tags ?? "[]"));
      const value = searchable(
        String(scope ?? ""),
        Array.isArray(parsed) ? parsed.map(String) : [],
        String(sources ?? "[]"),
        String(body ?? ""),
      );
      return Number(
        (!version || versionMatches(value, version)) &&
          (!environment || Boolean(envs?.length) || environmentMatches(value, environment)),
      );
    });
    clauses.push(
      `bw_filter_text(p.validity_scope,p.tags_json,p.sources_json,p.body,${typed ? "p.applicability_json" : "NULL"})=1`,
    );
  }
  if (!includeEphemeral) {
    database.function("bw_not_expired", { deterministic: true }, (value, now) => {
      const expires = Date.parse(String(value ?? ""));
      return Number.isFinite(expires) && expires > Number(now) ? 1 : 0;
    });
    clauses.push("(p.retention != 'ephemeral' OR bw_not_expired(p.retention_until,?) = 1)");
    values.push(now);
  }
  return { sql: clauses.length ? clauses.join(" AND ") : "1", values };
}
