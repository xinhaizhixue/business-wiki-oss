import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { contextMetadata } from "./context-metadata.js";
import { evidenceIndexReady } from "./page-evidence.js";
import { boundReferences, references } from "./source-roles.js";

type Filter = { sql: string; values: SQLInputValue[] };

/** Quoting a title in a longer question still helps find the original.
 * Follow it back to pages only for a unique, whole-title lookup. */
export function namedSources(db: DatabaseSync, query: string, eligible?: ReadonlySet<string>) {
  const literal = query.trim();
  const unwrapped = /^《([^《》]+)》$/u.exec(literal)?.[1] ?? literal;
  const titles = new Set([...query.matchAll(/《([^》]{2,150})》/g)].map(match => match[1]!));
  const whole = new Set([unwrapped, literal].filter(title => title.trim().length && !title.includes("\0")));
  const find = db.prepare("SELECT id FROM sources WHERE title=? COLLATE NOCASE ORDER BY id");
  const named = new Set<string>();
  const direct = new Map<string, string>();
  for (const title of new Set([...titles, ...whole])) {
    if (title.includes("\0")) continue;
    let count = 0;
    for (const row of find.iterate(title)) {
      const id = String(row.id);
      if (eligible && !eligible.has(id)) continue;
      if (whole.has(title)) direct.set(id, title);
      if (titles.has(title)) named.add(id);
      if (++count === 20) break;
    }
  }
  const unique = direct.size === 1 ? direct.keys().next().value : undefined;
  if (unique) named.add(unique);
  return { named, unique, title: unique ? direct.get(unique)! : literal };
}

/** A page can list further reading. Only a current claim or a scope citation
 * makes a page a direct hit. The derived index narrows candidates, never
 * establishes the relationship. Apply ordinary visibility before the limit. */
export function citationRows(db: DatabaseSync, generation: string | null, sourceId: string, filter: Filter, list = false) {
  const indexed = evidenceIndexReady(db, generation);
  const typed = db.prepare("SELECT 1 FROM pragma_table_info('pages') WHERE name='applicability_json'").get();
  const claims = db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='evidence_json'").get();
  db.function("bw_cites", { deterministic: true }, (listed, value, id, scope) => {
    if (typeof value !== "string" || typeof listed !== "string") return 0;
    try {
      const parsed = JSON.parse(value);
      const evidence = references(scope ? contextMetadata(parsed)?.evidence : parsed).filter(ref => ref.source_id === id);
      if (!evidence.length) return 0;
      return Number(boundReferences(references(JSON.parse(listed)), evidence, Boolean(scope)).length > 0);
    } catch { return 0; }
  });
  const cited = claims ? `EXISTS (
    SELECT 1 FROM claims c WHERE c.page_slug=p.slug AND c.superseded_at IS NULL
      AND bw_cites(p.sources_json,c.evidence_json,ref.id,0)
  )` : "0";
  const scoped = typed ? "bw_cites(p.sources_json,p.applicability_json,ref.id,1)" : "0";
  const candidates = indexed ? "JOIN page_evidence e ON e.source_id=ref.id JOIN pages p ON p.slug=e.slug"
    : `JOIN pages p ON EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(p.sources_json) THEN p.sources_json ELSE '[]' END) r
        WHERE json_extract(CASE WHEN r.type='object' THEN r.value END,'$.source_id')=ref.id
      )`;
  // Search has a bounded ranking window. Explicit source navigation walks
  // every matching slug, without loading the page bodies into the result.
  return db.prepare(`WITH ref(id) AS (VALUES(?)), hits AS MATERIALIZED (
    SELECT p.slug,p.updated_at,${list ? "p.title," : ""}CASE WHEN ${cited} THEN 'claim' WHEN ${scoped} THEN 'applicability' END AS role
    FROM ref ${candidates}
    WHERE ${filter.sql}
  )
  SELECT slug,role${list ? ",title" : ""} FROM hits WHERE role IS NOT NULL
  ORDER BY (role='claim') DESC, updated_at DESC, slug ${list ? "" : "LIMIT 120"}`).iterate(sourceId, ...filter.values);
}

export function titleCitations(
  db: DatabaseSync,
  generation: string | null,
  sourceId: string,
  filter: Filter,
): Map<string, "claim" | "applicability"> {
  const hits = new Map<string, "claim" | "applicability">();
  for (const row of citationRows(db, generation, sourceId, filter)) {
    hits.set(String(row.slug), row.role === "claim" ? "claim" : "applicability");
  }
  return hits;
}
