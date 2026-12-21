import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import type { BusinessWikiConfig } from "./contracts.js";
import { Publisher, structuralReport } from "./publisher.js";
import type { Store } from "./store.js";
import { sha256, stableJson, utcNow, within } from "./util.js";

type JsonObject = Record<string, unknown>;
type Row = Record<string, SQLInputValue>;

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function issue(kind: string, severity: "info" | "warning" | "error", message: string, target = ""): JsonObject {
  return { kind, severity, message, target };
}

// SQLite 3.50 and 3.54 describe the same broken FTS segment differently.
// Rebuild only derived indexes owned by this library. A second, unrelated
// integrity failure must block the repair, even if row counts also drifted.
function ownedIndexFailure(message: string): boolean {
  return /^malformed inverted index for FTS5 table main\.(?:pages|sources)_fts$/.test(message) ||
    /^fts5: corruption found reading blob \d+ from table "(?:pages|sources)_fts"$/.test(message);
}

function inspectIndexes(store: Store) {
  const database = store.connect();
  const counts: Record<string, number> = {};
  try {
    const rows = database.prepare("PRAGMA integrity_check").all() as Row[];
    const messages = rows.map(row => String(Object.values(row)[0] ?? ""));
    const integrityErrors = messages.length === 1 && messages[0] === "ok" ? [] : messages;
    if (!messages.length) integrityErrors.push("No integrity check result");
    for (const table of ["pages", "pages_fts", "sources", "sources_fts", "page_embeddings", "physical_archives"]) {
      try {
        counts[table] = Number((database.prepare(`SELECT COUNT(*) count FROM ${table}`).get() as Row).count ?? 0);
      } catch {
        counts[table] = 0;
      }
    }
    const drift = counts.pages !== counts.pages_fts || counts.sources !== counts.sources_fts;
    return { integrityErrors, counts, drift };
  } finally {
    database.close();
  }
}

/** Deterministic verification used by upgrades and the regular Doctor.
 * The caller owns the instance Worker lease. No Agent is invoked here. */
export function structuralHealth(config: BusinessWikiConfig, store: Store, repair = false): Record<string, unknown> {
  const started = utcNow();
  const issues: JsonObject[] = [];
  const repairs: string[] = [];
  let { integrityErrors, counts, drift } = inspectIndexes(store);
  if (repair && (integrityErrors.length || drift) && integrityErrors.every(ownedIndexFailure)) {
    const corrupt = integrityErrors.length > 0;
    store.rebuildFts();
    ({ integrityErrors, counts, drift } = inspectIndexes(store));
    if (!integrityErrors.length && !drift) repairs.push(corrupt ? "rebuilt corrupt FTS indexes" : "rebuilt FTS indexes");
  }
  for (const message of integrityErrors) issues.push(issue("sqlite-integrity", "error", message));
  if (drift) issues.push(issue("fts-drift", "error", `counts=${stableJson(counts)}`));
  if (repair) {
    const stale = store.resetStaleProcessing(Number(object(config.health).stale_processing_minutes ?? 60));
    if (stale > 0) repairs.push(`requeued ${stale} stale processing items`);
  }
  const current = store.getState("current_generation");
  const pages = store.currentWikiPages();
  const pageReport = structuralReport(store, pages);
  for (const error of pageReport.errors) issues.push(issue(error.kind, "error", error.message, error.page));
  for (const warning of pageReport.warnings) issues.push(issue(warning.kind, "warning", warning.message, warning.page));
  for (const observation of pageReport.observations)
    issues.push(issue(observation.kind, "info", observation.message, observation.page));
  if (current) {
    const generation = join(config._brain_home, "generations", current);
    const manifestPath = join(generation, "manifest.json");
    if (!existsSync(generation) || !existsSync(manifestPath))
      issues.push(issue("missing-generation", "error", `generation artifacts are missing: ${current}`));
    else {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as JsonObject;
        if (manifest.generation_id !== current)
          issues.push(issue("generation-manifest", "error", "manifest generation_id differs from SQLite", manifestPath));
        const hashes = object(manifest.page_hashes);
        for (const page of pages.values())
          if (hashes[page.slug] !== page.content_hash)
            issues.push(issue("generation-database", "error", `page hash differs: ${page.slug}`, manifestPath));
      } catch (error) {
        issues.push(
          issue("generation-manifest", "error", error instanceof Error ? error.message : String(error), manifestPath),
        );
      }
    }
    const link = join(config._brain_home, "wiki");
    const desired = join("generations", current, "wiki");
    let pointerHealthy = false;
    try {
      pointerHealthy = lstatSync(link).isSymbolicLink() && readlinkSync(link) === desired;
    } catch {
      pointerHealthy = false;
    }
    if (!pointerHealthy) {
      issues.push(issue("generation-pointer", "error", "Wiki symlink does not match SQLite generation", link));
      if (repair && existsSync(generation)) {
        new Publisher(config, store).reconcileCurrentPointer();
        repairs.push("reconciled Wiki pointers to SQLite generation");
        const index = issues.findIndex((item) => item.kind === "generation-pointer");
        if (index >= 0) issues.splice(index, 1);
      }
    }
  }
  const sourceDatabase = store.connect();
  try {
    const sources = sourceDatabase.prepare("SELECT id,stored_path,content_hash FROM sources ORDER BY id").all() as Row[];
    const archived = new Set(
      (
        sourceDatabase
          .prepare("SELECT subject_id FROM physical_archives WHERE kind='source' AND state IN ('archived','rehydrated')")
          .all() as Row[]
      ).map((row) => String(row.subject_id)),
    );
    for (const source of sources) {
      const path = resolve(config._brain_home, String(source.stored_path));
      if (!within(path, config._brain_home)) {
        issues.push(issue("unsafe-source-path", "error", String(source.stored_path), String(source.id)));
        continue;
      }
      if (!existsSync(path)) {
        if (!archived.has(String(source.id)))
          issues.push(
            issue("missing-evidence", "error", "source bytes are neither materialized nor archived", String(source.id)),
          );
        continue;
      }
      if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile())
        issues.push(issue("unsafe-source-file", "error", "source is not a regular file", String(source.id)));
      else if (sha256(readFileSync(path)) !== source.content_hash)
        issues.push(issue("source-integrity", "error", "source bytes differ from content hash", String(source.id)));
    }
    const archives = sourceDatabase
      .prepare("SELECT subject_id,archive_path,archive_sha256,state FROM physical_archives WHERE state='archived'")
      .all() as Row[];
    for (const archive of archives) {
      const path = resolve(config._brain_home, String(archive.archive_path));
      if (
        !within(path, config._brain_home) ||
        !existsSync(path) ||
        sha256(readFileSync(path)) !== archive.archive_sha256
      ) {
        issues.push(
          issue("archive-integrity", "error", "physical archive is missing or corrupt", String(archive.subject_id)),
        );
      }
    }
  } finally {
    sourceDatabase.close();
  }
  const errors = issues.filter((item) => item.severity === "error");
  const report = {
    kind: "structural",
    status: errors.length === 0 ? "healthy" : "unhealthy",
    generation_id: current,
    issues,
    repairs,
    metrics: { ...pageReport.metrics, ...counts, queue: store.queueCounts() },
    runtime: "typescript",
  };
  store.recordHealth("structural", report.status, report, current, started);
  return report;
}
