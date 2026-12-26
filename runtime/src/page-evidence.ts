import type { DatabaseSync } from "node:sqlite";
import type { EvidenceReference, PageRecord, WikiPage } from "./contracts.js";

// A pending code check must override any fresh claim on the same page.
// Pages with no code assessment keep the normal non-code behavior.
export const PAGE_FRESHNESS_SQL = `(SELECT CASE MIN(CASE f.status WHEN 'stale' THEN 0 WHEN 'fresh' THEN 2 ELSE 1 END)
  WHEN 0 THEN 'stale' WHEN 1 THEN 'review' WHEN 2 THEN 'fresh' ELSE 'unknown' END
  FROM claims c JOIN claim_freshness f ON f.claim_id=c.id
  WHERE c.page_slug=p.slug AND c.superseded_at IS NULL)`;

export function verifiedForUse(page: PageRecord | undefined): boolean {
  return page?.status === "verified" && page.freshness !== "stale" && !page.freshness_requires_review && !page.review;
}

/**
 * A claim keeps its public ID when its text stays the same. Do not lend a
 * previous citation's check to a new one between publication and the next
 * worker pass. Run inside recordGeneration, before replacing any claims.
 */
export function publicationChecks(db: DatabaseSync, now: string) {
  const previous = new Map(db.prepare(`SELECT f.claim_id,c.evidence_json FROM claim_freshness f
    LEFT JOIN claims c ON c.id=f.claim_id AND c.superseded_at IS NULL`).all().map(row =>
    [String(row.claim_id), row.evidence_json]));
  const codeSources = new Set<string>();
  const nonCode = new Map<string, string>();
  for (const row of db.prepare("SELECT id,source_id,repository FROM source_observations").iterate()) {
    if (row.repository) codeSources.add(String(row.source_id));
    else nonCode.set(String(row.id), String(row.source_id));
  }
  const mark = db.prepare(`INSERT OR REPLACE INTO claim_freshness(claim_id,status,reason,checked_at)
      VALUES(?,'unknown','awaiting code check after publication',?)`);
  const remove = db.prepare("DELETE FROM claim_freshness WHERE claim_id=?");
  return (id: string, evidence: EvidenceReference[], json: string) => {
    if (previous.get(id) === json) return;
    const needsCheck = evidence.some(ref => ref.observation_id
      ? nonCode.get(ref.observation_id) !== ref.source_id
      : codeSources.has(ref.source_id));
    if (needsCheck) mark.run(id, now);
    else if (previous.has(id)) remove.run(id);
  };
}

export function evidenceIndexReady(db: DatabaseSync, generation?: string | null) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('page_evidence','context_directory')").all().length === 2 &&
      db
        .prepare(
          `SELECT 1 FROM context_directory WHERE id=1 AND generation=?
      AND generation=(SELECT value FROM state WHERE key='page_evidence.generation')`,
        )
        .get(generation ?? ""),
  );
}
function markIndex(db: DatabaseSync, generation: string) {
  db.prepare(
    `INSERT INTO state(key,value,updated_at) VALUES('page_evidence.generation',?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
  ).run(generation, new Date().toISOString());
}

// json_each returns unquoted text for scalar array entries. Older or
// partially repaired records may mix such entries with valid references.
const SOURCE_ID_SQL = "CASE WHEN r.type='object' THEN json_extract(r.value,'$.source_id') END";

export function rebuildEvidenceIndex(db: DatabaseSync, generation: string) {
  db.exec("DELETE FROM page_evidence");
  db.exec(`INSERT OR IGNORE INTO page_evidence(slug,source_id)
    SELECT p.slug,${SOURCE_ID_SQL} FROM pages p JOIN json_each(CASE WHEN json_valid(p.sources_json) THEN p.sources_json ELSE '[]' END) r
    UNION ALL SELECT c.page_slug,${SOURCE_ID_SQL} FROM claims c JOIN json_each(CASE WHEN json_valid(c.evidence_json) THEN c.evidence_json ELSE '[]' END) r
      WHERE c.superseded_at IS NULL
    UNION ALL SELECT p.slug,${SOURCE_ID_SQL} FROM pages p JOIN json_each(CASE WHEN json_valid(p.applicability_json) THEN p.applicability_json ELSE '[]' END,'$.evidence') r`);
  markIndex(db, generation);
}

export function indexPublication(
  db: DatabaseSync,
  generation: string,
  pages: Map<string, WikiPage>,
  delta?: Set<string>,
) {
  if (!delta) {
    rebuildEvidenceIndex(db, generation);
    return;
  }
  const insert = db.prepare("INSERT INTO page_evidence(slug,source_id) VALUES(?,?)");
  db.prepare("DELETE FROM page_evidence WHERE slug IN (SELECT value FROM json_each(?))").run(JSON.stringify([...delta]));
  for (const slug of delta) {
    const page = pages.get(slug);
    if (!page) continue;
    const ids = new Set(
      [...page.sources, ...page.claims.flatMap((c) => c.evidence), ...(page.applicability?.evidence ?? [])].map(
        (r) => r.source_id,
      ),
    );
    for (const id of ids) insert.run(slug, id);
  }
  markIndex(db, generation);
}

/** Older libraries and externally repaired tables must still search every
 * cited source, even when the derived index has not been built yet. */
export function filteredEvidenceSql(db: DatabaseSync, filterSql: string, generation: string | null): string {
  if (evidenceIndexReady(db, generation))
    return `SELECT DISTINCT e.source_id AS id FROM pages p JOIN page_evidence e ON e.slug=p.slug WHERE ${filterSql}`;
  const applicable = db.prepare("SELECT 1 FROM pragma_table_info('pages') WHERE name='applicability_json'").get();
  const claims = db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='evidence_json'").get();
  return `WITH matched AS MATERIALIZED (SELECT p.* FROM pages p WHERE ${filterSql})
    SELECT ${SOURCE_ID_SQL} AS id FROM matched p JOIN json_each(CASE WHEN json_valid(p.sources_json) THEN p.sources_json ELSE '[]' END) r
    ${applicable ? `UNION SELECT ${SOURCE_ID_SQL} FROM matched p JOIN json_each(CASE WHEN json_valid(p.applicability_json) THEN p.applicability_json ELSE '[]' END,'$.evidence') r` : ""}
    ${claims ? `UNION SELECT ${SOURCE_ID_SQL} FROM matched p JOIN claims c ON c.page_slug=p.slug JOIN json_each(CASE WHEN json_valid(c.evidence_json) THEN c.evidence_json ELSE '[]' END) r WHERE c.superseded_at IS NULL` : ""}`;
}
