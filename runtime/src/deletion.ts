import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SQLInputValue } from "node:sqlite";

import type { BusinessWikiConfig } from "./contracts.js";
import { Store } from "./store.js";
import { stableJson, utcNow, within } from "./util.js";

type Row = Record<string, SQLInputValue>;

function sourceId(value: string): string {
  const id = value.trim();
  if (!/^src-[0-9a-f]{24}$/.test(id)) throw new Error("source ID must match src- followed by 24 lowercase hex digits");
  return id;
}

function references(store: Store, id: string): Record<string, unknown> {
  const current = [...store.currentWikiPages().values()].filter((page) => stableJson(page).includes(id)).map((page) => page.slug).sort();
  const database = store.connect();
  const historical: Array<{ generation_id: string; page_slug: string }> = [];
  const malformed: Array<{ generation_id: string; page_slug: string }> = [];
  try {
    const rows = [
      ...database.prepare("SELECT generation_id,slug,page_json FROM page_versions WHERE instr(page_json,?)>0").all(id) as Row[],
      ...database
        .prepare(
          `SELECT mapping.generation_id,mapping.slug,objects.page_json
           FROM generation_page_map mapping
           JOIN page_objects objects ON objects.slug=mapping.slug AND objects.content_hash=mapping.content_hash
           WHERE instr(objects.page_json,?)>0`,
        )
        .all(id) as Row[],
    ].sort((left, right) => String(left.generation_id).localeCompare(String(right.generation_id)) || String(left.slug).localeCompare(String(right.slug)));
    const seen = new Set<string>();
    for (const row of rows) {
      const key = `${String(row.generation_id)}\u0000${String(row.slug)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        if (stableJson(JSON.parse(String(row.page_json))).includes(id)) historical.push({ generation_id: String(row.generation_id), page_slug: String(row.slug) });
      } catch {
        malformed.push({ generation_id: String(row.generation_id), page_slug: String(row.slug) });
      }
    }
  } finally {
    database.close();
  }
  const currentGeneration = store.getState("current_generation");
  return {
    current_page_count: current.length,
    current_pages: current.slice(0, 20),
    published_generation_count: new Set(historical.map((item) => item.generation_id)).size,
    published_page_version_count: historical.length,
    historical_reference_count: historical.filter((item) => item.generation_id !== currentGeneration).length,
    historical_references: historical.filter((item) => item.generation_id !== currentGeneration).slice(0, 20),
    malformed_reference_count: malformed.length,
    malformed_references: malformed.slice(0, 20),
  };
}

export function previewSourceDeletion(store: Store, value: string): Record<string, unknown> {
  const id = sourceId(value);
  const database = store.connect();
  let row: Row | undefined;
  let collectorCount = 0;
  let archive: Row | undefined;
  try {
    row = database.prepare("SELECT * FROM sources WHERE id=?").get(id) as Row | undefined;
    if (row) {
      collectorCount = Number((database.prepare("SELECT COUNT(*) count FROM collector_items WHERE source_id=?").get(id) as Row).count ?? 0);
      archive = database.prepare("SELECT * FROM physical_archives WHERE kind='source' AND subject_id=?").get(id) as Row | undefined;
    }
  } finally {
    database.close();
  }
  if (!row) return { operation: "delete-source", source_id: id, found: false, safe_to_apply: false, reason: "source-not-found" };
  const origins = store.sourceOrigins([id]).get(id) ?? [];
  const observations = store.sourceObservations([id]).get(id) ?? [];
  const published = references(store, id) as { current_page_count: number; published_page_version_count: number; malformed_reference_count: number };
  let compactedBefore = "";
  try {
    const history = JSON.parse(store.getState("storage.history.last-run") ?? "{}") as Record<string, unknown>;
    compactedBefore = String(history.latest_pruned_at ?? "");
  } catch {
    compactedBefore = "";
  }
  const compactedHistoryMayReference = Boolean(compactedBefore && String(row.created_at) <= compactedBefore);
  const blocked = Boolean(published.current_page_count || published.published_page_version_count || published.malformed_reference_count || compactedHistoryMayReference);
  const manuallyAdded = origins.length > 0 && origins.every((origin) => String(origin.original_uri ?? "").startsWith("memory://"));
  return {
    operation: "delete-source",
    source_id: id,
    found: true,
    safe_to_apply: !blocked,
    reason: compactedHistoryMayReference ? "compacted-history-may-reference-source" : blocked ? "published-reference" : "unreferenced-source",
    source: { title: String(row.title), kind: String(row.kind), status: String(row.status), created_at: String(row.created_at) },
    origin_count: origins.length,
    observation_count: observations.length,
    collector_item_count: collectorCount,
    raw_present: existsSync(join(store.config._brain_home, "raw", "sources", id)),
    archive_present: Boolean(archive),
    rediscovery: manuallyAdded ? "not-automatic-for-manual-source" : "possible-if-a-live-source-or-new-revision-is-discovered",
    published_references: published,
    compacted_history_boundary: compactedBefore || null,
  };
}

function validateTree(path: string, brainHome: string): void {
  if (!existsSync(path)) return;
  if (!within(path, brainHome)) throw new Error("source raw directory escapes Business Wiki home");
  const metadata = lstatSync(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("refusing unsafe raw source directory");
  if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) throw new Error("raw source directory belongs to another user");
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const child = join(directory, name);
      const details = lstatSync(child);
      if (details.isSymbolicLink()) throw new Error("refusing raw source tree containing a symlink");
      if (typeof process.getuid === "function" && details.uid !== process.getuid()) throw new Error("raw source tree contains another user's file");
      if (details.isDirectory()) walk(child);
    }
  };
  walk(path);
}

export function deleteSource(config: BusinessWikiConfig, store: Store, value: string): Record<string, unknown> {
  if (store.readOnly) throw new Error("source deletion requires a writable Store");
  const id = sourceId(value);
  const plan = previewSourceDeletion(store, id);
  if (!plan.found) return { ...plan, deleted: false };
  if (!plan.safe_to_apply) throw new Error("source is cited by a published Wiki generation; evidence retraction is required before deletion");
  const rawDirectory = resolve(config._brain_home, "raw", "sources", id);
  validateTree(rawDirectory, config._brain_home);
  const stagingRoot = join(config._brain_home, "staging", "source-deletions");
  mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
  const stagedRaw = join(stagingRoot, `${id}-${randomUUID().replaceAll("-", "")}`);
  let rawStaged = false;
  if (existsSync(rawDirectory)) {
    renameSync(rawDirectory, stagedRaw);
    rawStaged = true;
  }
  const database = store.connect();
  let archivePath = "";
  let stagedArchive = "";
  try {
    const archive = database.prepare("SELECT archive_path FROM physical_archives WHERE kind='source' AND subject_id=?").get(id) as Row | undefined;
    if (archive) {
      archivePath = resolve(config._brain_home, String(archive.archive_path));
      if (!within(archivePath, config._brain_home)) throw new Error("source archive path is unsafe");
      if (existsSync(archivePath)) {
        stagedArchive = join(stagingRoot, `${id}-archive-${randomUUID().replaceAll("-", "")}`);
        renameSync(archivePath, stagedArchive);
      }
    }
    database.exec("BEGIN IMMEDIATE");
    const collector = database.prepare("UPDATE collector_items SET status='skipped',source_id=NULL,error='source explicitly deleted by user',processed_at=?,processing_started_at=NULL WHERE source_id=?").run(utcNow(), id).changes;
    const observations = database.prepare("DELETE FROM source_observations WHERE source_id=?").run(id).changes;
    const origins = database.prepare("DELETE FROM source_origins WHERE source_id=?").run(id).changes;
    database.prepare("DELETE FROM sources_fts WHERE source_id=?").run(id);
    database.prepare("DELETE FROM physical_archives WHERE kind='source' AND subject_id=?").run(id);
    const deleted = database.prepare("DELETE FROM sources WHERE id=?").run(id).changes;
    if (Number(deleted) !== 1) throw new Error("source disappeared during deletion");
    database.exec("COMMIT");
    rmSync(stagedRaw, { recursive: true, force: true });
    if (stagedArchive) rmSync(stagedArchive, { force: true });
    return {
      operation: "delete-source",
      source_id: id,
      deleted: true,
      raw_deleted: rawStaged,
      archive_deleted: Boolean(archivePath),
      origins_deleted: Number(origins),
      observations_deleted: Number(observations),
      collector_items_tombstoned: Number(collector),
      published_pages_changed: 0,
    };
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original error.
    }
    if (rawStaged && existsSync(stagedRaw) && !existsSync(rawDirectory)) renameSync(stagedRaw, rawDirectory);
    if (stagedArchive && existsSync(stagedArchive) && !existsSync(archivePath)) renameSync(stagedArchive, archivePath);
    throw error;
  } finally {
    database.close();
  }
}
