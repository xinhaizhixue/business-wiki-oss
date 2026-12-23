import { randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import type { SQLInputValue } from "node:sqlite";

import type { BusinessWikiConfig } from "./contracts.js";
import { Store } from "./store.js";
import { stableJson, utcNow } from "./util.js";

type Row = Record<string, SQLInputValue>;

export interface GenerationHistoryPlan {
  preview_only: true;
  history_limit: number;
  history_max_bytes: number;
  current_generation: string | null;
  retained_generation_ids: string[];
  pruned_generation_ids: string[];
  filesystem_entries_to_remove: number;
  page_versions_to_remove: number;
  page_version_payload_bytes: number;
  generation_map_rows_to_remove: number;
  health_runs_to_remove: number;
  database_bytes_before: number;
  verification_errors: string[];
  safe_to_apply: boolean;
}

export function generationHistoryPlanSummary(plan: GenerationHistoryPlan): Record<string, unknown> {
  return {
    preview_only: plan.preview_only,
    history_limit: plan.history_limit,
    history_max_bytes: plan.history_max_bytes,
    current_generation: plan.current_generation,
    retained_generation_count: plan.retained_generation_ids.length,
    retained_generation_sample: plan.retained_generation_ids.slice(0, 5),
    pruned_generation_count: plan.pruned_generation_ids.length,
    pruned_generation_sample: plan.pruned_generation_ids.slice(0, 5),
    filesystem_entries_to_remove: plan.filesystem_entries_to_remove,
    page_versions_to_remove: plan.page_versions_to_remove,
    page_version_payload_bytes: plan.page_version_payload_bytes,
    generation_map_rows_to_remove: plan.generation_map_rows_to_remove,
    health_runs_to_remove: plan.health_runs_to_remove,
    database_bytes_before: plan.database_bytes_before,
    verification_error_count: plan.verification_errors.length,
    verification_error_sample: plan.verification_errors.slice(0, 5),
    safe_to_apply: plan.safe_to_apply,
  };
}

function numberValue(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function compactHealth(value: unknown): string {
  let document: Record<string, unknown> = {};
  try {
    document = JSON.parse(String(value ?? "{}")) as Record<string, unknown>;
  } catch {
    document = {};
  }
  const errors = Array.isArray(document.errors) ? document.errors.length : 0;
  const warnings = Array.isArray(document.warnings) ? document.warnings.length : 0;
  const issues = Array.isArray(document.issues) ? document.issues.length : 0;
  return stableJson({
    status: String(document.status ?? (errors > 0 ? "unhealthy" : "unknown")),
    metrics: document.metrics && typeof document.metrics === "object" ? document.metrics : {},
    error_count: errors,
    warning_count: warnings,
    issue_count: issues,
    compacted: true,
  });
}

function recentHealthIds(database: ReturnType<Store["connect"]>, perKind = 100): Set<string> {
  const keep = new Set<string>();
  const rows = database.prepare("SELECT id,kind FROM health_runs ORDER BY kind,finished_at DESC,id DESC").all() as Row[];
  const counts = new Map<string, number>();
  for (const row of rows) {
    const kind = String(row.kind);
    const count = counts.get(kind) ?? 0;
    if (count < perKind) keep.add(String(row.id));
    counts.set(kind, count + 1);
  }
  return keep;
}

export function generationHistoryPlan(
  config: BusinessWikiConfig,
  store: Store,
  requestedLimit = 50,
  requestedMaximumBytes = 2 * 1024 * 1024 * 1024,
): GenerationHistoryPlan {
  const historyLimit = Math.max(2, Math.min(Math.trunc(requestedLimit) || 50, 500));
  const historyMaximumBytes = Math.max(64 * 1024 * 1024, Number(requestedMaximumBytes) || 2 * 1024 * 1024 * 1024);
  const current = store.getState("current_generation");
  const database = store.connect();
  try {
    const tableExists = (name: string): boolean => Boolean(database.prepare("SELECT 1 present FROM sqlite_master WHERE type='table' AND name=?").get(name));
    const hasObjectHistory = tableExists("generation_page_map") && tableExists("page_objects");
    const published = database
      .prepare("SELECT id FROM generations WHERE status='published' ORDER BY published_at DESC,created_at DESC,rowid DESC")
      .all() as Row[];
    const retained: string[] = [];
    let retainedBytes = 0;
    // SQLite LENGTH on TEXT counts characters. Budget the serialized payload
    // for each generation, even when two maps point to the same stored object.
    const generationBytes = hasObjectHistory
      ? database.prepare(
          `SELECT COALESCE(
             (SELECT SUM(OCTET_LENGTH(page_json)) FROM page_versions WHERE generation_id=?),
             (SELECT SUM(OCTET_LENGTH(objects.page_json)) FROM generation_page_map mapping JOIN page_objects objects ON objects.slug=mapping.slug AND objects.content_hash=mapping.content_hash WHERE mapping.generation_id=?),
             0
           ) bytes`,
        )
      : database.prepare("SELECT COALESCE(SUM(OCTET_LENGTH(page_json)),0) bytes FROM page_versions WHERE generation_id=?");
    for (const row of published) {
      if (retained.length >= historyLimit) break;
      const id = String(row.id);
      const sizeRow = (hasObjectHistory ? generationBytes.get(id, id) : generationBytes.get(id)) as Row | undefined;
      const bytes = numberValue(sizeRow?.bytes);
      if (retained.length >= 2 && retainedBytes + bytes > historyMaximumBytes) break;
      retained.push(id);
      retainedBytes += bytes;
    }
    if (current && !retained.includes(current)) retained.unshift(current);
    const keep = [...new Set(retained)].slice(0, historyLimit + 1);
    const versionStats = database
      .prepare("SELECT COUNT(*) count,SUM(OCTET_LENGTH(page_json)) bytes FROM page_versions")
      .get() as Row;
    const keepPlaceholders = keep.map(() => "?").join(",");
    const mapStats = hasObjectHistory
      ? database.prepare(`SELECT COUNT(*) count FROM generation_page_map WHERE generation_id NOT IN (${keepPlaceholders || "''"})`).get(...keep) as Row
      : { count: 0 } as Row;
    const verificationErrors: string[] = [];
    for (const id of keep) {
      const expected = database.prepare("SELECT page_count FROM generations WHERE id=?").get(id) as Row | undefined;
      const legacyCount = numberValue((database.prepare("SELECT COUNT(*) count FROM page_versions WHERE generation_id=?").get(id) as Row).count);
      const mappedCount = hasObjectHistory ? numberValue((database.prepare("SELECT COUNT(*) count FROM generation_page_map WHERE generation_id=?").get(id) as Row).count) : 0;
      if (expected && numberValue(expected.page_count) !== Math.max(legacyCount, mappedCount)) verificationErrors.push(`page-count-mismatch:${id}`);
    }
    if (current && !existsSync(join(config._brain_home, "generations", current))) verificationErrors.push(`missing-current-generation:${current}`);
    const pruned = published.map((row) => String(row.id)).filter((id) => !keep.includes(id));
    const healthKeep = recentHealthIds(database);
    const totalHealth = numberValue((database.prepare("SELECT COUNT(*) count FROM health_runs").get() as Row).count);
    const generationRoot = join(config._brain_home, "generations");
    const filesystemEntries = existsSync(generationRoot)
      ? readdirSync(generationRoot).filter((name) => !name.startsWith(".") && !keep.includes(name)).length
      : 0;
    return {
      preview_only: true,
      history_limit: historyLimit,
      history_max_bytes: historyMaximumBytes,
      current_generation: current,
      retained_generation_ids: keep,
      pruned_generation_ids: pruned,
      filesystem_entries_to_remove: filesystemEntries,
      page_versions_to_remove: numberValue(versionStats.count),
      page_version_payload_bytes: numberValue(versionStats.bytes),
      generation_map_rows_to_remove: numberValue(mapStats.count),
      health_runs_to_remove: Math.max(0, totalHealth - healthKeep.size),
      database_bytes_before: existsSync(store.path) ? statSync(store.path).size : 0,
      verification_errors: verificationErrors,
      safe_to_apply: verificationErrors.length === 0,
    };
  } finally {
    database.close();
  }
}

function compactDatabaseHistory(store: Store, plan: GenerationHistoryPlan): void {
  const database = store.connect();
  const retained = plan.retained_generation_ids;
  const keepPlaceholders = retained.map(() => "?").join(",");
  const notRetained = retained.length > 0 ? `generation_id NOT IN (${keepPlaceholders})` : "1=1";
  try {
    database.exec("BEGIN IMMEDIATE");
    if (retained.length > 0) {
      const insertObject = database.prepare("INSERT OR IGNORE INTO page_objects(slug,content_hash,page_json,created_at) VALUES(?,?,?,?)");
      const insertMap = database.prepare("INSERT OR IGNORE INTO generation_page_map(generation_id,slug,content_hash) VALUES(?,?,?)");
      let cursor = 0;
      for (;;) {
        const legacyRows = database
          .prepare(
            `SELECT id,slug,generation_id,content_hash,page_json,created_at
             FROM page_versions WHERE id>? AND generation_id IN (${keepPlaceholders}) ORDER BY id LIMIT 1000`,
          )
          .all(cursor, ...retained) as Row[];
        if (legacyRows.length === 0) break;
        for (const row of legacyRows) {
          insertObject.run(String(row.slug), String(row.content_hash), String(row.page_json), String(row.created_at));
          insertMap.run(String(row.generation_id), String(row.slug), String(row.content_hash));
        }
        cursor = numberValue(legacyRows.at(-1)?.id);
      }
      for (const generationId of retained) {
        const expected = database.prepare("SELECT page_count FROM generations WHERE id=?").get(generationId) as Row | undefined;
        const actual = database.prepare("SELECT COUNT(*) count FROM generation_page_map WHERE generation_id=?").get(generationId) as Row;
        if (expected && numberValue(expected.page_count) !== numberValue(actual.count)) {
          throw new Error(`generation page map verification failed: ${generationId}`);
        }
      }
    }
    const rows = database
      .prepare(`SELECT id,health_json,created_at FROM generations WHERE status='published' AND id NOT IN (${keepPlaceholders || "''"})`)
      .all(...retained) as Row[];
    const update = database.prepare("UPDATE generations SET status='metadata-only',health_json=? WHERE id=?");
    let latestPrunedAt = "";
    try {
      const previous = database.prepare("SELECT value FROM state WHERE key='storage.history.last-run'").get() as Row | undefined;
      latestPrunedAt = String((JSON.parse(String(previous?.value ?? "{}")) as Record<string, unknown>).latest_pruned_at ?? "");
    } catch {
      latestPrunedAt = "";
    }
    for (const row of rows) {
      update.run(compactHealth(row.health_json), String(row.id));
      if (String(row.created_at) > latestPrunedAt) latestPrunedAt = String(row.created_at);
    }
    database.prepare("DELETE FROM page_versions").run();
    database.prepare(`DELETE FROM generation_page_map WHERE ${notRetained}`).run(...retained);
    database.prepare("DELETE FROM page_objects WHERE NOT EXISTS (SELECT 1 FROM generation_page_map mapping WHERE mapping.slug=page_objects.slug AND mapping.content_hash=page_objects.content_hash)").run();

    const healthKeep = recentHealthIds(database);
    if (healthKeep.size > 0) {
      const placeholders = [...healthKeep].map(() => "?").join(",");
      database.prepare(`DELETE FROM health_runs WHERE id NOT IN (${placeholders})`).run(...healthKeep);
    }
    database.prepare("DELETE FROM query_plans WHERE id IN (SELECT id FROM query_plans ORDER BY created_at DESC,id DESC LIMIT -1 OFFSET 5000)").run();
    database
      .prepare(
        `INSERT INTO state(key,value,updated_at) VALUES('storage.history.last-run',?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
      )
      .run(stableJson({ retained: retained.length, pruned: plan.pruned_generation_ids.length, latest_pruned_at: latestPrunedAt, page_versions_removed: plan.page_versions_to_remove }), utcNow());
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
}

function compactGenerationDirectories(config: BusinessWikiConfig, plan: GenerationHistoryPlan): { removed_root: string | null } {
  const generationRoot = join(config._brain_home, "generations");
  if (!existsSync(generationRoot) || plan.filesystem_entries_to_remove === 0) return { removed_root: null };
  if (plan.filesystem_entries_to_remove <= 128) {
    for (const name of readdirSync(generationRoot)) {
      if (name.startsWith(".") || plan.retained_generation_ids.includes(name)) continue;
      rmSync(join(generationRoot, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
    return { removed_root: null };
  }
  const nonce = randomUUID().replaceAll("-", "");
  const retainedRoot = join(config._brain_home, `.generations-retained-${nonce}`);
  const retiredRoot = join(config._brain_home, `.generations-retired-${nonce}`);
  mkdirSync(retainedRoot, { recursive: true, mode: 0o700 });
  try {
    for (const id of plan.retained_generation_ids) {
      const source = join(generationRoot, id);
      if (!existsSync(source)) {
        if (id === plan.current_generation) throw new Error(`current Generation directory is missing: ${id}`);
        continue;
      }
      const metadata = lstatSync(source);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`unsafe Generation directory: ${id}`);
      cpSync(source, join(retainedRoot, id), { recursive: true, errorOnExist: true, preserveTimestamps: true });
    }
    renameSync(generationRoot, retiredRoot);
    try {
      renameSync(retainedRoot, generationRoot);
    } catch (error) {
      renameSync(retiredRoot, generationRoot);
      throw error;
    }
  } catch (error) {
    if (existsSync(retainedRoot)) rmSync(retainedRoot, { recursive: true, force: true });
    throw error;
  }
  rmSync(retiredRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  return { removed_root: retiredRoot };
}

export function applyGenerationHistoryPlan(
  config: BusinessWikiConfig,
  store: Store,
  plan: GenerationHistoryPlan,
  options: { vacuum?: boolean } = {},
): Record<string, unknown> {
  if (store.readOnly) throw new Error("generation history compaction requires a writable Store");
  if (!plan.safe_to_apply) throw new Error("generation history plan is not safe to apply");
  compactDatabaseHistory(store, plan);
  const filesystem = compactGenerationDirectories(config, plan);
  let vacuumed = false;
  const vacuumProbe = store.connect();
  let freePages = 0;
  try {
    freePages = numberValue((vacuumProbe.prepare("PRAGMA freelist_count").get() as Row).freelist_count);
  } finally {
    vacuumProbe.close();
  }
  if (options.vacuum !== false && (plan.page_versions_to_remove > 0 || freePages > 16_384)) {
    const database = store.connect();
    try {
      database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      database.exec("PRAGMA auto_vacuum=INCREMENTAL");
      database.exec("VACUUM");
      database.exec("PRAGMA optimize");
      vacuumed = true;
    } finally {
      database.close();
    }
  }
  const databaseBytesAfter = existsSync(store.path) ? statSync(store.path).size : 0;
  return {
    applied: true,
    retained_generations: plan.retained_generation_ids.length,
    metadata_only_generations: plan.pruned_generation_ids.length,
    page_versions_removed: plan.page_versions_to_remove,
    generation_map_rows_removed: plan.generation_map_rows_to_remove,
    health_runs_removed: plan.health_runs_to_remove,
    database_bytes_before: plan.database_bytes_before,
    database_bytes_after: databaseBytesAfter,
    database_bytes_reclaimed: Math.max(0, plan.database_bytes_before - databaseBytesAfter),
    filesystem_entries_removed: plan.filesystem_entries_to_remove,
    vacuumed,
    filesystem,
  };
}

export function incrementalHistoryVacuum(store: Store, pages = 4096): Record<string, unknown> {
  if (store.readOnly) throw new Error("incremental vacuum requires a writable Store");
  const database = store.connect();
  try {
    const before = database.prepare("PRAGMA freelist_count").get() as Row;
    database.exec(`PRAGMA incremental_vacuum(${Math.max(1, Math.min(Math.trunc(pages) || 4096, 65_536))})`);
    const after = database.prepare("PRAGMA freelist_count").get() as Row;
    return { before_pages: numberValue(before.freelist_count), after_pages: numberValue(after.freelist_count) };
  } finally {
    database.close();
  }
}

export function maintainGenerationHistory(
  config: BusinessWikiConfig,
  store: Store,
  options: { incrementalVacuum?: boolean } = {},
): Record<string, unknown> {
  const storage = config.storage && typeof config.storage === "object" && !Array.isArray(config.storage)
    ? config.storage as Record<string, unknown>
    : {};
  if (storage.auto_history_compaction === false) return { applied: false, reason: "history compaction disabled" };
  const plan = generationHistoryPlan(
    config,
    store,
    Number(storage.generation_history_limit ?? 50),
    Number(storage.generation_history_max_bytes ?? 2 * 1024 * 1024 * 1024),
  );
  const historyRows = Math.max(plan.page_versions_to_remove, plan.generation_map_rows_to_remove);
  const automaticMaximum = Number(storage.auto_history_compaction_max_rows ?? 1_000_000);
  if (historyRows > automaticMaximum) {
    return { applied: false, reason: "manual-compaction-required", history_rows_to_remove: historyRows, retained_generations: plan.retained_generation_ids.length };
  }
  const result = plan.page_versions_to_remove > 0 || plan.generation_map_rows_to_remove > 0 || plan.filesystem_entries_to_remove > 0
    ? applyGenerationHistoryPlan(config, store, plan, { vacuum: false })
    : { applied: false, reason: "within history limit", retained_generations: plan.retained_generation_ids.length };
  return options.incrementalVacuum ? { ...result, incremental_vacuum: incrementalHistoryVacuum(store) } : result;
}
