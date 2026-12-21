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

/** Deterministic verification used by upgrades and the regular Doctor.
 * The caller owns the instance Worker lease. No Agent is invoked here. */
export function structuralHealth(config: BusinessWikiConfig, store: Store, repair = false): Record<string, unknown> {
  const started = utcNow();
  const issues: JsonObject[] = [];
  const repairs: string[] = [];
  const database = store.connect();
  let counts: Record<string, number> = {};
  let integrityResult = "ok";
  try {
    const integrity = database.prepare("PRAGMA integrity_check").get() as Row;
    integrityResult = String(Object.values(integrity)[0] ?? "");
    for (const table of ["pages", "pages_fts", "sources", "sources_fts", "page_embeddings", "physical_archives"]) {
      try {
        counts[table] = Number((database.prepare(`SELECT COUNT(*) count FROM ${table}`).get() as Row).count ?? 0);
      } catch {
        counts[table] = 0;
      }
    }
  } finally {
    database.close();
  }
  let ftsRebuilt = false;
  if (integrityResult !== "ok") {
    const repairable = /malformed inverted index for FTS5 table main\.(?:pages_fts|sources_fts)/.test(integrityResult);
    if (repair && repairable) {
      store.rebuildFts();
      ftsRebuilt = true;
      const verification = store.connect();
      try {
        const integrity = verification.prepare("PRAGMA integrity_check").get() as Row;
        integrityResult = String(Object.values(integrity)[0] ?? "");
      } finally {
        verification.close();
      }
      if (integrityResult === "ok") repairs.push("rebuilt corrupt FTS indexes");
    }
    if (integrityResult !== "ok") issues.push(issue("sqlite-integrity", "error", integrityResult));
  }
  if (counts.pages !== counts.pages_fts || counts.sources !== counts.sources_fts) {
    issues.push(issue("fts-drift", "error", `counts=${stableJson(counts)}`));
    if (repair) {
      if (!ftsRebuilt) {
        store.rebuildFts();
        repairs.push("rebuilt FTS indexes");
      }
      issues.splice(
        issues.findIndex((item) => item.kind === "fts-drift"),
        1,
      );
      counts = { ...counts, pages_fts: counts.pages ?? 0, sources_fts: counts.sources ?? 0 };
    }
  }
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
