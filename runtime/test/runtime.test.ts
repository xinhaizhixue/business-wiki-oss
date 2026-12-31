import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { withAgentBudget } from "../src/agent-budget.js";
import { DatabaseSync } from "node:sqlite";
import test, { afterEach, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { PNG } from "pngjs";

import { loadConfig } from "../src/config.js";
import { buildBrief, knowledgeValueReport, listRunbooks } from "../src/intelligence.js";
import { search } from "../src/retrieval.js";
import { Store } from "../src/store.js";
import { eventBatchReady, Pipeline } from "../src/pipeline.js";
import { Publisher } from "../src/publisher.js";
import type { WikiProposal } from "../src/contracts.js";
import { addPath, addText as ingestText, ingestExternalText } from "../src/ingest.js";
import { buildPackage, previewPackage, readPackage } from "../src/exchange.js";
import { generateFederationKeys, openEnvelope, publishDirectory, pullDirectory } from "../src/federation.js";
import { runConnector } from "../src/connectors.js";
import { applyPhysicalStoragePlan, ensureSourceMaterialized, physicalStoragePlan } from "../src/physical-storage.js";
import { ensureSemanticIndex, pageRankingLimit, semanticCandidateWindow } from "../src/semantic.js";
import { initializeWorkspace, migrateLegacyTraexModelPins } from "../src/bootstrap.js";
import { installInstance, uninstallInstance } from "../src/installer.js";
import {
  agentEnvironmentStatus,
  agentModelSelection,
  clearAgentEnvironmentResolver,
  clearAgentEnvironmentScope,
  clearAgentEnvironmentVariables,
  removeAgentEnvironmentVariable,
  resolveAgentEnvironment,
  setAgentEnvironmentResolver,
  setAgentEnvironmentVariable,
  setAgentEnvironmentVariables,
  testAgentEnvironment,
} from "../src/agent-settings.js";
import { installCandidateInstance, acquireWithWait, candidateTestArguments, candidateValidationEnvironment, databaseSnapshotStrategy, finalizeCandidateLauncher, pruneUpdateHistory, updateRuntime, updateStatus } from "../src/updater.js";
import { ExclusiveLease } from "../src/lease.js";
import { collectLark, collectorHealth, setLarkEnabled } from "../src/lark.js";
import { evaluate, goldCandidatesFromTraces } from "../src/evaluation.js";
import { Doctor, semanticPromptLimits } from "../src/doctor.js";
import { schedulerArtifacts } from "../src/scheduler.js";
import { eventCompileBatchLimit, Worker } from "../src/worker.js";
import { beginUpdateIntent, clearUpdateIntent, isUpdatePreempted } from "../src/update-intent.js";
import { pagesPayload } from "../src/ui-server.js";
import { importEventSpool } from "../src/spool.js";
import { previewSourceDeletion } from "../src/deletion.js";
import { automaticRecheckDelaySeconds, providerFailureBreakdown, providerFailureCategory, queueFailureCategory } from "../src/retry-policy.js";
import { applyGenerationHistoryPlan, generationHistoryPlan, maintainGenerationHistory } from "../src/history-compaction.js";

let workspace = "";
let brainHome = "";
function initializeFixture(): void {
  // Match the canonical paths used by Store and registerInstance, even under a symlinked TMPDIR.
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "business-wiki-oss-ts-")));
  brainHome = join(workspace, ".business-wiki-oss");
  mkdirSync(join(brainHome, "state"), { recursive: true, mode: 0o700 });
  mkdirSync(join(brainHome, "raw"), { recursive: true, mode: 0o700 });
  chmodSync(brainHome, 0o700);
  const config = {
    version: 2,
    workspace_root: "..",
    workspace: { id: "ts-test", name: "TS Test", purpose: "compatibility" },
    roots: [],
    repositories: [],
    capture: {
      enabled_events: ["UserPromptSubmit", "Stop", "SessionEnd"],
      max_event_bytes: 524288,
    },
    retrieval: { default_limit: 5, capture_queries: true, hybrid_graph: true },
  };
  const configPath = join(brainHome, "config.json");
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(configPath, 0o600);
  const database = new DatabaseSync(join(brainHome, "state", "wiki.db"));
  database.exec(`
    CREATE TABLE state(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE pages(
      slug TEXT PRIMARY KEY, page_type TEXT NOT NULL, title TEXT NOT NULL,
      aliases_json TEXT NOT NULL, summary TEXT NOT NULL, body TEXT NOT NULL,
      memory_scope TEXT NOT NULL, retention TEXT NOT NULL,
      retention_until TEXT NOT NULL, validity_scope TEXT NOT NULL,
      status TEXT NOT NULL, confidence REAL NOT NULL, tags_json TEXT NOT NULL,
      sources_json TEXT NOT NULL, content_hash TEXT NOT NULL,
      generation_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE claims(
      id TEXT PRIMARY KEY, page_slug TEXT NOT NULL, text TEXT NOT NULL,
      status TEXT NOT NULL, confidence REAL NOT NULL, evidence_json TEXT NOT NULL,
      generation_id TEXT NOT NULL, created_at TEXT NOT NULL, superseded_at TEXT
    );
    CREATE TABLE edges(from_slug TEXT NOT NULL, to_slug TEXT NOT NULL, kind TEXT NOT NULL, generation_id TEXT NOT NULL);
    CREATE TABLE page_tiers(page_slug TEXT PRIMARY KEY, tier TEXT NOT NULL, access_count INTEGER NOT NULL DEFAULT 0, last_accessed_at TEXT, updated_at TEXT NOT NULL);
    CREATE TABLE claim_freshness(claim_id TEXT PRIMARY KEY, status TEXT NOT NULL, reason TEXT NOT NULL, repository TEXT NOT NULL, repo_path TEXT NOT NULL, observed_commit TEXT NOT NULL, current_commit TEXT NOT NULL, checked_at TEXT NOT NULL);
    CREATE TABLE sources(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, original_uri TEXT NOT NULL,
      stored_path TEXT NOT NULL, media_type TEXT NOT NULL, content_hash TEXT NOT NULL,
      extracted_text TEXT NOT NULL, metadata_json TEXT NOT NULL, status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, available_at TEXT NOT NULL, created_at TEXT NOT NULL,
      processing_started_at TEXT, processed_at TEXT, error TEXT, requeue_after_processing INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE query_log(
      id TEXT PRIMARY KEY, query TEXT NOT NULL, result_slugs_json TEXT NOT NULL,
      source_ids_json TEXT NOT NULL, mode TEXT NOT NULL, filters_json TEXT NOT NULL,
      cwd TEXT NOT NULL, frontend TEXT NOT NULL, generation_id TEXT NOT NULL,
      result_count INTEGER NOT NULL, context_chars INTEGER NOT NULL, no_result INTEGER NOT NULL,
      duration_ms REAL NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE query_feedback(id TEXT PRIMARY KEY, query_id TEXT NOT NULL, rating TEXT NOT NULL, note TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE runbook_runs(id TEXT PRIMARY KEY, page_slug TEXT NOT NULL, outcome TEXT NOT NULL, environment TEXT NOT NULL, note TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE events(
      id TEXT PRIMARY KEY, event_type TEXT NOT NULL, session_id TEXT, cwd TEXT NOT NULL,
      payload_json TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
      available_at TEXT NOT NULL, created_at TEXT NOT NULL,
      processing_started_at TEXT, processed_at TEXT, error TEXT
    );
    CREATE TABLE generations(
      id TEXT PRIMARY KEY, parent_id TEXT, status TEXT NOT NULL, reason TEXT NOT NULL,
      path TEXT NOT NULL, page_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      published_at TEXT, health_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE health_runs(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
      report_json TEXT NOT NULL, generation_id TEXT, started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE pages_fts USING fts5(slug UNINDEXED, title, summary, body, tags, search_blob);
    CREATE VIRTUAL TABLE sources_fts USING fts5(source_id UNINDEXED, title, text, search_blob);
  `);
  const now = new Date().toISOString();
  const sourceBytes = Buffer.from("发布失败时先检查端口", "utf8");
  const sourceHash = createHash("sha256").update(sourceBytes).digest("hex");
  writeFileSync(join(brainHome, "raw", "test.md"), sourceBytes, { mode: 0o400 });
  database.prepare("INSERT INTO state VALUES('current_generation', 'gen-ts-test', ?)").run(now);
  database
    .prepare(
      `INSERT INTO pages VALUES(
        'release-runbook', 'operation-record', '发布排障手册', '[]',
        '发布失败时先检查端口和回滚信号', '# 发布排障\n\n适用于 prod v1。',
        'workspace', 'durable', '', 'prod v1', 'verified', 0.95,
        '["runbook","operation"]', '[{"source_id":"src-test","locator":"guide.md"}]',
        'hash', 'gen-ts-test', ?, ?
      )`,
    )
    .run(now, now);
  database
    .prepare("INSERT INTO claims VALUES('claim-1','release-runbook','先检查端口','verified',0.95,'[]','gen-ts-test',?,NULL)")
    .run(now);
  database.prepare("INSERT INTO page_tiers VALUES('release-runbook','hot',0,NULL,?)").run(now);
  database.prepare("INSERT INTO claim_freshness VALUES('claim-1','fresh','','','','','',?)").run(now);
  database
    .prepare("INSERT INTO pages_fts VALUES('release-runbook','发布排障手册','发布失败时先检查端口和回滚信号','# 发布排障 适用于 prod v1','runbook operation','发布 排障 端口 回滚 prod v1')")
    .run();
  database
    .prepare(
      `INSERT INTO sources VALUES(
        'src-test','document','发布排障证据','memory://test','raw/test.md','text/markdown',?,
        '发布失败时先检查端口','{}','done',0,?, ?,NULL,?,NULL,0
      )`,
    )
    .run(sourceHash, now, now, now);
  database.prepare("INSERT INTO sources_fts VALUES('src-test','发布排障证据','发布失败时先检查端口','发布 排障 端口')").run();
  database.close();
}

async function stopFixtureUi(child: ChildProcess): Promise<void> {
  // A startup error can have already emitted exit. Never wait for a second one.
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

beforeEach(() => initializeFixture());
afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

test("TypeScript Store opens an existing instance", () => {
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: true });
  const stats = store.stats();
  assert.equal(stats.pages, 1);
  assert.equal(stats.claims, 1);
  assert.equal(stats.current_generation, "gen-ts-test");
});

test("TypeScript Store indexes historical Generation lookup by generation id", () => {
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const database = store.connect();
  try {
    const indexes = database.prepare("PRAGMA index_list(page_versions)").all() as Array<{ name: string }>;
    assert.ok(indexes.some((index) => index.name === "idx_page_versions_generation"));
    const pageIndexes = database.prepare("PRAGMA index_list(pages)").all() as Array<{ name: string }>;
    const claimIndexes = database.prepare("PRAGMA index_list(claims)").all() as Array<{ name: string }>;
    const edgeIndexes = database.prepare("PRAGMA index_list(edges)").all() as Array<{ name: string }>;
    const sourceIndexes = database.prepare("PRAGMA index_list(sources)").all() as Array<{ name: string }>;
    const eventIndexes = database.prepare("PRAGMA index_list(events)").all() as Array<{ name: string }>;
    assert.ok(pageIndexes.some((index) => index.name === "idx_pages_updated"));
    assert.ok(pageIndexes.some((index) => index.name === "idx_pages_type_updated"));
    assert.ok(claimIndexes.some((index) => index.name === "idx_claims_page"));
    assert.ok(edgeIndexes.some((index) => index.name === "idx_edges_to"));
    assert.ok(sourceIndexes.some((index) => index.name === "idx_sources_created"));
    assert.ok(eventIndexes.some((index) => index.name === "idx_events_created"));
  } finally {
    database.close();
  }
});

test("UI knowledge library is server-paginated without loading every compiled page", () => {
  const config = loadConfig(brainHome);
  const writable = new Store(config, { readOnly: false });
  writable.initialize();
  const database = writable.connect();
  try {
    const insert = database.prepare(
      `INSERT INTO pages(
         slug,page_type,title,aliases_json,summary,body,memory_scope,retention,
         retention_until,validity_scope,status,confidence,tags_json,sources_json,
         content_hash,generation_id,created_at,updated_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (let index = 0; index < 125; index += 1) {
      const slug = `paged-knowledge-${String(index).padStart(3, "0")}`;
      const updated = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
      insert.run(
        slug, "learning-note", `Paged knowledge ${index}`, "[]", `Summary ${index}`, `Body ${index}`,
        "workspace", "durable", "", "test", "verified", 0.9, "[]", "[]",
        `hash-${index}`, "gen-ts-test", updated, updated,
      );
    }
  } finally {
    database.close();
  }
  const store = new Store(config, { readOnly: true });
  const first = pagesPayload(store, null, 60, 0) as { pages: Array<{ slug: string }>; total: number; has_more: boolean; next_cursor: string };
  const second = pagesPayload(store, null, 60, 0, first.next_cursor) as { pages: Array<{ slug: string }>; total: number; has_more: boolean; next_cursor: string };
  const third = pagesPayload(store, null, 60, 0, second.next_cursor) as { pages: Array<{ slug: string }>; total: number; has_more: boolean };
  assert.equal(first.total, 126);
  assert.equal(first.pages.length, 60);
  assert.equal(second.pages.length, 60);
  assert.equal(third.pages.length, 6);
  assert.equal(first.has_more, true);
  assert.equal(third.has_more, false);
  assert.equal(new Set([...first.pages, ...second.pages, ...third.pages].map((page) => page.slug)).size, 126);
});

test("indexed search only materializes bounded candidate pages", () => {
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  ensureSemanticIndex(store);
  (store as unknown as { currentPages: () => never }).currentPages = () => { throw new Error("unexpected full PageRecord scan"); };
  (store as unknown as { currentWikiPages: () => never }).currentWikiPages = () => { throw new Error("unexpected full WikiPage scan"); };
  const result = search(store, "发布失败端口", { record: false, limit: 5 });
  assert.equal(result.pages[0]?.slug, "release-runbook");
});

test("semantic candidate window stays bounded independently of corpus size", () => {
  assert.equal(semanticCandidateWindow(undefined, 10), 800);
  assert.equal(semanticCandidateWindow(100_000, 10), 2_000);
  assert.equal(semanticCandidateWindow(5, 30), 600);
  assert.equal(semanticCandidateWindow(100_000, 10_000), 2_000);
  assert.equal(pageRankingLimit(undefined, 1), 12);
  assert.equal(pageRankingLimit(800, 30), 30);
  for (const configured of [20, 85, 500]) {
    const rerank = pageRankingLimit(configured, 1);
    assert.equal(semanticCandidateWindow(configured, rerank), semanticCandidateWindow(configured, 1));
  }
});

test("global npm installation does not invoke a build lifecycle", () => {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const manifest = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  assert.equal(manifest.scripts?.prepare, undefined);
});

test("Codex receives strict response schemas without changing the canonical contracts", () => {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const schemaDirectory = join(repositoryRoot, "src", "brainwiki", "resources", "schema");
  const visit = (node: unknown, trail: string, filename: string): void => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    const current = node as Record<string, unknown>;
    if (current.properties && typeof current.properties === "object" && !Array.isArray(current.properties)) {
      const properties = Object.keys(current.properties as Record<string, unknown>).sort();
      const required = Array.isArray(current.required) ? current.required.map(String).sort() : [];
      assert.deepEqual(required, properties, `${filename} ${trail} must require every declared property`);
      assert.equal(current.additionalProperties, false, `${filename} ${trail} must reject undeclared properties`);
    }
    for (const [key, value] of Object.entries(current)) visit(value, `${trail}.${key}`, filename);
  };
  for (const filename of readdirSync(schemaDirectory).filter((name) => name.endsWith(".schema.json"))) {
    const canonical = JSON.parse(readFileSync(join(schemaDirectory, filename), "utf8")) as Record<string, unknown>;
    visit(codexStrictResponseSchema(canonical), "$", filename);
  }
  const canonicalAnalysis = JSON.parse(readFileSync(join(schemaDirectory, "analysis.schema.json"), "utf8")) as any;
  const strictAnalysis = codexStrictResponseSchema(canonicalAnalysis) as any;
  assert.equal(canonicalAnalysis.properties.durable_items.items.required.includes("memory_scope"), false, "the stored contract remains backward compatible");
  assert.equal(strictAnalysis.properties.durable_items.items.required.includes("memory_scope"), true);
  assert.deepEqual(strictAnalysis.properties.durable_items.items.properties.memory_scope.type, ["string", "null"]);
  assert.equal(strictAnalysis.properties.durable_items.items.properties.memory_scope.enum.includes(null), true);
  assert.equal(strictAnalysis.properties.durable_items.items.properties.evidence.items.required.includes("observation_id"), true);
  assert.deepEqual(strictAnalysis.properties.durable_items.items.properties.evidence.items.properties.observation_id.type, ["string", "null"]);
});

test("Codex optional null placeholders become omissions without weakening canonical validation", async () => {
  const schema = {
    type: "object", required: ["required", "entries"], additionalProperties: false,
    properties: {
      required: { type: "string" }, optional: { type: "string" },
      nullable: { type: ["string", "null"] },
      entries: { type: "array", items: { type: "object", required: ["title"], properties: { title: { type: "string" }, scope: { type: "string", enum: ["workspace"] } } } },
    },
  };
  const response = { required: "kept", optional: null, nullable: null, entries: [{ title: "kept", scope: null }] };
  assert.deepEqual(canonicalCodexResponse(response, schema), { required: "kept", nullable: null, entries: [{ title: "kept" }] });
  assert.equal(response.optional, null, "the provider response is not mutated");
  assert.deepEqual(canonicalCodexResponse({ required: null, extra: null }, schema), { required: null, extra: null }, "required and undeclared nulls must still fail validation");
  const canonical = { type: "object", required: ["required"], additionalProperties: false, properties: { required: { type: "string" }, optional: { type: "string" } } };
  mkdirSync(join(brainHome, "schema"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "schema", "optional.schema.json"), JSON.stringify(canonical));
  const fake = join(workspace, "optional-codex.mjs");
  writeFileSync(fake, `#!/usr/bin/env node\nimport {writeFileSync} from 'node:fs';const args=process.argv.slice(2);writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify({required:'kept',optional:null}));`, { mode: 0o700 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "codex" };
  config.codex = { executable: fake };
  const result = await new AgentRunner(config).run("doctor", "probe", "optional.schema.json", { validate: value => {
    assert.deepEqual(value, { required: "kept" }, "normalization must happen before the canonical validator");
  } });
  assert.deepEqual(result, { required: "kept" });
});

test("global npm repair removes only an exact dangling Business Wiki install", () => {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const script = join(repositoryRoot, "scripts", "repair-global-install.mjs");
  const prefix = join(workspace, "broken-global-prefix");
  const scope = join(prefix, "lib", "node_modules");
  const packagePath = join(scope, "business-wiki-oss");
  const bin = join(prefix, "bin", "business-wiki-oss");
  mkdirSync(scope, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(bin), { recursive: true, mode: 0o700 });
  writeFileSync(join(scope, "keep-me"), "unrelated", { mode: 0o600 });
  symlinkSync(join(workspace, "deleted-npm-git-clone"), packagePath);
  symlinkSync("../lib/node_modules/business-wiki-oss/bin/business-wiki-oss.mjs", bin);

  const preview = spawnSync(process.execPath, [script, "--prefix", prefix], { encoding: "utf8" });
  assert.equal(preview.status, 0, preview.stderr);
  const plan = JSON.parse(preview.stdout) as { safe_to_apply: boolean; removals: string[] };
  assert.equal(plan.safe_to_apply, true);
  assert.deepEqual(plan.removals, [bin, packagePath]);

  const apply = spawnSync(process.execPath, [script, "--prefix", prefix, "--apply"], { encoding: "utf8" });
  assert.equal(apply.status, 0, apply.stderr);
  assert.throws(() => lstatSync(bin));
  assert.throws(() => lstatSync(packagePath));
  assert.equal(readFileSync(join(scope, "keep-me"), "utf8"), "unrelated");
});

test("global npm repair refuses to delete a real installed package directory", () => {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const script = join(repositoryRoot, "scripts", "repair-global-install.mjs");
  const prefix = join(workspace, "valid-global-prefix");
  const packagePath = join(prefix, "lib", "node_modules", "business-wiki-oss");
  mkdirSync(packagePath, { recursive: true, mode: 0o700 });
  writeFileSync(join(packagePath, "package.json"), JSON.stringify({ name: "business-wiki-oss" }), { mode: 0o600 });
  const apply = spawnSync(process.execPath, [script, "--prefix", prefix, "--apply"], { encoding: "utf8" });
  assert.equal(apply.status, 2, apply.stderr);
  assert.equal(existsSync(join(packagePath, "package.json")), true);
});

test("legacy packaged TraeX model pins migrate once to the provider default", () => {
  const document: Record<string, unknown> = {
    traex: {
      legacy_default_models: ["example/automatic-long", "example/automatic"],
      roles: {
        doctor: { preferred_models: ["example/automatic-long", "example/automatic"] },
        extractor: { preferred_models: ["custom/model"] },
      },
    },
  };
  const changed = migrateLegacyTraexModelPins(document);
  assert.deepEqual(changed, ["traex.roles.doctor.preferred_models"]);
  const roles = ((document.traex as Record<string, unknown>).roles as Record<string, { preferred_models: string[] }>);
  assert.deepEqual(roles.doctor!.preferred_models, []);
  assert.deepEqual(roles.extractor!.preferred_models, ["custom/model"]);
  roles.doctor!.preferred_models = ["example/automatic"];
  assert.deepEqual(migrateLegacyTraexModelPins(document), []);
  assert.deepEqual(roles.doctor!.preferred_models, ["example/automatic"]);
});

test("TypeScript retrieval, brief, and value loop share the existing schema", () => {
  const config = loadConfig(brainHome);
  const writable = new Store(config, { readOnly: false });
  const result = search(writable, "发布失败端口", {
    record: true,
    filters: { environment: "prod", version: "v1" },
    frontend: "ts-test",
    cwd: workspace,
  });
  assert.equal(result.pages[0]?.slug, "release-runbook");
  assert.ok(result.trace_id);
  const brief = buildBrief(writable, "发布失败", { record: true, filters: { environment: "prod" } });
  assert.match(brief.markdown, /发布排障手册/);
  assert.ok(brief.markdown.includes(`Trace: ${brief.trace_id}`));
  const report = knowledgeValueReport(new Store(config, { readOnly: true }), 30);
  assert.equal(report.query_count, 2);
  assert.equal(report.reused_page_count, 1);
  assert.equal(report.recent_traces.length, 2);
  const briefTrace = report.recent_traces.find((trace) => trace.mode === "brief");
  assert.ok(briefTrace);
  assert.equal(briefTrace.pages[0]?.slug, "release-runbook");
  assert.equal(briefTrace.sources[0]?.id, "src-test");
});

test("TypeScript value loop converts useful real traces into review-gated evaluation candidates", () => {
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const result = search(store, "发布失败端口", { record: true, frontend: "ts-eval", cwd: workspace });
  assert.ok(result.trace_id);
  store.recordFeedback(result.trace_id, "useful", "matched the real procedure");
  const candidates = goldCandidatesFromTraces(store, 30) as { review_required: boolean; cases: Array<{ expected_top1: string }> };
  assert.equal(candidates.review_required, true);
  assert.equal(candidates.cases[0]?.expected_top1, "release-runbook");
  const scoped = search(store, "发布失败端口", { record: true, filters: { environment: "prod" }, frontend: "ts-eval", cwd: workspace });
  store.recordFeedback(scoped.trace_id!, "useful");
  assert.equal((goldCandidatesFromTraces(store).cases as unknown[]).length, 2);
  store.recordFeedback(result.trace_id, "incorrect", "newer correction");
  const remaining = goldCandidatesFromTraces(store).cases as { filters: unknown }[];
  assert.deepEqual(remaining.map(item => item.filters), [{ environment: "prod" }]);
  const report = evaluate(store, {
    version: 1,
    name: "runtime trace eval",
    gates: {
      retrieval_hit_at_5: 1,
      retrieval_hit_at_10: 1,
      retrieval_top1_accuracy: 1,
      retrieval_max_rank_pass_rate: 1,
      claim_citation_coverage: 0,
      claim_evidence_resolvability: 0,
      fully_supported_claim_rate: 0,
      page_citation_resolvability: 0,
      require_health: false,
    },
    cases: [{ id: "release", query: "发布失败端口", expected_any: ["release-runbook"], expected_all: [], expected_top1: "release-runbook", max_rank: 1 }],
  });
  assert.equal(report.passed, true, JSON.stringify(report, null, 2));
});

test("knowledge value requires explicit feedback and counts the latest judgment per query in the selected period", () => {
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const first = search(store, "发布失败", { record: true, cwd: workspace }).trace_id!;
  store.recordFeedback(first, "incorrect", "possible conversation correction", "hook-auto");
  let report = knowledgeValueReport(store, 30);
  assert.equal(report.feedback_count, 0);
  assert.equal(report.useful_rate, null);
  assert.equal(report.automatic_feedback_count, 1);
  assert.equal(report.recent_feedback.length, 0);
  assert.equal(report.recent_misses.length, 0);
  assert.equal(report.recent_corrections[0]?.query_id, first);

  store.recordFeedback(first, "unhelpful", "initial rating", "ui");
  report = knowledgeValueReport(store, 30);
  assert.equal(report.feedback_count, 1);
  assert.equal(report.useful_rate, 0);
  store.recordFeedback(first, "useful", "updated rating", "ui");
  const second = search(store, "端口", { record: true, cwd: workspace }).trace_id!;
  store.recordFeedback(second, "outdated", "explicitly outdated", "ts-cli");
  const old = search(store, "历史检索", { record: true, cwd: workspace }).trace_id!;
  store.recordFeedback(old, "useful", "recent feedback on an old query", "ui");
  const database = store.connect();
  try {
    database.prepare("UPDATE query_log SET created_at=? WHERE id=?")
      .run(new Date(Date.now() - 60 * 86_400_000).toISOString(), old);
    // Equal timestamps still resolve to the last appended explicit judgment.
    database.prepare("UPDATE query_feedback SET created_at=? WHERE query_id=?")
      .run(new Date().toISOString(), first);
  } finally { database.close(); }
  report = knowledgeValueReport(store, 30);
  assert.equal(report.query_count, 2);
  assert.equal(report.feedback_count, 2);
  assert.deepEqual(report.feedback, { useful: 1, outdated: 1 });
  assert.equal(report.useful_rate, 0.5);
  assert.equal(report.recent_feedback.length, 2);
  assert.equal(report.recent_feedback.some(row => row.query_id === old), false);
});

test("zero recall means neither knowledge pages nor raw sources were selected", () => {
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const record = (resultSlugs: string[], sourceIds: string[]) => store.recordQuery({
    query: "recall fixture", resultSlugs, sourceIds, durationMs: 1, mode: "brief", filters: {},
  });
  record(["release-runbook"], []);
  record([], ["src-test"]);
  const empty = record([], []);
  const report = knowledgeValueReport(store, 30);
  assert.equal(report.query_count, 3);
  assert.equal(report.no_result_count, 1);
  assert.equal(report.no_result_rate, 1 / 3);
  assert.equal(report.reused_page_count, 1);
  assert.equal(report.recent_misses[0]?.query_id, empty);
  assert.equal(report.useful_rate, null);
});

test("automatic corrections use the event time and exact cwd without walking backwards through older queries", () => {
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const now = Date.now();
  const record = (cwd: string, minutesAgo: number) => {
    const id = store.recordQuery({ query: "correction fixture", resultSlugs: ["release-runbook"], sourceIds: [], durationMs: 1, mode: "brief", filters: {}, cwd });
    const db = store.connect();
    try { db.prepare("UPDATE query_log SET created_at=? WHERE id=?").run(new Date(now - minutesAgo * 60_000).toISOString(), id); }
    finally { db.close(); }
    return id;
  };
  record(workspace, 120);
  const latest = record(workspace, 60);
  record(workspace, -60); // A newer query may already exist when an older event is imported.
  record(join(workspace, "other-project"), 50);
  record("", 50);
  const eventAt = new Date(now - 45 * 60_000).toISOString();
  assert.equal(store.markRecentQueryCorrected(workspace, eventAt)?.query_id, latest);
  assert.equal(store.markRecentQueryCorrected(workspace, eventAt), null);
  assert.equal(store.markRecentQueryCorrected(workspace, new Date(now - 180 * 60_000).toISOString()), null);
  assert.equal(store.markRecentQueryCorrected("", eventAt), null);
  const report = knowledgeValueReport(store, 30);
  assert.equal(report.automatic_feedback_count, 1);
  assert.equal(report.feedback_count, 0);
});

test("compiled TypeScript CLI is the primary read path", () => {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const cli = join(repositoryRoot, "runtime", "dist", "src", "cli.js");
  const result = spawnSync(process.execPath, [cli, "--brain-home", brainHome, "search", "发布失败", "--no-record"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as { pages: Array<{ slug: string }> };
  assert.equal(payload.pages[0]?.slug, "release-runbook");
});

test("compiled CLI manages generic Agent environment and rejects retired proxy commands", () => {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const cli = join(repositoryRoot, "runtime", "dist", "src", "cli.js");
  const set = spawnSync(process.execPath, [cli, "--brain-home", brainHome, "agent", "env", "set", "--scope", "codex", "--name", "HTTPS_PROXY", "--stdin", "--plain"], {
    cwd: repositoryRoot,
    encoding: "utf8",
    input: "http://cli-proxy.example.test:8118\n",
  });
  assert.equal(set.status, 0, set.stderr);
  assert.equal(set.stdout.includes("cli-proxy.example.test"), false);
  const status = spawnSync(process.execPath, [cli, "--brain-home", brainHome, "agent", "env", "status"], { cwd: repositoryRoot, encoding: "utf8" });
  assert.equal(status.status, 0, status.stderr);
  const payload = JSON.parse(status.stdout) as { scopes: { codex: { variables: Array<{ name: string }> } } };
  assert.deepEqual(payload.scopes.codex.variables.map((item) => item.name), ["HTTPS_PROXY"]);
  const retired = spawnSync(process.execPath, [cli, "--brain-home", brainHome, "agent", "--sync-proxy"], { cwd: repositoryRoot, encoding: "utf8" });
  assert.notEqual(retired.status, 0);
  assert.match(retired.stderr, /unrecognized agent arguments/);
});

test("TypeScript feedback and Runbook outcomes use the shared tables", () => {
  const config = loadConfig(brainHome);
  const writable = new Store(config, { readOnly: false });
  writable.initialize();
  const result = search(writable, "发布失败", { record: true, cwd: workspace, frontend: "ts-test" });
  assert.ok(result.trace_id);
  const feedback = writable.recordFeedback(result.trace_id, "useful");
  assert.equal(feedback.rating, "useful");
  const outcome = writable.recordRunbookOutcome("release-runbook", "success", "prod", "worked");
  assert.equal(outcome.outcome, "success");
  const report = knowledgeValueReport(new Store(config, { readOnly: true }), 30);
  assert.equal(report.feedback.useful, 1);
});

test("UI Runbook listing uses direct page metadata and preserves outcomes", () => {
  const config = loadConfig(brainHome);
  const writable = new Store(config, { readOnly: false });
  writable.initialize();
  writable.recordRunbookOutcome("release-runbook", "success", "prod", "worked");
  const report = listRunbooks(new Store(config, { readOnly: true }), 20) as {
    query: string;
    runbooks: Array<{ slug: string; outcomes: Record<string, number> }>;
  };
  assert.equal(report.query, "");
  assert.equal(report.runbooks[0]?.slug, "release-runbook");
  assert.equal(report.runbooks[0]?.outcomes.success, 1);
});

test("TypeScript Hook spools an event accepted by the TypeScript importer", () => {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const cli = join(repositoryRoot, "runtime", "dist", "src", "cli.js");
  const registry = join(workspace, "instances.json");
  writeFileSync(
    registry,
    JSON.stringify({
      version: 1,
      instances: [
        {
          active: true,
          instance_id: "ts-test-instance",
          workspace_id: "ts-test",
          workspace_root: workspace,
          brain_home: brainHome,
        },
      ],
    }),
    { mode: 0o600 },
  );
  const hook = spawnSync(
    process.execPath,
    [cli, "hook", "--event", "UserPromptSubmit", "--agent", "codex"],
    {
      cwd: workspace,
      input: JSON.stringify({ cwd: workspace, session_id: "session-1", prompt: "remember this" }),
      encoding: "utf8",
      env: { ...process.env, BUSINESS_WIKI_OSS_REGISTRY: registry },
    },
  );
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(readdirSync(join(brainHome, "state", "event-spool")).filter((name) => name.endsWith(".json")).length, 1);
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const imported = importEventSpool(config, store);
  assert.equal(imported.inserted, 1);
});

test("TypeScript Agent adapter enforces ephemeral structured execution", async () => {
  const fakeAgent = join(workspace, "fake-agent.mjs");
  writeFileSync(
    fakeAgent,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const output = args[args.indexOf("--output-last-message") + 1];
const modelIndex=args.indexOf("--model");
process.stderr.write(process.env.HTTPS_PROXY||"");
writeFileSync(output, JSON.stringify({ok:true, internal:process.env.BUSINESS_WIKI_OSS_BRAIN_INTERNAL, ephemeral:args.includes("--ephemeral"), sandbox:args[args.indexOf("--sandbox") + 1], ignores_user_config:args.includes("--ignore-user-config"), model:modelIndex>=0?args[modelIndex+1]:null, proxy:process.env.HTTPS_PROXY||null}));
`,
    { mode: 0o700 },
  );
  chmodSync(fakeAgent, 0o700);
  mkdirSync(join(brainHome, "schema"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "schema", "probe.schema.json"), "{}\n", { mode: 0o600 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "codex" };
  config.worker = { agent_timeout_seconds: 10 };
  config.codex = {
    executable: fakeAgent,
    required_environment: { BUSINESS_WIKI_OSS_BRAIN_INTERNAL: "1" },
    roles: { doctor: { reasoning_effort: "high", preferred_models: [] } },
  };
  const codexHome = join(workspace, "adapter-codex-home");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(codexHome, "config.toml"), 'model = "sample-reasoning"\n\n[mcp_servers.untrusted]\ncommand = "must-not-load"\n', { mode: 0o600 });
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  setAgentEnvironmentVariable(config, "codex", "HTTPS_PROXY", "http://proxy.example.test:8118", false);
  try {
    const response = await new AgentRunner(config).run("doctor", "return JSON", "probe.schema.json", {
      sensitive: true,
      validate: (value) => assert.equal(value.ok, true),
    });
    assert.equal(response.internal, "1");
    assert.equal(response.ephemeral, true);
    assert.equal(response.sandbox, "read-only");
    assert.equal(response.ignores_user_config, true);
    assert.equal(response.model, "sample-reasoning");
    assert.equal(response.proxy, "http://proxy.example.test:8118");
    const agentLog = readFileSync(join(brainHome, "logs", readdirSync(join(brainHome, "logs")).find((name) => name.endsWith(".json"))!), "utf8");
    assert.equal(agentLog.includes("proxy.example.test"), false);
    assert.match(agentLog, /REDACTED_AGENT_ENV/);
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
});

test("TraeX Agent adapter inherits the current CLI model and provider by default", async () => {
  const fakeAgent = join(workspace, "model-inheriting-traex.mjs");
  writeFileSync(
    fakeAgent,
    `#!/usr/bin/env node
import {writeFileSync} from "node:fs";
const args=process.argv.slice(2); const output=args[args.indexOf("--output-last-message")+1];
const configs=args.flatMap((value,index)=>value==="--config"?[args[index+1]]:[]);
const modelIndex=args.indexOf("--model");
writeFileSync(output,JSON.stringify({
  ok:true,
  message:"model selection captured",
  ignores_user_config:args.includes("--ignore-user-config"),
  forces_model_provider:configs.some((value)=>String(value).startsWith("model_provider=")),
  explicit_model:modelIndex>=0?args[modelIndex+1]:null,
  hooks_disabled:args.includes("hooks")
}));
`,
    { mode: 0o700 },
  );
  chmodSync(fakeAgent, 0o700);
  mkdirSync(join(brainHome, "schema"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "schema", "probe.schema.json"), "{}\n", { mode: 0o600 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "traex" };
  config.worker = { agent_timeout_seconds: 10 };
  config.traex = { executable: fakeAgent, roles: { doctor: { preferred_models: [] } } };
  const inherited = await new AgentRunner(config).run("doctor", "inherit current model", "probe.schema.json", { sensitive: true });
  assert.equal(inherited.ignores_user_config, false);
  assert.equal(inherited.forces_model_provider, false);
  assert.equal(inherited.explicit_model, null);
  assert.equal(inherited.hooks_disabled, true);

  config.traex = { executable: fakeAgent, roles: { doctor: { preferred_models: ["explicit/model"] } } };
  const overridden = await new AgentRunner(config).run("doctor", "use explicit override", "probe.schema.json", { sensitive: true });
  assert.equal(overridden.explicit_model, "explicit/model");
  assert.equal(overridden.forces_model_provider, false);
});

test("TraeX routing flag is user-controlled even with legacy default configuration", async () => {
  const fakeAgent = join(workspace, "environment-traex.mjs");
  writeFileSync(fakeAgent, `#!/usr/bin/env node
import {writeFileSync} from "node:fs";
const args=process.argv.slice(2);
writeFileSync(args[args.indexOf("--output-last-message")+1], JSON.stringify({
  relay: process.env.EXAMPLE_PROVIDER_RELAY_ENABLED ?? null
}));
`, { mode: 0o700 });
  mkdirSync(join(brainHome, "schema"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "schema", "probe.schema.json"), "{}\n", { mode: 0o600 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "traex" };
  config.worker = { agent_timeout_seconds: 10 };
  config.traex = {
    executable: fakeAgent,
    required_environment: { EXAMPLE_PROVIDER_RELAY_ENABLED: "1" },
  };
  const previous = process.env.EXAMPLE_PROVIDER_RELAY_ENABLED;
  const run = () => new AgentRunner(config).run("doctor", "capture environment", "probe.schema.json", { sensitive: true });
  try {
    delete process.env.EXAMPLE_PROVIDER_RELAY_ENABLED;
    assert.equal((await run()).relay, null);
    process.env.EXAMPLE_PROVIDER_RELAY_ENABLED = "inherited";
    assert.equal((await run()).relay, "inherited");
    setAgentEnvironmentVariable(config, "traex", "EXAMPLE_PROVIDER_RELAY_ENABLED", "0", false);
    assert.equal((await run()).relay, "0");
    setAgentEnvironmentVariable(config, "traex", "EXAMPLE_PROVIDER_RELAY_ENABLED", "1", false);
    assert.equal((await run()).relay, "1");
    removeAgentEnvironmentVariable(config, "traex", "EXAMPLE_PROVIDER_RELAY_ENABLED");
    delete process.env.EXAMPLE_PROVIDER_RELAY_ENABLED;
    assert.equal((await run()).relay, null);
  } finally {
    if (previous === undefined) delete process.env.EXAMPLE_PROVIDER_RELAY_ENABLED;
    else process.env.EXAMPLE_PROVIDER_RELAY_ENABLED = previous;
  }
});

test("Codex model inheritance reads only the user model while preserving isolated execution", async () => {
  const codexHome = join(workspace, "codex-home");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(codexHome, "config.toml"), 'model = "sample-reasoning"\nmodel_reasoning_effort = "max"\n\n[mcp_servers.unsafe]\ncommand = "should-not-load"\n', { mode: 0o600 });
  writeFileSync(join(codexHome, "models_cache.json"), JSON.stringify({ models: [{ slug: "sample-default", priority: 1, visibility: "list" }, { slug: "sample-reasoning", priority: 3, visibility: "list" }] }), { mode: 0o600 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "codex", models: { codex: { mode: "inherit" } } };
  config.codex = { executable: "codex", roles: { doctor: { preferred_models: [] } } };
  const inherited = agentModelSelection(config, "codex", "doctor", { ...process.env, CODEX_HOME: codexHome });
  assert.deepEqual(inherited.candidates, ["sample-reasoning"]);
  assert.equal(inherited.source, "user-config");
  assert.equal(inherited.model_provider, "openai");
  config.agent = { provider: "codex", models: { codex: { mode: "explicit", model: "sample-compact" } } };
  const explicit = agentModelSelection(config, "codex", "doctor", { ...process.env, CODEX_HOME: codexHome });
  assert.deepEqual(explicit.candidates, ["sample-compact"]);
  assert.equal(explicit.source, "business-wiki-oss");
  config.agent = { provider: "codex", models: { codex: { mode: "inherit" } } };
  config.codex = { executable: "codex", roles: { doctor: { preferred_models: ["sample-default"] } } };
  const role = agentModelSelection(config, "codex", "doctor", { ...process.env, CODEX_HOME: codexHome });
  assert.deepEqual(role.candidates, ["sample-default"]);
  assert.equal(role.source, "role-override");
  config.agent = { provider: "codex", models: { codex: { mode: "inherit" } } };
  writeFileSync(join(codexHome, "config.toml"), "", { mode: 0o600 });
  config.codex = { executable: "codex", roles: { doctor: { preferred_models: [] } } };
  const builtIn = agentModelSelection(config, "codex", "doctor", { ...process.env, CODEX_HOME: codexHome });
  assert.deepEqual(builtIn.candidates, ["default"]);
  assert.equal(builtIn.effective_model, "sample-default");
  assert.equal(builtIn.source, "agent-default");
});

test("Agent environment variables are scoped, redact values, and protect runtime invariants", async () => {
  const config = loadConfig(brainHome);
  const legacy = join(brainHome, "state", "agent-environment.json");
  writeFileSync(legacy, JSON.stringify({ format: 1, variables: { HTTPS_PROXY: "http://retired.example.test:8118" } }), { mode: 0o600 });
  setAgentEnvironmentVariables(config, "common", [
    { name: "HTTPS_PROXY", value: "http://user:password@proxy.example.test:8118", secret: true },
    { name: "NO_PROXY", value: "127.0.0.1,localhost", secret: false },
  ]);
  assert.equal(existsSync(legacy), false);
  setAgentEnvironmentVariable(config, "codex", "CUSTOM_MODEL_ROUTE", "codex-only", false);
  const resolvedCodex = await resolveAgentEnvironment(config, "codex", { BASE: "kept" });
  assert.equal(resolvedCodex.environment.BASE, "kept");
  assert.equal(resolvedCodex.environment.HTTPS_PROXY, "http://user:password@proxy.example.test:8118");
  assert.equal(resolvedCodex.environment.NO_PROXY, "127.0.0.1,localhost");
  assert.equal(resolvedCodex.environment.CUSTOM_MODEL_ROUTE, "codex-only");
  const resolvedTraex = await resolveAgentEnvironment(config, "traex", {});
  assert.equal(resolvedTraex.environment.HTTPS_PROXY, "http://user:password@proxy.example.test:8118");
  assert.equal(resolvedTraex.environment.CUSTOM_MODEL_ROUTE, undefined);
  const status = agentEnvironmentStatus(config) as { configured: boolean; scopes: Record<string, { variables: Array<{ name: string; secret: boolean }> }> };
  assert.equal(status.configured, true);
  assert.deepEqual(status.scopes.common?.variables.map((variable) => variable.name), ["HTTPS_PROXY", "NO_PROXY"]);
  assert.equal(status.scopes.common?.variables[0]?.secret, true);
  assert.equal(status.scopes.common?.variables[1]?.secret, false);
  assert.equal(JSON.stringify(status).includes("password"), false);
  assert.equal(JSON.stringify(agentEnvironmentStatus(config, true)).includes("password"), true);
  assert.throws(
    () => setAgentEnvironmentVariables(config, "common", [
      { name: "DUPLICATE", value: "first" },
      { name: "DUPLICATE", value: "second" },
    ]),
    /duplicate Agent environment variable/,
  );
  const afterRejectedBatch = agentEnvironmentStatus(config) as { scopes: Record<string, { variables: Array<{ name: string }> }> };
  assert.deepEqual(afterRejectedBatch.scopes.common?.variables.map((variable) => variable.name), ["HTTPS_PROXY", "NO_PROXY"]);
  assert.throws(() => setAgentEnvironmentVariable(config, "codex", "BUSINESS_WIKI_OSS_BRAIN_INTERNAL", "0"), /reserved/);
  assert.throws(() => setAgentEnvironmentVariable(config, "codex", "LD_PRELOAD", "/tmp/inject.so"), /reserved/);
  removeAgentEnvironmentVariable(config, "codex", "CUSTOM_MODEL_ROUTE");
  const cleared = clearAgentEnvironmentScope(config, "common") as { configured: boolean };
  assert.equal(cleared.configured, false);
});

test("Agent environment resolver is executed without a shell and exposes only variable names", async () => {
  const config = loadConfig(brainHome);
  const resolver = join(workspace, "agent-environment-resolver.mjs");
  writeFileSync(resolver, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({version:1,environment:{DYNAMIC_ROUTE:"ready",HTTPS_PROXY:"http://resolver.example.test:8118"}}));\n`, { mode: 0o700 });
  chmodSync(resolver, 0o700);
  setAgentEnvironmentVariable(config, "common", "STATIC_ROUTE", "common", false);
  setAgentEnvironmentResolver(config, "codex", resolver, ["literal;not-shell"], 5);
  setAgentEnvironmentVariable(config, "codex", "TEMP_ROUTE", "temporary", false);
  removeAgentEnvironmentVariable(config, "codex", "TEMP_ROUTE");
  assert.equal((await resolveAgentEnvironment(config, "codex", {})).environment.DYNAMIC_ROUTE, "ready");
  setAgentEnvironmentVariable(config, "codex", "TEMP_ROUTE", "temporary", false);
  clearAgentEnvironmentVariables(config, "codex");
  const afterClear = await resolveAgentEnvironment(config, "codex", {});
  assert.equal(afterClear.environment.TEMP_ROUTE, undefined);
  assert.equal(afterClear.environment.DYNAMIC_ROUTE, "ready");
  assert.equal(afterClear.environment.STATIC_ROUTE, "common");
  const tested = await testAgentEnvironment(config, "codex") as { ok: boolean; injected_keys: string[]; resolver_runs: Array<{ scope: string }> };
  assert.equal(tested.ok, true);
  assert.deepEqual(tested.injected_keys, ["DYNAMIC_ROUTE", "HTTPS_PROXY", "STATIC_ROUTE"]);
  assert.deepEqual(tested.resolver_runs.map((item) => item.scope), ["codex"]);
  assert.equal(JSON.stringify(tested).includes("resolver.example.test"), false);
  const resolutionStatus = agentEnvironmentStatus(config) as { last_resolution: { codex: { ok: boolean; current: boolean; source: string; injected_keys: string[] } } };
  assert.equal(resolutionStatus.last_resolution.codex.ok, true);
  assert.equal(resolutionStatus.last_resolution.codex.current, true);
  assert.equal(resolutionStatus.last_resolution.codex.source, "manual-test");
  assert.deepEqual(resolutionStatus.last_resolution.codex.injected_keys, ["DYNAMIC_ROUTE", "HTTPS_PROXY", "STATIC_ROUTE"]);
  assert.equal(JSON.stringify(resolutionStatus.last_resolution.codex).includes("resolver.example.test"), false);
  const resolved = await resolveAgentEnvironment(config, "codex", {});
  assert.equal(resolved.environment.DYNAMIC_ROUTE, "ready");
  assert.equal(resolved.environment.STATIC_ROUTE, "common");
  writeFileSync(resolver, `#!${process.execPath}\nprocess.stdout.write('\\x1b]2;title\\x07' + JSON.stringify({version:1,environment:{}}));\n`, { mode: 0o700 });
  await assert.rejects(testAgentEnvironment(config, "codex"), /stdout must contain only the JSON object/);
  clearAgentEnvironmentResolver(config, "codex");
  const after = await resolveAgentEnvironment(config, "codex", {});
  assert.equal(after.environment.DYNAMIC_ROUTE, undefined);
  const unsafe = join(workspace, "unsafe-resolver.mjs");
  writeFileSync(unsafe, "#!/usr/bin/env node\n", { mode: 0o722 });
  chmodSync(unsafe, 0o722);
  assert.throws(() => setAgentEnvironmentResolver(config, "codex", unsafe), /group\/world writable/);
});

test("Agent execution cooperatively yields to a higher-priority Business Wiki update", async () => {
  const fakeAgent = join(workspace, "preemptible-agent.mjs");
  const startedMarker = join(workspace, "preemptible-agent.started");
  const terminatedMarker = join(workspace, "preemptible-agent.terminated");
  writeFileSync(
    fakeAgent,
    `#!/usr/bin/env node
import {writeFileSync} from "node:fs";
const started=${JSON.stringify(startedMarker)}; const terminated=${JSON.stringify(terminatedMarker)};
process.on("SIGTERM",()=>{writeFileSync(terminated,"yes");process.exit(0);});
writeFileSync(started,String(process.pid));
setTimeout(()=>process.exit(0),30_000);
`,
    { mode: 0o700 },
  );
  chmodSync(fakeAgent, 0o700);
  mkdirSync(join(brainHome, "schema"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "schema", "probe.schema.json"), "{}\n", { mode: 0o600 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "codex" };
  config.worker = { agent_timeout_seconds: 30 };
  config.codex = { executable: fakeAgent, roles: { doctor: { preferred_models: [] } } };
  const previousMachineHome = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(workspace, "agent-preemption-machine");
  const running = new AgentRunner(config).run("doctor", "probe", "probe.schema.json");
  const markerDeadline = Date.now() + 3_000;
  while (!existsSync(startedMarker) && Date.now() < markerDeadline) await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  assert.equal(existsSync(startedMarker), true, "fake Agent did not start");
  const intent = beginUpdateIntent();
  const started = Date.now();
  try {
    await assert.rejects(running, (error: unknown) => isUpdatePreempted(error));
    assert.ok(Date.now() - started < 4_000, "Agent preemption exceeded the graceful termination window");
    assert.equal(existsSync(terminatedMarker), true);
    const { doctor } = JSON.parse(readFileSync(join(brainHome, "state", "model-health.json"), "utf8"));
    assert.equal(doctor.last_outcome, "interrupted");
    assert.equal(doctor.invocations, 1);
    assert.equal(doctor.interrupted_invocations, 1);
    assert.equal(doctor.failed_invocations, 0, "update preemption must not count as a model failure");
    assert.equal(doctor.last_failure_at, undefined);
    assert.equal(doctor.last_success_at, undefined);
  } finally {
    clearUpdateIntent(intent);
    if (previousMachineHome === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
    else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = previousMachineHome;
  }
});

test("auto Agent provider falls back from a failing TraeX to Codex", async () => {
  const failing = join(workspace, "failing-traex.mjs");
  writeFileSync(failing, "#!/usr/bin/env node\nprocess.stderr.write('provider unavailable');process.exit(1);\n", { mode: 0o700 });
  chmodSync(failing, 0o700);
  const working = join(workspace, "working-codex.mjs");
  writeFileSync(
    working,
    `#!/usr/bin/env node
import {writeFileSync} from "node:fs";
const args=process.argv.slice(2); const output=args[args.indexOf("--output-last-message")+1];
writeFileSync(output,JSON.stringify({ok:true,message:"codex fallback"}));
`,
    { mode: 0o700 },
  );
  chmodSync(working, 0o700);
  mkdirSync(join(brainHome, "schema"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "schema", "probe.schema.json"), JSON.stringify({ type: "object", required: ["ok", "message"] }), { mode: 0o600 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "auto" };
  config.worker = { agent_timeout_seconds: 5 };
  config.traex = { executable: failing, roles: { doctor: { preferred_models: [] } } };
  config.codex = { executable: working, roles: { doctor: { preferred_models: [] } } };
  const response = await new AgentRunner(config).run("doctor", "probe", "probe.schema.json", { validate: (value) => assert.equal(value.ok, true) });
  assert.equal(response.message, "codex fallback");
});

test("systemic Agent authentication failures open a bounded provider circuit", async () => {
  const counter = join(workspace, "auth-failure-agent.count");
  const failing = join(workspace, "auth-failure-agent.mjs");
  writeFileSync(
    failing,
    `#!/usr/bin/env node
import {existsSync,readFileSync,writeFileSync} from "node:fs";
const counter=${JSON.stringify(counter)};const count=existsSync(counter)?Number(readFileSync(counter,"utf8")):0;
writeFileSync(counter,String(count+1));
process.stderr.write("401 Unauthorized: Invalid token");process.exit(1);
`,
    { mode: 0o700 },
  );
  chmodSync(failing, 0o700);
  mkdirSync(join(brainHome, "schema"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "schema", "probe.schema.json"), JSON.stringify({ type: "object" }), { mode: 0o600 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "traex" };
  config.worker = { agent_timeout_seconds: 5, provider_auth_cooldown_seconds: 60 };
  config.traex = { executable: failing, roles: { doctor: { preferred_models: [] } } };
  await assert.rejects(new AgentRunner(config).run("doctor", "probe", "probe.schema.json"), /Invalid token/);
  const status = providerCircuitStatus(config) as { traex: { status: string; category: string } };
  assert.equal(status.traex.status, "cooling-down");
  assert.equal(status.traex.category, "agent-auth");
  await assert.rejects(
    new AgentRunner(config).run("doctor", "probe", "probe.schema.json"),
    (error: unknown) => error instanceof AgentProvidersCoolingDown,
  );
  assert.equal(readFileSync(counter, "utf8"), "1", "open circuit must suppress duplicate provider calls");
});

test("an invalid response schema opens a circuit instead of hammering Codex", async () => {
  const counter = join(workspace, "schema-failure-agent.count");
  const failing = join(workspace, "schema-failure-agent.mjs");
  writeFileSync(
    failing,
    `#!/usr/bin/env node
import {existsSync,readFileSync,writeFileSync} from "node:fs";
const counter=${JSON.stringify(counter)};const count=existsSync(counter)?Number(readFileSync(counter,"utf8")):0;
writeFileSync(counter,String(count+1));
process.stderr.write("invalid_json_schema: Invalid schema for response_format 'business_wiki': missing observation_id");process.exit(1);
`,
    { mode: 0o700 },
  );
  chmodSync(failing, 0o700);
  mkdirSync(join(brainHome, "schema"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "schema", "probe.schema.json"), JSON.stringify({ type: "object" }), { mode: 0o600 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "codex" };
  config.worker = { agent_timeout_seconds: 5, provider_schema_cooldown_seconds: 60 };
  config.codex = { executable: failing, roles: { doctor: { preferred_models: ["model-a", "model-b"] } } };
  await assert.rejects(new AgentRunner(config).run("doctor", "probe", "probe.schema.json"), /invalid_json_schema/);
  const status = providerCircuitStatus(config) as { codex: { status: string; category: string } };
  assert.equal(status.codex.status, "cooling-down");
  assert.equal(status.codex.category, "response-schema-invalid");
  assert.equal(providerFailureCategory("Invalid schema for response_format: observation_id is not required"), "response-schema-invalid");
  assert.equal(queueFailureCategory("Invalid schema for response_format: observation_id is not required").key, "response-schema-invalid");
  await assert.rejects(
    new AgentRunner(config).run("doctor", "probe", "probe.schema.json"),
    (error: unknown) => error instanceof AgentProvidersCoolingDown,
  );
  assert.equal(readFileSync(counter, "utf8"), "1", "open circuit must suppress duplicate schema requests");
});

test("failed Codex NDJSON stdout is converted into a safe actionable summary", async () => {
  const failing = join(workspace, "stdout-failure-codex.mjs");
  writeFileSync(
    failing,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({type:"turn.failed",error:{message:"temporary usage capacity unavailable"}})+"\\n");
process.exit(1);
`,
    { mode: 0o700 },
  );
  chmodSync(failing, 0o700);
  mkdirSync(join(brainHome, "schema"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "schema", "probe.schema.json"), JSON.stringify({ type: "object" }), { mode: 0o600 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "codex" };
  config.worker = { agent_timeout_seconds: 5 };
  config.codex = { executable: failing, roles: { doctor: { preferred_models: [] } } };
  await assert.rejects(new AgentRunner(config).run("doctor", "probe", "probe.schema.json"), /temporary usage capacity unavailable/);
  const log = readdirSync(join(brainHome, "logs")).filter((name) => name.endsWith(".json")).sort().at(-1)!;
  const payload = JSON.parse(readFileSync(join(brainHome, "logs", log), "utf8")) as { failure_summary: string; stderr: string };
  assert.equal(payload.failure_summary, "temporary usage capacity unavailable");
  assert.equal(payload.stderr, "");
});

test("TraeX fenced JSON is normalized before deterministic schema validation", async () => {
  const fenced = join(workspace, "fenced-traex.mjs");
  writeFileSync(
    fenced,
    `#!/usr/bin/env node
import {writeFileSync} from "node:fs";
const args=process.argv.slice(2); const output=args[args.indexOf("--output-last-message")+1];
writeFileSync(output,"\\x60\\x60\\x60json\\n{\\"ok\\":true,\\"message\\":\\"traex fenced\\"}\\n\\x60\\x60\\x60\\n\\nExplanation after the valid JSON block.");
`,
    { mode: 0o700 },
  );
  chmodSync(fenced, 0o700);
  mkdirSync(join(brainHome, "schema"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "schema", "probe.schema.json"), JSON.stringify({ type: "object", required: ["ok", "message"] }), { mode: 0o600 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "auto" };
  config.worker = { agent_timeout_seconds: 5 };
  config.traex = { executable: fenced, roles: { doctor: { preferred_models: [] } } };
  config.codex = { executable: join(workspace, "must-not-run-codex"), roles: { doctor: { preferred_models: [] } } };
  const response = await new AgentRunner(config).run("doctor", "probe", "probe.schema.json", {
    validate: (value) => assert.equal(value.ok, true),
  });
  assert.equal(response.message, "traex fenced");
});

test("multiple fenced Agent objects stay ambiguous and are rejected", async () => {
  const ambiguous = join(workspace, "ambiguous-traex.mjs");
  writeFileSync(
    ambiguous,
    `#!/usr/bin/env node
import {writeFileSync} from "node:fs";
const args=process.argv.slice(2); const output=args[args.indexOf("--output-last-message")+1];
writeFileSync(output,"\\x60\\x60\\x60json\\n{\\"ok\\":true,\\"message\\":\\"first\\"}\\n\\x60\\x60\\x60\\n\\x60\\x60\\x60json\\n{\\"ok\\":true,\\"message\\":\\"second\\"}\\n\\x60\\x60\\x60");
`,
    { mode: 0o700 },
  );
  chmodSync(ambiguous, 0o700);
  mkdirSync(join(brainHome, "schema"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "schema", "probe.schema.json"), JSON.stringify({ type: "object", required: ["ok", "message"] }), { mode: 0o600 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "traex" };
  config.worker = { agent_timeout_seconds: 5 };
  config.traex = { executable: ambiguous, roles: { doctor: { preferred_models: [] } } };
  await assert.rejects(
    new AgentRunner(config).run("doctor", "probe", "probe.schema.json", { validate: (value) => assert.equal(value.ok, true) }),
    /Agent output is not valid JSON/,
  );
});

test("TraeX retries one schema-invalid output before falling back to Codex", async () => {
  const retrying = join(workspace, "retrying-traex.mjs");
  const counter = join(workspace, "retrying-traex.count");
  writeFileSync(
    retrying,
    `#!/usr/bin/env node
import {existsSync,readFileSync,writeFileSync} from "node:fs";
const args=process.argv.slice(2); const output=args[args.indexOf("--output-last-message")+1];
const counter=${JSON.stringify(counter)}; const count=existsSync(counter)?Number(readFileSync(counter,"utf8")):0;
writeFileSync(counter,String(count+1));
writeFileSync(output,JSON.stringify(count===0?{ok:true,message:""}:{ok:true,message:"traex retry"}));
`,
    { mode: 0o700 },
  );
  chmodSync(retrying, 0o700);
  mkdirSync(join(brainHome, "schema"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "schema", "probe.schema.json"), JSON.stringify({ type: "object", required: ["ok", "message"] }), { mode: 0o600 });
  const config = loadConfig(brainHome);
  config.agent = { provider: "auto" };
  config.worker = { agent_timeout_seconds: 5 };
  config.traex = { executable: retrying, output_validation_retries: 1, roles: { doctor: { preferred_models: [] } } };
  config.codex = { executable: join(workspace, "must-not-run-codex"), roles: { doctor: { preferred_models: [] } } };
  const response = await new AgentRunner(config).run("doctor", "probe", "probe.schema.json", {
    validate: (value) => {
      if (String(value.message) === "") {
        const error = new Error("message must not be empty");
        error.name = "ValidationError";
        throw error;
      }
    },
  });
  assert.equal(response.message, "traex retry");
  assert.equal(readFileSync(counter, "utf8"), "2");
});
import { AgentProvidersCoolingDown, AgentRunner, canonicalCodexResponse, codexStrictResponseSchema, providerCircuitStatus } from "../src/agent.js";

function installCompilerResources(): void {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  cpSync(join(repositoryRoot, "src", "brainwiki", "resources", "schema"), join(brainHome, "schema"), {
    recursive: true,
  });
  cpSync(join(repositoryRoot, "src", "brainwiki", "resources", "prompts"), join(brainHome, "prompts"), {
    recursive: true,
  });
}

test("TypeScript Publisher writes a readable immutable Generation", () => {
  installCompilerResources();
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const proposal: WikiProposal = {
    decision: "publish",
    risk: "low",
    reason: "immutable publication",
    issues: [],
    pages: [
      {
        slug: "ts-published-knowledge",
        page_type: "learning-note",
        title: "TypeScript 发布知识",
        aliases: [],
        summary: "由 TypeScript 发布器写入",
        body: "# TypeScript 发布知识\n\n这条事实由不可变证据支持。",
        memory_scope: "learning",
        retention: "durable",
        retention_until: "",
        validity_scope: "test workspace",
        status: "verified",
        confidence: 0.95,
        tags: ["typescript", "generation"],
        links: [],
        claims: [
          {
            text: "TypeScript Publisher can publish the shared Generation format.",
            status: "verified",
            confidence: 0.95,
            evidence: [{ source_id: "src-test", locator: "guide.md:1" }],
          },
        ],
        sources: [{ source_id: "src-test", locator: "guide.md:1" }],
      },
    ],
  };
  const result = new Publisher(config, store).publish(proposal, "ts publisher compatibility test");
  assert.equal(result.published, true, JSON.stringify(result));
  const published = store.currentWikiPages().get("ts-published-knowledge");
  assert.equal(published?.claims[0]?.text, "TypeScript Publisher can publish the shared Generation format.");
  const history = store.connect();
  try {
    assert.equal(Number((history.prepare("SELECT COUNT(*) count FROM generation_page_map WHERE generation_id=?").get(String(result.generation_id)) as { count: number }).count), 2);
    assert.ok(Number((history.prepare("SELECT COUNT(*) count FROM page_objects").get() as { count: number }).count) >= 2);
    assert.equal(store.pagesForGeneration(String(result.generation_id)).size, 2);
  } finally {
    history.close();
  }
});

test("TypeScript Pipeline claims, reviews, publishes, and finishes source evidence", async () => {
  installCompilerResources();
  const config = loadConfig(brainHome);
  config.worker = {
    max_attempts: 3,
    base_retry_seconds: 1,
    adaptive_review: true,
    agent_timeout_seconds: 10,
  };
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const database = store.connect();
  database.prepare("UPDATE sources SET status='queued', processed_at=NULL, available_at=? WHERE id='src-test'").run("2000-01-01T00:00:00+00:00");
  database.close();
  const responses = [
    {
      summary: "one durable item",
      risk: "low",
      durable_items: [
        {
          kind: "learning-note",
          title: "发布检查",
          finding: "发布失败时检查端口",
          memory_scope: "learning",
          retention: "durable",
          retention_until: "",
          evidence: [{ source_id: "src-test", locator: "guide.md:1" }],
        },
      ],
      existing_pages_to_update: [],
      contradictions: [],
      ignored_material: [],
    },
    {
      decision: "publish",
      risk: "low",
      reason: "durable evidence",
      issues: [],
      pages: [
        {
          slug: "ts-pipeline-knowledge",
          page_type: "learning-note",
          title: "TS Pipeline Knowledge",
          aliases: [],
          summary: "TS compiler result",
          body: "TS compiler result",
          memory_scope: "learning",
          retention: "durable",
          retention_until: "",
          validity_scope: "test",
          status: "verified",
          confidence: 0.9,
          tags: ["typescript"],
          links: [],
          claims: [
            {
              text: "The TS pipeline compiled this evidence.",
              status: "verified",
              confidence: 0.9,
              evidence: [{ source_id: "src-test", locator: "guide.md:1" }],
            },
          ],
          sources: [{ source_id: "src-test", locator: "guide.md:1" }],
        },
      ],
    },
    {
      verdict: "accept",
      reason: "supported",
      unsupported_claims: [],
      conflicts: [],
      required_actions: [],
    },
  ];
  const fakeRunner = {
    async run(
      _role: string,
      _prompt: string,
      _schema: string,
      options: { validate?: (value: Record<string, unknown>) => void } = {},
    ): Promise<Record<string, unknown>> {
      const value = responses.shift();
      assert.ok(value, "unexpected Agent call");
      options.validate?.(value);
      return value;
    },
  } as unknown as AgentRunner;
  const rows = store.claimSources(1);
  assert.equal(rows.length, 1);
  const result = await new Pipeline(config, store, fakeRunner).processItems("sources", rows);
  assert.equal(result.published, true, JSON.stringify(result));
  assert.ok(store.currentWikiPages().has("ts-pipeline-knowledge"));
  assert.equal(store.queueCounts()["sources.done"], 1);
  assert.equal(responses.length, 0);
});

test("Adjudicator restores protected verified claims before validating its output", async () => {
  installCompilerResources();
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const existingPage: WikiProposal["pages"][number] = {
    slug: "protected-page",
    page_type: "learning-note",
    title: "Protected Page",
    aliases: [],
    summary: "Existing verified knowledge",
    body: "Existing verified knowledge",
    memory_scope: "learning",
    retention: "durable",
    retention_until: "",
    validity_scope: "test",
    status: "verified",
    confidence: 0.95,
    tags: ["protected"],
    links: [],
    claims: [{ text: "The verified claim must survive.", status: "verified", confidence: 0.95, evidence: [{ source_id: "src-test", locator: "guide.md:1" }] }],
    sources: [{ source_id: "src-test", locator: "guide.md:1" }],
  };
  new Publisher(config, store).publish(
    { decision: "publish", risk: "low", reason: "fixture", issues: [], pages: [existingPage] },
    "protected fixture",
  );
  const incomplete = {
    decision: "publish",
    risk: "low",
    reason: "add a successor fact",
    issues: [],
    pages: [{
      ...existingPage,
      summary: "Existing and successor knowledge",
      body: "Existing and successor knowledge",
      claims: [{ text: "A separately evidenced successor fact exists.", status: "verified", confidence: 0.9, evidence: [{ source_id: "src-test", locator: "guide.md:2" }] }],
    }],
  } as WikiProposal;
  const fakeRunner = {
    async run(
      role: string,
      _prompt: string,
      _schema: string,
      options: { validate?: (value: Record<string, unknown>) => void } = {},
    ): Promise<Record<string, unknown>> {
      assert.equal(role, "adjudicator");
      options.validate?.(incomplete as unknown as Record<string, unknown>);
      return incomplete as unknown as Record<string, unknown>;
    },
  } as unknown as AgentRunner;
  const result = await new Pipeline(config, store, fakeRunner).adjudicate(
    incomplete,
    { verdict: "revise", reason: "retain protected claims", unsupported_claims: [], conflicts: [], required_actions: [] },
    {},
    [],
  );
  assert.deepEqual(
    new Set(result.pages[0]?.claims.map((claim) => claim.text)),
    new Set(["The verified claim must survive.", "A separately evidenced successor fact exists."]),
  );
});

test("TypeScript Doctor performs bounded incremental semantic health", async () => {
  installCompilerResources();
  const config = loadConfig(brainHome);
  config.health = { max_prompt_chars: 100_000, max_prompt_tokens: 30_000, stale_processing_minutes: 60 };
  const store = new Store(config, { readOnly: false });
  store.initialize();
  new Publisher(config, store).publish(
    {
      decision: "publish",
      risk: "low",
      reason: "materialize generation",
      issues: [],
      pages: [{
        slug: "doctor-page",
        page_type: "learning-note",
        title: "Doctor Page",
        aliases: [],
        summary: "Semantic health fixture",
        body: "Semantic health fixture",
        memory_scope: "learning",
        retention: "durable",
        retention_until: "",
        validity_scope: "test",
        status: "verified",
        confidence: 0.9,
        tags: ["health"],
        links: [],
        claims: [{ text: "The semantic health fixture exists.", status: "verified", confidence: 0.9, evidence: [{ source_id: "src-test", locator: "guide.md:1" }] }],
        sources: [{ source_id: "src-test", locator: "guide.md:1" }],
      }],
    },
    "doctor fixture",
  );
  const fakeRunner = {
    async run(
      role: string,
      _prompt: string,
      _schema: string,
      options: { validate?: (value: Record<string, unknown>) => void } = {},
    ): Promise<Record<string, unknown>> {
      assert.equal(role, "doctor");
      const value = { decision: "noop", risk: "low", reason: "healthy", pages: [], issues: [] };
      options.validate?.(value);
      return value;
    },
  } as unknown as AgentRunner;
  const report = await new Doctor(config, store, fakeRunner).semantic(false);
  assert.equal(report.status, "healthy", JSON.stringify(report));
  assert.equal(report.decision, "noop");
  assert.equal((report.coverage as { total_pages: number }).total_pages, 2);
  assert.ok(store.latestHealth("semantic"));
});

test("semantic Doctor uses a reliability cap below the legacy context ceiling", () => {
  const config = loadConfig(brainHome);
  config.health = { max_prompt_chars: 700_000, max_prompt_tokens: 150_000 };
  assert.deepEqual(semanticPromptLimits(config, false), { chars: 96_000, tokens: 24_000 });
  assert.deepEqual(semanticPromptLimits(config, true), { chars: 144_000, tokens: 36_000 });
  config.health = { max_prompt_chars: 100_000, max_prompt_tokens: 30_000 };
  assert.deepEqual(semanticPromptLimits(config, false), { chars: 96_000, tokens: 24_000 });
});

// Fault injection is confined to a single connection to this test's disposable
// database. The Doctor must diagnose and repair using normal Store connections.
function breakFixtureSegment(store: Store, table: "pages_fts" | "sources_fts" | "unrelated_fts") {
  assert.equal(store.path, join(brainHome, "state", "wiki.db"));
  const fixture = new DatabaseSync(store.path, { defensive: false });
  try {
    const segment = fixture.prepare(`SELECT MAX(id) id FROM ${table}_data WHERE id>10`).get() as { id: number };
    assert.ok(Number.isSafeInteger(segment.id) && segment.id > 10);
    assert.equal(fixture.prepare(`UPDATE ${table}_data SET block=x'00' WHERE id=?`).run(segment.id).changes, 1);
    const messages = fixture.prepare("PRAGMA integrity_check").all().map(row => String(Object.values(row)[0]));
    assert.ok(
      messages.includes(`malformed inverted index for FTS5 table main.${table}`) ||
      messages.includes(`fts5: corruption found reading blob ${segment.id} from table "${table}"`),
      JSON.stringify(messages),
    );
  } finally {
    fixture.close();
  }
}

test("TypeScript Doctor deterministically rebuilds a malformed FTS5 inverted index", () => {
  installCompilerResources();
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  breakFixtureSegment(store, "pages_fts");
  const preview = new Doctor(config, store).structural(false);
  assert.ok((preview.issues as Array<{ kind: string }>).some(item => item.kind === "sqlite-integrity"));
  assert.deepEqual(preview.repairs, []);
  const report = new Doctor(config, store).structural(true);
  assert.ok((report.repairs as string[]).includes("rebuilt corrupt FTS indexes"));
  assert.equal((report.issues as Array<{ kind: string }>).some((item) => item.kind === "sqlite-integrity"), false, JSON.stringify(report, null, 2));
  assert.equal(search(store, "发布失败", { record: false }).pages[0]?.slug, "release-runbook");
});

test("Doctor rebuilds source search and rechecks the repaired index against the evidence", () => {
  installCompilerResources();
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  breakFixtureSegment(store, "sources_fts");
  const report = new Doctor(config, store).structural(true);
  assert.ok((report.repairs as string[]).includes("rebuilt corrupt FTS indexes"));
  assert.equal((report.issues as Array<{ kind: string }>).some(item => item.kind === "sqlite-integrity"), false);
  const reader = store.connect();
  try {
    assert.deepEqual(reader.prepare("PRAGMA integrity_check").all().map(row => row.integrity_check), ["ok"]);
    const rows = reader.prepare("SELECT source_id FROM sources_fts WHERE sources_fts MATCH '端口'").all();
    assert.deepEqual(rows.map(row => row.source_id), ["src-test"]);
  } finally {
    reader.close();
  }
});

test("Doctor leaves index corruption and count drift visible when an unrelated table is damaged", () => {
  installCompilerResources();
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const fixture = store.connect();
  try {
    fixture.exec("CREATE VIRTUAL TABLE unrelated_fts USING fts5(content)");
    fixture.exec("INSERT INTO unrelated_fts(content) VALUES('independent fixture')");
    fixture.exec("DELETE FROM sources_fts");
  } finally {
    fixture.close();
  }
  breakFixtureSegment(store, "pages_fts");
  breakFixtureSegment(store, "unrelated_fts");
  const report = new Doctor(config, store).structural(true);
  const issues = report.issues as Array<{ kind: string; message: string }>;
  assert.ok(issues.some(item => item.kind === "sqlite-integrity" && item.message.includes("unrelated_fts")));
  assert.ok(issues.some(item => item.kind === "sqlite-integrity" && item.message.includes("pages_fts")));
  assert.ok(issues.some(item => item.kind === "fts-drift"));
  assert.deepEqual(report.repairs, []);
  const reader = store.connect();
  try {
    assert.equal(reader.prepare("SELECT COUNT(*) n FROM sources_fts").get()?.n, 0);
    assert.equal(reader.prepare("SELECT COUNT(*) n FROM sources").get()?.n, 1);
  } finally {
    reader.close();
  }
});

test("Doctor repairs both damaged indexes once and separately reconciles missing rows", () => {
  installCompilerResources();
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  breakFixtureSegment(store, "pages_fts");
  breakFixtureSegment(store, "sources_fts");
  const doctor = new Doctor(config, store);
  assert.deepEqual(doctor.structural(true).repairs, ["rebuilt corrupt FTS indexes"]);
  assert.deepEqual(doctor.structural(true).repairs, []);
  const fixture = store.connect();
  try {
    fixture.exec("DELETE FROM pages_fts");
  } finally {
    fixture.close();
  }
  const preview = doctor.structural(false);
  assert.ok((preview.issues as Array<{ kind: string }>).some(item => item.kind === "fts-drift"));
  assert.deepEqual(doctor.structural(true).repairs, ["rebuilt FTS indexes"]);
  assert.equal(search(store, "发布失败", { record: false }).pages[0]?.slug, "release-runbook");
  assert.deepEqual(doctor.structural(true).repairs, []);
});

test("TypeScript multimodal ingestion creates page and region evidence for images and PDFs", async () => {
  const config = loadConfig(brainHome);
  config.multimedia = { max_pdf_pages: 4, max_visual_assets_per_batch: 32 };
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const image = new PNG({ width: 1000, height: 800 });
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const offset = (y * image.width + x) * 4;
      const blue = x >= 80 && x < 920 && y >= 80 && y < 360;
      image.data[offset] = blue ? 40 : 255;
      image.data[offset + 1] = blue ? 80 : 255;
      image.data[offset + 2] = blue ? 200 : 255;
      image.data[offset + 3] = 255;
    }
  }
  const png = PNG.sync.write(image);
  const imagePath = join(workspace, "diagram.png");
  writeFileSync(imagePath, png, { mode: 0o600 });
  const imageReceipts = await addPath(config, store, imagePath, { title: "Recovery diagram" });
  assert.equal(imageReceipts[0]?.visual_assets, 5);

  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const embedded = await pdf.embedPng(png);
  const page = pdf.addPage([800, 700]);
  page.drawText("Release recovery evidence", { x: 60, y: 640, size: 24, font, color: rgb(0, 0, 0) });
  page.drawImage(embedded, { x: 80, y: 80, width: 640, height: 512 });
  const pdfPath = join(workspace, "evidence.pdf");
  writeFileSync(pdfPath, await pdf.save(), { mode: 0o600 });
  const pdfReceipts = await addPath(config, store, pdfPath, { title: "Recovery PDF" });
  const pdfReceipt = pdfReceipts[0];
  assert.ok(pdfReceipt);
  assert.ok(pdfReceipt.visual_assets >= 1, JSON.stringify(pdfReceipts));
  const database = store.connect();
  const row = database.prepare("SELECT extracted_text,metadata_json FROM sources WHERE id=?").get(pdfReceipt.source_id) as {
    extracted_text: string;
    metadata_json: string;
  };
  database.close();
  assert.match(row.extracted_text, /Release recovery evidence/);
  const metadata = JSON.parse(row.metadata_json) as { page_count: number; visual_assets: Array<{ locator: string }> };
  assert.equal(metadata.page_count, 1);
  assert.ok(metadata.visual_assets.some((asset) => asset.locator === "page:1"));
  assert.ok(metadata.visual_assets.some((asset) => asset.locator.includes("#region=")));
});

test("query planner, dense semantic index, and reranker bridge Chinese and English concepts", () => {
  installCompilerResources();
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const proposal: WikiProposal = {
    decision: "publish",
    risk: "low",
    reason: "semantic fixture",
    issues: [],
    pages: [
      {
        slug: "deployment-recovery-playbook",
        page_type: "procedure",
        title: "Deployment Recovery Playbook",
        aliases: ["Release failure guide"],
        summary: "Diagnose failed deployments and restore the previous release.",
        body: "Inspect the failed deployment, diagnose the incident, then rollback to the previous release.",
        memory_scope: "workspace",
        retention: "durable",
        retention_until: "",
        validity_scope: "production",
        status: "verified",
        confidence: 0.95,
        tags: ["deployment", "rollback", "incident"],
        links: [],
        claims: [
          {
            text: "A failed deployment can be recovered by diagnosing the incident and rolling back.",
            status: "verified",
            confidence: 0.95,
            evidence: [{ source_id: "src-test", locator: "guide.md:1" }],
          },
        ],
        sources: [{ source_id: "src-test", locator: "guide.md:1" }],
      },
    ],
  };
  new Publisher(config, store).publish(proposal, "semantic test");
  const indexed = ensureSemanticIndex(store);
  assert.ok(Number(indexed.indexed) >= 1, JSON.stringify(indexed));
  const result = search(store, "上线故障怎么恢复", { mode: "auto", record: true, limit: 3 });
  assert.equal(result.pages[0]?.slug, "deployment-recovery-playbook", JSON.stringify(result, null, 2));
  assert.equal(result.query_plan?.intent, "procedure");
  assert.ok(Number(result.pages[0]?.retrieval_signals.semantic ?? 0) > 0);
});

test("TypeScript .bwk export round-trips and preserves preview-only merge semantics", async () => {
  installCompilerResources();
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const receipt = await ingestText(config, store, "portable learning evidence", "Portable evidence", "learning-note");
  store.finishItems("sources", [receipt.source_id]);
  const proposal: WikiProposal = {
    decision: "publish",
    risk: "low",
    reason: "portable fixture",
    issues: [],
    pages: [
      {
        slug: "portable-learning",
        page_type: "learning-note",
        title: "Portable Learning",
        aliases: [],
        summary: "Portable evidence test",
        body: "This page travels as a snapshot while evidence remains authoritative.",
        memory_scope: "learning",
        retention: "durable",
        retention_until: "",
        validity_scope: "all workspaces",
        status: "verified",
        confidence: 0.9,
        tags: ["portable"],
        links: [],
        claims: [
          {
            text: "Portable packages import evidence without overwriting compiled pages.",
            status: "verified",
            confidence: 0.9,
            evidence: [{ source_id: receipt.source_id, locator: "portable note" }],
          },
        ],
        sources: [{ source_id: receipt.source_id, locator: "portable note" }],
      },
    ],
  };
  new Publisher(config, store).publish(proposal, "portable test");
  const raw = await buildPackage(config, store, { scopes: new Set(["learning"]), includeEvents: false });
  const parsed = await readPackage(raw);
  assert.equal((parsed.manifest.counts as { sources: number }).sources, 1);
  const preview = previewPackage(store, parsed);
  assert.equal(preview.safe_to_apply, true);
  assert.equal((preview.plan as { duplicate_sources: number }).duplicate_sources, 1);
  assert.equal(parsed.pages[0]?.slug, "portable-learning");
});

test("signed encrypted federation enforces trust, ACL, and incremental cursor", async () => {
  installCompilerResources();
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const privateKey = join(workspace, "federation-private.pem");
  const publicKey = join(workspace, "federation-public.pem");
  const keys = generateFederationKeys(privateKey, publicKey) as { key_id: string };
  process.env.BUSINESS_WIKI_OSS_TEST_FEDERATION_KEY = randomBytes(32).toString("base64");
  config.federation = {
    team_id: "team-test",
    member_id: "member-test",
    member_roles: ["member"],
    signing_private_key: privateKey,
    encryption_key_env: "BUSINESS_WIKI_OSS_TEST_FEDERATION_KEY",
    default_members: ["member-test"],
    default_roles: ["member"],
    trusted_publishers: [{ key_id: keys.key_id, public_key: publicKey }],
  };
  const directory = join(workspace, "federation-drop");
  const published = await publishDirectory(config, store, directory, { scopes: new Set(["project"]), members: ["member-test"], roles: ["member"] });
  assert.equal(published.published, true);
  const pullPreview = await pullDirectory(config, store, directory, false);
  assert.equal(pullPreview.preview_only, true);
  assert.equal(pullPreview.package_count, 1);
  const applied = await pullDirectory(config, store, directory, true);
  assert.equal(applied.next_cursor, 1);
  const noReplay = await pullDirectory(config, store, directory, false);
  assert.equal(noReplay.package_count, 0);
  const envelopePath = String(published.path);
  const envelope = JSON.parse(readFileSync(envelopePath, "utf8")) as { encryption: { ciphertext: string } };
  envelope.encryption.ciphertext = `${envelope.encryption.ciphertext.slice(0, -2)}AA`;
  await assert.rejects(() => openEnvelope(config, Buffer.from(JSON.stringify(envelope))), /signature verification failed/);
  delete process.env.BUSINESS_WIKI_OSS_TEST_FEDERATION_KEY;
});

test("connector SDK supports checkpointed directory and hash-pinned process adapters", async () => {
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const inbox = join(workspace, "knowledge-inbox");
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  writeFileSync(join(inbox, "note.md"), "connector directory evidence", { mode: 0o600 });
  const executable = join(workspace, "connector.mjs");
  writeFileSync(
    executable,
    `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({external_id:"remote-1",version:"v1",title:"Process evidence",kind:"reference",original_uri:"connector://process/remote-1",text:"hash pinned process evidence"})+"\\n");\n`,
    { mode: 0o700 },
  );
  chmodSync(executable, 0o700);
  const executableHash = createHash("sha256").update(readFileSync(executable)).digest("hex");
  config.connectors = {
    plugins: [
      { id: "inbox", type: "directory", path: inbox, recursive: true },
      { id: "process", type: "process-v1", executable, sha256: executableHash, timeout_seconds: 10 },
    ],
  };
  const first = await runConnector(config, store, "inbox");
  assert.equal(first.inserted, 1, JSON.stringify(first));
  const second = await runConnector(config, store, "inbox");
  assert.equal(second.skipped, 1, JSON.stringify(second));
  const processResult = await runConnector(config, store, "process");
  assert.equal(processResult.inserted, 1, JSON.stringify(processResult));
  writeFileSync(executable, `${readFileSync(executable, "utf8")}\n// tampered\n`, { mode: 0o700 });
  await assert.rejects(() => runConnector(config, store, "process"), /hash is not pinned or does not match/);
});

test("physical cold storage compresses immutable evidence and rehydrates it losslessly", async () => {
  installCompilerResources();
  const config = loadConfig(brainHome);
  config.storage = { cold_after_days: 120, minimum_archive_bytes: 1024, physical_archive: true };
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const content = "cold evidence line\n".repeat(2_000);
  const receipt = await ingestText(config, store, content, "Cold evidence", "reference");
  store.finishItems("sources", [receipt.source_id]);
  const proposal: WikiProposal = {
    decision: "publish",
    risk: "low",
    reason: "cold storage fixture",
    issues: [],
    pages: [
      {
        slug: "cold-reference",
        page_type: "reference",
        title: "Cold Reference",
        aliases: [],
        summary: "Cold storage reference",
        body: "Rarely used evidence remains recoverable.",
        memory_scope: "reference",
        retention: "durable",
        retention_until: "",
        validity_scope: "historical",
        status: "verified",
        confidence: 0.9,
        tags: ["archive"],
        links: [],
        claims: [{ text: "Cold evidence remains recoverable.", status: "verified", confidence: 0.9, evidence: [{ source_id: receipt.source_id, locator: "cold note" }] }],
        sources: [{ source_id: receipt.source_id, locator: "cold note" }],
      },
    ],
  };
  new Publisher(config, store).publish(proposal, "cold storage test");
  const database = store.connect();
  database.prepare("INSERT OR REPLACE INTO page_tiers(page_slug,tier,updated_at) VALUES('cold-reference','cold',?)").run(new Date().toISOString());
  database.close();
  const plan = physicalStoragePlan(config, store, 120);
  const candidate = plan.candidates.find((item) => item.subject_id === receipt.source_id);
  assert.ok(candidate, JSON.stringify(plan));
  const applied = await applyPhysicalStoragePlan(config, store, { ...plan, candidates: [candidate] });
  assert.equal(applied.archived, 1, JSON.stringify(applied));
  const sourceDirectory = join(brainHome, "raw", "sources", receipt.source_id);
  assert.equal(existsSync(sourceDirectory), false);
  const exported=await readPackage(await buildPackage(config,new Store(config),{scopes:new Set(['reference'])}));
  const copy=exported.sources.find(source=>source.source_id===receipt.source_id);
  assert.ok(copy);
  assert.equal(Buffer.from(exported.blobs.get(String(copy.blob))!).toString(),content);
  assert.equal(existsSync(sourceDirectory),false,"read-only export does not rehydrate or modify the original archive");
  const restored = await ensureSourceMaterialized(config, store, receipt.source_id);
  assert.ok(restored && existsSync(restored));
  assert.equal(readFileSync(restored, "utf8"), content);
});

test("fresh TypeScript init creates a usable instance", () => {
  const cleanWorkspace = join(workspace, "clean-ts-workspace");
  mkdirSync(cleanWorkspace, { mode: 0o700 });
  const result = initializeWorkspace(cleanWorkspace, { name: "Clean TS", rootsMode: "none", agentProvider: "auto" });
  assert.equal(result.created, true);
  assert.equal(result.primary_runtime, "typescript");
  const cleanBrain = join(cleanWorkspace, ".business-wiki-oss");
  const config = loadConfig(cleanBrain);
  const store = new Store(config, { readOnly: true });
  assert.ok(store.getState("current_generation"));
  assert.equal(store.stats().pages, 0);
  assert.ok(existsSync(join(cleanBrain, "schema", "proposal.schema.json")));
  assert.ok(existsSync(join(cleanBrain, "prompts", "vision.md")));
  assert.ok(lstatSync(join(cleanBrain, "wiki")).isSymbolicLink());
});

test("init excludes the entire Wiki from Git and preserves existing ignore rules", () => {
  const repo = join(workspace, "git-init");
  mkdirSync(repo);
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("init", "-q");
  const ignore = join(repo, ".gitignore");
  chmodSync(repo, 0o755);
  const original = "node_modules/\r\n/.business-wiki-oss/\r\n!/.business-wiki-oss/";
  writeFileSync(ignore, original, { mode: 0o640 });
  // Establish the intended baseline even when the test runner has a private umask.
  chmodSync(ignore, 0o640);
  initializeWorkspace(repo, { rootsMode: "none" });
  const protectedContent = readFileSync(ignore, "utf8");
  assert.equal(protectedContent, `${original}\r\n/.business-wiki-oss/\r\n`);
  assert.equal(lstatSync(ignore).mode & 0o777, 0o640);
  assert.equal(lstatSync(repo).mode & 0o777, 0o755);
  assert.equal(git("check-ignore", ".business-wiki-oss/.gitignore").trim(), ".business-wiki-oss/.gitignore");
  git("add", ".");
  assert.equal(git("ls-files").trim(), ".gitignore");
  initializeWorkspace(repo, { rootsMode: "none" });
  assert.equal(readFileSync(ignore, "utf8"), protectedContent);
});

test("init protects nested Git workspaces and worktrees without editing parent rules", () => {
  const repo = join(workspace, "parent-repo");
  const nested = join(repo, "nested");
  mkdirSync(nested, { recursive: true });
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("init", "-q");
  initializeWorkspace(nested, { rootsMode: "none" });
  assert.equal(existsSync(join(repo, ".gitignore")), false);
  assert.equal(git("check-ignore", "nested/.business-wiki-oss/.gitignore").trim(), "nested/.business-wiki-oss/.gitignore");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "fixture");
  const worktree = join(workspace, "linked-worktree");
  git("worktree", "add", "--detach", worktree);
  initializeWorkspace(worktree, { rootsMode: "none" });
  assert.equal(readFileSync(join(worktree, ".gitignore"), "utf8"), "/.business-wiki-oss/\n");
  assert.equal(spawnSync("git", ["-C", worktree, "check-ignore", ".business-wiki-oss/.gitignore"]).status, 0);
});

test("init leaves non-Git workspaces alone and rejects symlinked ignore files before writing knowledge", () => {
  const plain = join(workspace, "plain");
  mkdirSync(plain);
  initializeWorkspace(plain, { rootsMode: "none" });
  assert.equal(existsSync(join(plain, ".gitignore")), false);
  const repo = join(workspace, "unsafe-ignore");
  mkdirSync(repo);
  assert.equal(spawnSync("git", ["init", "-q", repo]).status, 0);
  const target = join(workspace, "external-ignore");
  writeFileSync(target, "keep\n");
  symlinkSync(target, join(repo, ".gitignore"));
  assert.throws(() => initializeWorkspace(repo), /non-regular Git ignore/);
  assert.equal(readFileSync(target, "utf8"), "keep\n");
  assert.equal(existsSync(join(repo, ".business-wiki-oss")), false);
});

test("TypeScript scheduler artifacts are one-shot, instance-specific, and non-resident", () => {
  const config = loadConfig(brainHome);
  config.instance_id = "0123456789abcdef";
  mkdirSync(join(brainHome, "bin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(brainHome, "bin", "brainctl"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const artifacts = schedulerArtifacts(config) as { names: { service: string; path: string; timer: string; label: string }; systemd: Record<string, string>; launchd: string };
  assert.match(artifacts.names.service, /0123456789abcdef/);
  assert.match(artifacts.systemd[artifacts.names.service]!, /Type=oneshot/);
  assert.match(artifacts.systemd[artifacts.names.timer]!, /OnUnitActiveSec=5min/);
  assert.match(artifacts.systemd[artifacts.names.path]!, /PathChanged=/);
  assert.match(artifacts.launchd, /<key>KeepAlive<\/key><false\/>/);
  assert.match(artifacts.launchd, /<key>StartInterval<\/key><integer>300<\/integer>/);
});

test("TypeScript manual installation writes stable launcher, hooks, skills, and registry", async () => {
  const installWorkspace = join(workspace, "install-ts-workspace");
  mkdirSync(installWorkspace, { mode: 0o700 });
  initializeWorkspace(installWorkspace, { name: "Install TS", rootsMode: "none" });
  const installBrain = join(installWorkspace, ".business-wiki-oss");
  const config = loadConfig(installBrain);
  const fakeAgent = join(workspace, "fake-install-agent.mjs");
  writeFileSync(fakeAgent, "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o700 });
  chmodSync(fakeAgent, 0o700);
  config.traex = { executable: fakeAgent, roles: {} };
  config.codex = { executable: join(workspace, "missing-codex"), roles: {} };
  const machine = join(workspace, "machine-home");
  const registry = join(workspace, "registry", "instances.json");
  const previousMachine = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  const previousRegistry = process.env.BUSINESS_WIKI_OSS_REGISTRY;
  const previousHome = process.env.HOME;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = machine;
  process.env.BUSINESS_WIKI_OSS_REGISTRY = registry;
  process.env.HOME = join(workspace, "fake-home");
  mkdirSync(process.env.HOME, { recursive: true, mode: 0o700 });
  try {
    const installed = await installInstance(config, { scheduler: "manual", frontends: "traex" });
    assert.equal(installed.primary_runtime, "typescript");
    assert.ok(existsSync(join(machine, "bin", "business-wiki-oss")));
    assert.ok(existsSync(registry));
    assert.ok(existsSync(join(process.env.HOME, ".trae", "cli", "hooks.json")));
    assert.ok(existsSync(join(process.env.HOME, ".trae", "skills", "business-wiki-oss", "SKILL.md")));
    const hook = readFileSync(join(process.env.HOME, ".trae", "cli", "hooks.json"), "utf8");
    assert.match(hook, /business-wiki-oss.*hook --event/s);
    assert.match(readFileSync(join(installBrain, "bin", "brainctl"), "utf8"), new RegExp(machine.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    await installInstance(config, { scheduler: "manual", frontends: "traex" });
    const hooksDocument = JSON.parse(readFileSync(join(process.env.HOME, ".trae", "cli", "hooks.json"), "utf8")) as {
      hooks: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
    };
    for (const event of ["UserPromptSubmit", "Stop", "SessionEnd"]) {
      const commands = (hooksDocument.hooks[event] ?? []).flatMap((group) => group.hooks ?? []).filter((entry) => String(entry.command ?? "").includes(" hook --event "));
      assert.equal(commands.length, 1, `${event} should have one managed Hook`);
    }
    const removed = await uninstallInstance(config);
    assert.equal(removed.uninstalled, true);
  } finally {
    if (previousMachine === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
    else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = previousMachine;
    if (previousRegistry === undefined) delete process.env.BUSINESS_WIKI_OSS_REGISTRY;
    else process.env.BUSINESS_WIKI_OSS_REGISTRY = previousRegistry;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

test("TypeScript update check resolves a revision machine-wide from any directory", async () => {
  const candidate = join(workspace, "candidate-repository");
  mkdirSync(candidate, { mode: 0o700 });
  const git = (args: string[]): void => {
    const result = spawnSync("git", args, { cwd: candidate, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git(["init", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Business Wiki Test"]);
  writeFileSync(join(candidate, "package.json"), `${JSON.stringify({ name: "business-wiki-oss", version: "9.9.9" })}\n`, { mode: 0o600 });
  git(["add", "package.json"]);
  git(["commit", "-m", "candidate"]);
  const machine = join(workspace, "update-check-machine");
  mkdirSync(machine, { recursive: true, mode: 0o700 });
  writeFileSync(join(machine, ".business-wiki-oss-launcher.json"), JSON.stringify({ owner: "business-wiki-oss", version: "0.2.0-alpha.5" }), { mode: 0o600 });
  const previous = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = machine;
  try {
    const result = await updateRuntime({ check: true, remote: candidate, revision: "main" });
    assert.equal(result.check_only, true);
    assert.equal(result.available_version, "9.9.9");
    assert.equal(result.installed_version, "0.2.0-alpha.5");
    assert.equal(result.primary_runtime, "typescript");
  } finally {
    if (previous === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
    else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = previous;
  }
});

test("TypeScript updater validates candidates through the non-workspace runtime package", () => {
  const arguments_ = candidateTestArguments();
  assert.deepEqual(arguments_, ["--prefix", "runtime", "run", "test"]);
  assert.equal(arguments_.includes("--workspace"), false);
  const inherited = { ...process.env, BUSINESS_WIKI_OSS_PACKAGE_RESOURCES: join(workspace, "stale-installed-resources") };
  const checkout = join(workspace, "candidate-checkout");
  const environment = candidateValidationEnvironment(checkout, inherited);
  assert.equal(environment.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES, join(checkout, "src", "brainwiki", "resources"));
  assert.equal(inherited.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES, join(workspace, "stale-installed-resources"));
});

test("TypeScript updater finalizes the machine launcher with the candidate version", () => {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const resources = join(repositoryRoot, "src", "brainwiki", "resources");
  const machine = join(workspace, "candidate-launcher-machine");
  const previous = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = machine;
  try {
    const result = finalizeCandidateLauncher({
      bundle: join(resources, "runtime-ts", "business-wiki-oss.mjs"),
      resources,
      version: "9.9.9-test",
    });
    assert.equal(result.version, "9.9.9-test");
    const manifest = JSON.parse(readFileSync(join(machine, ".business-wiki-oss-launcher.json"), "utf8")) as { version: string };
    assert.equal(manifest.version, "9.9.9-test");
  } finally {
    if (previous === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
    else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = previous;
  }
});

test("TypeScript update status prefers the installed runtime receipt over a stale launcher version", () => {
  const machine = join(workspace, "stale-launcher-version-machine");
  const receiptDirectory = join(machine, "runtime", "resources", "runtime-ts");
  mkdirSync(receiptDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(join(machine, ".business-wiki-oss-launcher.json"), JSON.stringify({ owner: "business-wiki-oss", version: "0.2.0-alpha.1" }), { mode: 0o600 });
  writeFileSync(join(receiptDirectory, "runtime-build.json"), JSON.stringify({ distribution: "business-wiki-oss", version: "9.9.9-runtime" }), { mode: 0o600 });
  const previous = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = machine;
  try {
    assert.equal(updateStatus().installed_version, "9.9.9-runtime");
  } finally {
    if (previous === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
    else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = previous;
  }
});

test("TypeScript updater waits for an in-flight Worker lease instead of failing the update race", async () => {
  const base = join(workspace, "worker.lock");
  const leaseDirectory = `${base}.lease`;
  const holder = spawn(
    process.execPath,
    [
      "-e",
      `const fs=require("fs");const p=process.argv[1];fs.mkdirSync(p,{mode:0o700});fs.writeFileSync(p+"/owner.json",JSON.stringify({format:1,pid:process.pid,nonce:"holder",acquired_at:new Date().toISOString(),purpose:"Business Wiki Worker"}),{mode:0o600});process.stdout.write("ready\\n");setTimeout(()=>{fs.rmSync(p,{recursive:true,force:true});},700);`,
      leaseDirectory,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  await new Promise<void>((resolvePromise, rejectPromise) => {
    holder.stdout.once("data", () => resolvePromise());
    holder.once("error", rejectPromise);
  });
  const started = Date.now();
  const lease = new ExclusiveLease(base, "Business Wiki Worker");
  await acquireWithWait(lease, "test workspace", 3);
  assert.ok(Date.now() - started >= 500);
  lease.release();
  if (holder.exitCode === null) await new Promise<void>((resolvePromise) => holder.once("exit", () => resolvePromise()));
});

test("ExclusiveLease immediately reclaims a complete lease whose owner process is gone", () => {
  const base = join(workspace, "dead-worker.lock");
  const directory = `${base}.lease`;
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(
    join(directory, "owner.json"),
    JSON.stringify({ format: 1, pid: 999_999_999, nonce: "dead", acquired_at: new Date().toISOString(), purpose: "Business Wiki Worker" }),
    { mode: 0o600 },
  );
  const lease = new ExclusiveLease(base, "Business Wiki Worker");
  const started = Date.now();
  lease.acquire();
  assert.ok(Date.now() - started < 1_000);
  lease.release();
});

test("Pipeline requeues claimed work without an attempt penalty when an update preempts compilation", async () => {
  const previousMachineHome = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(workspace, "pipeline-preemption-machine");
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const database = store.connect();
  database.prepare("UPDATE sources SET status='queued',attempts=0,processed_at=NULL,processing_started_at=NULL,available_at=? WHERE id='src-test'").run("2000-01-01T00:00:00+00:00");
  database.close();
  const rows = store.claimSources(1);
  assert.equal(rows.length, 1);
  const intent = beginUpdateIntent();
  try {
    await assert.rejects(new Pipeline(config, store).processItems("sources", rows), (error: unknown) => isUpdatePreempted(error));
    const check = store.connect();
    try {
      const row = check.prepare("SELECT status,attempts,processing_started_at,error FROM sources WHERE id='src-test'").get() as { status: string; attempts: number; processing_started_at: string | null; error: string };
      assert.equal(row.status, "queued");
      assert.equal(row.attempts, 0);
      assert.equal(row.processing_started_at, null);
      assert.match(row.error, /higher-priority Business Wiki update/);
    } finally {
      check.close();
    }
  } finally {
    clearUpdateIntent(intent);
    if (previousMachineHome === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
    else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = previousMachineHome;
  }
});

test("Worker releases its lease and preserves the queue when an update arrives during compilation", async () => {
  installCompilerResources();
  const fakeAgent = join(workspace, "worker-preemption-agent.mjs");
  const startedMarker = join(workspace, "worker-preemption-agent.started");
  writeFileSync(
    fakeAgent,
    `#!/usr/bin/env node
import {writeFileSync} from "node:fs";
process.on("SIGTERM",()=>process.exit(0));
writeFileSync(${JSON.stringify(startedMarker)},String(process.pid));
setTimeout(()=>process.exit(0),30_000);
`,
    { mode: 0o700 },
  );
  chmodSync(fakeAgent, 0o700);
  const previousMachineHome = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(workspace, "worker-preemption-machine");
  const config = loadConfig(brainHome);
  config.agent = { provider: "codex" };
  config.worker = { max_sources_per_run: 1, agent_timeout_seconds: 30 };
  config.codex = { executable: fakeAgent, roles: { investigator: { preferred_models: [] } } };
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const database = store.connect();
  database.prepare("UPDATE sources SET status='queued',attempts=0,processed_at=NULL,processing_started_at=NULL,available_at=? WHERE id='src-test'").run("2000-01-01T00:00:00+00:00");
  database.close();
  const running = new Worker(config, store).runOnce({ runHealth: false });
  const markerDeadline = Date.now() + 3_000;
  while (!existsSync(startedMarker) && Date.now() < markerDeadline) await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  assert.equal(existsSync(startedMarker), true, "Worker did not start its Agent stage");
  const intent = beginUpdateIntent();
  try {
    const result = await running;
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "update-preempted");
    const lease = new ExclusiveLease(join(brainHome, "state", "worker.lock"), "Business Wiki Worker");
    lease.acquire();
    lease.release();
    const check = store.connect();
    try {
      const row = check.prepare("SELECT status,attempts,processing_started_at FROM sources WHERE id='src-test'").get() as { status: string; attempts: number; processing_started_at: string | null };
      assert.equal(row.status, "queued");
      assert.equal(row.attempts, 0);
      assert.equal(row.processing_started_at, null);
    } finally {
      check.close();
    }
  } finally {
    clearUpdateIntent(intent);
    if (previousMachineHome === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
    else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = previousMachineHome;
  }
});

test("TypeScript Worker exits successfully while a machine update is waiting", async () => {
  const previousMachineHome = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(workspace, "update-intent-machine");
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const database = store.connect();
  database.prepare("UPDATE sources SET status='queued', processed_at=NULL, available_at=? WHERE id='src-test'").run("2000-01-01T00:00:00+00:00");
  database.close();
  const intent = beginUpdateIntent();
  try {
    const update = updateStatus();
    assert.equal(update.active, true);
    assert.equal(update.phase, "preempting-workers");
    assert.equal(update.journal, null);
    const result = await new Worker(config, store).runOnce({ runHealth: false });
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "update-in-progress");
    const check = store.connect();
    try {
      const row = check.prepare("SELECT status FROM sources WHERE id='src-test'").get() as { status: string };
      assert.equal(row.status, "queued");
    } finally {
      check.close();
    }
  } finally {
    clearUpdateIntent(intent);
    if (previousMachineHome === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
    else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = previousMachineHome;
  }
});

test("event compilation uses a reliability batch below the queue run limit", () => {
  const config = loadConfig(brainHome);
  config.worker = { max_events_per_run: 20, max_events_per_compile: 4 };
  assert.equal(eventCompileBatchLimit(config), 4);
  config.worker = { max_events_per_run: 2, max_events_per_compile: 4 };
  assert.equal(eventCompileBatchLimit(config), 2);
  config.worker = { max_events_per_run: 20, max_events_per_compile: Number.NaN };
  assert.equal(eventCompileBatchLimit(config), 4);
});

test("automatic recheck uses short transient cooldowns and a longer semantic cooldown", () => {
  const config = loadConfig(brainHome);
  config.worker = {
    failure_recheck_minutes: 30,
    decision_recheck_hours: 6,
  };
  assert.equal(automaticRecheckDelaySeconds(config, "401 Unauthorized"), 30 * 60);
  assert.equal(automaticRecheckDelaySeconds(config, "Agent quarantine: insufficient evidence"), 6 * 3_600);
  assert.equal(queueFailureCategory("Agent timed out after 600 seconds").kind, "transient");
  assert.equal(queueFailureCategory("Agent quarantine: no durable knowledge").kind, "semantic");
});

test("multi-provider failures are counted by batch and keep a safe provider breakdown", () => {
  const error = "Error: all configured Agent providers failed for role investigator: traex/default: 401 Unauthorized: Invalid token | codex/gpt-test: Agent timed out after 10 seconds";
  const category = queueFailureCategory(error);
  assert.equal(category.key, "providers-failed");
  assert.match(category.detail, /TraeX/);
  assert.match(category.detail, /Codex/);
  assert.deepEqual(providerFailureBreakdown(error), [
    { provider: "codex", model: "gpt-test", category: "agent-timeout", occurrences: 1 },
    { provider: "traex", model: "default", category: "agent-auth", occurrences: 1 },
  ]);
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  store.recordQueueFailure("events", [
    { id: "evt-a", attempts: 4 },
    { id: "evt-b", attempts: 4 },
    { id: "evt-c", attempts: 4 },
    { id: "evt-d", attempts: 4 },
  ], error);
  const summary = store.queueFailureSummary(7) as { actual_failed_batches: number; affected_records: number; categories: Array<{ category: string; batches: number; affected_records: number }> };
  assert.equal(summary.actual_failed_batches, 1);
  assert.equal(summary.affected_records, 4);
  assert.deepEqual(summary.categories.map((item) => [item.category, item.batches, item.affected_records]), [["providers-failed", 1, 4]]);
});

test("Store accelerates legacy seven-day quarantine and releases recovery work in bounded batches", () => {
  const config = loadConfig(brainHome);
  config.worker = {
    failure_recheck_minutes: 30,
    decision_recheck_hours: 6,
  };
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const now = Date.now();
  const database = store.connect();
  try {
    database.prepare("UPDATE sources SET status='quarantined',attempts=5,available_at=?,error=? WHERE id='src-test'")
      .run(new Date(now + 7 * 86_400_000).toISOString(), "all configured Agent providers failed: 401 Unauthorized");
    for (const [id, error] of [
      ["evt-semantic-recheck", "Agent quarantine: insufficient evidence"],
      ["evt-transient-recheck", "Agent timed out after 600 seconds"],
      ["evt-transient-recheck-2", "Agent output is not valid JSON"],
    ] as Array<[string, string]>) {
      database.prepare("INSERT INTO events(id,event_type,session_id,cwd,payload_json,priority,status,attempts,available_at,created_at,error) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, "Stop", null, workspace, "{}", 0, "quarantined", 5, new Date(now + 7 * 86_400_000).toISOString(), new Date(now - 60_000).toISOString(), error);
    }
  } finally {
    database.close();
  }

  const schedule = store.reconcileQuarantineSchedule();
  assert.equal(schedule.accelerated, 4);
  assert.equal(schedule.policy_changed, true);
  const repeatedSchedule = store.reconcileQuarantineSchedule();
  assert.equal(repeatedSchedule.accelerated, 0);
  assert.equal(repeatedSchedule.policy_changed, false);
  const check = store.connect();
  try {
    const source = check.prepare("SELECT available_at FROM sources WHERE id='src-test'").get() as { available_at: string };
    const semantic = check.prepare("SELECT available_at FROM events WHERE id='evt-semantic-recheck'").get() as { available_at: string };
    assert.ok(Date.parse(source.available_at) - now <= 30 * 60_000 + 2_000);
    assert.ok(Date.parse(source.available_at) - now >= 29 * 60_000);
    assert.ok(Date.parse(semantic.available_at) - now <= 6 * 3_600_000 + 2_000);
    assert.ok(Date.parse(semantic.available_at) - now >= 5.9 * 3_600_000);
  } finally {
    check.close();
  }

  assert.equal(store.requeueRecoverableQuarantined("events", 1), 1);
  const recovery = store.connect();
  try {
    const semantic = recovery.prepare("SELECT status FROM events WHERE id='evt-semantic-recheck'").get() as { status: string };
    const recovered = recovery.prepare("SELECT COUNT(*) count FROM events WHERE status='queued' AND error='Agent recovery detected; automatic retry'").get() as { count: number };
    assert.equal(semantic.status, "quarantined");
    assert.equal(Number(recovered.count), 1);
  } finally {
    recovery.close();
  }

  const due = store.connect();
  try {
    due.prepare("UPDATE events SET available_at=? WHERE status='quarantined'").run("2000-01-01T00:00:00.000Z");
  } finally {
    due.close();
  }
  assert.equal(store.requeueDueQuarantined(1), 1);
  const summary = store.retryScheduleSummary();
  assert.equal(summary.quarantined, 2);
  assert.equal(summary.quick_retry, 0);
});

test("legacy snapshot byte totals include every UTF-8 code unit", () => {
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const rows = ["Print", "雪🌿", "e\u0301"].map(title => JSON.stringify({ title }));
  const db = store.connect();
  try {
    const insert = db.prepare("INSERT INTO page_versions(slug,generation_id,content_hash,page_json,created_at) VALUES(?,?,?,?,?)");
    for (const [i, value] of rows.entries()) insert.run("print-" + i, "gen-ts-test", "v" + i, value, new Date().toISOString());
  } finally { db.close(); }
  const plan = generationHistoryPlan(config, store);
  assert.equal(plan.page_versions_to_remove, rows.length);
  assert.equal(plan.page_version_payload_bytes, rows.reduce((n, value) => n + Buffer.byteLength(value), 0));
});

test("history keeps the exact byte boundary for shared multilingual page objects", () => {
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  // Each generation references the same object. The budget measures the
  // logical page payload for every generation, independently of deduplication.
  const page = JSON.stringify({ slug: "print", body: "雪🌿".repeat(128 * 1024) });
  const db = store.connect();
  const ids: string[] = [];
  try {
    db.prepare("INSERT INTO page_objects(slug,content_hash,page_json,created_at) VALUES(?,?,?,?)")
      .run("print", "shared", page, new Date().toISOString());
    const publish = db.prepare("INSERT INTO generations(id,parent_id,status,reason,path,page_count,created_at,published_at,health_json) VALUES(?,?,?,?,?,?,?,?,?)");
    const map = db.prepare("INSERT INTO generation_page_map(generation_id,slug,content_hash) VALUES(?,?,?)");
    for (let i = 0; i < 82; i++) {
      const id = "gen-scene-" + i;
      const date = new Date(Date.UTC(2025, 0, i + 1)).toISOString();
      publish.run(id, ids[0] ?? null, "published", "proof", "generations/" + id, 1, date, date, "{}");
      map.run(id, "print", "shared");
      ids.unshift(id);
    }
    db.prepare("UPDATE state SET value=? WHERE key='current_generation'").run(ids[0]!);
    mkdirSync(join(brainHome, "generations", ids[0]!), { recursive: true, mode: 0o700 });
  } finally { db.close(); }
  const limit = Buffer.byteLength(page) * 80;
  assert.ok(limit > 64 * 1024 * 1024);
  for (const [budget, count] of [[limit - 1, 79], [limit, 80], [limit + 1, 80]] as const) {
    const plan = generationHistoryPlan(config, store, 100, budget);
    assert.equal(plan.safe_to_apply, true);
    assert.deepEqual(plan.retained_generation_ids, ids.slice(0, count));
    assert.deepEqual(plan.pruned_generation_ids, ids.slice(count));
  }
});

test("queued event byte counts use the stored UTF-8 payload and exclude delayed events", () => {
  const store = new Store(loadConfig(brainHome), { readOnly: false });
  store.initialize();
  const body = JSON.stringify({ title: "Print 雪🌿", text: "e\u0301\n" });
  const db = store.connect();
  try {
    const insert = db.prepare("INSERT INTO events(id,event_type,session_id,cwd,payload_json,priority,status,attempts,available_at,created_at,error) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
    const early = new Date(Date.now() - 1000).toISOString();
    insert.run("due", "note", null, workspace, body, 1, "queued", 0, early, early, null);
    insert.run("later", "note", null, workspace, body, 1, "queued", 0, "2999-01-01T00:00:00.000Z", early, null);
    insert.run("done", "note", null, workspace, body, 1, "done", 0, early, early, null);
  } finally { db.close(); }
  const stats = store.eventBatchStats();
  assert.equal(stats.count, 1);
  assert.equal(stats.bytes, Buffer.byteLength(body));
  const capture = { min_batch_events: 2, idle_seconds: 3600, max_wait_seconds: 3600 };
  const ready = (max_batch_bytes: number) => eventBatchReady({ ...store.config, capture: { ...capture, max_batch_bytes } }, store);
  assert.equal(ready(Buffer.byteLength(body) + 1), false);
  assert.equal(ready(Buffer.byteLength(body)), true);
});

test("generation history compaction bounds exact rollback snapshots without deleting evidence", () => {
  const config = loadConfig(brainHome);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const generationRoot = join(brainHome, "generations");
  mkdirSync(generationRoot, { recursive: true, mode: 0o700 });
  const database = store.connect();
  try {
    for (let index = 1; index <= 5; index += 1) {
      const id = `gen-history-${index}`;
      const created = new Date(Date.UTC(2026, 7, index)).toISOString();
      database.prepare("INSERT INTO generations(id,parent_id,status,reason,path,page_count,created_at,published_at,health_json) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(id, index === 1 ? null : `gen-history-${index - 1}`, "published", `history ${index}`, `generations/${id}`, 1, created, created, JSON.stringify({ status: "healthy", warnings: [{ message: "large derived detail" }] }));
      database.prepare("INSERT INTO page_versions(slug,generation_id,content_hash,page_json,created_at) VALUES(?,?,?,?,?)")
        .run("release-runbook", id, `hash-${index}`, JSON.stringify({ slug: "release-runbook", title: `Version ${index}`, sources: [{ source_id: "src-test" }] }), created);
      const wiki = join(generationRoot, id, "wiki");
      mkdirSync(join(wiki, "pages"), { recursive: true, mode: 0o700 });
      writeFileSync(join(wiki, "pages", "release-runbook.md"), `# Version ${index}\n`, { mode: 0o600 });
      writeFileSync(join(generationRoot, id, "manifest.json"), JSON.stringify({ generation_id: id }), { mode: 0o600 });
    }
    database.prepare("UPDATE state SET value=? WHERE key='current_generation'").run("gen-history-5");
    database.prepare(
      `INSERT INTO sources(id,kind,title,original_uri,stored_path,media_type,content_hash,extracted_text,metadata_json,status,attempts,available_at,created_at,processed_at,requeue_after_processing)
       SELECT ?,kind,title,original_uri,stored_path,media_type,content_hash,extracted_text,metadata_json,status,attempts,available_at,?,processed_at,requeue_after_processing FROM sources WHERE id='src-test'`,
    ).run("src-aaaaaaaaaaaaaaaaaaaaaaaa", "2026-07-01T00:00:00.000Z");
  } finally {
    database.close();
  }
  const plan = generationHistoryPlan(config, store, 2);
  assert.deepEqual(plan.retained_generation_ids, ["gen-history-5", "gen-history-4"]);
  assert.equal(plan.page_versions_to_remove, 5);
  assert.equal(plan.filesystem_entries_to_remove, 3);
  const result = applyGenerationHistoryPlan(config, store, plan, { vacuum: false }) as { page_versions_removed: number; retained_generations: number };
  assert.equal(result.page_versions_removed, 5);
  assert.equal(result.retained_generations, 2);
  assert.equal(existsSync(join(generationRoot, "gen-history-5", "manifest.json")), true);
  assert.equal(existsSync(join(generationRoot, "gen-history-1")), false);
  assert.equal(existsSync(join(brainHome, "raw", "test.md")), true, "immutable evidence must not be pruned with derived history");
  const check = store.connect();
  try {
    assert.equal(Number((check.prepare("SELECT COUNT(*) count FROM page_versions").get() as { count: number }).count), 0);
    assert.equal(Number((check.prepare("SELECT COUNT(*) count FROM generation_page_map").get() as { count: number }).count), 2);
    assert.equal(Number((check.prepare("SELECT COUNT(*) count FROM page_objects").get() as { count: number }).count), 2);
    assert.equal(Number((check.prepare("SELECT COUNT(*) count FROM generations WHERE status='metadata-only'").get() as { count: number }).count), 3);
  } finally {
    check.close();
  }
  assert.equal(store.pagesForGeneration("gen-history-5").get("release-runbook")?.title, "Version 5");
  const deletion = previewSourceDeletion(store, "src-aaaaaaaaaaaaaaaaaaaaaaaa") as { safe_to_apply: boolean; reason: string };
  assert.equal(deletion.safe_to_apply, false);
  assert.equal(deletion.reason, "compacted-history-may-reference-source");

  config.storage = { auto_history_compaction: true, generation_history_limit: 2, generation_history_max_bytes: 64 * 1024 * 1024 };
  const overflow = store.connect();
  try {
    overflow.prepare("INSERT INTO generations(id,parent_id,status,reason,path,page_count,created_at,published_at,health_json) VALUES(?,?,?,?,?,?,?,?,?)")
      .run("gen-history-6", "gen-history-5", "published", "history 6", "generations/gen-history-6", 1, "2026-08-06T00:00:00.000Z", "2026-08-06T00:00:00.000Z", "{}");
    overflow.prepare("INSERT INTO generation_page_map(generation_id,slug,content_hash) SELECT ?,slug,content_hash FROM generation_page_map WHERE generation_id=?")
      .run("gen-history-6", "gen-history-5");
    overflow.prepare("UPDATE state SET value=? WHERE key='current_generation'").run("gen-history-6");
  } finally {
    overflow.close();
  }
  mkdirSync(join(generationRoot, "gen-history-6"), { recursive: true, mode: 0o700 });
  writeFileSync(join(generationRoot, "gen-history-6", "manifest.json"), JSON.stringify({ generation_id: "gen-history-6" }), { mode: 0o600 });
  maintainGenerationHistory(config, store);
  const bounded = store.connect();
  try {
    assert.equal(Number((bounded.prepare("SELECT COUNT(*) count FROM generations WHERE status='published'").get() as { count: number }).count), 2);
  } finally {
    bounded.close();
  }
});

test("large additive-compatible databases avoid byte-for-byte update snapshots", () => {
  assert.equal(databaseSnapshotStrategy("backward-compatible-additive-v1", 5 * 1024 ** 3, 4 * 1024 ** 3), "preserve-compatible-database");
  assert.equal(databaseSnapshotStrategy("backward-compatible-additive-v1", 2 * 1024 ** 3, 4 * 1024 ** 3), "copy");
  assert.equal(databaseSnapshotStrategy("unknown", 5 * 1024 ** 3, 4 * 1024 ** 3), "copy");
});

test("update history pruning is preview-first and retains the newest rollback snapshot", async () => {
  const previousMachineHome = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  const machine = join(workspace, "history-pruning-machine");
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = machine;
  try {
    for (const name of ["2026-01-01-old", "2026-01-02-new"]) {
      const root = join(machine, "update", "history", name);
      const databaseSnapshot = join(root, "instance-wiki.db");
      mkdirSync(root, { recursive: true, mode: 0o700 });
      writeFileSync(databaseSnapshot, name, { mode: 0o600 });
      writeFileSync(join(root, "snapshot.json"), JSON.stringify({
        format: 1,
        distribution: "business-wiki-oss",
        created_at: name,
        installed_version: "old",
        candidate_version: "new",
        candidate_commit: name,
        entries: [{ target: "/safe/state/wiki.db", snapshot: databaseSnapshot, existed: true, directory: false }],
      }), { mode: 0o600 });
      writeFileSync(join(root, "complete.json"), "{}", { mode: 0o600 });
    }
    const preview = await pruneUpdateHistory({ keep: 1 }) as { preview_only: boolean; remove_count: number; retained: Array<{ path: string }> };
    assert.equal(preview.preview_only, true);
    assert.equal(preview.remove_count, 1);
    assert.match(preview.retained[0]!.path, /2026-01-02-new$/);
    const applied = await pruneUpdateHistory({ keep: 1, apply: true }) as { applied: boolean; removed: number };
    assert.equal(applied.applied, true);
    assert.equal(applied.removed, 1);
    assert.equal(existsSync(join(machine, "update", "history", "2026-01-01-old")), false);
    assert.equal(existsSync(join(machine, "update", "history", "2026-01-02-new")), true);
  } finally {
    if (previousMachineHome === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
    else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = previousMachineHome;
  }
});

test("TypeScript Lark meeting collection skips a private minute without failing the stream", async () => {
  installCompilerResources();
  const fakeLark = join(workspace, "fake-private-minute-lark.mjs");
  writeFileSync(
    fakeLark,
    `#!/usr/bin/env node
const args=process.argv.slice(2); const key=args.slice(0,2).join(" ");
if(key==="vc +search") process.stdout.write(JSON.stringify({ok:true,data:{items:[{meeting_id:"meeting-private",topic:"Private minute",end_time:"2026-08-20T10:00:00+00:00"}],has_more:false}}));
else if(key==="vc +detail") process.stdout.write(JSON.stringify({ok:true,data:{meetings:[{meeting_id:"meeting-private",topic:"Private minute",minute_token:["obcn","private","123456"].join("_"),end_time:"2026-08-20T10:00:00+00:00"}]}}));
else if(key==="minutes +detail") { process.stdout.write(JSON.stringify({ok:false,identity:"user",data:{minutes:[{minute_token:["obcn","private","123456"].join("_"),error:"No read permission for minute obcn_private_123456"}]}})); process.stderr.write("[minutes +detail] done: 1 total, 0 succeeded, 1 failed"); process.exit(1); }
else process.stdout.write(JSON.stringify({ok:true,data:{}}));
`,
    { mode: 0o700 },
  );
  chmodSync(fakeLark, 0o700);
  const config = loadConfig(brainHome);
  await setLarkEnabled(config, true);
  config.lark_collector = {
    lark_cli_executable: fakeLark,
    max_windows_per_stream: 1,
    max_meeting_pages: 1,
    max_meeting_candidates: 12,
    settle_minutes: 0,
    meeting_settle_minutes: 0,
    initial_lookback_hours: 1,
  };
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const collected = await collectLark(config, store, { streams: ["vc.ended"] });
  assert.equal(collected.code, 0, JSON.stringify(collected));
  assert.equal(collected.result.inaccessible, 1, JSON.stringify(collected));
  assert.deepEqual(collected.result.error_categories, []);
  const health = collectorHealth(config, store) as { status: string; streams: Array<{ stream: string; status: string; active_window: unknown; consecutive_failures: number }> };
  const meeting = health.streams.find((stream) => stream.stream === "vc.ended");
  assert.equal(health.status, "healthy", JSON.stringify(health));
  assert.equal(meeting?.status, "idle");
  assert.equal(meeting?.active_window, null);
  assert.equal(meeting?.consecutive_failures, 0);
});

test("TypeScript Lark collector yields quietly when a machine update has priority", async () => {
  const previousMachineHome = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(workspace, "lark-update-preemption-machine");
  const config = loadConfig(brainHome);
  await setLarkEnabled(config, true);
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const intent = beginUpdateIntent();
  try {
    const collected = await collectLark(config, store);
    assert.equal(collected.code, 75);
    assert.equal(collected.result.status, "busy");
    assert.equal(collected.result.reason, "update-preempted");
    assert.equal(collected.result.alert_required, false);
  } finally {
    clearUpdateIntent(intent);
    if (previousMachineHome === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
    else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = previousMachineHome;
  }
});

test("TypeScript Lark collector enforces unmuted scope, pseudonymization, selection, and checkpoints", async () => {
  installCompilerResources();
  const fakeLark = join(workspace, "fake-lark.mjs");
  writeFileSync(
    fakeLark,
    `#!/usr/bin/env node
const args=process.argv.slice(2); const key=args.slice(0,2).join(" ");
let data={};
if(key==="im +chat-list") data={filter:{applied:"exclude_muted",fetched_count:2,returned_count:1,filtered_count:1},chats:[{chat_id:"oc_unmuted123",name:"Useful group",chat_status:"normal"}],has_more:false};
else if(key==="im +messages-search") data={messages:[{message_id:"om_message123",chat_name:"Useful group",content:{text:"<at user_id='ou_person123'>Alice Example</at> shared https://fictional-press.larkoffice.com/docx/doxcnExample123 as a reusable release rollback procedure"},create_time:"2026-08-20T10:00:00+00:00",message_app_link:"https://applink.feishu.cn/client/chat/open?open_chat_id=oc_unmuted123",sender:{id:"ou_person123",id_type:"open_id",name:"Alice Example",sender_type:"user"}}],has_more:false};
else data={};
process.stdout.write(JSON.stringify({ok:true,data}));
`,
    { mode: 0o700 },
  );
  chmodSync(fakeLark, 0o700);
  const fakeAgent = join(workspace, "fake-lark-agent.mjs");
  writeFileSync(
    fakeAgent,
    `#!/usr/bin/env node
import {writeFileSync} from "node:fs";
const args=process.argv.slice(2); const output=args[args.indexOf("--output-last-message")+1];
writeFileSync(output,JSON.stringify({selections:[{candidate_id:"candidate-0001",title:"Release rollback procedure",relevance_reason:"Reusable operating procedure",business_tags:["release","rollback"],memory_scope:"workspace",retention:"durable",retention_until:null,redact_terms:["Alice Example","Useful group"]}]}));
`,
    { mode: 0o700 },
  );
  chmodSync(fakeAgent, 0o700);
  const config = loadConfig(brainHome);
  await setLarkEnabled(config, true);
  config.lark_collector = {
    lark_cli_executable: fakeLark,
    group_chat_mode: "unmuted",
    max_windows_per_stream: 1,
    max_message_pages_per_query: 2,
    message_queries: [""],
    settle_minutes: 0,
    initial_lookback_hours: 1,
  };
  config.agent = { provider: "codex" };
  config.codex = { executable: fakeAgent, roles: { "lark-selector": { preferred_models: [] } } };
  const store = new Store(config, { readOnly: false });
  store.initialize();
  for (const [deadline, budget, reason] of [[Date.now()-1, 10, "deadline"], [Date.now()+60_000, 0, "requests"]] as const) {
    const yielded = await withAgentBudget(deadline, budget, () => collectLark(config, store, {streams:["im.group"]}));
    assert.equal(yielded.code, 75);
    assert.equal(yielded.result.reason, "worker-"+reason);
    const pending = store.connect();
    try {
      const row = pending.prepare("SELECT * FROM collector_checkpoints WHERE stream='im.group'").get()!;
      assert.equal(row.status, "pending");
      assert.equal(row.consecutive_failures, 0);
      assert.ok(row.active_window_start && row.active_window_end);
      assert.equal(row.discovered_through, null);
    } finally {pending.close();}
  }
  const collected = await collectLark(config, store, { streams: ["im.group"] });
  assert.equal(collected.code, 0, JSON.stringify(collected));
  assert.equal(collected.result.new_sources, 1, JSON.stringify(collected));
  const database = store.connect();
  const source = database.prepare("SELECT original_uri,extracted_text,metadata_json FROM sources WHERE original_uri LIKE 'lark://im.group/%'").get() as {
    original_uri: string;
    extracted_text: string;
    metadata_json: string;
  };
  database.close();
  assert.match(source.original_uri, /^lark:\/\/im\.group\/[0-9a-f]{24}\/[0-9a-f]{24}$/);
  assert.doesNotMatch(source.original_uri, /oc_unmuted123|om_message123/);
  assert.match(source.extracted_text, /rollback procedure/);
  assert.match(source.extracted_text, /群聊：Useful group/);
  assert.match(source.extracted_text, /发送人：Alice Example/);
  assert.match(source.extracted_text, /@Alice Example shared https:\/\/fictional-press\.larkoffice\.com\/docx\/doxcnExample123/);
  assert.doesNotMatch(source.extracted_text, /ou_person123|oc_unmuted123|om_message123/);
  const metadata = JSON.parse(source.metadata_json) as Record<string, unknown>;
  assert.equal(metadata.chat_name, "Useful group");
  assert.equal(metadata.sender_name, "Alice Example");
  assert.equal(metadata.source_url, "https://applink.feishu.cn/client/chat/open?open_chat_id=oc_unmuted123");
  const health = collectorHealth(config, store);
  assert.equal(health.status, "healthy");
  const stream = (health.streams as Array<{ stream: string; active_window: unknown; discovered_through: unknown }>).find((item) => item.stream === "im.group");
  assert.equal(stream?.active_window, null);
  assert.ok(stream?.discovered_through);
});

test("Lark API diagnostics classify protocol fields without persisting private error bodies", async () => {
  const fakeLark = join(workspace, "error-lark.mjs");
  const config = loadConfig(brainHome);
  await setLarkEnabled(config, true);
  config.lark_collector = { lark_cli_executable: fakeLark, settle_minutes: 0, initial_lookback_hours: 1 };
  const store = new Store(config, { readOnly: false }); store.initialize();
  const error = { type: "validation", subtype: "invalid_parameter", code: 99992402, message: "auth permission required PRIVATE_DOCUMENT_BODY", access_token: "PRIVATE_TOKEN" };
  writeFileSync(fakeLark, `#!/usr/bin/env node\nprocess.stderr.write(JSON.stringify(${JSON.stringify({ ok: false, error })}));process.exit(1);`, { mode: 0o700 });
  const result = await collectLark(config, store, { streams: ["docs.opened"] });
  assert.deepEqual(result.result.error_categories, ["parse"]);
  const failure = (result.result.failures as any[])[0];
  assert.equal(failure.stage, "discover");
  assert.equal(failure.diagnostic.operation, "drive +search");
  assert.equal(failure.diagnostic.native_code, 99992402);
  assert(!JSON.stringify(result).includes("PRIVATE_"));
  assert(!String(store.getState("lark.failure.docs.opened")).includes("PRIVATE_"));
  writeFileSync(fakeLark, "#!/usr/bin/env node\nprocess.stderr.write('missing required parameter PRIVATE_DOCUMENT_BODY');process.exit(1);", { mode: 0o700 });
  assert.deepEqual((await collectLark(config, store, { streams: ["docs.opened"] })).result.error_categories, ["parse"], "required alone is not an auth error");
});

test("Lark large responses stay bounded and process failures cannot be misclassified as authorization", async () => {
  installCompilerResources();
  const fakeAgent = join(workspace, "empty-selection.mjs");
  writeFileSync(fakeAgent, `#!/usr/bin/env node\nimport {writeFileSync} from 'node:fs';const a=process.argv.slice(2);process.stdin.resume();process.stdin.once('end',()=>writeFileSync(a[a.indexOf('--output-last-message')+1],'{"selections":[]}'));`, { mode: 0o700 });
  const fakeLark = join(workspace, "large-lark.mjs");
  const writeLark = (size: number, delay = 0): void => {
    writeFileSync(fakeLark, `#!/usr/bin/env node\nconst key=process.argv.slice(2,4).join(' ');setTimeout(()=>process.stdout.write(JSON.stringify({ok:true,data:key==='drive +search'?{items:[{token:'doc_fixture',title:'Reusable auth procedure'}],has_more:false}:{document:{document_id:'doc_fixture',content:'auth permission login '.repeat(${size})}}})),${delay});`, { mode: 0o700 });
  };
  const config = loadConfig(brainHome);
  await setLarkEnabled(config, true);
  config.agent = { provider: "codex" };
  config.codex = { executable: fakeAgent };
  const collectorSettings = { lark_cli_executable: fakeLark, settle_minutes: 0, initial_lookback_hours: 1, command_timeout_seconds: 60 };
  config.lark_collector = collectorSettings;
  const store = new Store(config, { readOnly: false }); store.initialize();
  writeLark(70_000);
  assert.equal((await collectLark(config, store, { streams: ["docs.opened"] })).code, 0, "a valid response above the old 1 MiB limit must succeed");
  writeLark(900_000);
  const large = await collectLark(config, store, { streams: ["docs.opened"] });
  assert.deepEqual(large.result.error_categories, ["budget"], "truncated body keywords are not authorization errors");
  assert.deepEqual((large.result.failures as any[]).map(({ stage, category }) => ({ stage, category })), [{ stage: "discover", category: "budget" }]);
  const failed = (collectorHealth(config, store).streams as any[]).find(x => x.stream === "docs.opened");
  assert.equal(failed.failure.stage, "discover");
  assert.ok(failed.active_window, "a failure preserves the retry window");
  collectorSettings.command_timeout_seconds = 0.01;
  writeLark(1, 100);
  const slow = await collectLark(config, store, { streams: ["docs.opened"] });
  assert.deepEqual(slow.result.error_categories, ["transient"]);
  collectorSettings.command_timeout_seconds = 60;
  writeLark(1);
  assert.equal((await collectLark(config, store, { streams: ["docs.opened"] })).code, 0);
  const recovered = (collectorHealth(config, store).streams as any[]).find(x => x.stream === "docs.opened");
  assert.equal(recovered.failure, null);
  assert.equal(recovered.active_window, null);
});

test("TypeScript UI starts from any directory and switches registered workspaces", async () => {
  const firstConfig = loadConfig(brainHome);
  const firstStore = new Store(firstConfig, { readOnly: false });
  firstStore.initialize();
  const linkedSource = await ingestExternalText(firstConfig, firstStore, "群聊：Useful group\n发送人：Alice Example\n消息：UI source link", {
    title: "UI source link",
    kind: "chat-record",
    originalUri: "lark://im.group/111111111111111111111111/222222222222222222222222",
    metadata: {
      source_url: "https://applink.feishu.cn/client/chat/open?open_chat_id=oc_example",
      source_label: "在飞书中打开消息",
      sender_name: "Alice Example",
      chat_name: "Useful group",
    },
  });
  const quarantinedSource = await ingestExternalText(firstConfig, firstStore, "Quarantined source body", {
    title: "Quarantined source",
    kind: "operation-record",
    originalUri: "memory://quarantine-ui-test",
  });
  const quarantineRetryAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const quickRetryAt = new Date(Date.now() + 2 * 60_000).toISOString();
  const quarantineCreatedAt = new Date(Date.now() - 60_000).toISOString();
  const quarantineDatabase = firstStore.connect();
  try {
    quarantineDatabase.prepare("UPDATE sources SET status='quarantined',attempts=5,available_at=?,error=? WHERE id=?")
      .run(quarantineRetryAt, "all configured Agent providers failed: 401 Unauthorized Invalid token SECRET-SHOULD-NOT-LEAK", quarantinedSource.source_id);
    quarantineDatabase.prepare("INSERT INTO events(id,event_type,session_id,cwd,payload_json,priority,status,attempts,available_at,created_at,error) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run("evt-quarantine-ui-test", "RepositorySnapshotChanged", null, workspace, "{}", 0, "quarantined", 5, quarantineRetryAt, quarantineCreatedAt, "Agent output is not valid JSON: SECRET-SHOULD-NOT-LEAK");
    quarantineDatabase.prepare("INSERT INTO events(id,event_type,session_id,cwd,payload_json,priority,status,attempts,available_at,created_at,error) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run("evt-quick-retry-ui-test", "Stop", null, workspace, "{}", 0, "queued", 2, quickRetryAt, new Date(Date.now() - 30_000).toISOString(), "Agent timed out after 600 seconds: SECRET-SHOULD-NOT-LEAK");
  } finally {
    quarantineDatabase.close();
  }
  const secondWorkspace = join(workspace, "ui-second-workspace");
  mkdirSync(secondWorkspace, { mode: 0o700 });
  const initialized = initializeWorkspace(secondWorkspace, { name: "Second UI", rootsMode: "none" });
  const secondBrain = String(initialized.brain_home);
  const registry = join(workspace, "ui-registry.json");
  writeFileSync(
    registry,
    JSON.stringify({
      version: 1,
      instances: [
        { instance_id: "first-instance-01", workspace_id: "first", brain_home: brainHome, workspace_root: workspace, active: true, registered_at: new Date().toISOString(), updated_at: new Date().toISOString() },
        { instance_id: "second-instance-1", workspace_id: "second", brain_home: secondBrain, workspace_root: secondWorkspace, active: true, registered_at: new Date().toISOString(), updated_at: new Date().toISOString() },
      ],
    }),
    { mode: 0o600 },
  );
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const bundle = join(repositoryRoot, "src", "brainwiki", "resources", "runtime-ts", "business-wiki-oss.mjs");
  const uiHome = join(workspace, "ui-home");
  mkdirSync(uiHome, { recursive: true, mode: 0o700 });
  const child = spawn(process.execPath, [bundle, "ui", "--host", "127.0.0.1", "--port", "0", "--strict-port"], {
    cwd: tmpdir(),
    env: {
      ...process.env,
      HOME: uiHome,
      BUSINESS_WIKI_OSS_REGISTRY: registry, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0",
      BUSINESS_WIKI_OSS_MACHINE_HOME: join(workspace, "ui-machine"),
      BUSINESS_WIKI_OSS_PACKAGE_RESOURCES: join(repositoryRoot, "src", "brainwiki", "resources"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const startup = new Promise<{ url: string; port: number }>((resolvePromise, rejectPromise) => {
    let output = "";
    const timer = setTimeout(() => rejectPromise(new Error(`UI readiness timed out: ${output}`)), 10_000);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const line = output.split("\n").find((item) => item.trim().startsWith("{"));
      if (!line) return;
      clearTimeout(timer);
      resolvePromise(JSON.parse(line) as { url: string; port: number });
    });
    child.once("error", error => { clearTimeout(timer); rejectPromise(error); });
    child.once("exit", code => { clearTimeout(timer); rejectPromise(new Error(`UI exited ${code} before ready`)); });
  });
  try {
    const ready = await startup;
    const base = `http://127.0.0.1:${ready.port}`;
    const favicon = await fetch(`${base}/favicon.svg`);
    assert.equal(favicon.status, 200);
    assert.match(favicon.headers.get("content-type") ?? "", /^image\/svg\+xml/);
    assert.match(await favicon.text(), /<title id="title">Business Wiki<\/title>/);
    const faviconFallback = await fetch(`${base}/favicon.ico`);
    assert.equal(faviconFallback.status, 200);
    assert.match(faviconFallback.headers.get("content-type") ?? "", /^image\/svg\+xml/);
    const index = await (await fetch(`${base}/index.html`)).text();
    assert.match(index, /rel="icon"[^>]+data:image\/svg\+xml;base64/);
    assert.match(index, /id="agentEnvironmentDraftRows"/);
    assert.match(index, /保存全部变量/);
    const instances = await (await fetch(`${base}/api/instances?workspace=second-instance-1`)).json() as { instances: unknown[]; selected_instance_id: string; csrf_token: string };
    assert.equal(instances.instances.length, 2);
    assert.equal(instances.selected_instance_id, "second-instance-1");
    const overview = await (await fetch(`${base}/api/overview?workspace=second-instance-1`)).json() as { write_target: string; workspace: { name: string }; version_label: string };
    assert.equal(overview.workspace.name, "Second UI");
    assert.equal(overview.version_label, JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")).version);
    const projects = await (await fetch(`${base}/api/projects?workspace=second-instance-1`)).json() as { repositories: unknown[] };
    assert.equal(projects.repositories.length, 0);
    const timelinePayload = await (await fetch(`${base}/api/timeline?workspace=first-instance-01&limit=100`)).json() as { items: Array<{ source_id?: string; status: string; status_label: { label: string }; queue?: { attempts: number; retry_at: string; automatic_recheck: boolean; quick_retry?: boolean; reason: { key: string; label: string } } }>; retry_summary: { quarantined: number; quick_retry: number; next_retry_at: string } };
    const quarantinedSourceItem = timelinePayload.items.find((item) => item.source_id === quarantinedSource.source_id);
    assert.equal(quarantinedSourceItem?.status, "quarantined");
    assert.equal(quarantinedSourceItem?.status_label.label, "等待自动复查");
    assert.equal(quarantinedSourceItem?.queue?.attempts, 5);
    assert.equal(quarantinedSourceItem?.queue?.automatic_recheck, true);
    assert.equal(quarantinedSourceItem?.queue?.retry_at, quarantineRetryAt);
    assert.equal(quarantinedSourceItem?.queue?.reason.key, "providers-failed");
    const quarantinedEventItem = timelinePayload.items.find((item) => item.source_id === "evt-quarantine-ui-test");
    assert.equal(quarantinedEventItem?.queue?.reason.key, "invalid-output");
    const quickRetryEventItem = timelinePayload.items.find((item) => item.source_id === "evt-quick-retry-ui-test");
    assert.equal(quickRetryEventItem?.queue?.quick_retry, true);
    assert.equal(quickRetryEventItem?.queue?.retry_at, quickRetryAt);
    assert.equal(quickRetryEventItem?.queue?.reason.key, "agent-timeout");
    assert.equal(timelinePayload.retry_summary.quarantined, 2);
    assert.equal(timelinePayload.retry_summary.quick_retry, 1);
    assert.equal(timelinePayload.retry_summary.next_retry_at, quickRetryAt);
    assert.equal(JSON.stringify(timelinePayload).includes("SECRET-SHOULD-NOT-LEAK"), false);
    const retryDatabase = firstStore.connect();
    const earlier = new Date(Date.now() + 60_000).toISOString();
    try {
      const insert = retryDatabase.prepare(`INSERT INTO events(id,event_type,cwd,payload_json,status,attempts,available_at,created_at,error)
        VALUES(?,'Stop',?,'{}','queued',0,?,?,?)`);
      const current = new Date().toISOString();
      insert.run("evt-provider", workspace, earlier, current,
        "AgentInvocationFailure: all configured Agent providers failed for role doctor: traex/default: llm response empty stream SECRET-SHOULD-NOT-LEAK");
      insert.run("evt-cooldown", workspace, earlier, current, "all Agent providers cooling down until " + earlier);
      insert.run("evt-budget", workspace, current, current, "Background work deferred by requests budget");
      insert.run("evt-deferred", workspace, earlier, current, null);
      insert.run("evt-updating", workspace, current, current, "preempted by higher-priority Business Wiki update");
    } finally { retryDatabase.close(); }
    const updated = await (await fetch(`${base}/api/timeline?workspace=first-instance-01&limit=100`)).json() as {
      items: Array<{ source_id: string; queue: { attempts: number; schedule?: string; retry_at?: string; quick_retry?: boolean;
        reason?: { key: string }; provider_failures?: Array<{ provider: string; category: string }> } }>;
      retry_summary: ReturnType<Store["retryScheduleSummary"]>;
    };
    const scheduled = (key: string) => updated.items.find(item => item.source_id === "evt-" + key)!.queue;
    assert.deepEqual(updated.retry_summary, { quarantined: 2, quick_retry: 3, provider_wait: 2, budget_wait: 1, next_retry_at: earlier });
    assert.equal(scheduled("provider").attempts, 0);
    assert.equal(scheduled("provider").quick_retry, true);
    assert.equal(scheduled("provider").retry_at, earlier);
    assert.equal(scheduled("provider").provider_failures?.[0]?.category, "provider-transient");
    assert.equal(scheduled("cooldown").reason?.key, "provider-cooldown");
    assert.deepEqual(scheduled("cooldown").provider_failures, []);
    assert.equal(scheduled("budget").quick_retry, false);
    assert.equal(scheduled("budget").reason?.key, "run-budget");
    assert.equal(scheduled("deferred").schedule, undefined);
    assert.equal(scheduled("updating").schedule, undefined);
    assert.equal(JSON.stringify(updated).includes("SECRET-SHOULD-NOT-LEAK"), false);
    const healthAfter = await (await fetch(`${base}/api/overview?workspace=first-instance-01`)).json() as {health: {retry_summary: unknown}};
    assert.deepEqual(healthAfter.health.retry_summary, updated.retry_summary);
    const collected: string[] = [];
    let nextCursor = "";
    for (let i = 0; i < 5; i++) {
      const params = new URLSearchParams({ workspace: "first-instance-01", waiting: "1", limit: "2", before: nextCursor });
      const page = await (await fetch(`${base}/api/timeline?${params}`)).json() as {
        items: Array<{ source_id: string }>; next_cursor: string | null; has_more: boolean;
        filter: {waiting: boolean}; retry_summary: unknown;
      };
      assert.equal(page.filter.waiting, true);
      assert.deepEqual(page.retry_summary, updated.retry_summary);
      collected.push(...page.items.map(item => item.source_id));
      if (!page.has_more) break;
      nextCursor = page.next_cursor!;
      assert.ok(nextCursor);
    }
    assert.deepEqual(collected.sort(), [quarantinedSource.source_id, "evt-quarantine-ui-test", "evt-quick-retry-ui-test",
      "evt-provider", "evt-cooldown", "evt-budget"].sort());
    const emptyWindow = await (await fetch(`${base}/api/timeline?workspace=first-instance-01&waiting=1&to=2001-01-01`)).json() as {
      items: unknown[]; retry_summary: unknown;
    };
    assert.deepEqual(emptyWindow.items, []);
    assert.deepEqual(emptyWindow.retry_summary, updated.retry_summary);
    const graphPayload = await (await fetch(`${base}/api/graph?workspace=first-instance-01`)).json() as { nodes: unknown[] };
    assert.ok(Array.isArray(graphPayload.nodes));
    const runbooks = await (await fetch(`${base}/api/runbooks?workspace=first-instance-01&limit=20`)).json() as { runbooks: Array<{ slug: string }> };
    assert.equal(runbooks.runbooks[0]?.slug, "release-runbook");
    const searchPayload = await (await fetch(`${base}/api/search?workspace=first-instance-01&q=${encodeURIComponent("发布失败")}`)).json() as { trace_id: string };
    assert.ok(searchPayload.trace_id);
    const linked = await (await fetch(`${base}/api/source/${encodeURIComponent(linkedSource.source_id)}?workspace=first-instance-01`)).json() as { source: { external_url: string; external_label: string; attribution: Record<string, string> } };
    assert.equal(linked.source.external_url, "https://applink.feishu.cn/client/chat/open?open_chat_id=oc_example");
    assert.equal(linked.source.external_label, "在飞书中打开消息");
    assert.deepEqual(linked.source.attribution, { sender_name: "Alice Example", chat_name: "Useful group" });
    const feedback = await fetch(`${base}/api/feedback?workspace=first-instance-01`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-business-wiki-oss-csrf": instances.csrf_token },
      body: JSON.stringify({ query_id: searchPayload.trace_id, rating: "useful" }),
    });
    assert.equal(feedback.status, 200, await feedback.text());
    const post = async (path: string, body: unknown, contentType = "application/json"): Promise<Response> => fetch(`${base}${path}${path.includes("?") ? "&" : "?"}workspace=second-instance-1`, {
      method: "POST",
      headers: { "content-type": contentType, "x-business-wiki-oss-csrf": instances.csrf_token, "x-business-wiki-oss-target": overview.write_target },
      body: contentType === "application/json" ? JSON.stringify(body) : body as BodyInit,
    });
    const management = await (await fetch(`${base}/api/manage?workspace=second-instance-1`)).json() as { agent: { configured: string; models: Record<string, { mode: string }> }; lark: { enabled: boolean }; environment: { configured: boolean } };
    assert.equal(management.agent.configured, "auto");
    assert.equal(management.agent.models.codex?.mode, "inherit");
    assert.equal(management.lark.enabled, false);
    assert.equal(management.environment.configured, false);
    const providerResponse = await post("/api/manage/agent/provider", { provider: "codex" });
    const providerPayload = await providerResponse.json() as { configured: string; error?: string };
    assert.equal(providerResponse.status, 200, JSON.stringify(providerPayload));
    assert.equal(providerPayload.configured, "codex");
    for (const [query, code] of [["",409],["?workspace=missing",404],["?workspace=first-instance-01",409],["?workspace=second-instance-1&workspace=first-instance-01",409]] as const) {
      const rejected = await fetch(base+"/api/manage/add-text"+query, { method:"POST", headers: { "content-type":"application/json",
        "x-business-wiki-oss-csrf":instances.csrf_token, "x-business-wiki-oss-target":overview.write_target }, body: JSON.stringify({title:"hidden",text:"wrong library"}) });
      assert.equal(rejected.status, code);
    }
    assert.equal((await fetch(base+"/api/overview?workspace=missing")).status, 404);
    const unavailable = await (await fetch(base+"/api/instances?workspace=missing")).json() as {selected_instance_id:string;invalid_workspace:boolean};
    assert.equal(unavailable.invalid_workspace,true); assert.equal(unavailable.selected_instance_id,"");
    const addResponse = await post("/api/manage/add-text", { title: "UI managed note", text: "A reusable UI management fact", kind: "note" });
    const added = await addResponse.json() as { source: { source_id: string; inserted: boolean } };
    assert.equal(addResponse.status, 200, JSON.stringify(added));
    assert.equal(added.source.inserted, true);
    const uploadResponse = await post("/api/manage/add-file?filename=ui-upload.txt&title=UI%20upload", Buffer.from("uploaded evidence"), "text/plain");
    const uploaded = await uploadResponse.json() as { source: { inserted: boolean } };
    assert.equal(uploadResponse.status, 200, JSON.stringify(uploaded));
    assert.equal(uploaded.source.inserted, true);
    const modelResponse = await post("/api/manage/agent/model", { adapter: "codex", mode: "explicit", model: "sample-reasoning" });
    const modelPayload = await modelResponse.json() as { error?: string };
    assert.equal(modelResponse.status, 200, JSON.stringify(modelPayload));
    const modelConfig = JSON.parse(readFileSync(join(secondBrain, "config.json"), "utf8")) as { agent: { models: { codex: { mode: string; model: string } } } };
    assert.deepEqual(modelConfig.agent.models.codex, { mode: "explicit", model: "sample-reasoning" });
    const inheritResponse = await post("/api/manage/agent/model", { adapter: "codex", mode: "inherit" });
    const inheritPayload = await inheritResponse.json() as { error?: string };
    assert.equal(inheritResponse.status, 200, JSON.stringify(inheritPayload));
    const environmentResponse = await post("/api/manage/agent/environment/variable", {
      action: "set-many",
      scope: "codex",
      variables: [
        { name: "HTTPS_PROXY", value: "http://ui-proxy.example.test:8118", secret: true },
        { name: "NO_PROXY", value: "127.0.0.1,localhost", secret: false },
      ],
    });
    const environmentPayload = await environmentResponse.json() as { scopes?: Record<string, { variables: Array<{ name: string }> }>; error?: string };
    assert.equal(environmentResponse.status, 200, JSON.stringify(environmentPayload));
    assert.deepEqual(environmentPayload.scopes?.codex?.variables.map((item) => item.name), ["HTTPS_PROXY", "NO_PROXY"]);
    assert.equal(JSON.stringify(environmentPayload).includes("ui-proxy.example.test"), false);
    const uiResolver = join(workspace, "ui-agent-environment-resolver.mjs");
    writeFileSync(uiResolver, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({version:1,environment:{UI_DYNAMIC_ENV:"ready"}}));\n`, { mode: 0o700 });
    chmodSync(uiResolver, 0o700);
    const resolverResponse = await post("/api/manage/agent/environment/resolver", { action: "set", scope: "codex", executable: uiResolver, args: [], timeout_seconds: 5 });
    assert.equal(resolverResponse.status, 200, await resolverResponse.text());
    const environmentTestResponse = await post("/api/manage/agent/environment/test", { adapter: "codex" });
    const environmentTestPayload = await environmentTestResponse.json() as { ok?: boolean; injected_keys?: string[]; error?: string };
    assert.equal(environmentTestResponse.status, 200, JSON.stringify(environmentTestPayload));
    assert.equal(environmentTestPayload.ok, true);
    assert.deepEqual(environmentTestPayload.injected_keys, ["HTTPS_PROXY", "NO_PROXY", "UI_DYNAMIC_ENV"]);
    const managementAfterEnvironmentTest = await (await fetch(`${base}/api/manage?workspace=second-instance-1`)).json() as { environment: { last_resolution: { codex: { ok: boolean; source: string; injected_keys: string[] } } } };
    assert.equal(managementAfterEnvironmentTest.environment.last_resolution.codex.ok, true);
    assert.equal(managementAfterEnvironmentTest.environment.last_resolution.codex.source, "manual-test");
    assert.deepEqual(managementAfterEnvironmentTest.environment.last_resolution.codex.injected_keys, ["HTTPS_PROXY", "NO_PROXY", "UI_DYNAMIC_ENV"]);
    const visibleSettings = await (await fetch(`${base}/api/manage?workspace=second-instance-1`)).json() as { environment: { scopes: Record<string, { variables: Array<{ name: string; value: string }> }> } };
    assert.equal(visibleSettings.environment.scopes.codex?.variables.find((item) => item.name === "HTTPS_PROXY")?.value, "http://ui-proxy.example.test:8118");
    const clearVariablesResponse = await post("/api/manage/agent/environment/variable", { action: "clear", scope: "codex" });
    assert.equal(clearVariablesResponse.status, 200);
    const afterVariableClear = await (await post("/api/manage/agent/environment/test", { adapter: "codex" })).json() as { injected_keys: string[] };
    assert.deepEqual(afterVariableClear.injected_keys, ["UI_DYNAMIC_ENV"]);
    const removeEnvironmentResponse = await post("/api/manage/agent/environment/variable", { action: "remove", scope: "codex", name: "HTTPS_PROXY" });
    assert.equal(removeEnvironmentResponse.status, 200, await removeEnvironmentResponse.text());
    const removeNoProxyResponse = await post("/api/manage/agent/environment/variable", { action: "remove", scope: "codex", name: "NO_PROXY" });
    assert.equal(removeNoProxyResponse.status, 200, await removeNoProxyResponse.text());
    const clearResolverResponse = await post("/api/manage/agent/environment/resolver", { action: "clear", scope: "codex" });
    assert.equal(clearResolverResponse.status, 200, await clearResolverResponse.text());
    const larkResponse = await post("/api/manage/lark", { enabled: true });
    const larkPayload = await larkResponse.json() as { enabled: boolean; error?: string };
    assert.equal(larkResponse.status, 200, JSON.stringify(larkPayload));
    assert.equal(larkPayload.enabled, true);
    const wakeResponse = await post("/api/manage/worker/wake", {});
    const wakePayload = await wakeResponse.json() as { error?: string };
    assert.equal(wakeResponse.status, 200, JSON.stringify(wakePayload));
    assert.equal(existsSync(join(secondBrain, "state", "wakeup.signal")), true);
    const previewResponse = await post("/api/manage/source/delete/preview", { source_id: added.source.source_id });
    const deletionPlan = await previewResponse.json() as { safe_to_apply: boolean };
    assert.equal(previewResponse.status, 200, JSON.stringify(deletionPlan));
    assert.equal(deletionPlan.safe_to_apply, true);
    const deleteResponse = await post("/api/manage/source/delete/apply", { source_id: added.source.source_id });
    const deletePayload = await deleteResponse.json() as { deleted: boolean; error?: string };
    assert.equal(deleteResponse.status, 200, JSON.stringify(deletePayload));
    assert.equal(deletePayload.deleted, true);
    const deletedSource = await fetch(`${base}/api/source/${encodeURIComponent(added.source.source_id)}?workspace=second-instance-1`);
    assert.equal(deletedSource.status, 400);
  } finally {
    await stopFixtureUi(child);
  }
});

test("UI launch selects the nearest cwd instance and preserves explicit selection", async () => {
  const nested = join(workspace, "nested");
  mkdirSync(nested, { mode: 0o700 });
  const second = String(initializeWorkspace(nested, { name: "Nested UI", rootsMode: "none" }).brain_home);
  const { instanceId } = await import("../src/registry.js");
  const firstId = instanceId(loadConfig(brainHome));
  const secondId = instanceId(loadConfig(second));
  const registry = join(workspace, "launch-registry.json");
  writeFileSync(registry, JSON.stringify({ version: 1, instances: [
    { instance_id: firstId, brain_home: brainHome, workspace_root: workspace, active: true },
    { instance_id: secondId, brain_home: second, workspace_root: nested, active: true },
  ] }), { mode: 0o600 });
  const deep = join(nested, "subdir");
  mkdirSync(deep);
  const alias = join(workspace, "nested-link");
  symlinkSync(nested, alias, "dir");
  const bundle = resolve(dirname(fileURLToPath(import.meta.url)), "../../../src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs");
  for (const scenario of [
    { cwd: deep, args: [], expected: secondId },
    { cwd: workspace, args: [], expected: firstId },
    { cwd: deep, args: ["--brain-home", brainHome], expected: firstId },
    { cwd: workspace, args: ["--brain-home", join(alias, ".business-wiki-oss")], expected: secondId },
    { cwd: workspace, args: ["--registered-cwd", deep], expected: secondId },
    { cwd: tmpdir(), args: [], expected: firstId },
  ]) {
    const child = spawn(process.execPath, [bundle, ...scenario.args, "ui", "--host", "127.0.0.1", "--port", "0"], {
      cwd: scenario.cwd, env: { ...process.env, BUSINESS_WIKI_OSS_REGISTRY: registry }, stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const ready = await new Promise<{ url: string; port: number }>((resolveReady, reject) => {
        let output = "";
        const timer = setTimeout(() => reject(new Error("UI launch timed out")), 10000);
        child.once("error", error => { clearTimeout(timer); reject(error); });
        child.once("exit", () => { clearTimeout(timer); reject(new Error("UI exited before ready")); });
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (!output.includes("\n")) return;
          clearTimeout(timer);
          resolveReady(JSON.parse(output.split("\n")[0]!));
        });
      });
      if (scenario.cwd !== tmpdir()) assert.equal(new URL(ready.url).searchParams.get("workspace"), scenario.expected);
      const base = `http://127.0.0.1:${ready.port}`;
      const defaults = await (await fetch(`${base}/api/instances`)).json() as { selected_instance_id: string };
      assert.equal(defaults.selected_instance_id, scenario.expected);
      const explicit = await (await fetch(`${base}/api/instances?workspace=${firstId}`)).json() as { selected_instance_id: string };
      assert.equal(explicit.selected_instance_id, firstId);
      const overview = await (await fetch(`${base}/api/overview`)).json() as { workspace: { name: string } };
      assert.equal(overview.workspace.name, scenario.expected === secondId ? "Nested UI" : "TS Test");
    } finally {
      await stopFixtureUi(child);
    }
  }
});

test("fixture UI cleanup handles an early exit when a registration conflicts with an explicit home", async () => {
  const { instanceId } = await import("../src/registry.js");
  const registry = join(workspace, "conflict-registry.json");
  writeFileSync(registry, JSON.stringify({ version: 1, instances: [
    { instance_id: instanceId(loadConfig(brainHome)), brain_home: join(workspace, "other"), workspace_root: workspace, active: true },
  ] }), { mode: 0o600 });
  const bundle = resolve(dirname(fileURLToPath(import.meta.url)), "../../../src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs");
  const child = spawn(process.execPath, [bundle, "--brain-home", brainHome, "ui", "--host", "127.0.0.1", "--port", "0"], {
    cwd: workspace, env: { ...process.env, BUSINESS_WIKI_OSS_REGISTRY: registry }, stdio: ["ignore", "pipe", "pipe"], timeout: 10000,
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  try {
    const [code] = await once(child, "close");
    assert.equal(code, 1);
    assert.match(stderr, /explicit UI selection conflicts with the registered instance/);
  } finally {
    await stopFixtureUi(child);
  }
});

test("update notices compare prereleases and suppress stale, disabled or older releases", async () => {
  const { isNewerVersion, updateNotice, requestUpdateNotice } = await import("../src/update-notice.js");
  assert.equal(isNewerVersion("0.2.0-alpha.18", "0.2.0-alpha.9"), true);
  assert.equal(isNewerVersion("0.2.0", "0.2.0-alpha.18"), true);
  assert.equal(isNewerVersion("0.2.0-alpha.18", "0.2.0"), false);
  assert.equal(isNewerVersion("0.2.0-alpha.18", "0.2.0-alpha.18"), false);
  assert.equal(isNewerVersion("0.1.9", "0.2.0"), false);
  assert.equal(isNewerVersion("invalid", "0.2.0"), false);
  const previous = { machine: process.env.BUSINESS_WIKI_OSS_MACHINE_HOME, notify: process.env.BUSINESS_WIKI_OSS_UPDATE_NOTIFY, registry: process.env.BUSINESS_WIKI_OSS_NPM_REGISTRY };
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = workspace;
  process.env.BUSINESS_WIKI_OSS_NPM_REGISTRY = "https://fixture.invalid";
  delete process.env.BUSINESS_WIKI_OSS_UPDATE_NOTIFY;
  const cache = join(workspace, "update-notice.json");
  const value = { registry: "https://fixture.invalid", version: "0.2.0-alpha.99", checked_at: Date.now(), attempted_at: Date.now() };
  try {
    writeFileSync(cache, JSON.stringify(value), { mode: 0o600 });
    assert.equal(updateNotice("0.2.0-alpha.18")?.available_version, value.version);
    requestUpdateNotice("0.2.0-alpha.18");
    assert.equal(existsSync(join(workspace, "update-notice.lock")), false, "fresh cache must not spawn another network check");
    assert.equal(updateNotice("0.6.2"), null);
    process.env.BUSINESS_WIKI_OSS_UPDATE_NOTIFY = "0";
    assert.equal(updateNotice("0.2.0-alpha.18"), null);
    delete process.env.BUSINESS_WIKI_OSS_UPDATE_NOTIFY;
    writeFileSync(cache, JSON.stringify({ ...value, checked_at: Date.now() - 8 * 86400000 }));
    assert.equal(updateNotice("0.2.0-alpha.18"), null);
    writeFileSync(cache, "broken JSON");
    assert.equal(updateNotice("0.2.0-alpha.18"), null);
  } finally {
    for (const [key, value] of [["BUSINESS_WIKI_OSS_MACHINE_HOME", previous.machine], ["BUSINESS_WIKI_OSS_UPDATE_NOTIFY", previous.notify], ["BUSINESS_WIKI_OSS_NPM_REGISTRY", previous.registry]]) {
      if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    }
  }
});

test("legacy briefs expose unindexed applicability and retain explicit cwd without keyword-based authority", () => {
  const repo = join(workspace, "example-project");
  const initialized = spawnSync("git", ["init", "-q", repo], { encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  const nested = join(repo, "ui", "src");
  mkdirSync(nested, { recursive: true });
  const store = new Store(loadConfig(brainHome), { readOnly: false });
  const database = store.connect();
  try {
    const base = database.prepare("SELECT * FROM pages WHERE slug='release-runbook'").get() as Record<string, string | number>;
    const add = (slug: string, title: string, scope: string, status = "verified", summary = "项目已授权：完成测试后提交并合并。") => {
      const page = { ...base, slug, title, validity_scope: scope, status, summary, body: summary, memory_scope: "project", tags_json: '["policy"]' };
      database.prepare(`INSERT INTO pages (${Object.keys(page).join(",")}) VALUES (${Object.keys(page).map(() => "?").join(",")})`).run(...Object.values(page));
    };
    add("delivery-policy", "Example Project 合并授权", "example-project 项目的交付操作");
    add("other-policy", "其他项目授权", "other-project；不适用于 example-project");
    add("excluded-policy", "排除当前项目授权", "仅 other-project，不适用于 example-project");
    add("prefix-policy", "同名前缀授权", "example-project-extra");
    add("superseded-policy", "旧授权", "example-project", "superseded");
    add("unverified-policy", "待确认偏好", "example-project", "provisional", "仅助手转述，尚待核实。");
    for (let index = 0; index < 3; index += 1) add(`additional-policy-${index}`, "项目行为规范", "example-project", "verified", "其他已确认的项目约定。".repeat(30));
  } finally { database.close(); }
  const brief = buildBrief(store, "修复按钮颜色", { cwd: nested, maxChars: 1000, record: true });
  assert.equal(brief.project_context.project_key, "example-project");
  assert.match(brief.markdown, /delivery-policy/);
  assert.equal(brief.task_context.complete, false);
  assert.ok(brief.task_context.gaps.some(gap => gap.kind === "unindexed_candidates"));
  assert.ok(brief.task_context.legacy_candidates.includes("delivery-policy"));
  assert.doesNotMatch(brief.markdown, /superseded-policy/);
  assert.ok(brief.markdown.length <= 1000);
  assert.match(brief.markdown, /Coverage: incomplete/);
  assert.ok(brief.project_context.omitted_rules > 0);
  const complete = buildBrief(store, "修复按钮颜色", { cwd: nested, maxChars: 18000, record: true });
  const traces = store.connect();
  try {
    const trace = traces.prepare("SELECT result_slugs_json FROM query_log WHERE id=?").get(complete.trace_id!) as { result_slugs_json: string };
    assert.ok(JSON.parse(trace.result_slugs_json).includes("delivery-policy"));
  } finally { traces.close(); }
  assert.ok(complete.task_context.entries.some(entry => entry.status === "provisional" && entry.reason === "legacy"));
  assert.equal(buildBrief(store, "修复按钮颜色", { cwd: tmpdir() }).project_context.rules.length, 0);
  assert.equal(buildBrief(store, "修复按钮颜色", { cwd: nested, filters: { environment: "nonmatching-environment" } }).project_context.rules.length, 0);
  assert.deepEqual(buildBrief(store, "修复按钮颜色", { cwd: nested, filters: { status: "provisional" } }).project_context.rules.map(page => page.slug), ["unverified-policy"]);
  const registry = join(workspace, "brief-registry.json");
  writeFileSync(registry, JSON.stringify({ version: 1, instances: [{ active: true, workspace_root: workspace, brain_home: brainHome }] }), { mode: 0o600 });
  const bundle = resolve(dirname(fileURLToPath(import.meta.url)), "../../../src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs");
  const cli = spawnSync(process.execPath, [bundle, "--registered-cwd", nested, "brief", "修复按钮颜色", "--json", "--no-record"], { cwd: tmpdir(), env: { ...process.env, BUSINESS_WIKI_OSS_REGISTRY: registry }, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).project_context.project_key, "example-project");
  assert.match(JSON.parse(cli.stdout).markdown, /delivery-policy/);

});

test("updater accepts bounded multi-megabyte candidate status output and reports process failures", () => {
  const candidate = join(workspace, "large-output-candidate.mjs");
  writeFileSync(candidate, 'process.stdout.write("x".repeat(2 * 1024 * 1024));');
  assert.doesNotThrow(() => installCandidateInstance({bundle:candidate,resources:workspace},loadConfig(brainHome),true,"claude"));
  writeFileSync(candidate, 'process.stdout.write("x".repeat(18 * 1024 * 1024));');
  assert.throws(() => installCandidateInstance({bundle:candidate,resources:workspace},loadConfig(brainHome),true,"claude"), /ENOBUFS/);
});
