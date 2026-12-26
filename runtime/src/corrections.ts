import type { Store } from "./store.js";
import type { DatabaseSync } from "node:sqlite";
import type { BusinessWikiConfig, PageRecord } from "./contracts.js";
import { pendingCorrectionHints } from "./spool.js";
import { directCorrection } from "./capture-identity.js";

type Notice = NonNullable<PageRecord["review"]>;
type Hint = { session_id?: string | null; cwd: string; created_at: string; agent: string };

/** Derived for one read snapshot. A hint can withhold a recommendation but
 * cannot change published history, make a claim true, or grant access. */
export function correctionNotices(db: DatabaseSync, config: BusinessWikiConfig) {
  const notices = new Map<string, Notice>();
  const sources = db.prepare(`SELECT s.id,s.metadata_json,p.slug FROM sources s
    JOIN pages p ON p.slug=json_extract(s.metadata_json,'$.correction.slug')
    WHERE s.kind='correction' AND s.original_uri LIKE 'memory://content/%' AND json_valid(s.metadata_json)
      AND p.content_hash=json_extract(s.metadata_json,'$.correction.hash')
      AND s.status IN ('queued','processing','quarantined') ORDER BY s.created_at`);
  for (const row of sources.iterate()) {
    const { claim } = JSON.parse(String(row.metadata_json)).correction;
    notices.set(String(row.slug), { kind: "pending_correction", ...(Number.isInteger(claim) ? { claim } : {}) });
  }
  // A conversation signal is weaker than an explicit page correction. Only
  // associate an actual first result from the same session, Agent, directory
  // and unchanged revision. Never reveal another task's text or trace ID.
  const hints: Hint[] = pendingCorrectionHints(config);
  for (const row of db.prepare(`SELECT session_id,cwd,created_at,payload_json FROM events
      WHERE status IN ('queued','processing','quarantined') AND event_type='UserPromptSubmit'
      AND session_id IS NOT NULL AND json_valid(payload_json) ORDER BY created_at DESC LIMIT 32`).iterate()) {
    const payload = JSON.parse(String(row.payload_json));
    if (payload && directCorrection("UserPromptSubmit", payload)) hints.push({
      session_id: String(row.session_id), cwd: String(row.cwd), created_at: String(row.created_at), agent: String(payload._business_wiki_agent ?? ""),
    });
  }
  if (!hints.length || !db.prepare("SELECT 1 FROM pragma_table_info('query_log') WHERE name='session_id'").get()) return notices;
  const last = db.prepare(`WITH hit AS (SELECT generation_id,context_json FROM query_log
      WHERE session_id=? AND cwd=? AND (agent='' OR agent=?) AND frontend='ts-cli'
        AND created_at BETWEEN ? AND ? ORDER BY created_at DESC,rowid DESC LIMIT 1)
    SELECT p.slug FROM hit JOIN generation_page_map m ON m.generation_id=hit.generation_id
      AND m.slug=json_extract(hit.context_json,'$.shown_pages[0]')
    JOIN pages p ON p.slug=m.slug AND p.content_hash=m.content_hash
    WHERE json_valid(hit.context_json) AND json_extract(hit.context_json,'$.delivery_scope')='output'`);
  for (const hint of hints) {
    const end = Date.parse(hint.created_at);
    if (!hint.session_id || !Number.isFinite(end)) continue;
    const row = last.get(hint.session_id, hint.cwd, hint.agent, new Date(end - 86_400_000).toISOString(), new Date(end).toISOString());
    if (row && !notices.has(String(row.slug))) notices.set(String(row.slug), { kind: "pending_correction", possible: true });
  }
  return notices;
}

/** Append-only verified claims remain intact. Only an actual successor that
 * cites a targeted correction can qualify the older claim at read time.
 * Both claims must still exist on the same page in this snapshot. */
export function revisedClaims(db: DatabaseSync, slugs: string[]) {
  const links = new Map<string, Set<string>>();
  const rows = db.prepare(`SELECT prior.id, next.id AS successor
    FROM claims next JOIN json_each(CASE WHEN json_valid(next.evidence_json) THEN next.evidence_json ELSE '[]' END) ref
    JOIN sources s ON s.id=json_extract(CASE WHEN ref.type='object' THEN ref.value END,'$.source_id')
    JOIN claims prior ON prior.id=json_extract(CASE WHEN json_valid(s.metadata_json) THEN s.metadata_json END,'$.correction.claim_id')
    WHERE next.page_slug IN (SELECT value FROM json_each(?)) AND next.superseded_at IS NULL
      AND s.kind='correction' AND s.original_uri LIKE 'memory://content/%'
      AND json_extract(s.metadata_json,'$.correction.slug')=next.page_slug
      AND prior.id!=next.id AND prior.page_slug=next.page_slug AND prior.superseded_at IS NULL`);
  for (const row of rows.iterate(JSON.stringify(slugs))) {
    const id = String(row.id);
    const linked = links.get(id) ?? new Set<string>();
    linked.add(String(row.successor));
    links.set(id, linked);
  }
  return links;
}

/** Read-only projection shared by CLI, MCP and Web. Never included in the
 * stored page hash, a proposal, or an export. */
export function readerPage(store: Store, slug: string) {
  return store.readSnapshot(view => {
    const page = view.wikiPage(slug);
    const record = view.pageRecordsBySlugs([slug]).get(slug);
    if (!page || !record) return null;
    const db = view.connect();
    const rows = db.prepare(`SELECT c.id,f.status,f.checked_at FROM claims c
      LEFT JOIN claim_freshness f ON f.claim_id=c.id
      WHERE c.page_slug=? AND c.superseded_at IS NULL ORDER BY c.rowid`).all(slug);
    const links = revisedClaims(db, [slug]);
    const claims = page.claims.map((claim, i) => {
      const row = rows[i]!;
      const successors = links.get(String(row.id));
      const related = successors ? rows.flatMap((r, n) => successors.has(String(r.id)) ? [n + 1] : []) : [];
      return { ...claim,
        ...(related.length ? { revised_by: related } : {}),
        ...(row.status ? { code_check: { status: String(row.status), checked_at: String(row.checked_at) } } : {}),
      };
    });
    return { ...record, ...page, claims };
  });
}
