import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import type { EvidenceRecord } from "./contracts.js";
import { extractMedia, MAX_EXTRACTED_CHARS, mimeType, storedMediaName } from "./media.js";
import { ensureSourceMaterialized } from "./physical-storage.js";
import { redactEvidence } from "./storage-policy.js";
import { Store } from "./store.js";
import { sourcePassages } from "./source-passages.js";
import { searchTokens } from "./retrieval.js";
import { searchBlob, sha256, stableJson, utcNow, within } from "./util.js";

type Row = Record<string, SQLInputValue>;
const LEGACY_COVERAGE = `((CASE WHEN length(s.extracted_text)>50000 THEN 1
  WHEN length(s.extracted_text)<=25000 THEN 0
  ELSE business_wiki_utf16_length(s.extracted_text)>50000 END) OR
  (s.media_type='application/pdf' AND COALESCE(json_extract(s.metadata_json,'$.extraction_version'),0)!=2) OR
  COALESCE(json_array_length(json_extract(s.metadata_json,'$.visual_assets')),0)>0)`;
const PENDING_COVERAGE = `((c.source_id IS NULL AND ${LEGACY_COVERAGE}) OR
  (c.source_id IS NOT NULL AND (c.complete=0 OR s.status!='done')))`;

export function pendingSourceCoverage(store: Store, ids?: string[]): Array<{ source_id: string; status: string }> {
  const db = store.connect();
  try {
    return (db.prepare(`SELECT s.id,s.status FROM sources s LEFT JOIN source_compilation c ON c.source_id=s.id
      WHERE ${ids ? "(c.source_id IS NULL OR c.complete=0 OR s.status!='done')" : PENDING_COVERAGE} ${ids ? "AND s.id IN (SELECT value FROM json_each(?))" : ""}
      ORDER BY s.created_at,s.id LIMIT 2000`).all(...(ids ? [JSON.stringify(ids)] : [])) as Row[])
      .map(row => ({ source_id: String(row.id), status: String(row.status) }));
  } finally { db.close(); }
}
export interface SourceWindow {
  record: EvidenceRecord;
  start: number;
  end: number;
  assetEnd: number;
  assetStart: number;
  prefixHash: string;
  provenance: string;
}

function assets(record: EvidenceRecord): unknown[] {
  return Array.isArray(record.metadata.visual_assets) ? record.metadata.visual_assets : [];
}
function provenance(record: EvidenceRecord): string {
  return sha256(stableJson({ content: record.content_hash, origins: record.origins ?? [], observations: record.observations ?? [] }));
}
function extractionComplete(record: EvidenceRecord): boolean {
  return !record.metadata.truncated_pages && !record.metadata.truncated_images && !record.metadata.text_truncated && !record.metadata.extraction_error;
}

async function mediaBatch(store: Store, record: EvidenceRecord, start: number, imagesOnly = false): Promise<EvidenceRecord> {
  const path = await ensureSourceMaterialized(store.config, store, record.id);
  if (!path || !within(path, store.config._brain_home)) throw new Error("media source is missing or escapes instance");
  const relativePath = relative(store.config._brain_home, path);
  const data = readFileSync(path);
  if (sha256(data) !== record.content_hash) throw new Error("media source checksum mismatch");
  const name = storedMediaName(path);
  const part = await extractMedia(store.config, data, name, dirname(path), relativePath, imagesOnly ? { imageStart: start } : { pdfStartPage: start });
  const addition = record.plaintext_authorized ? part.text : redactEvidence(part.text);
  const first = !imagesOnly && start === 1;
  const text = imagesOnly || (record.media_type.startsWith("image/") && record.text) ? record.text : first ? addition : `${record.text}\n\n${addition}`;
  // A failed extraction can leave a generic media type and a request for
  // visual inspection. Only replace those defaults after a verified retry.
  const recovered = first && !record.text && Boolean(record.metadata.extraction_error) && name !== basename(path);
  const previousMetadata = { ...record.metadata };
  if (recovered) delete previousMetadata.needs_visual_inspection;
  const mediaType = recovered && record.media_type === "application/octet-stream" ? mimeType(name) : record.media_type;
  const metadata = { ...previousMetadata, extraction_error: null, truncated_pages: false, truncated_images: false, pdf_next_page: null, image_next: null, ...part.metadata,
    text_truncated: Boolean((!first && record.metadata.text_truncated) || part.metadata.text_truncated || text.length > MAX_EXTRACTED_CHARS),
    text_total_chars: first ? part.metadata.text_total_chars ?? text.length : imagesOnly ? record.metadata.text_total_chars ?? text.length : Math.max(Number(record.metadata.text_total_chars ?? 0), record.text.length) + 2 + Number(part.metadata.text_total_chars ?? addition.length),
    visual_assets: first ? part.metadata.visual_assets ?? [] : [...assets(record), ...(part.metadata.visual_assets ?? [])],
  };
  const updated = { ...record, media_type: mediaType, text: text.slice(0, MAX_EXTRACTED_CHARS), metadata };
  const db = store.connect();
  try {
    db.exec("BEGIN IMMEDIATE");
    if (updated.media_type !== record.media_type) {
      const change = db.prepare("UPDATE sources SET media_type=? WHERE id=? AND media_type=?")
        .run(updated.media_type, record.id, record.media_type);
      if (change.changes !== 1) throw new Error("source type changed during extraction");
    }
    db.prepare("UPDATE sources SET extracted_text=?,metadata_json=? WHERE id=?").run(updated.text, stableJson(metadata), record.id);
    db.prepare("UPDATE sources_fts SET text=?,search_blob=? WHERE source_id=?").run(updated.text, searchBlob(record.title, updated.text), record.id);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  finally { db.close(); }
  return updated;
}

/** One bounded source window; only a successful review advances its persisted cursor. */
export async function prepareSourceWindow(store: Store, original: EvidenceRecord, visualBudget = 32): Promise<SourceWindow> {
  let record = original;
  const db = store.connect();
  let previous: Row | undefined;
  try { previous = db.prepare("SELECT * FROM source_compilation WHERE source_id=?").get(record.id) as Row | undefined; }
  finally { db.close(); }
  // Derive visual assets from immutable bytes, including after package migration.
  const missingExtraction = !record.text && Boolean(record.metadata.extraction_error)
    && storedMediaName(record.stored_path) !== basename(record.stored_path);
  const nativeMedia = record.media_type === "application/pdf" || record.media_type.startsWith("image/") || [".docx", ".pptx", ".xlsx"].includes(extname(record.stored_path).toLowerCase());
  if (missingExtraction || (nativeMedia && (!previous || record.metadata.extraction_version !== 2))) {
    record = await mediaBatch(store, record, 1); previous = undefined;
  }
  const identity = provenance(record);
  let start = Number(previous?.reviewed_chars ?? 0);
  let assetStart = Number(previous?.reviewed_assets ?? 0);
  if (previous?.provenance_hash !== identity || previous?.prefix_hash !== sha256(record.text.slice(0, start))) {
    start = 0; assetStart = 0;
  }
  const cursorDb = store.connect();
  try {
    cursorDb.prepare(`INSERT INTO source_compilation(source_id,reviewed_chars,prefix_hash,reviewed_assets,provenance_hash,complete,updated_at)
      VALUES(?,?,?,?,?,0,?) ON CONFLICT(source_id) DO UPDATE SET reviewed_chars=excluded.reviewed_chars,prefix_hash=excluded.prefix_hash,
      reviewed_assets=excluded.reviewed_assets,provenance_hash=excluded.provenance_hash,complete=0,updated_at=excluded.updated_at
      WHERE source_compilation.provenance_hash<>excluded.provenance_hash OR source_compilation.prefix_hash<>excluded.prefix_hash`)
      .run(record.id, start, sha256(record.text.slice(0, start)), assetStart, identity, utcNow());
  } finally { cursorDb.close(); }
  if (start >= record.text.length && assetStart >= assets(record).length && record.metadata.truncated_pages) {
    if (record.metadata.text_truncated) throw new Error("source text extraction limit reached; coverage is incomplete");
    const next = Number(record.metadata.pdf_next_page ?? Number(record.metadata.rendered_pages ?? 0) + 1);
    if (!Number.isInteger(next) || next < 1 || next > Number(record.metadata.page_count)) throw new Error("invalid PDF continuation cursor");
    record = await mediaBatch(store, record, next);
  }
  if (start >= record.text.length && assetStart >= assets(record).length && record.metadata.truncated_images) {
    const next = Number(record.metadata.image_next);
    if (!Number.isInteger(next) || next < 1 || next >= Number(record.metadata.embedded_image_count)) throw new Error("invalid embedded-image continuation cursor");
    record = await mediaBatch(store, record, next, true);
  }
  if (start >= record.text.length && assetStart >= assets(record).length && !extractionComplete(record)) {
    throw new Error("source extraction is incomplete; refusing to mark its coverage complete");
  }
  let end = Math.min(record.text.length, start + 48_000);
  if (end < record.text.length) {
    const boundary = record.text.lastIndexOf("\n\n", end);
    if (boundary > start + 32_000) end = boundary + 2;
    if (/[\uD800-\uDBFF]/u.test(record.text[end - 1] ?? "")) end -= 1;
  }
  const configured = Number((store.config.multimedia as Record<string, unknown> | undefined)?.max_visual_assets_per_batch ?? 32);
  const assetEnd = Math.min(assets(record).length, assetStart + Math.max(1, Math.min(48, configured, visualBudget)));
  if (assetEnd > assetStart) {
    await ensureSourceMaterialized(store.config, store, record.id);
    for (const raw of assets(record).slice(assetStart, assetEnd)) {
      const asset = raw as Record<string, unknown>;
      const path = join(store.config._brain_home, String(asset?.stored_path ?? ""));
      if (!asset?.stored_path || !within(path, store.config._brain_home)) throw new Error("source visual asset escapes instance");
      const file = lstatSync(path);
      if (!file.isFile() || file.isSymbolicLink()) throw new Error("source visual asset is not a regular file");
      if (asset.sha256 && sha256(readFileSync(path)) !== asset.sha256) throw new Error("source visual asset checksum mismatch");
    }
  }
  const window = { start_char: start, end_char: end, extracted_chars: record.text.length,
    start_asset: assetStart, end_asset: assetEnd, extracted_assets: assets(record).length,
    processed_pdf_pages: Number(record.metadata.rendered_pages ?? 0), total_pdf_pages: Number(record.metadata.page_count ?? 0),
    extraction_complete: extractionComplete(record), locator: end > start ? `chars:${start}-${end}` : null };
  return { start, end, assetStart, assetEnd, provenance: identity, prefixHash: sha256(record.text.slice(0, end)),
    record: { ...record, text: record.text.slice(start, end), metadata: {
      ...record.metadata, visual_assets: assets(record).slice(assetStart, assetEnd), compilation_window: window,
    } } };
}

export function finishSourceWindow(store: Store, window: SourceWindow): boolean {
  const record = store.evidenceRecords([window.record.id])[0];
  if (!record) throw new Error("source disappeared during compilation");
  const db = store.connect();
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT requeue_after_processing FROM sources WHERE id=?").get(record.id) as Row;
    const changed = Boolean(row.requeue_after_processing) || provenance(record) !== window.provenance ||
      sha256(record.text.slice(0, window.end)) !== window.prefixHash;
    const complete = !changed && window.end >= record.text.length && window.assetEnd >= assets(record).length && extractionComplete(record);
    db.prepare(`INSERT INTO source_compilation(source_id,reviewed_chars,prefix_hash,reviewed_assets,provenance_hash,complete,updated_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET reviewed_chars=excluded.reviewed_chars,prefix_hash=excluded.prefix_hash,
      reviewed_assets=excluded.reviewed_assets,provenance_hash=excluded.provenance_hash,complete=excluded.complete,updated_at=excluded.updated_at`)
      .run(record.id, changed ? 0 : window.end, changed ? sha256("") : window.prefixHash,
        changed ? 0 : window.assetEnd, provenance(record), Number(complete), utcNow());
    db.prepare(`UPDATE sources SET status=?,available_at=?,processed_at=?,attempts=0,processing_started_at=NULL,
      requeue_after_processing=0,error=NULL WHERE id=?`).run(complete ? "done" : "queued", utcNow(), complete ? utcNow() : null, record.id);
    db.exec("COMMIT");
    return complete;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  finally { db.close(); }
}

/** Additive, bounded backfill for sources previously marked done after a prefix-only review. */
export function reconcileSourceCoverage(store: Store, limit = 4): number {
  const db = store.connect();
  try {
    return Number(db.prepare(`UPDATE sources SET status='queued',attempts=0,available_at=?,processed_at=NULL,error=NULL
      WHERE id IN (SELECT s.id FROM sources s LEFT JOIN source_compilation c ON c.source_id=s.id
        WHERE s.status='done' AND ${PENDING_COVERAGE}
        ORDER BY s.created_at,s.id LIMIT ?)`).run(utcNow(), Math.max(0, Math.min(20, limit))).changes);
  } finally { db.close(); }
}

export function sourceCoverageReport(store: Store): Record<string, unknown> {
  const db = store.connect();
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_compilation'").get()) return { tracked: 0, complete: 0, pending: 0, recent: [] };
    const rows = db.prepare(`SELECT s.id,s.title,s.status,length(s.extracted_text) extracted_chars,s.metadata_json,
      c.reviewed_chars,c.reviewed_assets,c.complete,c.updated_at FROM source_compilation c JOIN sources s ON s.id=c.source_id
      ORDER BY c.updated_at DESC,s.id LIMIT 20`).all() as Row[];
    const counts = db.prepare("SELECT COUNT(*) tracked,COALESCE(SUM(CASE WHEN c.complete=1 AND s.status='done' THEN 1 ELSE 0 END),0) complete FROM source_compilation c JOIN sources s ON s.id=c.source_id").get() as Row;
    const untracked = Number((db.prepare(`SELECT COUNT(*) n FROM sources s LEFT JOIN source_compilation c ON c.source_id=s.id
      WHERE c.source_id IS NULL AND ${LEGACY_COVERAGE}`).get() as Row).n);
    return { tracked: Number(counts.tracked), complete: Number(counts.complete), eligible_untracked: untracked,
      pending: Number(counts.tracked) - Number(counts.complete) + untracked,
      meaning: "coverage records reviewed source windows, not a guarantee that every fact was retained",
      recent: rows.map(row => { const metadata = JSON.parse(String(row.metadata_json)) as Record<string, unknown>;
        const extracted = db.prepare("SELECT extracted_text FROM sources WHERE id=?").get(String(row.id)) as Row;
        return { source_id: row.id, title: row.title, status: row.status, reviewed_chars: row.reviewed_chars,
          extracted_chars: String(extracted.extracted_text ?? "").length, reviewed_assets: row.reviewed_assets, complete: Boolean(row.complete) && row.status === "done",
          processed_pdf_pages: metadata.rendered_pages ?? null, total_pdf_pages: metadata.page_count ?? null,
          extraction_complete: !metadata.truncated_pages && !metadata.truncated_images && !metadata.text_truncated && !metadata.extraction_error };
      }) };
  } finally { db.close(); }
}

export function sourceExcerpt(store: Store, id: string, offset = 0, maxChars = 50_000, query?: string): Record<string, unknown> {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(maxChars) || maxChars < 1 || maxChars > 50_000) throw new Error("invalid source offset or character budget");
  const record = store.evidenceRecords([id])[0];
  if (!record) throw new Error("unknown Business Wiki source");
  if (query !== undefined && (!query.trim() || query.length > 4000)) throw new Error("invalid source query");
  if (query && offset !== 0) throw new Error("choose either query passages or a nonzero source offset");
  const excerpts = query ? sourcePassages(id, record.text, query, searchTokens(query), Math.min(4800, maxChars)) : undefined;
  if (excerpts?.length) offset = excerpts[0]!.offset;
  if (offset > record.text.length || (offset > 0 && /[\uD800-\uDBFF]/u.test(record.text[offset - 1] ?? ""))) throw new Error("source offset exceeds content or splits a character");
  let end = excerpts?.[0]?.end_offset ?? Math.min(record.text.length, offset + maxChars);
  if (/[\uD800-\uDBFF]/u.test(record.text[end - 1] ?? "")) end += 1;
  const db = store.connect();
  let progress: Row | undefined;
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_compilation'").get()) {
      progress = db.prepare("SELECT c.reviewed_chars,c.reviewed_assets,c.complete,s.status FROM source_compilation c JOIN sources s ON s.id=c.source_id WHERE source_id=?").get(id) as Row | undefined;
    }
  } finally { store.release(db); }
  let previousOffset = Math.max(0, offset - maxChars);
  if (previousOffset > 0 && /[\uD800-\uDBFF]/u.test(record.text[previousOffset - 1] ?? "")) previousOffset -= 1;
  return { ...record, text: record.text.slice(offset, end), ...(query ? { matched_query: query, excerpts, read_scope: "selected_original_passages" } : {}),
    offset, previous_offset: offset ? previousOffset : null, total_chars: record.text.length,
    next_offset: end < record.text.length ? end : null, truncated: offset > 0 || end < record.text.length,
    content_fingerprint: sha256(record.text),
    coverage: { reviewed_chars: Number(progress?.reviewed_chars ?? 0), extracted_chars: record.text.length,
      reviewed_assets: Number(progress?.reviewed_assets ?? 0), complete: Boolean(progress?.complete) && progress?.status === "done" && Number(progress?.reviewed_chars) >= record.text.length && extractionComplete(record),
      tracked: Boolean(progress), extraction_complete: extractionComplete(record),
      processed_pdf_pages: record.metadata.rendered_pages ?? null, total_pdf_pages: record.metadata.page_count ?? null },
    metadata: { ...record.metadata, visual_assets: assets(record).slice(0, 48), visual_assets_total: assets(record).length } };
}
