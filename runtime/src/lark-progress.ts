import type { DatabaseSync } from "node:sqlite";
import { evidenceIndexReady } from "./page-evidence.js";

/** Counts are per stream and distinct source, not fetches. Publication means
 * a current page cites the material. Raw indexing can precede compilation. */
export function deliveryByStream(db: DatabaseSync, provider: string) {
  const result = new Map<string, Record<string, unknown>>();
  if (!db.prepare("SELECT 1 FROM collector_items WHERE provider=? AND source_id IS NOT NULL LIMIT 1").get(provider))
    return result;
  const current = db.prepare("SELECT value FROM state WHERE key='current_generation'").get()?.value;
  const indexed = current && evidenceIndexReady(db, String(current));
  const published = !current ? "0" : indexed ? "i.source_id IN (SELECT source_id FROM page_evidence)" : "NULL";
  const pages = !current
    ? "0"
    : indexed
      ? "i.source_id IN (SELECT source_id FROM page_evidence WHERE slug IN (SELECT slug FROM pages_fts))"
      : "NULL";
  const counts = db
    .prepare(
      `WITH items AS MATERIALIZED (
      SELECT stream,source_id,MAX(processed_at) processed_at FROM collector_items
      WHERE provider=? AND source_id IS NOT NULL AND status='done' GROUP BY stream,source_id)
    SELECT i.stream,COUNT(*) collected,MAX(i.processed_at) last_collected_at,
      SUM(CASE WHEN s.status='queued' OR s.status='processing' THEN 1 ELSE 0 END) queued,
      SUM(CASE WHEN s.status='done' AND c.complete=1 THEN 1 ELSE 0 END) compiled,
      MAX(CASE WHEN s.status='done' AND c.complete=1 THEN c.updated_at END) last_compiled_at,
      SUM(${published}) published, SUM(${pages}) page_indexed,
      SUM(i.source_id IN (SELECT source_id FROM sources_fts)) raw_indexed
    FROM items i LEFT JOIN sources s ON s.id=i.source_id
    LEFT JOIN source_compilation c ON c.source_id=i.source_id GROUP BY i.stream`,
    )
    .all(provider);
  for (const { stream, ...fields } of counts) result.set(String(stream), fields);
  return result;
}
