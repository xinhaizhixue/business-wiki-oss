import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import type { SQLInputValue } from "node:sqlite";

import JSZip from "jszip";

import type { BusinessWikiConfig } from "./contracts.js";
import { Store } from "./store.js";
import { atomicWrite, sha256, stableJson, utcNow, within } from "./util.js";

type Row = Record<string, SQLInputValue>;

export interface ArchiveCandidate {
  kind: "source" | "generation";
  subject_id: string;
  original_path: string;
  bytes: number;
  reason: string;
}

export interface StorageArchivePlan {
  preview_only: true;
  cold_after_days: number;
  candidates: ArchiveCandidate[];
  bytes_before: number;
  already_archived: number;
}

export interface PageTierPlan {
  warm_after_days: number;
  cold_after_days: number;
  counts: Record<string, number>;
  changes: Array<{ slug: string; title: string; current: string; desired: string; inactive_days: number }>;
  safe_to_apply: true;
}

interface ArchiveManifest {
  format: "business-wiki-physical-archive";
  format_version: 1;
  kind: "source" | "generation";
  subject_id: string;
  original_path: string;
  created_at: string;
  members: Record<string, { sha256: string; size: number }>;
}

function directoryFiles(root: string): Array<{ path: string; name: string; bytes: Uint8Array }> {
  const result: Array<{ path: string; name: string; bytes: Uint8Array }> = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const metadata = lstatSync(path);
      if (metadata.isSymbolicLink()) throw new Error(`refusing symlink while archiving: ${path}`);
      if (metadata.isDirectory()) walk(path);
      else if (metadata.isFile()) result.push({ path, name: relative(root, path).split("\\").join("/"), bytes: readFileSync(path) });
      else throw new Error(`unsupported filesystem entry while archiving: ${path}`);
    }
  };
  walk(root);
  return result;
}

function directorySize(path: string): number {
  if (!existsSync(path)) return 0;
  let total = 0;
  for (const entry of readdirSync(path,{withFileTypes:true})) {
    const current=join(path,entry.name);
    if (entry.isDirectory()) total += directorySize(current);
    else if(entry.isFile()) total += lstatSync(current).size;
    else throw new Error("cannot measure non-regular archive entry");
  }
  return total;
}

function safeArchiveMember(name: string): boolean {
  return Boolean(name) && !name.startsWith("/") && !name.includes("\\") && posix.normalize(name) === name && !name.startsWith("../");
}

function archiveRows(store: Store): Map<string, Row> {
  const database = store.connect();
  try {
    const rows = database.prepare("SELECT * FROM physical_archives").all() as Row[];
    return new Map(rows.map((row) => [`${String(row.kind)}:${String(row.subject_id)}`, row]));
  } finally {
    database.close();
  }
}

export function pageTierPlan(store: Store, warmAfterDays = 30, coldAfterDays = 120): PageTierPlan {
  if (warmAfterDays < 1 || coldAfterDays <= warmAfterDays) throw new Error("cold_after_days must be greater than warm_after_days");
  const database = store.connect();
  const usage = new Map<string, Row>();
  try {
    for (const row of database.prepare("SELECT * FROM page_tiers").all() as Row[]) usage.set(String(row.page_slug), row);
  } finally {
    database.close();
  }
  const counts: Record<string, number> = { hot: 0, warm: 0, cold: 0 };
  const changes: PageTierPlan["changes"] = [];
  for (const page of store.currentWikiPages().values()) {
    const current = String(usage.get(page.slug)?.tier ?? "hot");
    const timestamp = Date.parse(String(usage.get(page.slug)?.last_accessed_at ?? page.updated_at ?? utcNow()));
    const inactiveDays = Number.isFinite(timestamp) ? Math.max(0, Math.floor((Date.now() - timestamp) / 86_400_000)) : 0;
    let desired = inactiveDays >= coldAfterDays ? "cold" : inactiveDays >= warmAfterDays ? "warm" : "hot";
    if (page.status === "disputed") desired = "hot";
    counts[desired] = (counts[desired] ?? 0) + 1;
    if (current !== desired) changes.push({ slug: page.slug, title: page.title, current, desired, inactive_days: inactiveDays });
  }
  return { warm_after_days: warmAfterDays, cold_after_days: coldAfterDays, counts, changes, safe_to_apply: true };
}

export function applyPageTierPlan(store: Store, plan: PageTierPlan): Record<string, unknown> {
  if (store.readOnly) throw new Error("storage tier update requires a writable Store");
  const database = store.connect();
  try {
    database.exec("BEGIN IMMEDIATE");
    const statement = database.prepare(
      `INSERT INTO page_tiers(page_slug,tier,updated_at) VALUES(?,?,?)
       ON CONFLICT(page_slug) DO UPDATE SET tier=excluded.tier,updated_at=excluded.updated_at`,
    );
    for (const item of plan.changes) {
      if (!new Set(["hot", "warm", "cold"]).has(item.desired)) throw new Error("invalid storage tier");
      statement.run(item.slug, item.desired, utcNow());
    }
    database.exec("INSERT INTO pages_fts(pages_fts) VALUES('optimize')");
    database.exec("INSERT INTO sources_fts(sources_fts) VALUES('optimize')");
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original error.
    }
    throw error;
  } finally {
    database.close();
  }
  return { applied: true, changed: plan.changes.length, counts: plan.counts, evidence_deleted: 0 };
}

export function physicalStoragePlan(
  config: BusinessWikiConfig,
  store: Store,
  coldAfterDays = Number((config.storage as Record<string, unknown> | undefined)?.cold_after_days ?? 120),
  projectedTiers?: Pick<PageTierPlan, "changes">,
): StorageArchivePlan {
  const existing = archiveRows(store);
  const candidates: ArchiveCandidate[] = [];
  const pages = store.currentWikiPages();
  const database = store.connect();
  try {
    const tierRows = database.prepare("SELECT page_slug,tier FROM page_tiers").all() as Row[];
    const tiers = new Map(tierRows.map((row) => [String(row.page_slug), String(row.tier)]));
    // Preview the same post-transition references that will be used for the
    // archive. A newly hot page must protect its sources in this pass too.
    for (const change of projectedTiers?.changes ?? []) tiers.set(change.slug, change.desired);
    const sourcePages = new Map<string, string[]>();
    for (const page of pages.values()) {
      for (const sourceId of new Set(page.sources.map((source) => source.source_id).filter((id) => id.startsWith("src-")))) {
        sourcePages.set(sourceId, [...(sourcePages.get(sourceId) ?? []), page.slug]);
      }
    }
    const cutoff = new Date(Date.now() - Math.max(1, coldAfterDays) * 86_400_000).toISOString();
    const sources = database
      .prepare("SELECT id,stored_path,status,created_at FROM sources WHERE status='done' ORDER BY created_at,id")
      .all() as Row[];
    for (const source of sources) {
      const id = String(source.id);
      if (existing.has(`source:${id}`)) continue;
      const referenced = sourcePages.get(id) ?? [];
      const allCold = referenced.length > 0 && referenced.every((slug) => tiers.get(slug) === "cold");
      const unreferencedOld = referenced.length === 0 && String(source.created_at) < cutoff;
      if (!allCold && !unreferencedOld) continue;
      const original = resolve(config._brain_home, "raw", "sources", id);
      if (!within(original, config._brain_home) || !existsSync(original)) continue;
      const bytes = directorySize(original);
      if (bytes < Number((config.storage as Record<string, unknown> | undefined)?.minimum_archive_bytes ?? 4096)) continue;
      candidates.push({ kind: "source", subject_id: id, original_path: relative(config._brain_home, original), bytes, reason: allCold ? "all referencing pages are cold" : "unreferenced source exceeded cold age" });
    }
    const current = store.getState("current_generation");
    const generations = database
      .prepare("SELECT id,path,created_at FROM generations WHERE status='published' AND id!=? AND created_at<? ORDER BY created_at")
      .all(current ?? "", cutoff) as Row[];
    for (const generation of generations) {
      const id = String(generation.id);
      if (existing.has(`generation:${id}`)) continue;
      const original = resolve(config._brain_home, String(generation.path));
      if (!within(original, config._brain_home) || !existsSync(original)) continue;
      const bytes = directorySize(original);
      if (bytes > 0) candidates.push({ kind: "generation", subject_id: id, original_path: relative(config._brain_home, original), bytes, reason: "historical Generation exceeded cold age" });
    }
  } finally {
    database.close();
  }
  return {
    preview_only: true,
    cold_after_days: coldAfterDays,
    candidates,
    bytes_before: candidates.reduce((total, candidate) => total + candidate.bytes, 0),
    already_archived: existing.size,
  };
}

async function archiveCandidate(config: BusinessWikiConfig, store: Store, candidate: ArchiveCandidate): Promise<Record<string, unknown>> {
  if (store.readOnly) throw new Error("physical archive requires a writable Store");
  const original = resolve(config._brain_home, candidate.original_path);
  if (!within(original, config._brain_home) || !existsSync(original) || lstatSync(original).isSymbolicLink() || !lstatSync(original).isDirectory()) {
    throw new Error(`archive source is missing or unsafe: ${candidate.original_path}`);
  }
  const files = directoryFiles(original);
  const manifest: ArchiveManifest = {
    format: "business-wiki-physical-archive",
    format_version: 1,
    kind: candidate.kind,
    subject_id: candidate.subject_id,
    original_path: candidate.original_path,
    created_at: utcNow(),
    members: Object.fromEntries(files.map((file) => [file.name, { sha256: sha256(file.bytes), size: file.bytes.byteLength }])),
  };
  const zip = new JSZip();
  zip.file("archive-manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);
  for (const file of files) zip.file(`payload/${file.name}`, file.bytes);
  const raw = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE", compressionOptions: { level: 9 }, platform: "UNIX" });
  const archivePath = resolve(config._brain_home, "archives", `${candidate.kind}s`, `${candidate.subject_id}.bwka`);
  mkdirSync(dirname(archivePath), { recursive: true, mode: 0o700 });
  if (!existsSync(archivePath)) atomicWrite(archivePath, raw, 0o400);
  const archiveHash = sha256(raw);
  const archiveId = `archive-${sha256(`${candidate.kind}\u0000${candidate.subject_id}\u0000${archiveHash}`).slice(0, 24)}`;
  const database = store.connect();
  try {
    database
      .prepare(
        `INSERT INTO physical_archives(
           id,kind,subject_id,archive_path,archive_sha256,original_path,state,bytes_before,bytes_after,manifest_json,created_at
         ) VALUES(?,?,?,?,?,?,'archived',?,?,?,?)
         ON CONFLICT(kind,subject_id) DO UPDATE SET
           archive_path=excluded.archive_path,archive_sha256=excluded.archive_sha256,state='archived',
           bytes_before=excluded.bytes_before,bytes_after=excluded.bytes_after,manifest_json=excluded.manifest_json,created_at=excluded.created_at,rehydrated_at=NULL`,
      )
      .run(
        archiveId,
        candidate.kind,
        candidate.subject_id,
        relative(config._brain_home, archivePath),
        archiveHash,
        candidate.original_path,
        candidate.bytes,
        raw.byteLength,
        stableJson(manifest),
        manifest.created_at,
      );
  } finally {
    database.close();
  }
  const tombstone = `${original}.archiving-${randomUUID().replaceAll("-", "")}`;
  renameSync(original, tombstone);
  rmSync(tombstone, { recursive: true, force: true });
  return {
    archive_id: archiveId,
    kind: candidate.kind,
    subject_id: candidate.subject_id,
    archive_path: relative(config._brain_home, archivePath),
    bytes_before: candidate.bytes,
    bytes_after: raw.byteLength,
    saved_bytes: candidate.bytes - raw.byteLength,
  };
}

export async function applyPhysicalStoragePlan(
  config: BusinessWikiConfig,
  store: Store,
  plan: StorageArchivePlan,
): Promise<Record<string, unknown>> {
  const results: Array<Record<string, unknown>> = [];
  const errors: Array<Record<string, unknown>> = [];
  for (const candidate of plan.candidates) {
    try {
      results.push(await archiveCandidate(config, store, candidate));
    } catch (error) {
      errors.push({ kind: candidate.kind, subject_id: candidate.subject_id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return {
    applied: true,
    archived: results.length,
    errors,
    bytes_before: results.reduce((total, item) => total + Number(item.bytes_before ?? 0), 0),
    bytes_after: results.reduce((total, item) => total + Number(item.bytes_after ?? 0), 0),
    results,
  };
}

export async function rehydrateArchive(
  config: BusinessWikiConfig,
  store: Store,
  kind: "source" | "generation",
  subjectId: string,
): Promise<Record<string, unknown>> {
  const database = store.connect();
  let row: Row | undefined;
  try {
    row = database.prepare("SELECT * FROM physical_archives WHERE kind=? AND subject_id=?").get(kind, subjectId) as Row | undefined;
  } finally {
    database.close();
  }
  if (!row) throw new Error(`archive not found: ${kind}/${subjectId}`);
  const archivePath = resolve(config._brain_home, String(row.archive_path));
  const original = resolve(config._brain_home, String(row.original_path));
  if (!within(archivePath, config._brain_home) || !within(original, config._brain_home)) throw new Error("archive paths escape Business Wiki home");
  if (existsSync(original)) return { rehydrated: false, reason: "original is already materialized", kind, subject_id: subjectId };
  const raw = readFileSync(archivePath);
  if (sha256(raw) !== row.archive_sha256) throw new Error("physical archive checksum failed");
  const zip = await JSZip.loadAsync(raw, { checkCRC32: true });
  const manifest = JSON.parse(await zip.file("archive-manifest.json")!.async("string")) as ArchiveManifest;
  if (manifest.format !== "business-wiki-physical-archive" || manifest.kind !== kind || manifest.subject_id !== subjectId || manifest.original_path !== row.original_path) {
    throw new Error("physical archive manifest does not match database record");
  }
  const staging = `${original}.rehydrating-${randomUUID().replaceAll("-", "")}`;
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    for (const [name, details] of Object.entries(manifest.members)) {
      if (!safeArchiveMember(name)) throw new Error("physical archive contains unsafe member path");
      const file = zip.file(`payload/${name}`);
      if (!file) throw new Error(`physical archive member is missing: ${name}`);
      const bytes = await file.async("uint8array");
      if (bytes.byteLength !== details.size || sha256(bytes) !== details.sha256) throw new Error(`physical archive member checksum failed: ${name}`);
      const destination = resolve(staging, name);
      if (!within(destination, staging)) throw new Error("physical archive extraction escaped staging");
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      atomicWrite(destination, bytes, name.endsWith("manifest.json") || name.includes("/origins/") ? 0o400 : 0o400);
    }
    mkdirSync(dirname(original), { recursive: true, mode: 0o700 });
    renameSync(staging, original);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  const writable = store.connect();
  try {
    writable.prepare("UPDATE physical_archives SET state='rehydrated',rehydrated_at=? WHERE kind=? AND subject_id=?").run(utcNow(), kind, subjectId);
  } finally {
    writable.close();
  }
  return { rehydrated: true, kind, subject_id: subjectId, original_path: String(row.original_path), bytes: directorySize(original) };
}

export async function ensureSourceMaterialized(config: BusinessWikiConfig, store: Store, sourceId: string): Promise<string | null> {
  const database = store.connect();
  let source: Row | undefined;
  try {
    source = database.prepare("SELECT stored_path FROM sources WHERE id=?").get(sourceId) as Row | undefined;
  } finally {
    database.close();
  }
  if (!source) return null;
  const path = resolve(config._brain_home, String(source.stored_path));
  if (existsSync(path)) {
    if (!within(realpathSync(path),realpathSync(config._brain_home)) || !lstatSync(path).isFile())
      throw new Error("raw evidence is not a regular local file");
    return path;
  }
  await rehydrateArchive(config, store, "source", sourceId);
  return existsSync(path) ? path : null;
}

export async function rehydrateAllArchives(config: BusinessWikiConfig, store: Store): Promise<Record<string, unknown>> {
  const database = store.connect();
  let rows: Row[];
  try {
    rows = database.prepare("SELECT kind,subject_id FROM physical_archives WHERE state='archived' ORDER BY kind,created_at").all() as Row[];
  } finally {
    database.close();
  }
  const results: Array<Record<string, unknown>> = [];
  const errors: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    try {
      results.push(await rehydrateArchive(config, store, String(row.kind) as "source" | "generation", String(row.subject_id)));
    } catch (error) {
      errors.push({ kind: String(row.kind), subject_id: String(row.subject_id), error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { rehydrated: results.length, errors, results };
}

export function physicalStorageStatus(store: Store): Record<string, unknown> {
  const database = store.connect();
  try {
    let rows: Row[] = [];
    try {
      rows = database
        .prepare("SELECT kind,state,COUNT(*) count,SUM(bytes_before) before_bytes,SUM(bytes_after) after_bytes FROM physical_archives GROUP BY kind,state")
        .all() as Row[];
    } catch (error) {
      if (!String(error).includes("no such table")) throw error;
    }
    const pageSize = database.prepare("PRAGMA page_size").get() as Row;
    const pageCount = database.prepare("PRAGMA page_count").get() as Row;
    const freePages = database.prepare("PRAGMA freelist_count").get() as Row;
    const autoVacuum = database.prepare("PRAGMA auto_vacuum").get() as Row;
    const generations = database.prepare("SELECT status,COUNT(*) count FROM generations GROUP BY status ORDER BY status").all() as Row[];
    let history: unknown = null;
    try {
      const historyRow = database.prepare("SELECT value FROM state WHERE key='storage.history.last-run'").get() as Row | undefined;
      history = JSON.parse(String(historyRow?.value ?? "null"));
    } catch {
      history = null;
    }
    return {
      database: {
        bytes: existsSync(store.path) ? statSync(store.path).size : Number(pageSize.page_size ?? 0) * Number(pageCount.page_count ?? 0),
        page_size: Number(pageSize.page_size ?? 0),
        page_count: Number(pageCount.page_count ?? 0),
        free_pages: Number(freePages.freelist_count ?? 0),
        auto_vacuum: Number(autoVacuum.auto_vacuum ?? 0) === 2 ? "incremental" : Number(autoVacuum.auto_vacuum ?? 0) === 1 ? "full" : "none",
      },
      generation_history: {
        statuses: generations.map((row) => ({ status: String(row.status), count: Number(row.count) })),
        last_compaction: history,
      },
      archives: rows.map((row) => ({
        kind: String(row.kind),
        state: String(row.state),
        count: Number(row.count),
        bytes_before: Number(row.before_bytes ?? 0),
        bytes_after: Number(row.after_bytes ?? 0),
      })),
    };
  } finally {
    database.close();
  }
}

/** Export a cold source without waking the archive or changing its tier. */
export async function exportSourceBytes(store:Store,id:string,storedPath:string):Promise<Uint8Array> {
  const home=store.config._brain_home;
  const candidate=resolve(home,storedPath);
  if (!within(candidate,home)) throw new Error("source bytes are missing or unsafe");
  if (existsSync(candidate)) {
    if (!lstatSync(candidate).isFile() || !within(realpathSync(candidate),realpathSync(home))) throw new Error("source bytes are missing or unsafe");
    return readFileSync(candidate);
  }
  const db=store.connect();
  let row:Row|undefined;
  try {
    row=db.prepare("SELECT * FROM physical_archives WHERE kind='source' AND subject_id=? AND state='archived'").get(id);
  } finally {store.release(db);}
  if (!row) throw new Error("raw evidence or its archive cannot be found");
  const path=resolve(home,String(row.archive_path));
  if (!within(path,home) || !lstatSync(path).isFile() || !within(realpathSync(path),realpathSync(home))) throw new Error("unsafe source archive");
  const bytes=readFileSync(path);
  if (sha256(bytes)!==row.archive_sha256) throw new Error("physical archive checksum failed");
  const zip=await JSZip.loadAsync(bytes,{checkCRC32:true});
  const manifest=JSON.parse(await zip.file("archive-manifest.json")!.async("string")) as ArchiveManifest;
  const member=relative(resolve(home,String(row.original_path)),candidate).split("\\").join("/");
  if (manifest.format!=="business-wiki-physical-archive" || manifest.subject_id!==id || manifest.kind!=="source" ||
      manifest.original_path!==row.original_path || !safeArchiveMember(member)) throw new Error("incorrect archive manifest");
  const expected=manifest.members[member],file=zip.file("payload/"+member);
  if(!expected || !file) throw new Error("source missing in archive");
  const result=await file.async("uint8array");
  if (result.byteLength!==expected.size || sha256(result)!==expected.sha256) throw new Error("physical archive member checksum failed");
  return result;
}
