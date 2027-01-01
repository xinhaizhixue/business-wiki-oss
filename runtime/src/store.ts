import { plaintextDeclaration } from "./storage-policy.js";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathContains } from "./config.js";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type {
  BusinessWikiConfig,
  KnowledgeApplicability,
  EvidenceRecord,
  PageRecord,
  QueueRow,
  SearchFilters,
  SearchMode,
  WikiPage,
} from "./contracts.js";
import { evidenceIndexReady, indexPublication, publicationChecks, rebuildEvidenceIndex, PAGE_FRESHNESS_SQL } from "./page-evidence.js";
import { buildDirectory, readDirectory, rebuildDirectory, type ContextDirectory } from "./context-directory.js";
import { aliases, contextIdentity, explicitChoices, workspaceSubject, type AliasIndex, type ContextIdentity } from "./context-identity.js";
import { pageFilterSql, type ProjectFilter } from "./retrieval-filter.js";
import { correctionNotices } from "./corrections.js";
import { SCHEMA } from "./schema.js";
import { ensurePageNames } from "./source-title.js";
import {
  automaticRecheckDelaySeconds,
  normalizedFailureSignature,
  outputRetry,
  providerFailureBreakdown, type ProviderFailureSummary,
  queueFailureCategory,
  queueSchedule,
  isolatedOutputPatterns,
  retryIndividually,
  scheduleHintLength,
  updateInterruption,
  recoverableAfterAgentSuccess,
} from "./retry-policy.js";
import { isoTimestamp, searchBlob, sha256, stableJson, utcNow, uuid5Url } from "./util.js";

type Row = Record<string, SQLInputValue>;
type ClaimOrder = {
  preferredIds?: string[];
  availableBy?: string | undefined;
  expedite?: boolean;
  rejoinBefore?: string | undefined;
  eventReserve?: { protocol: string | null };
};

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function applicabilityFields(value: unknown): Pick<PageRecord, "applicability"> {
  const parsed = parseJson<KnowledgeApplicability | null>(value, null);
  return parsed ? { applicability: parsed } : {};
}

// Hooks capture the physical cwd. Resolve each local query once, at the time it
// is recorded. Re-resolving a historical alias at replay could redirect feedback.
function queryDirectory(value: string | undefined, workspace: string): string {
  if (!value || !isAbsolute(value)) return value ?? "";
  try {
    const physical = realpathSync(value);
    return pathContains(workspace, physical) ? physical : value;
  } catch {
    // A query may describe a directory no longer present on this host.
    return value;
  }
}

function text(value: unknown): string {
  return value == null ? "" : String(value);
}

function numberValue(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

// Queue deadlines use either whole seconds (+00:00) or milliseconds (.sssZ).
// Use the latter as the indexed upper bound so a retry due this second is
// eligible at its exact deadline, including on the last wake before a pause.
export function queueCutoff(at = Date.now()): string {
  return new Date(at).toISOString();
}

export class Store {
  readonly config: BusinessWikiConfig;
  readonly path: string;
  readonly readOnly: boolean;

  constructor(config: BusinessWikiConfig, options: { readOnly?: boolean } = {}) {
    this.config = config;
    this.path = join(config._brain_home, "state", "wiki.db");
    this.readOnly = options.readOnly ?? true;
  }

  private borrowed?: DatabaseSync;
  private readTime?: number;
  private snapshotProject?: { cwd: string; filter: ProjectFilter };
  private snapshotIdentity?: { cwd: string; value: ContextIdentity | null };

  get asOf(): number { return this.readTime ?? Date.now(); }

  /** Synchronous readers share one SQLite snapshot. They must release only
   * connections they own. A writer never inherits the borrowed transaction. */
  readSnapshot<T>(read: (view: Store) => T): T {
    if (this.borrowed) return read(this);
    const view = new Store(this.config);
    const db = view.connect();
    try {
      db.exec("BEGIN");
      view.borrowed = db;
      view.readTime = Date.now();
      const result = read(view);
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  }

  release(db: DatabaseSync): void {
    if (db !== this.borrowed) db.close();
  }

  connect(): DatabaseSync {
    if (this.borrowed) return this.borrowed;
    const database = new DatabaseSync(this.path, {
      readOnly: this.readOnly,
      timeout: 5000,
    });
    database.exec("PRAGMA busy_timeout=5000");
    // SQLite length(TEXT) counts code points; source windows use JS UTF-16 offsets.
    database.function("business_wiki_utf16_length", { deterministic: true }, value => text(value).length);
    database.function("business_wiki_sha256", { deterministic: true }, value => sha256(text(value)));
    if (this.readOnly) database.exec("PRAGMA query_only=ON");
    else database.exec("PRAGMA foreign_keys=ON");
    return database;
  }

  initialize(): void {
    if (this.readOnly) throw new Error("cannot initialize through a read-only Store");
    const database = this.connect();
    try {
      database.exec(SCHEMA);
      for (const table of ["event_triage_runs", "event_triage_decisions"]) {
        if (!this.columns(database, table).has("protocol_sha256")) database.exec(`ALTER TABLE ${table} ADD COLUMN protocol_sha256 TEXT NOT NULL DEFAULT ''`);
      }
      for (const table of ["sources", "events"]) {
        const existing = this.columns(database, table);
        if (!existing.has("processing_started_at")) {
          database.exec(`ALTER TABLE ${table} ADD COLUMN processing_started_at TEXT`);
        }
        if (table === "sources" && !existing.has("requeue_after_processing")) {
          database.exec("ALTER TABLE sources ADD COLUMN requeue_after_processing INTEGER NOT NULL DEFAULT 0");
        }
      }
      const origins = this.columns(database, "source_origins");
      if (!origins.has("source_version")) database.exec("ALTER TABLE source_origins ADD COLUMN source_version TEXT");
      if (!origins.has("metadata_json")) {
        database.exec("ALTER TABLE source_origins ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'");
      }
      const pages = this.columns(database, "pages");
      for (const [name, declaration] of [
        ["page_type", "TEXT NOT NULL DEFAULT 'business-concept'"],
        ["aliases_json", "TEXT NOT NULL DEFAULT '[]'"],
        ["memory_scope", "TEXT NOT NULL DEFAULT 'workspace'"],
        ["retention", "TEXT NOT NULL DEFAULT 'durable'"],
        ["retention_until", "TEXT NOT NULL DEFAULT ''"],
        ["validity_scope", "TEXT NOT NULL DEFAULT 'unspecified'"],
        ["applicability_json", "TEXT"],
        ["created_at", "TEXT NOT NULL DEFAULT ''"],
      ] as const) {
        if (!pages.has(name)) database.exec(`ALTER TABLE pages ADD COLUMN ${name} ${declaration}`);
      }
      ensurePageNames(database);
      const claims = this.columns(database, "claims");
      if (!claims.has("evidence_json")) {
        database.exec("ALTER TABLE claims ADD COLUMN evidence_json TEXT NOT NULL DEFAULT '[]'");
      }
      const checkpoints = this.columns(database, "collector_checkpoints");
      if (!checkpoints.has("consecutive_failures")) {
        database.exec("ALTER TABLE collector_checkpoints ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0");
      }
      if (!checkpoints.has("last_success_at")) {
        database.exec("ALTER TABLE collector_checkpoints ADD COLUMN last_success_at TEXT");
      }
      const current = this.getStateFrom(database, "current_generation");
      if (current && (!evidenceIndexReady(database, current) ||
          this.getStateFrom(database, "context_directory.roots") !== current)) {
        database.exec("BEGIN IMMEDIATE");
        const generation = this.getStateFrom(database, "current_generation");
        if (generation) {
          const rebuildEvidence = !evidenceIndexReady(database, generation);
          rebuildDirectory(database, generation);
          if (rebuildEvidence) rebuildEvidenceIndex(database, generation);
        }
        database.exec("COMMIT");
      }
      const queries = this.columns(database, "query_log");
      for (const [name, declaration] of [
        ["source_ids_json", "TEXT NOT NULL DEFAULT '[]'"],
        ["mode", "TEXT NOT NULL DEFAULT 'search'"],
        ["filters_json", "TEXT NOT NULL DEFAULT '{}'"],
        ["cwd", "TEXT NOT NULL DEFAULT ''"],
        ["frontend", "TEXT NOT NULL DEFAULT ''"],
        ["generation_id", "TEXT NOT NULL DEFAULT ''"],
        ["result_count", "INTEGER NOT NULL DEFAULT 0"],
        ["context_chars", "INTEGER NOT NULL DEFAULT 0"],
        ["context_json", "TEXT NOT NULL DEFAULT '{}'"],
        ["session_id", "TEXT NOT NULL DEFAULT ''"],
        ["agent", "TEXT NOT NULL DEFAULT ''"],
        ["no_result", "INTEGER NOT NULL DEFAULT 0"],
      ] as const) {
        if (!queries.has(name)) database.exec(`ALTER TABLE query_log ADD COLUMN ${name} ${declaration}`);
      }
    } finally {
      this.release(database);
    }
  }

  private columns(database: DatabaseSync, table: string): Set<string> {
    const rows = database.prepare(`PRAGMA table_info(${table})`).all() as Row[];
    return new Set(rows.map((row) => text(row.name)));
  }

  getState(key: string): string | null {
    const database = this.connect();
    try {
      const row = database.prepare("SELECT value FROM state WHERE key=?").get(key) as Row | undefined;
      return row ? text(row.value) : null;
    } finally {
      this.release(database);
    }
  }

  setState(key: string, value: string): void {
    if (this.readOnly) throw new Error("cannot set state through a read-only Store");
    const database = this.connect();
    try {
      database
        .prepare(
          `INSERT INTO state(key, value, updated_at) VALUES(?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        )
        .run(key, value, new Date().toISOString());
    } finally {
      this.release(database);
    }
  }

  stats(): Record<string, unknown> {
    const database = this.connect();
    try {
      const result: Record<string, unknown> = {};
      for (const table of [
        "sources",
        "events",
        "generations",
        "pages",
        "claims",
        "health_runs",
        "query_log",
        "query_feedback",
        "runbook_runs",
      ]) {
        try {
          const row = database.prepare(`SELECT COUNT(*) count FROM ${table}`).get() as Row;
          result[table] = numberValue(row.count);
        } catch {
          result[table] = 0;
        }
      }
      const queue: Record<string, number> = {};
      for (const table of ["sources", "events"] as const) {
        const rows = database
          .prepare(`SELECT status, COUNT(*) count FROM ${table} GROUP BY status`)
          .all() as Row[];
        for (const row of rows) queue[`${table}.${text(row.status)}`] = numberValue(row.count);
      }
      result.current_generation = this.getStateFrom(database, "current_generation");
      result.queue = queue;
      const waiting = database.prepare(`SELECT MIN(created_at) oldest FROM (
        SELECT MIN(created_at) created_at FROM sources WHERE status IN ('queued','processing','quarantined')
        UNION ALL SELECT MIN(created_at) FROM events WHERE status IN ('queued','processing','quarantined')
      )`).get();
      result.oldest_pending_at = waiting?.oldest ?? null;
      return result;
    } finally {
      this.release(database);
    }
  }

  private getStateFrom(database: DatabaseSync, key: string): string | null {
    const row = database.prepare("SELECT value FROM state WHERE key=?").get(key) as Row | undefined;
    return row ? text(row.value) : null;
  }

  currentPages(): Map<string, PageRecord> {
    const database = this.connect();
    try {
      const rows = database
        .prepare(
          `SELECT p.*,
             COALESCE(pt.tier, 'hot') storage_tier,
             ${PAGE_FRESHNESS_SQL} freshness
           FROM pages p LEFT JOIN page_tiers pt ON pt.page_slug=p.slug
           ORDER BY p.slug`,
        )
        .all() as Row[];
      return new Map(rows.map((row) => [text(row.slug), this.pageFromRow(row, 0, {})]));
    } finally {
      this.release(database);
    }
  }

  /** Share one lookup across context selection, project filtering and presentation.
   * Each new snapshot, including pagination and publication retries, resolves again. */
  directoryIdentity(cwd: string): ContextIdentity | null {
    if (this.borrowed && this.snapshotIdentity?.cwd === cwd) return this.snapshotIdentity.value;
    const value = contextIdentity(this.config, cwd);
    if (this.borrowed) this.snapshotIdentity = { cwd, value };
    return value;
  }

  /** Resolve once in this read transaction. Never reuse another workspace's
   * identity or keep the selection across a publication or a retry. */
  projectFilter(name?: string, cwd = this.config._workspace_root, known?: AliasIndex): ProjectFilter | null {
    if (!name) return null;
    const prior = this.snapshotProject;
    if (this.borrowed && prior?.cwd === cwd && prior.filter.name === name) return prior.filter;
    if (!known) {
      const directory = this.contextDirectory() ?? buildDirectory(this.contextCatalog());
      const local = this.directoryIdentity(cwd);
      known = aliases([...directory.subjects, ...(local ? [local] : []), workspaceSubject(this.config)]);
    }
    const filter = { name, choices: explicitChoices(name, known, "subject") };
    if (this.borrowed) this.snapshotProject = { cwd, filter };
    return filter;
  }

  matchingPageSlugs(filters: SearchFilters, includeEphemeral = false, cwd?: string): Set<string> {
    if (!this.borrowed) return this.readSnapshot(view => view.matchingPageSlugs(filters, includeEphemeral, cwd));
    const database = this.connect();
    try {
      const predicate = pageFilterSql(database, this.config, filters, this.projectFilter(filters.project, cwd), includeEphemeral, this.asOf);
      const rows = database.prepare(`SELECT p.slug FROM pages p WHERE ${predicate.sql}`).all(...predicate.values);
      return new Set(rows.map(row => String(row.slug)));
    } finally { this.release(database); }
  }

  /** Scan compact metadata, never page bodies, without a relevance/top-k cutoff. */
  contextCatalog(): PageRecord[] { return this.contextSnapshot().pages; }

  contextDirectory(): ContextDirectory | null {
    const db = this.connect();
    try { return this.columns(db, "pages").has("applicability_json") ? readDirectory(db, this.getStateFrom(db, "current_generation")) : null; }
    finally { this.release(db); }
  }

  private notices?: ReturnType<typeof correctionNotices>;

  applyCorrections(pages: Iterable<PageRecord>): void {
    if (!this.notices) {
      const db = this.connect();
      try { this.notices = correctionNotices(db, this.config); }
      finally { this.release(db); }
    }
    for (const page of pages) {
      const review = this.notices.get(page.slug);
      if (review) page.review = review;
    }
    if (!this.borrowed) delete this.notices;
  }

  contextSnapshot(slugs?: Set<string>): { generation: string | null; pages: PageRecord[] } {
    const database = this.connect();
    try {
      if (!this.borrowed) database.exec("BEGIN");
      const generation = this.getStateFrom(database, "current_generation");
      const hasApplicability = this.columns(database, "pages").has("applicability_json");
      const rows = database.prepare(`SELECT p.slug,p.page_type,p.title,p.aliases_json,p.summary,
        p.memory_scope,p.retention,p.retention_until,p.validity_scope,p.status,p.confidence,
        p.tags_json,p.sources_json,p.content_hash,p.generation_id,p.created_at,p.updated_at,
        ${hasApplicability ? "p.applicability_json" : "NULL AS applicability_json"},
        ${PAGE_FRESHNESS_SQL} freshness
        FROM pages p ${slugs ? "WHERE p.slug IN (SELECT value FROM json_each(?))" : ""} ORDER BY p.slug`).all(...(slugs ? [JSON.stringify([...slugs])] : [])) as Row[];
      const pages = rows.map(row => this.pageFromRow(row, 0, {}));
      this.applyCorrections(pages);
      if (!this.borrowed) database.exec("COMMIT");
      return { generation, pages };
    } finally { this.release(database); }
  }

  pageRecordsBySlugs(slugs: Iterable<string>): Map<string, PageRecord> {
    const unique = [...new Set(slugs)].filter(Boolean);
    if (unique.length === 0) return new Map();
    const database = this.connect();
    const pages = new Map<string, PageRecord>();
    try {
      for (let start = 0; start < unique.length; start += 400) {
        const batch = unique.slice(start, start + 400);
        const placeholders = batch.map(() => "?").join(",");
        const rows = database
          .prepare(
            `SELECT p.*,
               COALESCE(pt.tier, 'hot') storage_tier,
               ${PAGE_FRESHNESS_SQL} freshness
             FROM pages p LEFT JOIN page_tiers pt ON pt.page_slug=p.slug
             WHERE p.slug IN (${placeholders})`,
          )
          .all(...batch) as Row[];
        for (const row of rows) pages.set(text(row.slug), this.pageFromRow(row, 0, {}));
      }
      this.applyCorrections(pages.values());
      return pages;
    } finally {
      this.release(database);
    }
  }

  currentWikiPages(slugs?: ReadonlySet<string>): Map<string, WikiPage> {
    if (slugs?.size === 0) return new Map();
    const database = this.connect();
    try {
      const binding = slugs ? [JSON.stringify([...slugs])] : [];
      const subset = (field:string) => slugs ? field+" IN (SELECT value FROM json_each(?))" : "1";
      const pageRows = database.prepare("SELECT * FROM pages WHERE "+subset("slug")+" ORDER BY slug").all(...binding) as Row[];
      const claimRows = database.prepare("SELECT * FROM claims WHERE superseded_at IS NULL AND "+subset("page_slug")+" ORDER BY page_slug, rowid")
        .all(...binding) as Row[];
      const edgeRows = database.prepare("SELECT from_slug, to_slug FROM edges WHERE "+subset("from_slug")+" ORDER BY from_slug, rowid")
        .all(...binding) as Row[];
      const claims = new Map<string, WikiPage["claims"]>();
      for (const row of claimRows) {
        const values = claims.get(text(row.page_slug)) ?? [];
        values.push({
          text: text(row.text),
          status: text(row.status) as WikiPage["claims"][number]["status"],
          confidence: numberValue(row.confidence),
          evidence: parseJson(row.evidence_json, []),
        });
        claims.set(text(row.page_slug), values);
      }
      const links = new Map<string, string[]>();
      for (const row of edgeRows) {
        const values = links.get(text(row.from_slug)) ?? [];
        values.push(text(row.to_slug));
        links.set(text(row.from_slug), values);
      }
      return new Map(
        pageRows.map((row) => {
          const slug = text(row.slug);
          const page: WikiPage = {
            slug,
            page_type: text(row.page_type),
            title: text(row.title),
            aliases: parseJson(row.aliases_json, []),
            summary: text(row.summary),
            body: text(row.body),
            memory_scope: text(row.memory_scope || "workspace"),
            retention: text(row.retention || "durable"),
            retention_until: text(row.retention_until),
            validity_scope: text(row.validity_scope || "unspecified"),
            ...applicabilityFields(row.applicability_json),
            status: text(row.status) as WikiPage["status"],
            confidence: numberValue(row.confidence),
            tags: parseJson(row.tags_json, []),
            sources: parseJson(row.sources_json, []),
            links: links.get(slug) ?? [],
            claims: claims.get(slug) ?? [],
            content_hash: text(row.content_hash),
            created_at: text(row.created_at),
            updated_at: text(row.updated_at),
          };
          return [slug, page];
        }),
      );
    } finally {
      this.release(database);
    }
  }

  wikiPage(slug: string): WikiPage | null {
    const database = this.connect();
    try {
      const row = database.prepare("SELECT * FROM pages WHERE slug=?").get(slug) as Row | undefined;
      if (!row) return null;
      const claimRows = database
        .prepare("SELECT * FROM claims WHERE page_slug=? AND superseded_at IS NULL ORDER BY rowid")
        .all(slug) as Row[];
      const edgeRows = database
        .prepare("SELECT to_slug FROM edges WHERE from_slug=? ORDER BY rowid")
        .all(slug) as Row[];
      return {
        slug,
        page_type: text(row.page_type),
        title: text(row.title),
        aliases: parseJson(row.aliases_json, []),
        summary: text(row.summary),
        body: text(row.body),
        memory_scope: text(row.memory_scope || "workspace"),
        retention: text(row.retention || "durable"),
        retention_until: text(row.retention_until),
        validity_scope: text(row.validity_scope || "unspecified"),
        ...applicabilityFields(row.applicability_json),
        status: text(row.status) as WikiPage["status"],
        confidence: numberValue(row.confidence),
        tags: parseJson(row.tags_json, []),
        sources: parseJson(row.sources_json, []),
        links: edgeRows.map((edge) => text(edge.to_slug)),
        claims: claimRows.map((claim) => ({
          text: text(claim.text),
          status: text(claim.status) as WikiPage["claims"][number]["status"],
          confidence: numberValue(claim.confidence),
          evidence: parseJson(claim.evidence_json, []),
        })),
        content_hash: text(row.content_hash),
        created_at: text(row.created_at),
        updated_at: text(row.updated_at),
      };
    } finally {
      this.release(database);
    }
  }

  pageFromRow(
    row: Row,
    score: number,
    retrievalSignals: Record<string, string | number>,
  ): PageRecord {
    return {
      slug: text(row.slug),
      page_type: text(row.page_type),
      title: text(row.title),
      aliases: parseJson<string[]>(row.aliases_json, []),
      summary: text(row.summary),
      body: text(row.body),
      memory_scope: text(row.memory_scope || "workspace"),
      retention: text(row.retention || "durable"),
      retention_until: text(row.retention_until),
      validity_scope: text(row.validity_scope || "unspecified"),
      ...applicabilityFields(row.applicability_json),
      status: text(row.status),
      confidence: numberValue(row.confidence),
      tags: parseJson<string[]>(row.tags_json, []),
      sources: parseJson<Array<Record<string, unknown>>>(row.sources_json, []),
      generation_id: text(row.generation_id),
      created_at: text(row.created_at),
      updated_at: text(row.updated_at),
      content_hash: text(row.content_hash),
      ...(row.freshness === "review" ? { freshness_requires_review: true } : {}),
      freshness: ["fresh", "stale"].includes(text(row.freshness))
        ? (text(row.freshness) as "fresh" | "stale")
        : "unknown",
      storage_tier: ["warm", "cold"].includes(text(row.storage_tier))
        ? (text(row.storage_tier) as "warm" | "cold")
        : "hot",
      score,
      retrieval_signals: retrievalSignals,
    };
  }

  recordQuery(input: {
    query: string;
    resultSlugs: string[];
    contextSlugs?: string[];
    generation?: string | null;
    plan?: import("./contracts.js").QueryPlan;
    sourceIds: string[];
    durationMs: number;
    mode: SearchMode;
    filters: SearchFilters;
    cwd?: string;
    frontend?: string;
    contextChars?: number;
    taskContext?: Record<string, unknown>;
    sessionId?: string;
    agent?: string;
  }): string {
    if (this.readOnly) throw new Error("cannot record a query through a read-only Store");
    const id = `query-${randomUUID().replaceAll("-", "")}`;
    const database = this.connect();
    try {
      database.exec("BEGIN IMMEDIATE");
      database
        .prepare(
          `INSERT INTO query_log(
             id, query, result_slugs_json, source_ids_json, mode, filters_json,
             cwd, frontend, generation_id, result_count, context_chars,
             no_result, duration_ms, created_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.query,
          // Older readers use this as a log of *all* returned pages, including
          // delivered requirements. Direct counts and rankings stay separate.
          JSON.stringify([...new Set([...input.resultSlugs, ...input.contextSlugs ?? []])].slice(0, 100)),
          JSON.stringify([...new Set(input.sourceIds)].slice(0, 100)),
          input.mode,
          JSON.stringify(input.filters),
          queryDirectory(input.cwd, this.config._workspace_root),
          input.frontend ?? "ts-cli",
          (input.generation === undefined ? this.getStateFrom(database, "current_generation") : input.generation) ?? "",
          input.resultSlugs.length + input.sourceIds.length,
          Math.max(0, input.contextChars ?? 0),
          Number(input.resultSlugs.length + input.sourceIds.length === 0),
          input.durationMs,
          new Date().toISOString(),
        );
      if (input.taskContext && this.columns(database, "query_log").has("context_json")) {
        database.prepare("UPDATE query_log SET context_json=? WHERE id=?").run(stableJson(input.taskContext), id);
      }
      // Only a foreground CLI inherits the calling Codex session. A persistent
      // UI/MCP server must not attribute every caller to its launcher's session.
      const ambient = input.frontend === "ts-cli" && process.env.BUSINESS_WIKI_OSS_BRAIN_INTERNAL !== "1";
      const sessionId = input.sessionId ?? (ambient ? process.env.BUSINESS_WIKI_OSS_SESSION_ID ?? process.env.CODEX_THREAD_ID ?? process.env.CODEX_SESSION_ID : "");
      const agent = input.agent ?? (ambient && (process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID) ? "codex" : "");
      if (sessionId && this.columns(database, "query_log").has("session_id")) {
        database.prepare("UPDATE query_log SET session_id=?,agent=? WHERE id=?").run(sessionId.slice(0, 200), agent.slice(0, 30), id);
      }
      const promote = database.prepare(
        `INSERT INTO page_tiers(page_slug, tier, access_count, last_accessed_at, updated_at)
         VALUES(?, 'hot', 1, ?, ?)
         ON CONFLICT(page_slug) DO UPDATE SET
           access_count=page_tiers.access_count + 1,
           last_accessed_at=excluded.last_accessed_at,
           updated_at=excluded.updated_at,
           tier=CASE WHEN page_tiers.tier='cold' THEN 'warm' ELSE page_tiers.tier END`,
      );
      const now = new Date().toISOString();
      if (input.generation === undefined || input.generation === this.getStateFrom(database, "current_generation")) {
        for (const slug of new Set(input.resultSlugs)) promote.run(slug, now, now);
      }
      if (input.plan && this.columns(database, "query_plans").has("id")) {
        database.prepare("INSERT INTO query_plans(id,query_hash,planner_version,plan_json,created_at) VALUES(?,?,?,?,?)")
          .run(`plan-${id.slice(6)}`, sha256(stableJson({query: input.query, mode: input.mode, filters: input.filters})), input.plan.version, stableJson(input.plan), now);
      }
      database.exec("COMMIT");
      return id;
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      this.release(database);
    }
  }

  recordFeedback(queryId: string, rating: string, note = "", source = "ts-cli"): Record<string, string> {
    if (this.readOnly) throw new Error("cannot record feedback through a read-only Store");
    const normalized = rating.trim().toLocaleLowerCase();
    if (!new Set(["useful", "partial", "unhelpful", "misled", "outdated", "incorrect", "unknown"]).has(normalized)) {
      throw new Error("unsupported query feedback rating");
    }
    const database = this.connect();
    try {
      return this.insertFeedback(database, queryId, normalized, note, source);
    } finally {
      this.release(database);
    }
  }

  private insertFeedback(
    database: DatabaseSync, queryId: string, normalized: string, note: string, source: string,
  ): Record<string, string> {
    const query = database.prepare("SELECT id, query FROM query_log WHERE id=?").get(queryId) as Row | undefined;
    if (!query) throw new Error("unknown Business Wiki query trace");
    const feedbackId = `feedback-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    database
      .prepare("INSERT INTO query_feedback(id, query_id, rating, note, source, created_at) VALUES(?, ?, ?, ?, ?, ?)")
      .run(feedbackId, queryId, normalized, note.slice(0, 4000), source.slice(0, 80), new Date().toISOString());
    return { feedback_id: feedbackId, query_id: queryId, query: text(query.query), rating: normalized };
  }

  recordRunbookOutcome(
    pageSlug: string,
    outcome: string,
    environment = "",
    note = "",
  ): Record<string, string> {
    if (this.readOnly) throw new Error("cannot record a Runbook outcome through a read-only Store");
    const normalized = outcome.trim().toLocaleLowerCase();
    if (!new Set(["success", "failure", "partial", "cancelled"]).has(normalized)) {
      throw new Error("unsupported runbook outcome");
    }
    const database = this.connect();
    try {
      const page = database.prepare("SELECT slug, title FROM pages WHERE slug=?").get(pageSlug) as Row | undefined;
      if (!page) throw new Error("unknown Business Wiki Runbook page");
      const runId = `run-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      database
        .prepare("INSERT INTO runbook_runs(id, page_slug, outcome, environment, note, created_at) VALUES(?, ?, ?, ?, ?, ?)")
        .run(runId, pageSlug, normalized, environment.slice(0, 300), note.slice(0, 4000), new Date().toISOString());
      return { run_id: runId, page_slug: pageSlug, title: text(page.title), outcome: normalized };
    } finally {
      this.release(database);
    }
  }

  queueCounts(): Record<string, number> {
    const database = this.connect();
    try {
      const rows = database
        .prepare(
          `SELECT 'sources' kind, status, COUNT(*) count FROM sources GROUP BY status
           UNION ALL
           SELECT 'events' kind, status, COUNT(*) count FROM events GROUP BY status`,
        )
        .all() as Row[];
      return Object.fromEntries(rows.map((row) => [`${text(row.kind)}.${text(row.status)}`, numberValue(row.count)]));
    } finally {
      this.release(database);
    }
  }

  readyWorkCount(): number {
    const database = this.connect();
    try {
      const now = queueCutoff();
      const row = database
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM sources WHERE status IN ('queued','processing') AND available_at <= ?) +
             (SELECT COUNT(*) FROM events WHERE status IN ('queued','processing') AND available_at <= ?) count`,
        )
        .get(now, now) as Row;
      return numberValue(row.count);
    } finally {
      this.release(database);
    }
  }

  claimSources(limit: number, order: ClaimOrder = {}): QueueRow[] {
    return this.claim("sources", limit, undefined, order);
  }

  claimSourceIds(ids: string[], limit = 1): QueueRow[] {
    if (!ids.length) return [];
    return this.claim("sources", limit, ids);
  }

  claimEvents(limit: number, rejoinBefore?: string): QueueRow[] {
    return this.claim("events", limit, undefined, { rejoinBefore });
  }

  claimOverdueEvent(rejoinBefore: string, protocol: string | null): QueueRow[] {
    return this.claim("events", 1, undefined, { rejoinBefore, eventReserve: { protocol } });
  }

  claimEventIds(ids: string[], limit = 4): QueueRow[] {
    if (!ids.length) return [];
    return this.claim("events", limit, ids);
  }

  private claim(table: "sources" | "events", limit: number, ids?: string[], order: ClaimOrder = {}): QueueRow[] {
    if (this.readOnly) throw new Error("queue claiming requires a writable Store");
    const { preferredIds = [], availableBy, expedite, rejoinBefore = "" } = order;
    const database = this.connect();
    try {
      database.exec("BEGIN IMMEDIATE");
      const priority = table === "sources" ? `${expedite ? "(kind='correction') DESC," : ""}${preferredIds.length ? "CASE WHEN id IN (SELECT value FROM json_each(?)) THEN 0 ELSE 1 END," : ""}` : "priority DESC,";
      // A single failure normally yields to work already waiting at its retry
      // deadline. An aged retry can regain only its original place in its priority.
      const now = queueCutoff();
      // An earlier cutoff can only narrow eligibility. Select and claim under
      // one lock so a fresh retry cannot inherit another source's wait time.
      const cutoff = availableBy && availableBy < now ? availableBy : now;
      const preferred = table === "sources" && preferredIds.length ? [JSON.stringify(preferredIds)] : [];
      const isolated = "(error GLOB ? OR error GLOB ?)";
      const candidates = database
        .prepare(
          `SELECT * FROM ${table}
           WHERE status='queued' AND available_at <= ? ${ids ? "AND id IN (SELECT value FROM json_each(?))" : ""}
           ORDER BY ${priority} CASE WHEN attempts>0 AND available_at>? AND ${isolated} THEN available_at ELSE created_at END,created_at,id LIMIT ?`,
        )
        .all(cutoff, ...(ids ? [JSON.stringify(ids)] : []), ...preferred,
          rejoinBefore, ...isolatedOutputPatterns, Math.max(1, limit)) as Row[];
      // Only an overdue retry that already won the first slot can yield it.
      // A fresh failure moves behind peers whose retry deadlines came first,
      // even if its original creation time is older than all of theirs.
      const first = candidates[0];
      if (!ids && rejoinBefore && first && text(first.available_at) <= rejoinBefore && retryIndividually(first.error)) {
        candidates[0] = database.prepare(
          `SELECT * FROM ${table} WHERE status='queued' AND available_at<=? AND (id=? OR ${isolated})
           ORDER BY ${priority} available_at,created_at,id LIMIT 1`,
        ).get(first.available_at!, first.id!, ...isolatedOutputPatterns, ...preferred) as Row;
      }
      // Check the ordinary winner under the same lock. Never filter the queue
      // to retries first, skip a ready source, or consume an untriaged event.
      if (order.eventReserve && candidates.length) {
        const event = candidates[0]!;
        const { protocol } = order.eventReserve;
        if (text(event.available_at) > rejoinBefore || !retryIndividually(event.error) ||
            database.prepare("SELECT 1 FROM sources WHERE status='queued' AND available_at<=? LIMIT 1").get(now) ||
            (protocol && !database.prepare(`SELECT 1 FROM event_triage_decisions WHERE event_id=? AND
              disposition='compile' AND payload_sha256=? AND protocol_sha256=?`)
              .get(event.id!, sha256(text(event.payload_json)), protocol))) candidates.length = 0;
      }
      const worker = this.config.worker as Record<string, unknown> | undefined;
      const requested = Number(worker?.max_compile_evidence_chars ?? 50_000);
      const budget = Number.isFinite(requested) ? Math.max(50_000, Math.min(200_000, requested)) : 50_000;
      const windowChars = table === "sources" ? 48_000 : Math.min(50_000, Math.max(2_000, Number(worker?.event_window_chars ?? 50_000) || 50_000));
      const rows: Row[] = []; let chars = 0;
      for (const row of candidates) {
        const cost = Math.min(windowChars, text(table === "sources" ? row.extracted_text : row.payload_json).length);
        const separate = retryIndividually(row.error);
        if (rows.length && (separate || chars + cost > budget)) break;
        rows.push(row); chars += cost;
        if (separate) break;
      }
      if (rows.length > 0) {
        const placeholders = rows.map(() => "?").join(",");
        database
          .prepare(
            `UPDATE ${table}
             SET status='processing', attempts=attempts+1, processing_started_at=?
             WHERE id IN (${placeholders})`,
          )
          .run(utcNow(), ...rows.map((row) => text(row.id)));
      }
      database.exec("COMMIT");
      return rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value])) as QueueRow);
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      this.release(database);
    }
  }

  finishItems(table: "sources" | "events", ids: string[]): void {
    if (this.readOnly) throw new Error("queue completion requires a writable Store");
    if (ids.length === 0) return;
    const database = this.connect();
    const placeholders = ids.map(() => "?").join(",");
    const now = utcNow();
    try {
      if (table === "sources") {
        database
          .prepare(
            `UPDATE sources
             SET status=CASE WHEN requeue_after_processing=1 THEN 'queued' ELSE 'done' END,
                 available_at=CASE WHEN requeue_after_processing=1 THEN ? ELSE available_at END,
                 processed_at=CASE WHEN requeue_after_processing=1 THEN NULL ELSE ? END,
                 attempts=CASE WHEN requeue_after_processing=1 THEN 0 ELSE attempts END,
                 processing_started_at=NULL, error=NULL, requeue_after_processing=0
             WHERE id IN (${placeholders})`,
          )
          .run(now, now, ...ids);
      } else {
        database
          .prepare(
            `UPDATE events SET status='done', processed_at=?, processing_started_at=NULL, error=NULL
             WHERE id IN (${placeholders})`,
          )
          .run(now, ...ids);
      }
    } finally {
      this.release(database);
    }
  }

  quarantineItems(table: "sources" | "events", ids: string[], reason: string, retryAfterSeconds = 6 * 3_600): void {
    if (this.readOnly) throw new Error("queue quarantine requires a writable Store");
    if (ids.length === 0) return;
    const available = isoTimestamp(Date.now() + Math.max(1, retryAfterSeconds) * 1_000);
    const placeholders = ids.map(() => "?").join(",");
    const database = this.connect();
    try {
      if (table === "sources") {
        const now = utcNow();
        database
          .prepare(
            `UPDATE sources
             SET status=CASE WHEN requeue_after_processing=1 THEN 'queued' ELSE 'quarantined' END,
                 available_at=CASE WHEN requeue_after_processing=1 THEN ? ELSE ? END,
                 attempts=CASE WHEN requeue_after_processing=1 THEN 0 ELSE attempts END,
                 processed_at=CASE WHEN requeue_after_processing=1 THEN NULL ELSE processed_at END,
                 processing_started_at=NULL,
                 error=CASE WHEN requeue_after_processing=1 THEN 'new provenance arrived during processing' ELSE ? END,
                 requeue_after_processing=0
             WHERE id IN (${placeholders})`,
          )
          .run(now, available, reason.slice(0, 4000), ...ids);
      } else {
        database
          .prepare(
            `UPDATE events SET status='quarantined', available_at=?, processing_started_at=NULL, error=?
             WHERE id IN (${placeholders})`,
          )
          .run(available, reason.slice(0, 4000), ...ids);
      }
    } finally {
      this.release(database);
    }
  }

  failItems(
    table: "sources" | "events",
    rows: QueueRow[],
    errorText: string,
    maxAttempts: number,
    baseDelaySeconds: number,
    quarantineDelaySeconds = 30 * 60,
    notBefore?: string,
  ): void {
    if (this.readOnly) throw new Error("queue failure requires a writable Store");
    const database = this.connect();
    try {
      database.exec("BEGIN IMMEDIATE");
      for (const row of rows) {
        const attempts = Number(row.attempts ?? 0) + 1;
        const quarantined = attempts >= maxAttempts;
        const retry = Date.now() +
          (quarantined ? Math.max(1, quarantineDelaySeconds) * 1_000 : baseDelaySeconds * 1000 * 2 ** Math.max(0, attempts - 1));
        const available = notBefore ? queueCutoff(Math.max(retry, Date.parse(notBefore))) : isoTimestamp(retry);
        if (table === "sources") {
          database
            .prepare(
              `UPDATE sources
               SET status=CASE WHEN requeue_after_processing=1 THEN 'queued' ELSE ? END,
                   available_at=CASE WHEN requeue_after_processing=1 THEN ? ELSE ? END,
                   attempts=CASE WHEN requeue_after_processing=1 THEN 0 ELSE attempts END,
                   processed_at=CASE WHEN requeue_after_processing=1 THEN NULL ELSE processed_at END,
                   processing_started_at=NULL,
                   error=CASE WHEN requeue_after_processing=1 THEN 'new provenance arrived during processing' ELSE ? END,
                   requeue_after_processing=0
               WHERE id=?`,
            )
            .run(quarantined ? "quarantined" : "queued", utcNow(), available, errorText.slice(0, 4000), row.id);
        } else {
          database
            .prepare("UPDATE events SET status=?, available_at=?, processing_started_at=NULL, error=? WHERE id=?")
            .run(quarantined ? "quarantined" : "queued", available, errorText.slice(0, 4000), row.id);
        }
      }
      database.exec("COMMIT");
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      this.release(database);
    }
  }

  recordQueueFailure(table: "sources" | "events", rows: QueueRow[], errorText: string, attempts?: ProviderFailureSummary[]): Record<string, unknown> {
    if (this.readOnly) throw new Error("queue failure audit requires a writable Store");
    if (rows.length === 0) return { recorded: false, reason: "empty batch" };
    const failedAt = utcNow();
    const category = queueFailureCategory(errorText).key;
    const providers = attempts ?? providerFailureBreakdown(errorText);
    const attempt = Math.max(...rows.map((row) => Number(row.attempts ?? 0) + 1));
    const id = `queue-failure-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const database = this.connect();
    try {
      database.exec("BEGIN IMMEDIATE");
      database
        .prepare(
          `INSERT INTO queue_failures(
             id,queue_table,item_count,attempt,category,provider_summary_json,error_signature,failed_at
           ) VALUES(?,?,?,?,?,?,?,?)`,
        )
        .run(id, table, rows.length, attempt, category, stableJson(providers), normalizedFailureSignature(errorText), failedAt);
      database
        .prepare(
          `DELETE FROM queue_failures WHERE id IN (
             SELECT id FROM queue_failures ORDER BY failed_at DESC,id DESC LIMIT -1 OFFSET 5000
           )`,
        )
        .run();
      database.exec("COMMIT");
      return { recorded: true, id, queue_table: table, item_count: rows.length, attempt, category, providers, failed_at: failedAt };
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      this.release(database);
    }
  }

  queueFailureSummary(days = 7): Record<string, unknown> {
    const database = this.connect();
    const cutoff = isoTimestamp(Date.now() - Math.max(1, days) * 86_400_000);
    try {
      let rows: Row[] = [];
      try {
        rows = database
          .prepare(
            `SELECT category,COUNT(*) batches,SUM(item_count) affected_records,MIN(failed_at) first_failed_at,MAX(failed_at) last_failed_at
             FROM queue_failures WHERE failed_at>=? GROUP BY category ORDER BY batches DESC,category`,
          )
          .all(cutoff) as Row[];
      } catch (error) {
        if (!String(error).includes("no such table")) throw error;
      }
      return {
        days: Math.max(1, days),
        actual_failed_batches: rows.reduce((total, row) => total + numberValue(row.batches), 0),
        affected_records: rows.reduce((total, row) => total + numberValue(row.affected_records), 0),
        categories: rows.map((row) => ({
          category: text(row.category),
          batches: numberValue(row.batches),
          affected_records: numberValue(row.affected_records),
          first_failed_at: text(row.first_failed_at),
          last_failed_at: text(row.last_failed_at),
        })),
      };
    } finally {
      this.release(database);
    }
  }

  requeueClaimedItems(table: "sources" | "events", ids: string[], reason: string, refundAttempt = true): number {
    if (this.readOnly) throw new Error("queue requeue requires a writable Store");
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => "?").join(",");
    const database = this.connect();
    try {
      const attempts = refundAttempt ? "attempts=CASE WHEN attempts>0 THEN attempts-1 ELSE 0 END," : "";
      const sourceAttempts = refundAttempt
        ? "attempts=CASE WHEN requeue_after_processing=1 THEN 0 WHEN attempts>0 THEN attempts-1 ELSE 0 END,"
        : "attempts=CASE WHEN requeue_after_processing=1 THEN 0 ELSE attempts END,";
      // Only an interrupted claim resumes the same input. New provenance
      // or a successful move to the next window clears the retry marker.
      const keep = reason === updateInterruption ? outputRetry + "*" : null;
      const statement =
        table === "sources"
          ? `UPDATE sources SET status='queued', available_at=?,
               ${sourceAttempts}
               processed_at=CASE WHEN requeue_after_processing=1 THEN NULL ELSE processed_at END,
               processing_started_at=NULL,
               error=CASE WHEN requeue_after_processing=1 THEN 'new provenance arrived during processing'
                          WHEN error GLOB ? THEN error ELSE ? END,
               requeue_after_processing=0
             WHERE status='processing' AND id IN (${placeholders})`
          : `UPDATE events SET status='queued', available_at=?, ${attempts} processing_started_at=NULL,
               error=CASE WHEN error GLOB ? THEN error ELSE ? END
             WHERE status='processing' AND id IN (${placeholders})`;
      return Number(database.prepare(statement).run(utcNow(), keep, reason.slice(0, 4000), ...ids).changes);
    } finally {
      this.release(database);
    }
  }

  deferClaimedItems(table: "sources" | "events", ids: string[], availableAt: string, reason: string): number {
    if (this.readOnly) throw new Error("queue deferral requires a writable Store");
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => "?").join(",");
    const database = this.connect();
    try {
      const sourceFields = table === "sources"
        ? "processed_at=CASE WHEN requeue_after_processing=1 THEN NULL ELSE processed_at END,requeue_after_processing=0,"
        : "";
      return Number(
        database
          .prepare(
            `UPDATE ${table} SET status='queued',available_at=?,attempts=CASE WHEN attempts>0 THEN attempts-1 ELSE 0 END,
               ${sourceFields}processing_started_at=NULL,error=?
             WHERE status='processing' AND id IN (${placeholders})`,
          )
          .run(availableAt, reason.slice(0, 4000), ...ids).changes,
      );
    } finally {
      this.release(database);
    }
  }

  recoverOrphanedProcessing(table?: "sources" | "events"): number {
    return this.recoverProcessing(table);
  }

  resetStaleProcessing(olderThanMinutes: number): number {
    const cutoff = isoTimestamp(Date.now() - Math.max(1, olderThanMinutes) * 60_000);
    return this.recoverProcessing(undefined, cutoff);
  }

  private recoverProcessing(table?: "sources" | "events", cutoff?: string): number {
    if (this.readOnly) throw new Error("queue recovery requires a writable Store");
    const database = this.connect();
    try {
      // An abandoned claim refunds its last attempt. An explicit stale
      // repair resets the count, but both resume the same evidence window.
      const attempts = cutoff ? "0" : "MAX(0, attempts-1)";
      const reason = cutoff ? "recovered stale processing item" : "recovered orphaned processing item";
      const where = "WHERE status='processing'" + (cutoff ? " AND COALESCE(processing_started_at,'')<?" : "");
      const args = [utcNow(), outputRetry + "*", reason, ...(cutoff ? [cutoff] : [])];
      const sources = table === "events" ? 0 : database
        .prepare(
          `UPDATE sources SET status='queued', available_at=?,
             attempts=CASE WHEN requeue_after_processing=1 THEN 0 ELSE ${attempts} END,
             processed_at=CASE WHEN requeue_after_processing=1 THEN NULL ELSE processed_at END,
             requeue_after_processing=0, processing_started_at=NULL,
             error=CASE WHEN requeue_after_processing=0 AND error GLOB ? THEN error ELSE ? END
           ${where}`,
        )
        .run(...args).changes;
      const events = table === "sources" ? 0 : database
        .prepare(
          `UPDATE events SET status='queued', available_at=?, attempts=${attempts}, processing_started_at=NULL,
             error=CASE WHEN error GLOB ? THEN error ELSE ? END
           ${where}`,
        )
        .run(...args).changes;
      return Number(sources) + Number(events);
    } finally {
      this.release(database);
    }
  }

  retryItems(options: {
    includeQuarantined?: boolean;
    includeProcessing?: boolean;
    table?: "sources" | "events";
    errorContains?: string;
    limit?: number;
  } = {}): number {
    if (this.readOnly) throw new Error("queue retry requires a writable Store");
    const tables = options.table ? [options.table] : (["sources", "events"] as const);
    const statuses = ["queued", ...(options.includeQuarantined ? ["quarantined"] : []), ...(options.includeProcessing ? ["processing"] : [])];
    const database = this.connect();
    let changed = 0;
    try {
      database.exec("BEGIN IMMEDIATE");
      for (const table of tables) {
        const clauses = [`status IN (${statuses.map(() => "?").join(",")})`];
        const values: SQLInputValue[] = [...statuses];
        if (options.errorContains) {
          clauses.push("COALESCE(error,'') LIKE ?");
          values.push(`%${options.errorContains}%`);
        }
        const limit = Math.max(1, options.limit ?? 1_000_000);
        const rows = database.prepare(`SELECT id FROM ${table} WHERE ${clauses.join(" AND ")} ORDER BY available_at,created_at LIMIT ?`).all(...values, limit) as Row[];
        if (rows.length === 0) continue;
        const placeholders = rows.map(() => "?").join(",");
        const provenance = table === "sources" ? ",requeue_after_processing=0" : "";
        changed += Number(
          database
            .prepare(`UPDATE ${table} SET status='queued',attempts=0,available_at=?,processing_started_at=NULL,error='manual retry'${provenance} WHERE id IN (${placeholders})`)
            .run(utcNow(), ...rows.map((row) => text(row.id))).changes,
        );
      }
      database.exec("COMMIT");
      return changed;
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve original error.
      }
      throw error;
    } finally {
      this.release(database);
    }
  }

  reprocessItems(table: "sources" | "events", ids: string[]): number {
    if (this.readOnly) throw new Error("evidence reprocessing requires a writable Store");
    if (ids.length === 0) return 0;
    const database = this.connect();
    try {
      const placeholders = ids.map(() => "?").join(",");
      if (table === "sources") database.prepare(`DELETE FROM source_compilation WHERE source_id IN (${placeholders})`).run(...ids);
      const provenance = table === "sources" ? ",requeue_after_processing=0" : "";
      return Number(
        database
          .prepare(
            `UPDATE ${table} SET status='queued',attempts=0,available_at=?,processing_started_at=NULL,processed_at=NULL,
               error='explicit evidence reprocessing'${provenance} WHERE id IN (${placeholders})`,
          )
          .run(utcNow(), ...ids).changes,
      );
    } finally {
      this.release(database);
    }
  }

  reconcileQuarantineSchedule(): { accelerated: number; next_recheck_at: string | null; policy_changed: boolean } {
    if (this.readOnly) throw new Error("queue recovery requires a writable Store");
    const transientSeconds = automaticRecheckDelaySeconds(this.config, "Agent timed out");
    const semanticSeconds = automaticRecheckDelaySeconds(this.config, "Agent quarantine: semantic deferral");
    const marker = `adaptive-recheck-v1:${transientSeconds}:${semanticSeconds}`;
    if (this.getState("queue.retry-policy") === marker) {
      return { accelerated: 0, next_recheck_at: this.retryScheduleSummary().next_retry_at, policy_changed: false };
    }
    const database = this.connect();
    const now = Date.now();
    let accelerated = 0;
    let nextRecheckAt: string | null = null;
    try {
      database.exec("BEGIN IMMEDIATE");
      for (const table of ["sources", "events"] as const) {
        const rows = database
          .prepare(`SELECT id,available_at,error FROM ${table} WHERE status='quarantined' ORDER BY available_at,id`)
          .all() as Row[];
        const update = database.prepare(`UPDATE ${table} SET available_at=? WHERE id=? AND status='quarantined'`);
        for (const row of rows) {
          const existing = Date.parse(text(row.available_at));
          const maximum = now + automaticRecheckDelaySeconds(this.config, row.error) * 1_000;
          const selected = Number.isFinite(existing) ? Math.min(existing, maximum) : maximum;
          const retryAt = isoTimestamp(selected);
          if (!Number.isFinite(existing) || existing > maximum) accelerated += Number(update.run(retryAt, text(row.id)).changes);
          if (!nextRecheckAt || retryAt < nextRecheckAt) nextRecheckAt = retryAt;
        }
      }
      database.exec("COMMIT");
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      this.release(database);
    }
    this.setState("queue.retry-policy", marker);
    return { accelerated, next_recheck_at: nextRecheckAt, policy_changed: true };
  }

  requeueDueQuarantined(limitPerTable = 4): number {
    if (this.readOnly) throw new Error("queue recovery requires a writable Store");
    const database = this.connect();
    try {
      let changed = 0;
      for (const table of ["sources", "events"] as const) {
        const due = database
          .prepare(`SELECT id FROM ${table} WHERE status='quarantined' AND available_at <= ? ORDER BY available_at,created_at LIMIT ?`)
          .all(queueCutoff(), Math.max(1, Math.floor(limitPerTable))) as Row[];
        if (due.length === 0) continue;
        const placeholders = due.map(() => "?").join(",");
        changed += Number(
          database
            .prepare(
              `UPDATE ${table} SET status='queued', attempts=0, processing_started_at=NULL,
                 error=CASE WHEN error GLOB ? OR error GLOB ? THEN error ELSE 'autonomous quarantine re-evaluation' END
               WHERE status='quarantined' AND id IN (${placeholders})`,
            )
            .run(...isolatedOutputPatterns, ...due.map((row) => text(row.id))).changes,
        );
      }
      return changed;
    } finally {
      this.release(database);
    }
  }

  requeueRecoverableQuarantined(table: "sources" | "events", limit = 4): number {
    if (this.readOnly) throw new Error("queue recovery requires a writable Store");
    const database = this.connect();
    try {
      const rows = database
        .prepare(`SELECT id,error FROM ${table} WHERE status='quarantined' AND COALESCE(error,'') NOT LIKE 'Agent quarantine:%' ORDER BY available_at,created_at LIMIT ?`)
        .all(Math.min(4_096, Math.max(256, Math.floor(limit) * 64))) as Row[];
      const selected = rows.filter((row) => recoverableAfterAgentSuccess(row.error)).slice(0, Math.max(1, Math.floor(limit)));
      if (selected.length === 0) return 0;
      const placeholders = selected.map(() => "?").join(",");
      const sourceFields = table === "sources" ? ",processed_at=NULL,requeue_after_processing=0" : "";
      return Number(
        database
          .prepare(
            `UPDATE ${table} SET status='queued',attempts=0,available_at=?,processing_started_at=NULL,
               error='Agent recovery detected; automatic retry'${sourceFields}
             WHERE status='quarantined' AND id IN (${placeholders})`,
          )
          .run(utcNow(), ...selected.map((row) => text(row.id))).changes,
      );
    } finally {
      this.release(database);
    }
  }

  retryScheduleSummary() {
    const database = this.connect();
    try {
      // Read both queues at one snapshot. Skip ordinary unattempted rows and
      // avoid fetching full diagnostics, source text or event payloads.
      const pending = (table: "sources" | "events") =>
        `SELECT status, attempts, available_at, substr(error, 1, ${scheduleHintLength}) hint FROM ${table}
          WHERE status='quarantined' OR (status='queued' AND (attempts>0 OR error IS NOT NULL))`;
      const rows = database.prepare(`${pending("sources")} UNION ALL ${pending("events")}`).iterate();
      let quarantined = 0, quick = 0, provider = 0, budget = 0;
      let next: string | null = null;
      let earliest = Infinity;
      for (const row of rows) {
        const schedule = queueSchedule(text(row.status), numberValue(row.attempts), row.hint);
        if (!schedule) continue;
        if (schedule === "budget") {
          budget++;
          continue;
        }
        if (schedule === "review") quarantined++;
        else {
          quick++;
          if (schedule === "provider" || schedule === "cooldown") provider++;
        }
        const at = text(row.available_at);
        const time = Date.parse(at);
        if (time < earliest) {
          earliest = time;
          next = at;
        }
      }
      return { quarantined, quick_retry: quick, provider_wait: provider, budget_wait: budget, next_retry_at: next };
    } finally {
      this.release(database);
    }
  }

  rebuildFts(): void {
    if (this.readOnly) throw new Error("FTS rebuild requires a writable Store");
    const pages = this.currentWikiPages();
    const database = this.connect();
    try {
      database.exec("BEGIN IMMEDIATE");
      database.exec(`
        DROP TABLE IF EXISTS pages_fts;
        DROP TABLE IF EXISTS sources_fts;
        CREATE VIRTUAL TABLE pages_fts USING fts5(
          slug UNINDEXED, title, summary, body, tags, search_blob
        );
        CREATE VIRTUAL TABLE sources_fts USING fts5(
          source_id UNINDEXED, title, text, search_blob
        );
      `);
      const insertPage = database.prepare("INSERT INTO pages_fts(slug,title,summary,body,tags,search_blob) VALUES(?,?,?,?,?,?)");
      for (const page of pages.values()) {
        insertPage.run(
          page.slug,
          page.title,
          page.summary,
          page.body,
          page.tags.join(" "),
          searchBlob(page.page_type, page.title, page.aliases.join(" "), page.summary, page.body, page.claims.map((claim) => claim.text).join(" "), page.tags.join(" "), page.memory_scope, page.retention),
        );
      }
      const insertSource = database.prepare("INSERT INTO sources_fts(source_id,title,text,search_blob) VALUES(?,?,?,?)");
      const sources = database.prepare("SELECT id,title,extracted_text FROM sources ORDER BY id").all() as Row[];
      for (const source of sources) insertSource.run(text(source.id), text(source.title), text(source.extracted_text), searchBlob(text(source.title), text(source.extracted_text)));
      database.exec("COMMIT");
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      this.release(database);
    }
  }

  eventBatchStats(): { count: number; bytes: number; oldest: string; newest: string; priority: number } {
    const database = this.connect();
    try {
      const row = database
        .prepare(
          `SELECT COUNT(*) count, COALESCE(SUM(OCTET_LENGTH(payload_json)),0) bytes,
             COALESCE(MIN(created_at),'') oldest, COALESCE(MAX(created_at),'') newest,
             COALESCE(MAX(priority),0) priority
           FROM events WHERE status='queued' AND available_at <= ?`,
        )
        .get(queueCutoff()) as Row;
      return {
        count: numberValue(row.count),
        bytes: numberValue(row.bytes),
        oldest: text(row.oldest),
        newest: text(row.newest),
        priority: numberValue(row.priority),
      };
    } finally {
      this.release(database);
    }
  }

  importSpooledEvent(event: {
    id: string;
    event_type: string;
    session_id?: string | null;
    cwd: string;
    payload: Record<string, unknown>;
    priority: number;
    created_at: string;
  }, options: { localCorrection?: boolean; alternateIds?: string[]; pendingIds?: string[] } = {}): { inserted: boolean; event: typeof event } {
    if (this.readOnly) throw new Error("event import requires a writable Store");
    const payload = stableJson(event.payload);
    const database = this.connect();
    try {
      database.exec("BEGIN IMMEDIATE");
      // Preserve the first native receipt across older and current v2 encodings.
      // Both the lookup and the full material comparison run under the write lock.
      const ids = [event.id, ...options.alternateIds ?? [], ...options.pendingIds ?? []];
      if (ids.length > 14) throw new Error("unexpected event identity count");
      const rows = database
        .prepare(`SELECT id,event_type,session_id,cwd,payload_json,priority,created_at FROM events WHERE id IN (${ids.map(() => "?").join(",")})`)
        .all(...ids) as Row[];
      if (rows.length > 1) throw new Error("conflicting stored event identities");
      const row = rows[0];
      if (row) {
        const earlierStop = event.event_type === "Stop" && event.priority === 3 && options.pendingIds?.includes(text(row.id));
        const expectedPayload = earlierStop ? stableJson({...event.payload, _business_wiki_pending_correction:true}) : payload;
        const expected = [event.event_type, event.session_id ?? null, event.cwd, expectedPayload, earlierStop ? 10 : event.priority];
        const actual = [text(row.event_type), row.session_id == null ? null : text(row.session_id), text(row.cwd), text(row.payload_json), numberValue(row.priority)];
        if (stableJson(actual) !== stableJson(expected)) throw new Error(`event id collision or corrupt replay: ${event.id}`);
        database.exec("COMMIT");
        return {
          inserted: false,
          event: {
            id: text(row.id),
            event_type: text(row.event_type),
            session_id: row.session_id == null ? null : text(row.session_id),
            cwd: text(row.cwd),
            payload: parseJson(row.payload_json, {}),
            priority: numberValue(row.priority),
            created_at: text(row.created_at),
          },
        };
      }
      // The queue compares second-resolution UTC keys. Keep the captured instant for attribution.
      const captured = Date.parse(event.created_at);
      const available = captured <= Date.now() ? isoTimestamp(captured) : event.created_at;
      database
        .prepare(
          `INSERT INTO events(id,event_type,session_id,cwd,payload_json,priority,status,available_at,created_at)
           VALUES(?,?,?,?,?,?,'queued',?,?)`,
        )
        .run(event.id, event.event_type, event.session_id ?? null, event.cwd, payload, event.priority, available, event.created_at);
      // A failed feedback write must leave the spool retryable, including the event insert.
      if (options.localCorrection) this.correctInTransaction(database, event.cwd, event.created_at, event.session_id, text(event.payload._business_wiki_agent));
      database.exec("COMMIT");
      return { inserted: true, event };
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      this.release(database);
    }
  }

  enqueueEvent(event: {
    id: string;
    event_type: string;
    session_id?: string | null;
    cwd: string;
    payload: Record<string, unknown>;
    priority: number;
    created_at: string;
  }): boolean {
    if (this.readOnly) throw new Error("event enqueue requires a writable Store");
    const database = this.connect();
    try {
      return Number(
        database
          .prepare(
            `INSERT OR IGNORE INTO events(id,event_type,session_id,cwd,payload_json,priority,status,available_at,created_at)
             VALUES(?,?,?,?,?,?,'queued',?,?)`,
          )
          .run(event.id, event.event_type, event.session_id ?? null, event.cwd, stableJson(event.payload), event.priority, event.created_at, event.created_at).changes,
      ) > 0;
    } finally {
      this.release(database);
    }
  }

  enqueueSource(source: {
    id: string;
    kind: string;
    title: string;
    original_uri: string;
    stored_path: string;
    media_type: string;
    content_hash: string;
    extracted_text: string;
    metadata: Record<string, unknown>;
    created_at: string;
  }): { inserted: boolean; provenance_updated: boolean } {
    if (this.readOnly) throw new Error("source import requires a writable Store");
    const sourceVersion = String(source.metadata.source_version ?? "").slice(0, 300);
    const originMetadata: Record<string, unknown> = { requested_kind: source.kind };
    for (const key of [
      "source_version", "ingest_mode", "canonical_fetch_uri", "fetch_scope",
      "source_url", "source_label", "sender_name", "chat_name", "owner_name", "editor_name",
    ]) {
      if (source.metadata[key] !== undefined && source.metadata[key] !== "") originMetadata[key] = source.metadata[key];
    }
    if (source.metadata.provider === "lark" && typeof source.metadata.lark_native_title_hash === "string"
      && /^[a-f0-9]{64}$/.test(source.metadata.lark_native_title_hash)) {
      originMetadata.lark_native_title_hash = source.metadata.lark_native_title_hash;
    }
    const database = this.connect();
    try {
      database.exec("BEGIN IMMEDIATE");
      const inserted = Number(
        database
          .prepare(
            `INSERT OR IGNORE INTO sources(
               id,kind,title,original_uri,stored_path,media_type,content_hash,extracted_text,metadata_json,status,available_at,created_at
             ) VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?)`,
          )
          .run(
            source.id,
            source.kind,
            source.title,
            source.original_uri,
            source.stored_path,
            source.media_type,
            source.content_hash,
            source.extracted_text,
            stableJson(source.metadata),
            source.created_at,
            source.created_at,
          ).changes,
      ) > 0;
      if (!inserted && database.prepare("SELECT content_hash FROM sources WHERE id=?").get(source.id)?.content_hash!==source.content_hash)
        throw new Error("source id collision or corrupt replay");
      if (inserted) {
        database
          .prepare("INSERT INTO sources_fts(source_id,title,text,search_blob) VALUES(?,?,?,?)")
          .run(source.id, source.title, source.extracted_text, searchBlob(source.title, source.extracted_text));
      }
      const existing = database
        .prepare("SELECT source_version,metadata_json FROM source_origins WHERE source_id=? AND original_uri=?")
        .get(source.id, source.original_uri) as Row | undefined;
      let mergedMetadata = originMetadata;
      let mergedVersion = sourceVersion;
      if (existing) {
        mergedMetadata = { ...parseJson<Record<string, unknown>>(existing.metadata_json, {}), ...originMetadata };
        if (!mergedVersion) mergedVersion = text(existing.source_version).slice(0, 300);
      }
      if (mergedVersion) mergedMetadata.source_version = mergedVersion;
      const provenanceUpdated = Number(
        database
          .prepare(
            `INSERT INTO source_origins(source_id,original_uri,title,observed_at,source_version,metadata_json)
             VALUES(?,?,?,?,?,?)
             ON CONFLICT(source_id,original_uri) DO UPDATE SET
               title=excluded.title, observed_at=excluded.observed_at,
               source_version=excluded.source_version, metadata_json=excluded.metadata_json
             WHERE source_origins.title != excluded.title
                OR COALESCE(source_origins.source_version,'') != COALESCE(excluded.source_version,'')
                OR source_origins.metadata_json != excluded.metadata_json`,
          )
          .run(source.id, source.original_uri, source.title, source.created_at, mergedVersion, stableJson(mergedMetadata)).changes,
      ) > 0;
      if (provenanceUpdated && !inserted) {
        database
          .prepare(
            `UPDATE sources SET status='queued',attempts=0,available_at=?,processing_started_at=NULL,
               processed_at=NULL,error=NULL,requeue_after_processing=0 WHERE id=? AND status!='processing'`,
          )
          .run(source.created_at, source.id);
        database.prepare("UPDATE sources SET requeue_after_processing=1 WHERE id=? AND status='processing'").run(source.id);
      }
      database.exec("COMMIT");
      return { inserted, provenance_updated: provenanceUpdated };
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      this.release(database);
    }
  }

  markRecentQueryCorrected(cwd: string, correctedAt = new Date().toISOString()): Record<string, string> | null {
    if (this.readOnly) throw new Error("query correction requires a writable Store");
    const database = this.connect();
    try {
      database.exec("BEGIN IMMEDIATE");
      const result = this.correctInTransaction(database, queryDirectory(cwd, this.config._workspace_root), correctedAt);
      database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      this.release(database);
    }
  }

  private correctInTransaction(database: DatabaseSync, cwd: string, correctedAt: string, session?: string | null, agent = ""): Record<string, string> | null {
    if (!cwd || !Number.isFinite(Date.parse(correctedAt))) return null;
    const eventTime = Date.parse(correctedAt);
    const cutoff = new Date(eventTime - 24 * 3_600_000).toISOString();
    const normalizedCwd = resolve(cwd);
    const row = database
      .prepare(
        `SELECT q.id,q.query FROM query_log q
         WHERE julianday(q.created_at) >= julianday(?) AND julianday(q.created_at) <= julianday(?) AND q.result_count > 0
           AND q.cwd=? AND (?='' OR q.session_id='' OR q.session_id=?)
           AND (?='' OR q.agent='' OR q.agent=?) AND q.frontend!='ui'
         ORDER BY julianday(q.created_at) DESC, q.rowid DESC LIMIT 1`,
      )
      .get(cutoff, new Date(eventTime).toISOString(), normalizedCwd.slice(0, 4096), session ?? "", session ?? "", agent, agent) as Row | undefined;
    // Repeated corrections must not walk backwards and label unrelated older queries.
    if (row && database.prepare("SELECT 1 FROM query_feedback WHERE query_id=? AND source='hook-auto' LIMIT 1").get(text(row.id))) return null;
    if (!row) return null;
    return this.insertFeedback(database, text(row.id), "incorrect", "possible conversation correction; Wiki relevance requires review", "hook-auto");
  }

  sourceOrigins(sourceIds: string[]): Map<string, Array<Record<string, unknown>>> {
    return this.groupedRows(
      "source_origins",
      "source_id",
      sourceIds,
      "ORDER BY observed_at, original_uri",
      (row) => ({
        source_id: text(row.source_id),
        original_uri: text(row.original_uri),
        title: text(row.title),
        observed_at: text(row.observed_at),
        source_version: row.source_version == null ? null : text(row.source_version),
        metadata: parseJson(row.metadata_json, {}),
      }),
    );
  }

  sourceObservations(sourceIds: string[]): Map<string, Array<Record<string, unknown>>> {
    return this.groupedRows(
      "source_observations",
      "source_id",
      sourceIds,
      "ORDER BY observed_at, id",
      (row) => ({
        id: text(row.id),
        source_id: text(row.source_id),
        origin_id: text(row.origin_id),
        original_uri: text(row.original_uri),
        observed_at: text(row.observed_at),
        repository: row.repository == null ? null : text(row.repository),
        repo_path: row.repo_path == null ? null : text(row.repo_path),
        branch: row.branch == null ? null : text(row.branch),
        base_commit: row.base_commit == null ? null : text(row.base_commit),
        repo_dirty: row.repo_dirty == null ? null : Boolean(row.repo_dirty),
        path_state: text(row.path_state),
        git_blob_oid: row.git_blob_oid == null ? null : text(row.git_blob_oid),
        content_hash: text(row.content_hash),
      }),
    );
  }

  recordSourceObservation(observation: Record<string, unknown>): boolean {
    if (this.readOnly) throw new Error("source observation requires a writable Store");
    const database = this.connect();
    try {
      database.exec("BEGIN IMMEDIATE");
      const inserted = Number(
        database
          .prepare(
            `INSERT OR IGNORE INTO source_observations(
               id,source_id,origin_id,original_uri,observed_at,repository,repo_path,branch,base_commit,
               repo_dirty,path_state,git_blob_oid,content_hash
             ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            String(observation.id),
            String(observation.source_id),
            String(observation.origin_id),
            String(observation.original_uri),
            String(observation.observed_at),
            observation.repository == null ? null : String(observation.repository),
            observation.repo_path == null ? null : String(observation.repo_path),
            observation.branch == null ? null : String(observation.branch),
            observation.base_commit == null ? null : String(observation.base_commit),
            observation.repo_dirty == null ? null : Number(Boolean(observation.repo_dirty)),
            String(observation.path_state),
            observation.git_blob_oid == null ? null : String(observation.git_blob_oid),
            String(observation.content_hash),
          ).changes,
      ) > 0;
      if (inserted) {
        database
          .prepare(
            `UPDATE sources SET status='queued',attempts=0,available_at=?,processing_started_at=NULL,
               processed_at=NULL,error=NULL,requeue_after_processing=0 WHERE id=? AND status!='processing'`,
          )
          .run(String(observation.observed_at), String(observation.source_id));
        database.prepare("UPDATE sources SET requeue_after_processing=1 WHERE id=? AND status='processing'").run(String(observation.source_id));
      }
      database.exec("COMMIT");
      return inserted;
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      this.release(database);
    }
  }

  private groupedRows(
    table: string,
    key: string,
    ids: string[],
    suffix: string,
    transform: (row: Row) => Record<string, unknown>,
  ): Map<string, Array<Record<string, unknown>>> {
    if (ids.length === 0) return new Map();
    const database = this.connect();
    try {
      if (["source_origins", "source_observations"].includes(table) &&
          !database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return new Map();
      const rows = database.prepare(`SELECT * FROM ${table} WHERE ${key} IN (SELECT value FROM json_each(?)) ${suffix}`).all(JSON.stringify(ids)) as Row[];
      const result = new Map<string, Array<Record<string, unknown>>>();
      for (const row of rows) {
        const id = text(row[key]);
        const values = result.get(id) ?? [];
        values.push(transform(row));
        result.set(id, values);
      }
      return result;
    } finally {
      this.release(database);
    }
  }

  knownEvidence(ids: ReadonlySet<string>): Set<string> {
    if (!ids.size) return new Set();
    const db = this.connect();
    try {
      const rows = db.prepare(`WITH wanted AS (SELECT value FROM json_each(?))
        SELECT id FROM sources WHERE id IN wanted UNION ALL SELECT id FROM events WHERE id IN wanted`)
        .all(JSON.stringify([...ids]));
      return new Set(rows.map(row=>String(row.id)));
    } finally { this.release(db); }
  }

  evidenceExists(id: string): boolean {
    const database = this.connect();
    try {
      return Boolean(
        database.prepare("SELECT 1 FROM sources WHERE id=? UNION ALL SELECT 1 FROM events WHERE id=? LIMIT 1").get(id, id),
      );
    } finally {
      this.release(database);
    }
  }

  evidenceRecords(ids: string[]): EvidenceRecord[] {
    if (ids.length === 0) return [];
    const database = this.connect();
    const placeholders = "SELECT value FROM json_each(?)";
    const wanted = JSON.stringify(ids);
    const records: EvidenceRecord[] = [];
    try {
      const hasAuthorizations = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plaintext_authorizations'").get();
      const authorized = new Set(hasAuthorizations ? (database.prepare(`SELECT source_id FROM plaintext_authorizations WHERE source_id IN (${placeholders})`).all(wanted) as Row[]).map(row => text(row.source_id)) : []);
      const observations = this.sourceObservations(ids);
      const origins = this.sourceOrigins(ids);
      for (const row of database.prepare(`SELECT * FROM sources WHERE id IN (${placeholders})`).all(wanted) as Row[]) {
        records.push({
          id: text(row.id),
          evidence_type: "source",
          plaintext_authorized: authorized.has(text(row.id)) || Boolean(plaintextDeclaration(text(row.extracted_text))),
          kind: text(row.kind),
          title: text(row.title),
          original_uri: text(row.original_uri),
          stored_path: text(row.stored_path),
          media_type: text(row.media_type),
          content_hash: text(row.content_hash),
          text: text(row.extracted_text),
          metadata: parseJson(row.metadata_json, {}),
          observations: observations.get(text(row.id)) ?? [],
          origins: origins.get(text(row.id)) ?? [],
          created_at: text(row.created_at),
        });
      }
      for (const row of database.prepare(`SELECT * FROM events WHERE id IN (${placeholders})`).all(wanted) as Row[]) {
        const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
        const agent = text(payload._business_wiki_agent || "traex");
        records.push({
          id: text(row.id),
          evidence_type: "event",
          plaintext_authorized: Object.values(payload).some(value => typeof value === "string" && Boolean(plaintextDeclaration(value))),
          kind: text(row.event_type),
          title: text(row.event_type),
          original_uri: `${agent === "claude" ? "claude-session" : agent === "codex" ? "codex-session" : "traex-session"}://${text(row.session_id || "unknown")}`,
          stored_path: "",
          media_type: "application/json",
          content_hash: "",
          text: text(row.payload_json),
          metadata: { cwd: text(row.cwd), agent },
          created_at: text(row.created_at),
        });
      }
    } finally {
      this.release(database);
    }
    const positions = new Map(ids.map((id, index) => [id, index]));
    return records.sort((left, right) => (positions.get(left.id) ?? 999_999) - (positions.get(right.id) ?? 999_999));
  }

  pagesForGeneration(generationId: string): Map<string, WikiPage> {
    const database = this.connect();
    try {
      let rows = database
        .prepare(
          `SELECT mapping.slug,objects.page_json
           FROM generation_page_map mapping
           JOIN page_objects objects ON objects.slug=mapping.slug AND objects.content_hash=mapping.content_hash
           WHERE mapping.generation_id=? ORDER BY mapping.slug`,
        )
        .all(generationId) as Row[];
      if (rows.length === 0) {
        rows = database
          .prepare("SELECT slug,page_json FROM page_versions WHERE generation_id=? ORDER BY slug")
          .all(generationId) as Row[];
      }
      return new Map(rows.map((row) => [text(row.slug), parseJson<WikiPage>(row.page_json, {} as WikiPage)]));
    } finally {
      this.release(database);
    }
  }

  generationInfo(generationId: string): Record<string, unknown> | null {
    const database = this.connect();
    try {
      const row = database.prepare("SELECT * FROM generations WHERE id=?").get(generationId) as Row | undefined;
      return row ? Object.fromEntries(Object.entries(row)) : null;
    } finally {
      this.release(database);
    }
  }

  rollbackGenerationIds(current: string | null): string[] {
    const database = this.connect();
    try {
      const result: string[] = [];
      const seen = new Set(current ? [current] : []);
      let cursor = current;
      while (cursor) {
        const row = database.prepare("SELECT parent_id FROM generations WHERE id=?").get(cursor) as Row | undefined;
        const parent = row?.parent_id == null ? "" : text(row.parent_id);
        if (!parent || seen.has(parent)) break;
        seen.add(parent);
        result.push(parent);
        cursor = parent;
      }
      const rows = database
        .prepare("SELECT id FROM generations WHERE status='published' ORDER BY published_at DESC, created_at DESC, rowid DESC")
        .all() as Row[];
      for (const row of rows) {
        const id = text(row.id);
        if (!seen.has(id)) {
          seen.add(id);
          result.push(id);
        }
      }
      return result;
    } finally {
      this.release(database);
    }
  }

  recordGeneration(
    generationId: string,
    parentId: string | null,
    reason: string,
    path: string,
    pages: Map<string, WikiPage>,
    health: unknown,
    changedSlugs?: readonly string[],
  ): void {
    if (this.readOnly) throw new Error("generation publication requires a writable Store");
    const now = utcNow();
    const database = this.connect();
    try {
      database.exec("BEGIN IMMEDIATE");
      if (this.getStateFrom(database,"current_generation")!==parentId) throw new Error("generation changed before publication commit");
      database
        .prepare(
          `INSERT INTO generations(id,parent_id,status,reason,path,page_count,created_at,published_at,health_json)
           VALUES(?,?,'published',?,?,?,?,?,?)`,
        )
        .run(generationId, parentId, reason, path, pages.size, now, now, stableJson(health));
      // Ordinary publication has no removals. Only reuse immutable mapped
      // rows if the parent, complete page set, FTS table and object map agree.
      // Bootstrap, rollback or a legacy/incomplete parent takes the full path.
      const reconcileCheck = publicationChecks(database, now);
      const delta = new Set(changedSlugs);
      const old = changedSlugs && parentId && delta.size < pages.size && evidenceIndexReady(database, parentId) && readDirectory(database,parentId)
        ? database.prepare(`SELECT p.slug,p.content_hash,o.slug AS object_slug
            FROM pages p LEFT JOIN generation_page_map m ON m.slug=p.slug AND m.generation_id=? AND m.content_hash=p.content_hash
            LEFT JOIN page_objects o ON o.slug=m.slug AND o.content_hash=m.content_hash`).all(parentId) : null;
      const incremental = old && Number(database.prepare("SELECT count(*) AS n FROM pages_fts").get()?.n) === old.length &&
        old.every(row=>pages.has(String(row.slug)) && (delta.has(String(row.slug)) || (row.object_slug && row.content_hash===pages.get(String(row.slug))?.content_hash))) &&
        old.filter(row=>!delta.has(String(row.slug))).length===pages.size-delta.size;
      if (incremental) {
        const changes = JSON.stringify([...delta]);
        for (const [table,field] of [["claims","page_slug"],["edges","from_slug"],["pages_fts","slug"],["pages","slug"]]) {
          database.prepare("DELETE FROM "+table+" WHERE "+field+" IN (SELECT value FROM json_each(?))").run(changes);
        }
        for (const table of ["pages","claims","edges"]) database.prepare("UPDATE "+table+" SET generation_id=?").run(generationId);
        database.prepare("INSERT INTO generation_page_map(generation_id,slug,content_hash) SELECT ?,slug,content_hash FROM pages").run(generationId);
      } else {
        for (const table of ["pages", "claims", "edges", "pages_fts"]) database.exec(`DELETE FROM ${table}`);
      }
      const insertPage = database.prepare(
        `INSERT INTO pages(
           slug,page_type,title,aliases_json,summary,body,memory_scope,retention,retention_until,
           validity_scope,status,confidence,tags_json,sources_json,content_hash,generation_id,created_at,updated_at,applicability_json
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      const insertObject = database.prepare(
        "INSERT OR IGNORE INTO page_objects(slug,content_hash,page_json,created_at) VALUES(?,?,?,?)",
      );
      const insertGenerationPage = database.prepare(
        "INSERT INTO generation_page_map(generation_id,slug,content_hash) VALUES(?,?,?)",
      );
      const insertFts = database.prepare(
        "INSERT INTO pages_fts(slug,title,summary,body,tags,search_blob) VALUES(?,?,?,?,?,?)",
      );
      const insertClaim = database.prepare(
        "INSERT INTO claims(id,page_slug,text,status,confidence,evidence_json,generation_id,created_at) VALUES(?,?,?,?,?,?,?,?)",
      );
      const insertEdge = database.prepare(
        "INSERT OR IGNORE INTO edges(from_slug,to_slug,kind,generation_id) VALUES(?,?,'wiki-link',?)",
      );
      for (const page of pages.values()) {
        if (incremental && !delta.has(page.slug)) continue;
        const contentHash = page.content_hash ?? "";
        const pageJson = stableJson(page);
        insertPage.run(
          page.slug,
          page.page_type,
          page.title,
          stableJson(page.aliases),
          page.summary,
          page.body,
          page.memory_scope || "workspace",
          page.retention || "durable",
          page.retention_until || "",
          page.validity_scope,
          page.status,
          page.confidence,
          stableJson(page.tags),
          stableJson(page.sources),
          contentHash,
          generationId,
          page.created_at ?? now,
          page.updated_at ?? now,
          page.applicability ? stableJson(page.applicability) : null,
        );
        insertObject.run(page.slug, contentHash, pageJson, now);
        insertGenerationPage.run(generationId, page.slug, contentHash);
        insertFts.run(
          page.slug,
          page.title,
          page.summary,
          page.body,
          page.tags.join(" "),
          searchBlob(
            page.page_type,
            page.title,
            page.aliases.join(" "),
            page.summary,
            page.body,
            page.claims.map((claim) => claim.text).join(" "),
            page.tags.join(" "),
            page.memory_scope,
            page.retention,
          ),
        );
        for (const claim of page.claims) {
          const id = uuid5Url(`${page.slug}:${claim.text}`);
          const evidence = stableJson(claim.evidence);
          reconcileCheck(id, claim.evidence, evidence);
          insertClaim.run(
            id,
            page.slug,
            claim.text,
            claim.status,
            claim.confidence,
            evidence,
            generationId,
            now,
          );
        }
        for (const target of page.links) insertEdge.run(page.slug, target, generationId);
      }
      indexPublication(database, generationId, pages, incremental ? delta : undefined);
      rebuildDirectory(database, generationId);
      database
        .prepare(
          `INSERT INTO state(key,value,updated_at) VALUES('current_generation',?,?)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
        )
        .run(generationId, now);
      database.exec("COMMIT");
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      this.release(database);
    }
  }

  recordHealth(
    kind: string,
    status: string,
    report: Record<string, unknown>,
    generationId: string | null,
    startedAt: string,
  ): string {
    if (this.readOnly) throw new Error("health recording requires a writable Store");
    const id = `health-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const database = this.connect();
    try {
      database
        .prepare(
          "INSERT INTO health_runs(id,kind,status,report_json,generation_id,started_at,finished_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(id, kind, status, stableJson(report), generationId, startedAt, utcNow());
      return id;
    } finally {
      this.release(database);
    }
  }

  latestHealth(kind: string): Record<string, unknown> | null {
    const database = this.connect();
    try {
      const row = database
        .prepare("SELECT * FROM health_runs WHERE kind=? ORDER BY finished_at DESC, rowid DESC LIMIT 1")
        .get(kind) as Row | undefined;
      return row ? Object.fromEntries(Object.entries(row)) : null;
    } finally {
      this.release(database);
    }
  }
}
