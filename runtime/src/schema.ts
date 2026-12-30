export const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    original_uri TEXT NOT NULL,
    stored_path TEXT NOT NULL,
    media_type TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    extracted_text TEXT NOT NULL DEFAULT '',
    metadata_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    processing_started_at TEXT,
    processed_at TEXT,
    error TEXT,
    requeue_after_processing INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS source_compilation (
    source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
    reviewed_chars INTEGER NOT NULL DEFAULT 0,
    prefix_hash TEXT NOT NULL,
    reviewed_assets INTEGER NOT NULL DEFAULT 0,
    provenance_hash TEXT NOT NULL,
    complete INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plaintext_authorizations (
  source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  authorized_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_origins (
    source_id TEXT NOT NULL,
    original_uri TEXT NOT NULL,
    title TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    source_version TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY(source_id, original_uri)
);

CREATE TABLE IF NOT EXISTS source_observations (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    original_uri TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    repository TEXT,
    repo_path TEXT,
    branch TEXT,
    base_commit TEXT,
    repo_dirty INTEGER,
    path_state TEXT NOT NULL,
    git_blob_oid TEXT,
    content_hash TEXT NOT NULL,
    UNIQUE(source_id, origin_id, branch, base_commit, path_state, content_hash),
    FOREIGN KEY(source_id) REFERENCES sources(id)
);

CREATE INDEX IF NOT EXISTS idx_source_observations_source
ON source_observations(source_id, origin_id);

CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    session_id TEXT,
    cwd TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    processing_started_at TEXT,
    processed_at TEXT,
    error TEXT
);

CREATE INDEX IF NOT EXISTS idx_sources_queue
ON sources(status, available_at, created_at);
CREATE INDEX IF NOT EXISTS idx_events_queue
ON events(status, priority DESC, available_at, created_at);
CREATE INDEX IF NOT EXISTS idx_pending_corrections ON sources(created_at,id)
WHERE kind='correction' AND status IN ('queued','processing','quarantined');
CREATE INDEX IF NOT EXISTS idx_sources_created
ON sources(created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_sources_title
ON sources(title COLLATE NOCASE, id);
CREATE INDEX IF NOT EXISTS idx_events_created
ON events(created_at DESC, id);

CREATE TABLE IF NOT EXISTS event_triage_runs (
    id TEXT PRIMARY KEY,
    packet_sha256 TEXT NOT NULL,
    protocol_sha256 TEXT NOT NULL DEFAULT '',
    input_hashes_json TEXT NOT NULL,
    decisions_json TEXT NOT NULL,
    review_json TEXT NOT NULL,
    noop_applied INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS event_triage_decisions (
    event_id TEXT PRIMARY KEY,
    payload_sha256 TEXT NOT NULL,
    protocol_sha256 TEXT NOT NULL DEFAULT '',
    disposition TEXT NOT NULL CHECK(disposition IN ('compile','no_durable_change')),
    run_id TEXT NOT NULL,
    reviewed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS queue_failures (
    id TEXT PRIMARY KEY,
    queue_table TEXT NOT NULL,
    item_count INTEGER NOT NULL,
    attempt INTEGER NOT NULL,
    category TEXT NOT NULL,
    provider_summary_json TEXT NOT NULL DEFAULT '[]',
    error_signature TEXT NOT NULL,
    failed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_queue_failures_time
ON queue_failures(failed_at DESC, category);

CREATE TABLE IF NOT EXISTS generations (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    status TEXT NOT NULL,
    reason TEXT NOT NULL,
    path TEXT NOT NULL,
    page_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    published_at TEXT,
    health_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS pages (
    slug TEXT PRIMARY KEY,
    page_type TEXT NOT NULL,
    title TEXT NOT NULL,
    aliases_json TEXT NOT NULL,
    summary TEXT NOT NULL,
    body TEXT NOT NULL,
    memory_scope TEXT NOT NULL DEFAULT 'workspace',
    retention TEXT NOT NULL DEFAULT 'durable',
    retention_until TEXT NOT NULL DEFAULT '',
    validity_scope TEXT NOT NULL,
    applicability_json TEXT,
    status TEXT NOT NULL,
    confidence REAL NOT NULL,
    tags_json TEXT NOT NULL,
    sources_json TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Derived routing hints only. Old runtimes and manual repairs can rewrite
-- pages without advancing the generation, so invalidate in SQLite as well.
CREATE TABLE IF NOT EXISTS page_evidence (
    slug TEXT NOT NULL,
    source_id TEXT NOT NULL,
    PRIMARY KEY (slug, source_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_page_evidence_source ON page_evidence(source_id, slug);
-- A publication stamps the index after all rows have been written.
-- Independent repairs must not leave a partial index marked as current.
CREATE TRIGGER IF NOT EXISTS page_evidence_insert AFTER INSERT ON page_evidence
BEGIN DELETE FROM state WHERE key='page_evidence.generation'; END;
CREATE TRIGGER IF NOT EXISTS page_evidence_update AFTER UPDATE ON page_evidence
BEGIN DELETE FROM state WHERE key='page_evidence.generation'; END;
CREATE TRIGGER IF NOT EXISTS page_evidence_delete AFTER DELETE ON page_evidence
BEGIN DELETE FROM state WHERE key='page_evidence.generation'; END;

CREATE TABLE IF NOT EXISTS context_directory (
    id INTEGER PRIMARY KEY CHECK(id=1),
    generation TEXT NOT NULL,
    payload TEXT NOT NULL,
    digest TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS context_page_insert AFTER INSERT ON pages BEGIN DELETE FROM context_directory; END;
CREATE TRIGGER IF NOT EXISTS context_page_update AFTER UPDATE ON pages BEGIN DELETE FROM context_directory; END;
CREATE TRIGGER IF NOT EXISTS context_page_delete AFTER DELETE ON pages BEGIN DELETE FROM context_directory; END;

CREATE INDEX IF NOT EXISTS idx_pages_updated
ON pages(updated_at DESC, slug);

CREATE INDEX IF NOT EXISTS idx_pages_type_updated
ON pages(page_type, updated_at DESC, slug);

CREATE TABLE IF NOT EXISTS page_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    page_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(slug, generation_id)
);

CREATE INDEX IF NOT EXISTS idx_page_versions_generation
ON page_versions(generation_id, slug);

CREATE TABLE IF NOT EXISTS page_objects (
    slug TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    page_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(slug, content_hash)
);

CREATE TABLE IF NOT EXISTS generation_page_map (
    generation_id TEXT NOT NULL,
    slug TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    PRIMARY KEY(generation_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_generation_page_map_object
ON generation_page_map(slug, content_hash, generation_id);

CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY,
    page_slug TEXT NOT NULL,
    text TEXT NOT NULL,
    status TEXT NOT NULL,
    confidence REAL NOT NULL,
    evidence_json TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    superseded_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_claims_page
ON claims(page_slug, superseded_at);
CREATE TRIGGER IF NOT EXISTS context_claim_insert AFTER INSERT ON claims BEGIN DELETE FROM context_directory; END;
CREATE TRIGGER IF NOT EXISTS context_claim_update AFTER UPDATE OF evidence_json,page_slug,superseded_at ON claims BEGIN DELETE FROM context_directory; END;
CREATE TRIGGER IF NOT EXISTS context_claim_delete AFTER DELETE ON claims BEGIN DELETE FROM context_directory; END;

CREATE TABLE IF NOT EXISTS edges (
    from_slug TEXT NOT NULL,
    to_slug TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'wiki-link',
    generation_id TEXT NOT NULL,
    PRIMARY KEY(from_slug, to_slug, kind)
);

CREATE INDEX IF NOT EXISTS idx_edges_to
ON edges(to_slug, from_slug);

-- Work debt survives Worker restarts and rotations. This table is deliberately
-- separate from immutable evidence and the published knowledge graph.
CREATE TABLE IF NOT EXISTS maintenance_progress (
    kind TEXT NOT NULL, slug TEXT NOT NULL, page_hash TEXT NOT NULL,
    reason TEXT NOT NULL, first_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    retry_at TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    progress_json TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(kind,slug)
);
CREATE INDEX IF NOT EXISTS idx_maintenance_due ON maintenance_progress(kind,retry_at,updated_at);
-- A corrected extraction or a repaired local event can change support even
-- when its immutable record ID and the citing page have stayed the same.
CREATE TRIGGER IF NOT EXISTS resume_source_review_v4 AFTER UPDATE OF extracted_text ON sources
WHEN old.extracted_text IS NOT new.extracted_text BEGIN
  UPDATE maintenance_progress SET retry_at=NULL WHERE
    (reason IN ('needs-evidence','review-concern','missing-cited-evidence') OR (kind='applicability' AND reason IN ('conflict','review-not-accepted')))
    AND slug IN (SELECT slug FROM page_evidence WHERE source_id=new.id);
END;
CREATE TRIGGER IF NOT EXISTS resume_event_review_v4 AFTER UPDATE OF payload_json ON events
WHEN old.payload_json IS NOT new.payload_json BEGIN
  UPDATE maintenance_progress SET retry_at=NULL WHERE
    (reason IN ('needs-evidence','review-concern','missing-cited-evidence') OR (kind='applicability' AND reason IN ('conflict','review-not-accepted')))
    AND slug IN (SELECT slug FROM page_evidence WHERE source_id=new.id);
END;
DROP TRIGGER IF EXISTS resume_source_review_v3;
DROP TRIGGER IF EXISTS resume_event_review_v3;
DROP TRIGGER IF EXISTS resume_source_review_v2;
DROP TRIGGER IF EXISTS resume_event_review_v2;
DROP TRIGGER IF EXISTS resume_source_review;
DROP TRIGGER IF EXISTS resume_event_review;
CREATE TABLE IF NOT EXISTS maintenance_daily (
    kind TEXT NOT NULL, day TEXT NOT NULL, first_pending INTEGER NOT NULL,
    last_pending INTEGER NOT NULL, added INTEGER NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(kind,day)
);

CREATE TABLE IF NOT EXISTS health_runs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    report_json TEXT NOT NULL,
    generation_id TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS query_log (
    id TEXT PRIMARY KEY,
    query TEXT NOT NULL,
    result_slugs_json TEXT NOT NULL,
    source_ids_json TEXT NOT NULL DEFAULT '[]',
    mode TEXT NOT NULL DEFAULT 'search',
    filters_json TEXT NOT NULL DEFAULT '{}',
    cwd TEXT NOT NULL DEFAULT '',
    frontend TEXT NOT NULL DEFAULT '',
    generation_id TEXT NOT NULL DEFAULT '',
    result_count INTEGER NOT NULL DEFAULT 0,
    context_chars INTEGER NOT NULL DEFAULT 0,
    context_json TEXT NOT NULL DEFAULT '{}',
    session_id TEXT NOT NULL DEFAULT '',
    agent TEXT NOT NULL DEFAULT '',
    no_result INTEGER NOT NULL DEFAULT 0,
    duration_ms REAL NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_query_log_time ON query_log(created_at DESC);
CREATE TABLE IF NOT EXISTS query_interactions (
    query_id TEXT NOT NULL REFERENCES query_log(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('render','page','source')),
    target TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(query_id,kind,target)
);

CREATE TABLE IF NOT EXISTS query_feedback (
    id TEXT PRIMARY KEY,
    query_id TEXT NOT NULL,
    rating TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'cli',
    created_at TEXT NOT NULL,
    FOREIGN KEY(query_id) REFERENCES query_log(id)
);

CREATE INDEX IF NOT EXISTS idx_query_feedback_query
ON query_feedback(query_id, created_at DESC);

CREATE TABLE IF NOT EXISTS query_outcomes (
    query_id TEXT PRIMARY KEY REFERENCES query_log(id),
    event_id TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT NOT NULL,
    page_slugs_json TEXT NOT NULL DEFAULT '[]',
    evidence_json TEXT NOT NULL DEFAULT '[]',
    method TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    evaluated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS claim_freshness (
    claim_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    repository TEXT NOT NULL DEFAULT '',
    repo_path TEXT NOT NULL DEFAULT '',
    observed_commit TEXT NOT NULL DEFAULT '',
    current_commit TEXT NOT NULL DEFAULT '',
    checked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runbook_runs (
    id TEXT PRIMARY KEY,
    page_slug TEXT NOT NULL,
    outcome TEXT NOT NULL,
    environment TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runbook_runs_page
ON runbook_runs(page_slug, created_at DESC);

CREATE TABLE IF NOT EXISTS page_tiers (
    page_slug TEXT PRIMARY KEY,
    tier TEXT NOT NULL DEFAULT 'hot',
    access_count INTEGER NOT NULL DEFAULT 0,
    last_accessed_at TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS page_embeddings (
    page_slug TEXT NOT NULL,
    model TEXT NOT NULL,
    dimension INTEGER NOT NULL,
    vector BLOB NOT NULL,
    content_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(page_slug, model)
);

CREATE INDEX IF NOT EXISTS idx_page_embeddings_hash
ON page_embeddings(model, content_hash);

CREATE TABLE IF NOT EXISTS physical_archives (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    archive_path TEXT NOT NULL,
    archive_sha256 TEXT NOT NULL,
    original_path TEXT NOT NULL,
    state TEXT NOT NULL,
    bytes_before INTEGER NOT NULL,
    bytes_after INTEGER NOT NULL,
    manifest_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    rehydrated_at TEXT,
    UNIQUE(kind, subject_id)
);

CREATE INDEX IF NOT EXISTS idx_physical_archives_state
ON physical_archives(kind, state, created_at);

CREATE TABLE IF NOT EXISTS query_plans (
    id TEXT PRIMARY KEY,
    query_hash TEXT NOT NULL,
    planner_version TEXT NOT NULL,
    plan_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_query_plans_hash
ON query_plans(query_hash, created_at DESC);

CREATE TABLE IF NOT EXISTS state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collector_runs (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    summary_json TEXT NOT NULL DEFAULT '{}',
    error TEXT
);

CREATE INDEX IF NOT EXISTS idx_collector_runs_provider
ON collector_runs(provider, started_at DESC);

CREATE TABLE IF NOT EXISTS collector_checkpoints (
    provider TEXT NOT NULL,
    stream TEXT NOT NULL,
    discovered_through TEXT,
    active_window_start TEXT,
    active_window_end TEXT,
    page_token TEXT,
    status TEXT NOT NULL DEFAULT 'idle',
    error TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_success_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(provider, stream)
);

CREATE TABLE IF NOT EXISTS collector_items (
    provider TEXT NOT NULL,
    stream TEXT NOT NULL,
    external_id TEXT NOT NULL,
    external_version TEXT NOT NULL,
    original_uri TEXT NOT NULL,
    title TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    processing_started_at TEXT,
    processed_at TEXT,
    source_id TEXT,
    error TEXT,
    PRIMARY KEY(provider, stream, external_id, external_version)
);

CREATE INDEX IF NOT EXISTS idx_collector_items_queue
ON collector_items(provider, status, available_at, first_seen_at);

CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
    slug UNINDEXED,
    title,
    summary,
    body,
    tags,
    search_blob
);

CREATE VIRTUAL TABLE IF NOT EXISTS sources_fts USING fts5(
    source_id UNINDEXED,
    title,
    text,
    search_blob
);
`;
