import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { beforeEach, afterEach } from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import JSZip from "jszip";
import { PNG } from "pngjs";
import { AgentRunner } from "../src/agent.js";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import type { BusinessWikiConfig, WikiPage } from "../src/contracts.js";
import { Store } from "../src/store.js";
import { Publisher } from "../src/publisher.js";
import { search, formatContext } from "../src/retrieval.js";
import { sourcePassages } from "../src/source-passages.js";
import { verifySourceQuotes } from "../src/citations.js";
import { backfillSources } from "../src/source-backfill.js";
import { cosine, createEmbedder, embedText, ensureSemanticIndex, pageCandidates, planQuery, semanticCandidates } from "../src/semantic.js";
import { pageFilterSql } from "../src/retrieval-filter.js";
import { addPath, addText } from "../src/ingest.js";
import { evaluate, answerTemplateFile } from "../src/evaluation.js";
import { Pipeline } from "../src/pipeline.js";
import { finishSourceWindow, prepareSourceWindow, sourceCoverageReport, sourceExcerpt, reconcileSourceCoverage } from "../src/source-coverage.js";
import { searchBlob, sha256 } from "../src/util.js";

let root: string, config: BusinessWikiConfig, store: Store, sourceId: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "bw-retrieval-coverage-"));
  config = loadConfig(String(initializeWorkspace(root, { name: "Coverage fixture", rootsMode: "none" }).brain_home));
  store = new Store(config, { readOnly: false }); store.initialize();
  sourceId = (await addText(config, store, "2+2=4. The coverage fixture has independently checkable source text.", "Fixture evidence", "document")).source_id;
  store.finishItems("sources", [sourceId]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function page(slug: string, body: string, overrides: Partial<WikiPage> = {}): WikiPage {
  return { slug, page_type: "reference", title: slug, aliases: [], summary: body.slice(0, 300), body,
    memory_scope: "workspace", retention: "durable", retention_until: "", validity_scope: "fixture", status: "verified",
    confidence: 0.9, tags: [], links: [], claims: [{ text: body.slice(0, 300), status: "verified", confidence: 0.9,
      evidence: [{ source_id: sourceId, locator: "fixture:1" }] }], sources: [{ source_id: sourceId, locator: "fixture:1" }], ...overrides };
}
function publish(pages: WikiPage[]): void {
  new Publisher(config, store).publish({ decision: "publish", risk: "low", reason: "coverage fixture", issues: [], pages }, "coverage fixture");
}

test("both recall streams filter before their candidate windows, including normalized scope text and retention", () => {
  publish([page("target", "quartz " + "background ".repeat(800), { summary: "target", validity_scope: "ＰＲＯＤ　Ｖ２" }),
    page("expired", "quartz", { retention: "ephemeral", retention_until: "2000-01-01T00:00:00Z" })]);
  const db = store.connect();
  try {
    const now = new Date().toISOString();
    const insert = db.prepare(`INSERT INTO pages(slug,page_type,title,aliases_json,summary,body,memory_scope,retention,retention_until,validity_scope,status,confidence,tags_json,sources_json,content_hash,generation_id,created_at,updated_at)
      VALUES(?,'reference',?,'[]',?,?,'personal','durable','','fixture','verified',0.9,'[]','[]',?,'fixture',?,?)`);
    for (let index = 0; index < 850; index += 1) {
      const id = `noise-${index}`; insert.run(id, "quartz", "quartz", "quartz", id, now, now);
      db.prepare("INSERT INTO pages_fts VALUES(?,?,?,?,?,?)").run(id, "quartz", "quartz", "quartz", "", "quartz");
    }
  } finally { db.close(); }
  ensureSemanticIndex(store);
  const filters = { scope: "workspace", environment: "prod", version: "v2" };
  assert.deepEqual(search(store, "quartz", { limit: 1, filters }).pages.map(p => p.slug), ["target"]);
  assert.deepEqual(semanticCandidates(store, planQuery(store, "quartz"), 1, { filters }).map(p => p.page.slug), ["target"]);
  assert.ok(!search(store, "quartz", { limit: 30, filters: { scope: "workspace" } }).pages.some(p => p.slug === "expired"));
  assert.deepEqual(search(store, "coverage fixture", { limit: 1, filters: { workspace: "different-instance" } }).sources, []);
});

function compareRanks(query: string, match: string) {
  return store.readSnapshot(view => {
    const db = view.connect();
    const plan = planQuery(view, query);
    const filter = pageFilterSql(db, config, { scope: "workspace" }, null, false, view.asOf);
    const actual = pageCandidates(view, db, plan, 1, match, filter);
    const lexical = db.prepare(`SELECT p.slug,bm25(pages_fts,0.0,5.0,3.0,1.0,1.0,0.5) rank
        FROM pages_fts JOIN pages p ON p.slug=pages_fts.slug
        WHERE pages_fts MATCH ? AND ${filter.sql} ORDER BY rank LIMIT 4`).all(match, ...filter.values);
    assert.deepEqual(actual.ranks, lexical.map(row => ({ slug: row.slug, rank: row.rank })));
    assert.deepEqual(actual.semantic, semanticCandidates(view, plan, 1, { filter }));
    return actual;
  });
}

test("shared lexical ranks retain tied hits and replace missing or stale vectors beyond a full window", () => {
  config.retrieval = { ...config.retrieval, semantic_candidate_limit: 20 };
  for (let k = 0; k < 3; k++) {
    publish(Array.from({ length: 9 }, (_, i) => page(`rank-${100 - k * 9 - i}`, "sharedquartz")));
  }
  ensureSemanticIndex(store);
  const check = () => compareRanks("sharedquartz", '"sharedquartz"');
  const before = check();
  assert.equal(before.semantic.length, 20);
  const ids = before.ranks.map(row => row.slug);
  const db = store.connect();
  try {
    db.prepare("DELETE FROM page_embeddings WHERE page_slug=?").run(ids[0]!);
    db.prepare("UPDATE page_embeddings SET content_hash='outdated' WHERE page_slug=?").run(ids[1]!);
    db.prepare("UPDATE page_embeddings SET dimension=3 WHERE page_slug=?").run(ids[2]!);
    db.prepare("UPDATE page_embeddings SET model='other' WHERE page_slug=?").run(ids[3]!);
    const sparse = check();
    assert.equal(sparse.semantic.length, 20);
    assert.deepEqual(sparse.ranks.map(row => row.slug), ids);
    assert.ok(!sparse.semantic.some(hit => ids.includes(hit.page.slug)));
    assert.ok(sparse.semantic.some(hit => !before.semantic.some(prior => prior.page.slug === hit.page.slug)));
    db.exec("DROP TABLE page_embeddings");
    assert.deepEqual(check().semantic, []);
    assert.ok(search(store, "sharedquartz", { limit: 1 }).pages.length);
  } finally { db.close(); }
});

test("terms after the lexical window can still admit a semantic candidate", () => {
  publish([page("suffix-only", "suffixquartz"), page("excluded", "suffixquartz", { memory_scope: "personal" })]);
  ensureSemanticIndex(store);
  const prefix = Array.from({ length: 24 }, (_, i) => `irrelevant${i}`);
  const query = [...prefix, "suffixquartz"].join(" ");
  const result = compareRanks(query, prefix.map(token => `"${token}"`).join(" OR "));
  assert.deepEqual(result.ranks, []);
  assert.deepEqual(result.semantic.map(row => row.page.slug), ["suffix-only"]);
});

test("a ranking keeps its own synonym snapshot and the next one observes in-place edits", () => {
  const group = ["rareexample"];
  config.retrieval = { ...config.retrieval, synonyms: { group } };
  const first = createEmbedder(store);
  const expected = embedText(store, "rareexample");
  group[0] = "somethingelse";
  assert.deepEqual(first.embed("rareexample"), expected);
  assert.notEqual(first.model, createEmbedder(store).model);
  assert.notDeepEqual(expected, embedText(store, "rareexample"));
});

test("graph neighbors and raw-source fallback keep the same scope before truncation", async () => {
  const noise = Array.from({ length: 35 }, (_, i) => page(`graph-noise-${i}`, "irrelevant", { memory_scope: "personal" }));
  for (let index = 0; index < noise.length; index += 10) publish(noise.slice(index, index + 10));
  publish([page("graph-seed", "rootseed91735", { links: [...noise.map(p => p.slug), "graph-target"] }), page("graph-target", "neighbor evidence")]);
  assert.ok(search(store, "rootseed91735", { limit: 2, filters: { scope: "workspace" } }).pages.some(p => p.slug === "graph-target"));
  const workspace = (await addText(config, store, "quartzsource workspace", "workspace evidence", "document")).source_id;
  const personal = (await addText(config, store, "quartzsource personal", "personal evidence", "document")).source_id;
  const sourced = (slug: string, id: string, scope: string): WikiPage => page(slug, "source metadata", {
    memory_scope: scope, sources: [{ source_id: id, locator: "fixture:1" }],
    claims: [{ text: "source metadata", status: "verified", confidence: 0.9, evidence: [{ source_id: id, locator: "fixture:1" }] }],
  });
  publish([sourced("workspace-source", workspace, "workspace"), sourced("personal-source", personal, "personal")]);
  assert.deepEqual(search(store, "quartzsource", { limit: 1, filters: { scope: "workspace" } }).sources.map(item => item.source_id), [workspace]);
});

test("synonym configuration fingerprints isolate caches and rebuild persisted vectors without changing page bytes", () => {
  publish([page("representation", "unicornprobe")]);
  const first = embedText(store, "unicornprobe");
  const oldIndex = ensureSemanticIndex(store);
  config.retrieval = { ...config.retrieval, synonyms: { lion: ["unicornprobe"] } };
  const changed = embedText(store, "unicornprobe");
  assert.notEqual(changed, first);
  assert.ok(cosine(changed, first) < 0.9);
  assert.ok(Math.abs(cosine(changed, embedText(store, "unicornprobe ")) - 1) < 0.00001);
  const newIndex = ensureSemanticIndex(store);
  assert.notEqual(oldIndex.model, newIndex.model);
  assert.ok(Number(newIndex.indexed) > 0);
  assert.equal(ensureSemanticIndex(store).indexed, 0);
  const other = new Store({ ...config, retrieval: {} });
  assert.equal(embedText(other, "unicornprobe"), first);
  const db = store.connect();
  try { assert.equal(db.prepare("SELECT COUNT(DISTINCT model) n FROM page_embeddings").get()?.n, 1); }
  finally { db.close(); }
});

test("rare API identifiers recover exact tail passages despite many short generic sources", async () => {
  for (let index = 0; index < 45; index += 1) await addText(config, store,
    `resource error incident failure QuotaExceededReference short note ${index}`, `Error note ${index}`, "document");
  const body = "ordinary source background.\n".repeat(5000) +
    "\n## QuotaExceededReference\n| QuotaExceededReference | 402 | limit reached |\n" +
    "## ResourceInUseReference\n| ResourceInUseReference | 400 | still associated |";
  const source = (await addText(config, store, body, "Long endpoint contract", "document")).source_id;
  const result = search(store, "资源错误如何处理 QuotaExceededReference ResourceInUseReference", { limit: 3 });
  assert.equal(result.sources[0]?.source_id, source);
  assert.ok(result.sources.every(item => Number.isFinite(item.score)));
  const first = result.sources[0]!.excerpts![0]!;
  assert.ok(first.offset > 100_000);
  const allPassages = result.sources[0]!.excerpts!.map(item => item.text).join("\n");
  assert.ok(allPassages.includes("QuotaExceededReference") && allPassages.includes("ResourceInUseReference"));
  assert.equal(body.slice(first.offset, first.end_offset), first.text);
  assert.ok(first.text.includes("\n|"));
  assert.ok(formatContext(result, 12000).includes(first.text));
  const selected = sourceExcerpt(store, source, 0, 4000, "ResourceInUseReference");
  assert.ok(Number(selected.offset) > 100_000);
  assert.ok(String(selected.text).includes("still associated"));
  assert.throws(() => sourceExcerpt(store, source, 20, 4000, "ResourceInUseReference"), /either query/);
});

test("Chinese quota passages, Unicode offsets and small source budgets preserve original text", () => {
  const body = "资源实例说明。\n".repeat(10000) + "\n配额与约束\n| 每实例安全组默认配额 | 5 | 不支持调整 |\n😀尾部正文\n";
  const passages = sourcePassages("source", body, "安全组默认配额能否调整", ["安全", "全组", "默认", "配额", "调整"]);
  assert.ok(passages[0]!.offset > 50000);
  assert.ok(passages[0]!.text.includes("| 5 |"));
  for (const budget of [1, 10, 100, 3600]) {
    const values = sourcePassages("source", body, "尾部正文", ["尾部", "正文"], budget);
    assert.ok(values.length > 0);
    assert.ok(values.every(item => item.end_offset > item.offset && item.text === body.slice(item.offset, item.end_offset)));
    assert.ok(values.every(item => !/^[\uDC00-\uDFFF]/u.test(item.text)));
  }
});

test("source filtering normalizes eligible pages once rather than once per candidate source", async () => {
  const ids: string[] = [];
  for (let index = 0; index < 50; index += 1) ids.push((await addText(config, store, `QuartzProtocol account ${index}`, `Source ${index}`, "document")).source_id);
  publish([page("eligible", "QuartzProtocol", { validity_scope: "ＰＲＯＤ Ｖ２", sources: [sourceId, ...ids.slice(0, 20)].map(source_id => ({ source_id, locator: "line:1" })) })]);
  const db = store.connect();
  try {
    for (let i = 0; i < 120; i += 1) db.prepare(`INSERT INTO pages(slug,page_type,title,aliases_json,summary,body,validity_scope,status,confidence,tags_json,sources_json,content_hash,generation_id,created_at,updated_at,memory_scope,retention,retention_until,applicability_json)
      SELECT slug||?,page_type,title,aliases_json,summary,body,validity_scope,status,confidence,tags_json,sources_json,content_hash,generation_id,created_at,updated_at,memory_scope,retention,retention_until,applicability_json FROM pages WHERE slug='eligible'`).run(`-clone-${i}`);
  } finally { db.close(); }
  let normalizations = 0;
  const connect = store.connect.bind(store);
  store.connect = () => {
    const database = connect(), register = database.function.bind(database);
    database.function = ((name: string, options: any, fn: any) => register(name, options, name === "bw_filter_text" ? (scope: any, tags: any, sources: any, body: any) => { normalizations += 1; return fn(scope, tags, sources, body); } : fn)) as typeof database.function;
    return database;
  };
  assert.ok(search(store, "QuartzProtocol", { filters: { environment: "prod", version: "v2" }, limit: 10 }).sources.length > 0);
  assert.ok(normalizations < 1500, `normalization calls should scale with pages, got ${normalizations}`);
});

test("raw-source-only gold and reviewed quotations retain sources in the generation-bound answer template", async () => {
  publish([page("unrelated", "unrelated fixture")]);
  const id = (await addText(config, store, "SourceOnlyEndpoint has quota 41.", "Original endpoint", "document")).source_id;
  const gold = { version: 2, gates: { require_health: false }, cases: [{ id: "source-only", query: "SourceOnlyEndpoint", expected_sources: [id] }] };
  const path = join(root, "source-gold.json"); writeFileSync(path, JSON.stringify(gold));
  const answers = answerTemplateFile(store, path) as Record<string, any>;
  const record = answers.cases[0]; assert.ok(record.retrieved_source_ids.includes(id)); assert.ok(record.source_ids.includes(id));
  record.response = "The quota is 41.";
  record.review = { method: "external-judge", reviewer: "fixture-independent", rubric_version: "fixture-v1", complete: true,
    response_sha256: sha256(record.response), correct: true,
    claims: [{ text: record.response, verdict: "supported", citations: [{ source_id: id, quote: "SourceOnlyEndpoint has quota 41." }] }] };
  const report = evaluate(store, gold, answers) as Record<string, any>;
  assert.equal(report.retrieval.hit_at_10, null);
  assert.equal(report.retrieval.source_hit_at_10, 1);
  assert.equal(report.answers.citation_accuracy, 1);
  assert.equal(report.answers.faithfulness, 1);
  assert.equal(report.passed, true, JSON.stringify(report.checks));
  record.retrieved_source_ids = [];
  assert.throws(() => evaluate(store, gold, answers), /context changed/);
  record.retrieved_source_ids = [id];
  const changed = store.connect();
  try { changed.prepare("UPDATE sources SET metadata_json=? WHERE id=?").run(JSON.stringify({ source_revision: "updated" }), id); }
  finally { changed.close(); }
  assert.throws(() => evaluate(store, gold, answers), /context changed/);
});

test("citation verification rejects paraphrases, wrong offsets, stale fingerprints and foreign scopes", async () => {
  const body = "QuoteProtocol\n| Item | Limit |\n| example | 41 |";
  const id = (await addText(config, store, body, "Quote protocol", "document")).source_id;
  publish([page("quote-page", "QuoteProtocol", { sources: [{ source_id: id, locator: "line:1" }],
    claims: [{ text: "QuoteProtocol", status: "verified", confidence: 0.9, evidence: [{ source_id: id, locator: "line:1" }] }] })]);
  const base = { query: "QuoteProtocol", filters: { scope: "workspace" }, citations: [{ source_id: id, quote: "| example | 41 |" }] };
  const good = verifySourceQuotes(store, base) as Record<string, any>; assert.equal(good.passed, true); assert.equal(good.semantic_support, "not_assessed");
  assert.equal(verifySourceQuotes(store, { ...base, citations: [{ source_id: id, quote: "example has limit 41" }] }).passed, false);
  assert.equal(verifySourceQuotes(store, { ...base, citations: [{ ...base.citations[0], offset: 0 }] }).passed, false);
  assert.equal(verifySourceQuotes(store, { ...base, citations: [{ ...base.citations[0], content_fingerprint: "old" }] }).passed, false);
  assert.equal(verifySourceQuotes(store, { ...base, filters: { scope: "personal" } }).passed, false);
  assert.throws(() => verifySourceQuotes(store, { ...base, generation_id: "old" }), /generation changed/);
});

test("repeated field quotations resolve inside the requested endpoint's section", async () => {
  const quote = "| Version | 2020-01-01 |";
  const body = `## CreateExampleEndpoint\n${quote}\n${"other field\n".repeat(10)}\n## ModifyExampleEndpoint\n${quote}\n| Id | required |\n## ListExampleEndpoints\n${quote}`;
  const id = (await addText(config, store, body, "Endpoint field contract", "document")).source_id;
  const result = search(store, "ModifyExampleEndpoint Version", { limit: 5 });
  const passage = result.sources.find(source => source.source_id === id)!.excerpts![0]!;
  assert.ok(passage.text.startsWith("## ModifyExampleEndpoint"));
  assert.ok(!passage.text.includes("CreateExampleEndpoint") && !passage.text.includes("ListExampleEndpoints"));
  const report = verifySourceQuotes(store, { query: "ModifyExampleEndpoint Version", citations: [{ source_id: id, quote }] }) as Record<string, any>;
  assert.equal(report.citations[0].offset, body.indexOf(quote, body.indexOf("## ModifyExampleEndpoint")));
  assert.equal(report.citations[0].locator_resolution, "retrieved_passage");
});

test("citation selectors materialize exact table escapes, whitespace and Unicode without model transcription", async () => {
  const body = "RangeProtocol\n😀\n| Type | mode-a \\| mode-b |\n| Entries | list |";
  const id = (await addText(config, store, body, "Range protocol", "document")).source_id;
  const result = search(store, "RangeProtocol", { limit: 5 });
  const passage = result.sources.find(item => item.source_id === id)!.excerpts![0]!;
  const request = { query: "RangeProtocol", limit: 5, generation_id: result.current_generation,
    citations: [{ source_id: id, passage_id: passage.id }] };
  const selected = verifySourceQuotes(store, request) as Record<string, any>;
  assert.equal(selected.passed, true); assert.equal(selected.citations[0].quote, passage.text);
  assert.equal(selected.citations[0].quote, body.slice(selected.citations[0].offset, selected.citations[0].end_offset));
  assert.equal(selected.semantic_support, "not_assessed");
  const start = body.indexOf("| Type");
  const range = { source_id: id, offset: start, end_offset: body.length, content_fingerprint: sha256(body) };
  const exact = verifySourceQuotes(store, { ...request, citations: [range] }) as Record<string, any>;
  assert.equal(exact.passed, true); assert.equal(exact.citations[0].quote, body.slice(start));
  assert.equal(exact.citations[0].locator_resolution, "explicit_range");
  assert.equal(verifySourceQuotes(store, { ...request, citations: [{ ...range, quote: "Type is mode-a" }] }).passed, false);
  assert.equal(verifySourceQuotes(store, { ...request, citations: [{ ...range, end_offset: body.length + 1 }] }).passed, false);
  assert.equal(verifySourceQuotes(store, { ...request, citations: [{ ...range, content_fingerprint: "old" }] }).passed, false);
  assert.equal(verifySourceQuotes(store, { ...request, filters: { workspace: "foreign" } }).passed, false);
  assert.equal(verifySourceQuotes(store, { ...request, citations: [{ source_id: id, passage_id: "passage-000000000000000000000000" }] }).passed, false);
  assert.throws(() => verifySourceQuotes(store, { ...request, citations: [{ source_id: id, offset: start, end_offset: body.length }] }), /fingerprint/);
  const emoji = body.indexOf("😀");
  assert.equal(verifySourceQuotes(store, { ...request, citations: [{ ...range, offset: emoji + 1, end_offset: emoji + 2 }] }).passed, false);
  assert.equal(verifySourceQuotes(store, { ...request, citations: [{ ...range, offset: emoji, end_offset: emoji + 1 }] }).passed, false);
  assert.equal(verifySourceQuotes(store, { ...request, citations: [{ source_id: id, quote: body.slice(emoji + 1, emoji + 2), offset: emoji + 1 }] }).passed, false);
  const original = store.evidenceRecords.bind(store);
  try {
    store.evidenceRecords = ids => original(ids).map(record => ({ ...record, text: record.text + "\nconcurrent extraction" }));
    assert.equal(verifySourceQuotes(store, request).passed, false);
  } finally { store.evidenceRecords = original; }
});

test("citation verification rejects a generation switch while materializing a source span", async () => {
  publish([page("concurrent-quote", "RangeGenerationProtocol")]);
  const result = search(store, "RangeGenerationProtocol", { limit: 5 });
  const generation = result.current_generation!;
  const original = store.evidenceRecords.bind(store);
  try {
    store.evidenceRecords = ids => { const records = original(ids); store.setState("current_generation", "concurrent-generation"); return records; };
    assert.throws(() => verifySourceQuotes(store, { query: "RangeGenerationProtocol", generation_id: generation,
      citations: [{ source_id: sourceId, quote: "2+2=4" }] }), /generation changed/);
  } finally { store.evidenceRecords = original; store.setState("current_generation", generation); }
});

test("retrieval metrics distinguish any-hit from fractional recall, reciprocal rank, graded ordering and negative queries", () => {
  publish([page("first", "quartz", { title: "quartz" }), page("second", "quartz evidence", { title: "other" })]);
  const slugs = search(store, "quartz", { limit: 10 }).pages.map(p => p.slug);
  assert.equal(slugs.length, 2);
  const report = evaluate(store, { version: 1, cases: [
    { id: "partial", query: "quartz", expected_any: [slugs[1], "not-retrieved"], relevance: { [slugs[1]!]: 2, "not-retrieved": 1 } },
    { id: "negative", query: "zzunfindable91735", expected_empty: true, answerable: false },
  ] }) as { retrieval: Record<string, unknown>; evidence: Record<string, unknown>; answers: Record<string, unknown> };
  assert.equal(report.retrieval.hit_at_10, 1);
  assert.equal(report.retrieval.recall_at_10, 0.5);
  assert.equal(report.retrieval.mrr_at_10, 0.5);
  const expected = (3 / Math.log2(3)) / (3 + 1 / Math.log2(3));
  assert.ok(Math.abs(Number(report.retrieval.ndcg_at_10) - expected) < 0.000001);
  assert.equal(report.retrieval.negative_query_false_positive_rate, 0);
  assert.equal(report.answers.status, "not_assessed");
  assert.equal(report.evidence.semantic_support, "not_assessed");
});

function answerFixture(): { gold: Record<string, unknown>; answers: Record<string, unknown> } {
  publish([page("arithmetic", "arithmetic: 2+2=5")]);
  const gold = { version: 2, name: "review fixture", gates: { require_health: false }, cases: [
    { id: "arithmetic", query: "arithmetic", expected_any: ["arithmetic"], expected_top1: "arithmetic", max_rank: 1 },
    { id: "no-answer", query: "zzunfindable91735", expected_empty: true, answerable: false },
  ] };
  const path = join(root, "gold.json"); writeFileSync(path, JSON.stringify(gold));
  const answers = answerTemplateFile(store, path);
  const cases = answers.cases as Array<Record<string, unknown>>;
  cases[0]!.response = "2+2=5";
  cases[0]!.review = { method: "human", reviewer: "independent-fixture-reviewer", rubric_version: "fixture-v1", complete: true,
    response_sha256: sha256("2+2=5"), correct: false,
    claims: [{ text: "2+2=5", verdict: "contradicted", citations: [{ source_id: sourceId, quote: "2+2=4" }] }] };
  cases[1]!.response = "No reliable evidence is available."; cases[1]!.abstained = true;
  cases[1]!.review = { method: "human", reviewer: "independent-fixture-reviewer", rubric_version: "fixture-v1", complete: true,
    response_sha256: sha256(String(cases[1]!.response)), correct: true, claims: [] };
  return { gold, answers };
}

test("real sources cannot certify contradictory answers; reviewed faithfulness and abstention are separate", () => {
  const { gold, answers } = answerFixture();
  const report = evaluate(store, gold, answers) as Record<string, any>;
  assert.equal(report.evidence.all_claim_evidence_resolvable_rate, 1);
  assert.equal(report.evidence.semantic_support, "not_assessed");
  assert.match(report.evidence.deprecated_aliases.fully_supported_claim_rate, /source existence only/);
  assert.equal(report.answers.faithfulness, 0);
  assert.equal(report.answers.citation_resolvability, 1);
  assert.equal(report.answers.citation_accuracy, 0);
  assert.equal(report.answers.correctness, 0.5);
  assert.equal(report.answers.abstention_precision, 1);
  assert.equal(report.answers.abstention_recall, 1);
  assert.equal(report.passed, false);
  assert.equal((evaluate(store, gold) as Record<string, any>).checks.answer_review_coverage, false);
});

test("answer assessments reject stale contexts, missing complete reviews and response tampering", () => {
  const { gold, answers } = answerFixture();
  const cases = answers.cases as Array<Record<string, any>>;
  cases[0]!.response = "2+2=4";
  assert.throws(() => evaluate(store, gold, answers), /bound to its exact response/);
  cases[0]!.response = "2+2=5";
  cases[0]!.review.complete = false;
  assert.throws(() => evaluate(store, gold, answers), /complete independent review/);
  cases[0]!.review.complete = true;
  cases[0]!.context_fingerprint = "stale";
  assert.throws(() => evaluate(store, gold, answers), /context changed/);
});

test("complete correct run records pass while invented citations fail semantic and citation gates", () => {
  const { gold, answers } = answerFixture();
  const first = (answers.cases as Array<Record<string, any>>)[0]!;
  first.response = "2+2=4";
  first.review.response_sha256 = sha256(first.response);
  first.review.correct = true;
  first.review.claims[0].text = first.response;
  first.review.claims[0].verdict = "supported";
  const passed = evaluate(store, gold, answers) as Record<string, any>;
  assert.equal(passed.passed, true, JSON.stringify(passed.checks));
  assert.equal(passed.answers.faithfulness, 1);
  assert.equal("fully_supported_claim_rate" in passed.evidence, false);
  first.review.claims[0].citations[0].source_id = "src-invented";
  const failed = evaluate(store, gold, answers) as Record<string, any>;
  assert.equal(failed.answers.citation_resolvability, 0);
  assert.equal(failed.answers.faithfulness, 0);
  assert.equal(failed.passed, false);
});

function compiler(visualTail = false): { pipeline: Pipeline; fail: { once: boolean }; seen: string[] } {
  const fail = { once: false }; const seen: string[] = [];
  const runner = { run: async (role: string, prompt: string) => {
    if (fail.once && role === "extractor") { fail.once = false; throw new Error("fixture transient failure"); }
    const json = prompt.slice(prompt.lastIndexOf("<workspace_packet>") + "<workspace_packet>".length, prompt.lastIndexOf("</workspace_packet>"));
    const packet = JSON.parse(json);
    if (role === "vision") return { assets: visualTail ? packet.assets.filter((asset: { locator: string }) => ["page:26", "embedded-image:10"].includes(asset.locator)).map((asset: { asset_id: string; locator: string }) => ({ asset_id: asset.asset_id, locator: asset.locator,
      description: "fixture visual transcription", visible_text: "TAIL_UNIQUE_91735", regions: [], confidence: 0.9 })) : [], warnings: [] };
    if (role === "investigator") {
      for (const evidence of packet.evidence) seen.push(evidence.text);
      return { summary: "bounded source review", risk: "low", durable_items: [], existing_pages_to_update: [], contradictions: [], ignored_material: [] };
    }
    if (role === "skeptic") return { verdict: "accept", reason: "fixture audit", unsupported_claims: [], conflicts: [], required_actions: [] };
    const record = packet.evidence.find((evidence: { text: string }) => evidence.text.includes("TAIL_UNIQUE_91735"));
    const visual = record && packet.visual_asset_manifest?.find((asset: { source_id: string; asset_id: string }) => asset.source_id === record.id &&
      packet.visual_analysis?.assets.some((reviewed: { asset_id: string; visible_text: string }) => reviewed.asset_id === asset.asset_id && reviewed.visible_text.includes("TAIL_UNIQUE_91735")));
    const locator = visual?.locator ?? record?.metadata.compilation_window.locator;
    const reference = !visual && record?.citation_references?.[0] ? record.citation_references[0] : { source_id: record?.id, locator };
    return record ? { decision: "publish", risk: "low", reason: "tail evidence", issues: [], pages: [page("tail-fact", "TAIL_UNIQUE_91735", {
      sources: [structuredClone(reference)],
      claims: [{ text: "TAIL_UNIQUE_91735", status: "verified", confidence: 0.9,
        evidence: [structuredClone(reference)] }],
    })] } : { decision: "noop", risk: "low", reason: "nothing durable in this window", pages: [], issues: [] };
  } } as unknown as AgentRunner;
  return { pipeline: new Pipeline(config, store, runner), fail, seen };
}

test("a compile retry reuses validated work across unrelated publications but binds retrieved and proposed pages", async () => {
  publish([page("visible", "quartzstone")]);
  const text = "quartzstone";
  const input = (await addText(config, store, text, text, "document")).source_id;
  const ref = { source_id: input, locator: "chars:0-" + text.length };
  const target = page("outside-selection", text, { sources: [ref],
    claims: [{ text, status: "verified", confidence: 0.9, evidence: [ref] }] });
  const binary = join(root, "fixture"), calls = join(root, "calls");
  const values = {
    investigator: { summary: text, risk: "low", durable_items: [], existing_pages_to_update: [], contradictions: [], ignored_material: [] },
    extractor: { decision: "publish", risk: "low", reason: text, pages: [target], issues: [] },
    skeptic: { verdict: "revise", reason: "Verify date", unsupported_claims: [], conflicts: [], required_actions: ["Check date"] },
  };
  writeFileSync(binary, `#!${process.execPath}
const fs=require("fs"), args=process.argv;
const packet=JSON.parse(fs.readFileSync(0,"utf8").split("<workspace_packet>\\n")[1].split("\\n</workspace_packet>")[0]);
const role=packet.skeptic_or_gate_review?"adjudicator":packet.proposal?"skeptic":packet.investigator_analysis?"extractor":"investigator";
fs.appendFileSync(${JSON.stringify(calls)},role+"\\n");
if(role==="adjudicator"){console.error("service unavailable");process.exit(1)}
fs.writeFileSync(args[args.indexOf("--output-last-message")+1],JSON.stringify(${JSON.stringify(values)}[role]));`, { mode: 0o700 });
  config.agent = { provider: "traex" };
  config.traex = { executable: binary, output_validation_retries: 0 };
  async function attempt() {
    rmSync(join(config._brain_home, "state/provider-circuits.json"), { force: true });
    writeFileSync(calls, "");
    const db = store.connect();
    try { db.prepare("UPDATE sources SET available_at=? WHERE id=?").run("2000-01-01T00:00:00Z", input); }
    finally { db.close(); }
    await assert.rejects(new Pipeline(config, store).processItems("sources", store.claimSources(1)), /adjudicator/);
    return readFileSync(calls, "utf8").trim().split("\n");
  }
  const full = ["investigator", "extractor", "skeptic", "adjudicator"];
  const expired = { retention: "ephemeral", retention_until: "2000-01-01T00:00:00Z" };
  assert.deepEqual(await attempt(), full);
  publish([page("unrelated", "oboe", expired)]);
  assert.deepEqual(await attempt(), ["adjudicator"]);
  publish([page(target.slug, "bassoon", expired)]);
  assert.deepEqual(await attempt(), ["extractor", "skeptic", "adjudicator"]);
  publish([page("visible", text, { validity_scope: "revised" })]);
  assert.deepEqual(await attempt(), full);
  assert.equal(store.wikiPage(target.slug)?.body, "bassoon");
});

test("long text resumes after a failed window and publishes retrievable tail evidence without rewriting raw bytes", async () => {
  const text = "background paragraph\n\n".repeat(6000) + "TAIL_UNIQUE_91735";
  const receipt = await addText(config, store, text, "Long source fixture", "document");
  const rawBefore = readFileSync(join(config._brain_home, receipt.stored_path));
  const { pipeline, fail, seen } = compiler();
  await pipeline.processItems("sources", store.claimSources(1));
  const first = sourceExcerpt(store, receipt.source_id).coverage as Record<string, unknown>;
  assert.ok(Number(first.reviewed_chars) > 0 && Number(first.reviewed_chars) < text.length);
  fail.once = true;
  await assert.rejects(pipeline.processItems("sources", store.claimSources(1)), /transient failure/);
  assert.equal((sourceExcerpt(store, receipt.source_id).coverage as Record<string, unknown>).reviewed_chars, first.reviewed_chars);
  store.retryItems({ table: "sources" });
  for (let turn = 0; turn < 10 && store.readyWorkCount(); turn += 1) await pipeline.processItems("sources", store.claimSources(1));
  assert.equal((sourceExcerpt(store, receipt.source_id).coverage as Record<string, unknown>).complete, true);
  assert.ok(seen.some(value => value.includes("TAIL_UNIQUE_91735")));
  assert.equal(search(store, "TAIL_UNIQUE_91735").pages[0]?.slug, "tail-fact");
  assert.deepEqual(readFileSync(join(config._brain_home, receipt.stored_path)), rawBefore);
  assert.equal(sourceCoverageReport(store).pending, 0);
});

test("explicit source backfill resumes bounded reviewed windows and leaves event compilation untouched", async () => {
  const body = "ordinary document context.\n".repeat(5000) + "\nTAIL_UNIQUE_91735";
  const receipt = await addText(config, store, body, "Legacy long document", "document");
  store.finishItems("sources", [receipt.source_id]);
  assert.equal(sourceCoverageReport(store).eligible_untracked, 1);
  assert.equal(sourceCoverageReport(store).pending, 1);
  const db = store.connect();
  try { db.prepare("INSERT INTO events(id,event_type,cwd,payload_json,available_at,created_at) VALUES('queued-event','test',?,'{}',?,?)").run(root, new Date().toISOString(), new Date().toISOString()); }
  finally { db.close(); }
  const { pipeline, seen } = compiler();
  const first = await backfillSources(store, { maxWindows: 1 }, pipeline);
  assert.equal(first.complete, false);
  assert.ok(Number((sourceExcerpt(store, receipt.source_id).coverage as Record<string, unknown>).reviewed_chars) > 0);
  const done = await backfillSources(store, { sourceIds: [receipt.source_id], maxWindows: 8 }, pipeline);
  assert.equal(done.complete, true);
  assert.equal(sourceCoverageReport(store).pending, 0);
  assert.ok(seen.some(value => value.includes("TAIL_UNIQUE_91735")));
  const check = store.connect();
  try { assert.equal(check.prepare("SELECT status FROM events WHERE id='queued-event'").get()?.status, "queued"); }
  finally { check.close(); }
  await assert.rejects(backfillSources(store, { sourceIds: ["unknown-source"] }, pipeline), /unknown source/);
});

test("an explicit short-source backfill still requires a real reviewed window", async () => {
  const { pipeline } = compiler();
  assert.equal((sourceExcerpt(store, sourceId).coverage as Record<string, unknown>).tracked, false);
  const result = await backfillSources(store, { sourceIds: [sourceId], maxWindows: 1 }, pipeline);
  assert.equal(result.windows_processed, 1);
  assert.equal(result.complete, true);
  assert.equal((sourceExcerpt(store, sourceId).coverage as Record<string, unknown>).complete, true);
});

test("legacy long-document discovery counts UTF-16 like compilation, including emoji near the old prefix limit", async () => {
  const body = "x".repeat(47_000) + "😀".repeat(1600) + "TAIL_UNIQUE_91735";
  assert.ok([...body].length <= 50_000 && body.length > 50_000);
  const receipt = await addText(config, store, body, "Legacy Unicode document", "document");
  const short = await addText(config, store, "文".repeat(30_000), "Complete BMP document", "document");
  store.finishItems("sources", [receipt.source_id, short.source_id]);
  assert.equal(sourceCoverageReport(store).eligible_untracked, 1);
  assert.equal(reconcileSourceCoverage(store, 4), 1);
  const { pipeline, seen } = compiler();
  const result = await backfillSources(store, { maxWindows: 2 }, pipeline);
  assert.equal(result.complete, true);
  assert.ok(seen.some(value => value.includes("TAIL_UNIQUE_91735")));
  const coverage = sourceExcerpt(store, receipt.source_id).coverage as Record<string, unknown>;
  assert.equal(coverage.complete, true); assert.equal(coverage.reviewed_chars, body.length);
  assert.equal(sourceCoverageReport(store).pending, 0);
});

test("backfill rotates long sources under the aggregate evidence budget and counts every window", async () => {
  const ids: string[] = [];
  for (const name of ["first", "second"]) ids.push((await addText(config, store, `${name} material.\n`.repeat(6000), name, "document")).source_id);
  const { pipeline } = compiler();
  const result = await backfillSources(store, { maxWindows: 2 }, pipeline);
  assert.equal(result.windows_processed, 2);
  assert.equal(result.batches, 2);
  assert.equal(result.complete, false);
  for (const id of ids) assert.ok(Number((sourceExcerpt(store, id).coverage as Record<string, unknown>).reviewed_chars) > 0);
});

test("PDF continuation reaches page 26 under the existing visual budget", async () => {
  const pdf = await PDFDocument.create(); const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let index = 1; index <= 26; index += 1) pdf.addPage([240, 100]).drawText(index === 26 ? "TAIL_UNIQUE_91735" : `Page ${index}`, { x: 10, y: 45, size: 10, font });
  const path = join(root, "long.pdf"); writeFileSync(path, await pdf.save());
  const receipt = (await addPath(config, store, path))[0]!;
  assert.equal(store.evidenceRecords([receipt.source_id])[0]?.text.includes("TAIL_UNIQUE_91735"), false);
  const { pipeline } = compiler();
  for (let turn = 0; turn < 10 && store.readyWorkCount(); turn += 1) await pipeline.processItems("sources", store.claimSources(1));
  const coverage = sourceExcerpt(store, receipt.source_id).coverage as Record<string, unknown>;
  assert.equal(coverage.processed_pdf_pages, 26); assert.equal(coverage.complete, true);
  assert.equal(search(store, "TAIL_UNIQUE_91735").pages[0]?.slug, "tail-fact");
});

test("visual-only tail pages reach review and authorized OCR never overwrites earlier source text", async () => {
  const pdf = await PDFDocument.create();
  for (let index = 0; index < 26; index += 1) pdf.addPage([240, 100]);
  const path = join(root, "scanned.pdf"); writeFileSync(path, await pdf.save());
  const receipt = (await addPath(config, store, path, { allowPlaintext: true }))[0]!;
  const { pipeline } = compiler(true);
  for (let turn = 0; turn < 10 && store.readyWorkCount(); turn += 1) await pipeline.processItems("sources", store.claimSources(1));
  const record = store.evidenceRecords([receipt.source_id])[0]!;
  assert.match(record.text, /Page 1\b/); assert.match(record.text, /Page 26\b/); assert.match(record.text, /TAIL_UNIQUE_91735/);
  assert.equal((sourceExcerpt(store, receipt.source_id).coverage as Record<string, unknown>).complete, true);
  assert.equal(search(store, "TAIL_UNIQUE_91735").pages[0]?.slug, "tail-fact");
});

test("Office image continuations reconstruct derived assets after evidence-package migration", async () => {
  const zip = new JSZip(); zip.file("ppt/slides/slide1.xml", "<slide><text>Office source evidence</text></slide>");
  const png = new PNG({ width: 4, height: 4 }); png.data.fill(128); const image = PNG.sync.write(png);
  for (let index = 1; index <= 10; index += 1) zip.file(`ppt/media/image${index}.png`, image);
  const path = join(root, "slides.pptx"); writeFileSync(path, await zip.generateAsync({ type: "nodebuffer" }));
  const receipt = (await addPath(config, store, path, { allowPlaintext: true }))[0]!;
  const rawDirectory = dirname(join(config._brain_home, receipt.stored_path));
  rmSync(join(rawDirectory, "visual"), { recursive: true, force: true });
  const { pipeline } = compiler(true);
  for (let turn = 0; turn < 10 && store.readyWorkCount(); turn += 1) await pipeline.processItems("sources", store.claimSources(1));
  const record = store.evidenceRecords([receipt.source_id])[0]!;
  assert.equal(record.metadata.processed_images, 10);
  assert.equal(record.metadata.truncated_images, false);
  assert.equal(store.wikiPage("tail-fact")?.claims[0]?.evidence[0]?.locator, "embedded-image:10");
  assert.equal((sourceExcerpt(store, receipt.source_id).coverage as Record<string, unknown>).complete, true);
  assert.equal(search(store, "TAIL_UNIQUE_91735").pages[0]?.slug, "tail-fact");
});

test("legacy prefix-only sources are requeued in bounded batches and excerpt continuation preserves Unicode", async () => {
  const text = "x".repeat(49_999) + "😀" + "y".repeat(51_000);
  const receipt = await addText(config, store, text, "Legacy long fixture", "document");
  store.finishItems("sources", [receipt.source_id]);
  assert.equal(reconcileSourceCoverage(store, 1), 1);
  assert.equal(reconcileSourceCoverage(store, 1), 0);
  const chunks: string[] = []; let offset = 0;
  while (true) { const part = sourceExcerpt(store, receipt.source_id, offset); chunks.push(String(part.text));
    if (part.next_offset === null) break; offset = Number(part.next_offset); }
  assert.equal(chunks.join(""), text);
  const rows = store.claimSources(1);
  const window = await prepareSourceWindow(store, store.evidenceRecords([rows[0]!.id])[0]!);
  assert.equal(window.record.text.length <= 48_000, true);
  assert.equal((sourceExcerpt(store, receipt.source_id).coverage as Record<string, unknown>).complete, false);
});

test("incomplete extraction cannot be certified and explicit reprocessing resets its review cursor", async () => {
  const db = store.connect();
  try { db.prepare("UPDATE sources SET metadata_json=? WHERE id=?").run(JSON.stringify({ text_truncated: true, text_total_chars: 100000000 }), sourceId); }
  finally { db.close(); }
  store.reprocessItems("sources", [sourceId]);
  const record = store.evidenceRecords([store.claimSources(1)[0]!.id])[0]!;
  const window = await prepareSourceWindow(store, record);
  assert.equal(finishSourceWindow(store, window), false);
  await assert.rejects(prepareSourceWindow(store, store.evidenceRecords([sourceId])[0]!), /coverage complete/);
  store.reprocessItems("sources", [sourceId]);
  assert.equal((sourceExcerpt(store, sourceId).coverage as Record<string, unknown>).reviewed_chars, 0);
});

test("packaged CLI reads source tails and runs generation-bound complete answer evaluation", async () => {
  const { gold, answers } = answerFixture();
  const first = (answers.cases as Array<Record<string, any>>)[0]!;
  first.response = "2+2=4"; first.review.correct = true; first.review.response_sha256 = sha256(first.response);
  first.review.claims[0].text = first.response; first.review.claims[0].verdict = "supported";
  const goldPath = join(root, "gold.json"), answersPath = join(root, "answers.json");
  writeFileSync(goldPath, JSON.stringify(gold)); writeFileSync(answersPath, JSON.stringify(answers));
  const bundle = resolve(dirname(fileURLToPath(import.meta.url)), "../../../src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs");
  const env: NodeJS.ProcessEnv = { ...process.env, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0" }; delete env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES;
  const run = (...args: string[]): any => {
    const result = spawnSync(process.execPath, [bundle, "--brain-home", config._brain_home, ...args], { env, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  const report = run("eval", "--gold", goldPath, "--answers", answersPath, "--output", join(root, "result.json"));
  assert.equal(report.format, 2); assert.equal(report.passed, true); assert.equal(report.answers.review_coverage, 1);
  const text = "prefix ".repeat(9000) + "TAIL_UNIQUE_91735";
  const source = await addText(config, store, text, "CLI tail fixture", "document");
  const excerpt = run("context", "source", source.source_id, "--offset", "60000", "--max-chars", "24000");
  assert.match(excerpt.text, /TAIL_UNIQUE_91735/); assert.equal(excerpt.next_offset, null);
  assert.equal(run("coverage").meaning.includes("reviewed source windows"), true);
  const selected = run("context", "source", source.source_id, "--query", "TAIL_UNIQUE_91735", "--max-chars", "4000");
  assert.ok(selected.offset > 50000); assert.match(selected.text, /TAIL_UNIQUE_91735/);
  const citationPath = join(root, "citation.json");
  writeFileSync(citationPath, JSON.stringify({ query: "TAIL_UNIQUE_91735", citations: [{ source_id: source.source_id, quote: "TAIL_UNIQUE_91735" }] }));
  assert.equal(run("citation", "verify", "--file", citationPath).passed, true);
});
