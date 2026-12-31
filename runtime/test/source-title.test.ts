import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import type { BusinessWikiConfig, WikiPage } from "../src/contracts.js";
import { addText } from "../src/ingest.js";
import { buildBrief, buildSearchContext } from "../src/intelligence.js";
import { evidenceIndexReady } from "../src/page-evidence.js";
import { Publisher } from "../src/publisher.js";
import { search } from "../src/retrieval.js";
import { pageCitations } from "../src/source-roles.js";
import { namedPages } from "../src/source-title.js";
import { sourcePageArguments, sourcePageParameters, sourcePages } from "../src/source-pages.js";
import { Store } from "../src/store.js";

let root: string, config: BusinessWikiConfig, store: Store, original: string, other: string;
const title = "靛蓝报表季度迁移手册";
const quoted = "《" + title + "》";
const ref = (source_id: string) => ({ source_id, locator: "fixture:1" });

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "bw-source-title-"));
  config = loadConfig(String(initializeWorkspace(root, { name: "Title fixture", rootsMode: "none" }).brain_home));
  store = new Store(config, { readOnly: false });
  store.initialize();
  original = (await addText(config, store, "Only run the job in the production environment.", title, "document")).source_id;
  other = (await addText(config, store, "Independent source for a different operation.", "Other document", "document")).source_id;
  store.finishItems("sources", [original, other]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function page(slug: string, id = original, overrides: Partial<WikiPage> = {}): WikiPage {
  const body = "Confirm the target before running the job for " + slug;
  return {
    slug, page_type: "reference", title: "Procedure " + slug, aliases: [], summary: body, body,
    memory_scope: "workspace", retention: "durable", retention_until: "", validity_scope: "ProjectA prod v2",
    status: "verified", confidence: 0.9, tags: [], links: [],
    claims: [{ text: body, status: "verified", confidence: 0.9, evidence: [ref(id)] }],
    sources: [ref(id)], ...overrides,
  };
}
function publish(...pages: WikiPage[]) {
  new Publisher(config, store).publish(
    { decision: "publish", risk: "low", reason: "Title fixture", issues: [], pages }, "Title fixture",
  );
}

test("a whole page name survives a crowded lexical window without needing a named source", () => {
  const name = 'Copper "Atlas" 交接清单';
  const alias = "Copper handover";
  const body = "Evidence for the archive. ".repeat(500);
  publish(page("handbook", other, { title: name, aliases: [alias], body }),
    page("expired", other, { title: alias, retention: "ephemeral", retention_until: "2001-01-01T00:00:00Z" }));
  for (let batch = 0; batch < 3; batch++)
    publish(...Array.from({ length: 10 }, (_, i) => page("noise-" + (batch * 10 + i), other, {
      title: name + " " + i + "-" + batch, summary: name + " " + alias, aliases: [alias + " notes"],
    })));
  for (const [query, match] of [[name, "title"], ["《" + name + "》", "title"], [alias.toUpperCase(), "alias"]] as const) {
    const hit = search(store, query, { limit: 1, includeSources: false }).pages[0];
    assert.equal(hit?.slug, "handbook");
    assert.equal(hit?.retrieval_signals.name_match, match);
    assert.equal(buildBrief(store, query, { limit: 1 }).facts[0]?.slug, "handbook");
    assert.deepEqual(search(store, query, { filters: { project: "Elsewhere" } }).pages, []);
  }
  assert.equal(search(store, "notes on 《" + name + "》").pages.some(p => p.retrieval_signals.name_match), false);
});

test("a unique title stays reachable as a caution without displacing the applicable answer", () => {
  const named = "Copper kiln inspection";
  const scope = (id: string, alias: string) => ({
    version: 1 as const, subjects: [{ id, aliases: [alias] }], actions: [], excluded_subjects: [], excluded_actions: [],
    environments: [], conditions: [], required: false, requires: [], supersedes: [], conflicts: [], evidence: [ref(other)],
  });
  const copper = { ...scope("topic:copper", "Copper"), actions: [{ id: "polish", aliases: [] }] };
  const clay = { ...scope("topic:clay", "Clay"), actions: [{ id: "fire", aliases: [] }] };
  publish(
    page("notebook", other, { title: named, applicability: clay }),
    ...Array.from({ length: 6 }, (_, n) => page("procedure-" + n, other, {
      title: named + " " + n, summary: named, applicability: copper,
    })),
  );
  const options = { cwd: root, limit: 2, record: false };
  const result = buildSearchContext(store, named, options);
  assert.match(result.pages[0]!.slug, /^procedure-/);
  assert.equal(buildSearchContext(store, named, { ...options, limit: 1 }).pages[0]?.slug, result.pages[0]!.slug);
  assert.equal(result.pages[1]?.slug, "notebook");
  assert.equal(result.pages[1]?.review?.kind, "other_scope");
  const brief = buildBrief(store, named, options);
  assert.ok(!brief.facts.some(p => p.slug === "notebook"));
  assert.deepEqual(brief.cautions.map(p => p.slug), ["notebook"]);
  assert.ok(buildSearchContext(store, named, { ...options, subjects: ["topic:copper"] }).pages.every(p => p.slug !== "notebook"));
  assert.ok(buildSearchContext(store, named, { ...options, actions: ["polish"] }).pages.every(p => p.slug !== "notebook"));
  assert.equal(buildBrief(store, named, { ...options, subjects: ["topic:clay"] }).facts[0]?.slug, "notebook");
  publish(page("notebook", other, {
    title: named, applicability: { ...clay, excluded_subjects: ["topic:copper"] },
  }));
  assert.ok(buildSearchContext(store, named, options).pages.every(p => p.slug !== "notebook"));
});

test("an unverified page can be opened by its full title without certifying it", () => {
  const named = "Indigo dye schedule";
  const sample = (slug: string) => page(slug, other, {
    title: named, status: "provisional", claims: [
      { text: "Check the drying time", status: "provisional", confidence: 0.5, evidence: [ref(other)] },
    ],
  });
  publish(
    sample("sample"),
    ...Array.from({ length: 6 }, (_, n) => page("edition-" + n, other, {
      title: named + " " + n, summary: named, body: named.repeat(4),
    })),
  );
  const options = { cwd: root, limit: 2, record: false, mode: "exact" as const };
  const result = buildSearchContext(store, named, options);
  assert.equal(result.pages[1]?.slug, "sample");
  assert.equal(result.pages[1]?.retrieval_signals.name_match, "title");
  const brief = buildBrief(store, named, options);
  assert.deepEqual(brief.cautions.map(p => p.slug), ["sample"]);
  assert.ok(brief.facts.every(p => p.slug !== "sample"));
  const filtered = buildSearchContext(store, named, { ...options, filters: { status: "verified" } });
  assert.ok(filtered.pages.every(p => p.slug !== "sample"));
  publish({ ...sample("second"), title: "《" + named + "》" });
  assert.ok(buildSearchContext(store, named, options).pages.every(p => p.slug.startsWith("edition-")));
});

test("a disputed title remains a caution after the leading result even when its conflict lowers its score", () => {
  const named = "Amber glaze temperature";
  const scope = {
    version: 1 as const, subjects: [{ id: "topic:glaze", aliases: ["Amber glaze"] }],
    actions: [], excluded_subjects: [], excluded_actions: [], environments: [], conditions: [],
    required: true, requires: [], supersedes: [], conflicts: [], evidence: [ref(other)],
  };
  publish(
    page("trial", other, {
      title: named, status: "disputed", applicability: { ...scope, conflicts: ["counter"] },
      claims: [{ text: "The two readings differ.", status: "disputed", confidence: 0.5, evidence: [ref(other)] }],
    }),
    page("counter", other, { applicability: scope }),
    ...Array.from({ length: 6 }, (_, n) => page("guide-" + n, other, {
      title: named + " " + n, summary: named, body: named.repeat(4), applicability: scope,
    })),
  );
  const options = { cwd: root, limit: 2, record: false };
  const result = buildSearchContext(store, named, options);
  assert.match(result.pages[0]!.slug, /^guide-/);
  assert.equal(buildSearchContext(store, named, { ...options, limit: 1 }).pages[0]?.slug, result.pages[0]!.slug);
  assert.equal(result.pages[1]?.slug, "trial");
  assert.equal(result.pages[1]?.review?.kind, "conflict");
  assert.deepEqual(result.pages[1]?.sources, [ref(other)]);
  assert.equal(buildSearchContext(store, named, { ...options, subjects: ["topic:glaze"] }).pages[1]?.slug, "trial");
  assert.ok(buildSearchContext(store, named, { ...options, subjects: ["topic:other"] }).pages.every(p => p.slug !== "trial"));
  const brief = buildBrief(store, named, options);
  assert.ok(brief.cautions.some(p => p.slug === "trial" && p.status === "disputed"));
  assert.ok(!brief.facts.some(p => p.slug === "trial"));
  assert.ok(buildSearchContext(store, named, { ...options, filters: { status: "verified" } }).pages.every(p => p.slug !== "trial"));
});

test("a small vector advantage alone does not put a disputed partial match above a verified one", () => {
  publish(...[55, 235].map(n => {
    const summary = "上传应复核审批记录、版本和前置条件，保留来源。ticket" + n;
    const status = n === 55 ? "verified" : "disputed";
    return page("guide-" + String(n).padStart(6, "0"), other, {
      title: "上传流程 " + n, summary, aliases: ["recipe-" + n], tags: ["guide", "release"],
      body: summary + " release-" + n + " 记录正文 " + "跨项目核查".repeat(12), status,
      claims: [{ text: summary, status, confidence: 0.9, evidence: [ref(other)] }],
    });
  }));
  const hits = buildSearchContext(store, "ticket5 上传", { cwd: root, limit: 2, record: false });
  assert.deepEqual(hits.pages.map(p => p.status), ["verified", "disputed"]);
});

test("short searches still score the matching claim when many summaries repeat the query", () => {
  const query = "Amber glaze temperature";
  for (let batch = 0; batch < 2; batch++) {
    publish(...Array.from({ length: 12 }, (_, n) => {
      const i = batch * 12 + n;
      const match = i === 5;
      const label = query + " " + i;
      return page(match ? "calibration" : "guide-" + i, other, {
        title: label, summary: label, body: match ? query + " calibration" : label.repeat(4),
        claims: [{ text: match ? query + " is set after calibration." : "General background",
          status: "verified", confidence: 0.9, evidence: [ref(other)] }],
      });
    }));
  }
  for (const limit of [12, 10, 5, 2, 1]) {
    const result = buildSearchContext(store, query, { cwd: root, limit, record: false });
    assert.equal(result.pages.length, limit);
    assert.equal(result.pages[0]?.slug, "calibration", "limit " + limit);
  }
});

test("exact names migrate on writable open and follow changes without trusting stale rows", () => {
  publish(page("manual", other, { title: "《Amber map》", aliases: ["A-17", "a-17"] }), page("other", other));
  const lookup = (s: Store, name: string) => {
    const db = s.connect();
    try { return namedPages(db, name, { sql: "1", values: [] }); }
    finally { s.release(db); }
  };
  const old = store.connect();
  try {
    old.exec("DROP TRIGGER page_names_update; DROP TRIGGER page_names_delete; DROP TRIGGER page_names_insert; DROP TABLE page_names");
  } finally { old.close(); }
  const legacy = new Store(config);
  assert.deepEqual(lookup(legacy, "A-17"), ["manual"]);
  store.initialize();
  assert.deepEqual(lookup(legacy, "amber map"), ["manual"]);
  assert.deepEqual(lookup(legacy, "A-17"), ["manual"]);
  const db = store.connect();
  try {
    db.exec("INSERT INTO page_names VALUES('A-17','other')");
    assert.deepEqual(lookup(legacy, "A-17"), ["manual"]);
    db.prepare("UPDATE pages SET aliases_json=?,title=? WHERE slug='manual'").run('["B-28"]', "Blue map");
    assert.deepEqual(lookup(legacy, "a-17"), []);
    assert.deepEqual(lookup(legacy, "b-28"), ["manual"]);
    assert.equal(db.prepare("SELECT count(*) n FROM page_names WHERE slug='manual'").get()?.n, 2);
    db.exec("BEGIN; DELETE FROM pages WHERE slug='manual'");
    assert.equal(db.prepare("SELECT count(*) n FROM page_names WHERE slug='manual'").get()?.n, 0);
    db.exec("ROLLBACK");
    assert.deepEqual(lookup(legacy, "Blue map"), ["manual"]);
  } finally { db.close(); }
});

test("a single source title recalls differently named pages even when the lexical window is full", () => {
  publish(page("target-one"), page("target-two"), page("target-three"));
  for (let batch = 0; batch < 4; batch++) {
    publish(...Array.from({ length: 10 }, (_, i) => {
      const n = batch * 10 + i;
      return page("noise-" + n, other, { title: title + " 案例 " + n, summary: title + " 历史" });
    }));
  }
  for (const query of [title, "  " + quoted + "  "]) {
    for (const limit of [1, 5, 30]) {
      const r = search(store, query, { limit });
      assert.equal(r.sources[0]?.source_id, original);
      const hits = r.pages.slice(0, Math.min(3, limit));
      assert.equal(hits.length, Math.min(3, limit));
      assert.ok(hits.every(p => p.slug.startsWith("target-") && p.retrieval_signals.source_title === "claim"));
      assert.equal(new Set(r.pages.map(p => p.slug)).size, r.pages.length);
      assert.ok(r.pages.length <= limit);
    }
  }
});

test("distinguish cited conditions from further reading and protect a page named exactly like a document", () => {
  const sources = [ref(other), ref(original)];
  publish(
    page("context-only", other, {
      sources,
      applicability: {
        version: 1, subjects: [], actions: [], excluded_subjects: [], excluded_actions: [], environments: [],
        conditions: ["Production only"], required: false, requires: [], supersedes: [], conflicts: [], evidence: [ref(original)],
      },
    }),
    page("reading-only", other, { sources }),
    page("primary"),
    page("exact-page", other, { title }),
  );
  const results = search(store, title, { limit: 5 });
  assert.equal(results.pages[0]?.slug, "exact-page");
  assert.equal(results.pages.find(p => p.slug === "primary")?.retrieval_signals.source_title, "claim");
  assert.equal(results.pages.find(p => p.slug === "context-only")?.retrieval_signals.source_title, "applicability");
  assert.ok(!results.pages.find(p => p.slug === "reading-only")?.retrieval_signals.source_title);
  assert.ok(!search(store, title, { includeSources: false }).pages.some(p => p.retrieval_signals.source_title));
  for (const q of [title.slice(0, 6), "复核" + quoted + "的其他约定", quoted + "《Other document》"]) {
    assert.ok(!search(store, q).pages.some(p => p.retrieval_signals.source_title));
  }
});

test("match a unique title within the requested scope only, keeping status, project, dates and retention", async () => {
  const twin = (await addText(config, store, "A different library release", title, "document")).source_id;
  store.finishItems("sources", [twin]);
  publish(
    page("personal-copy", twin, { memory_scope: "personal" }),
    page("intended"),
    page("expired", original, { retention: "ephemeral", retention_until: "2000-01-01T00:00:00Z" }),
    page("other-project", original, { validity_scope: "ProjectB prod v2" }),
  );
  assert.ok(!search(store, quoted).pages.some(p => p.retrieval_signals.source_title));
  const filters = { scope: "workspace", project: "ProjectA", environment: "prod", version: "v2", status: "verified" };
  const r = search(store, title, { filters });
  assert.deepEqual(r.sources.map(s => s.source_id), [original]);
  assert.deepEqual(r.pages.map(p => p.slug), ["intended"]);
  for (const mismatch of [
    { status: "disputed" }, { workspace: "another-workspace" }, { project: "ProjectC" },
    { environment: "test" }, { version: "v20" }, { since: "2100-01-01" }, { until: "2000-01-01" },
  ]) {
    const result = search(store, quoted, { filters: { ...filters, ...mismatch } });
    assert.deepEqual([result.pages, result.sources], [[], []]);
  }
  assert.deepEqual(search(store, quoted, { filters: { scope: "personal" } }).pages.map(p => p.slug), ["personal-copy"]);
});

test("fallback remains read-only on a missing or stale evidence index and rejects forged and superseded links", () => {
  publish(page("real"), page("other", other), page("retired"));
  const ro = new Store(config, { readOnly: true });
  const run = () => search(ro, quoted).pages.map(p => p.slug);
  const db = store.connect();
  try {
    const generation = store.getState("current_generation");
    assert.ok(evidenceIndexReady(db, generation));
    db.prepare("DELETE FROM page_evidence WHERE slug='real'").run();
    assert.ok(!evidenceIndexReady(db, generation));
    assert.deepEqual(run().sort(), ["real", "retired"]);
    db.prepare("UPDATE claims SET superseded_at=? WHERE page_slug='retired'").run(new Date().toISOString());
    db.prepare("INSERT INTO page_evidence(slug,source_id) VALUES('other',?)").run(original);
    assert.deepEqual(run(), ["real"]);
    db.exec("DROP TABLE page_evidence");
    assert.deepEqual(run(), ["real"]);
    assert.deepEqual(sourcePages(ro, { source_id: original }).pages.map(p => p.slug), ["real"]);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='page_evidence'").get(), undefined);
  } finally { db.close(); }
});

test("filter same-title originals before the title window and recheck the new generation after a repair", async () => {
  const copies = [original];
  for (let n = 0; n < 22; n++) {
    const item = await addText(config, store, "Separate edition " + n, title, "document");
    copies.push(item.source_id);
  }
  copies.sort();
  store.finishItems("sources", copies);
  const chosen = copies.at(-1)!;
  publish(page("last-edition", chosen), page("notes", other));
  const filters = { project: "ProjectA" };
  const r = search(store, quoted, { filters, limit: 1 });
  assert.equal(r.sources[0]?.source_id, chosen);
  assert.equal(r.pages[0]?.slug, "last-edition");
  assert.equal(r.pages[0]?.retrieval_signals.source_title, "claim");
  publish(page("updated-edition", chosen));
  const next = search(store, title, { filters });
  assert.notEqual(next.current_generation, r.current_generation);
  assert.deepEqual(next.pages.map(p => p.slug).sort(), ["last-edition", "updated-edition"]);
  assert.ok(next.pages.every(p => p.retrieval_signals.source_title === "claim"));
  const db = store.connect();
  try {
    assert.ok(evidenceIndexReady(db, next.current_generation));
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM sources WHERE title=? COLLATE NOCASE ORDER BY id LIMIT 20").all(title);
    assert.ok(plan.some(row => String(row.detail).includes("idx_sources_title")));
  } finally { db.close(); }
});

test("lookups keep the original restrictions and never treat unverified claims as verified facts", () => {
  publish(page("plain", original, { status: "provisional", claims: [{
    text: "Preliminary check", confidence: 0.5, status: "provisional", evidence: [ref(original)],
  }] }));
  const r = search(store, quoted, { record: true });
  assert.equal(r.pages[0]?.status, "provisional");
  assert.ok(r.trace_id);
  const db = store.connect();
  try {
    const row = db.prepare("SELECT result_slugs_json,source_ids_json FROM query_log WHERE id=?").get(r.trace_id)!;
    assert.deepEqual(JSON.parse(String(row.result_slugs_json)), ["plain"]);
    assert.deepEqual(JSON.parse(String(row.source_ids_json)), [original]);
  } finally { db.close(); }
  const verified = search(store, quoted, { filters: { status: "verified" } });
  assert.deepEqual([verified.pages, verified.sources], [[], []]);
  const brief = buildBrief(store, title);
  assert.deepEqual(brief.facts, []);
  assert.deepEqual(brief.cautions.map(p => p.slug), ["plain"]);
});

test("an invalid scope, a different observation and fragments in a legacy record cannot supply a citation", () => {
  const sources = [ref(original), ref(other)];
  publish(page("valid"), page("mismatched", other, { sources }), page("bad-scope", other, { sources }),
    page("fragments", other, { sources }));
  const db = store.connect();
  try {
    db.prepare("UPDATE claims SET evidence_json=? WHERE page_slug='mismatched'")
      .run(JSON.stringify([{ ...ref(original), observation_id: "obs-another" }]));
    db.prepare("UPDATE pages SET applicability_json=? WHERE slug='bad-scope'")
      .run(JSON.stringify({ evidence: [ref(original)] }));
    db.prepare("UPDATE claims SET evidence_json=? WHERE page_slug='fragments'")
      .run(JSON.stringify(["broken", null, { source_id: original }]));
  } finally { db.close(); }
  const ro = new Store(config);
  for (const slug of ["bad-scope", "fragments", "mismatched"]) {
    const legacy = ro.wikiPage(slug)!;
    const snapshot = structuredClone(legacy);
    const view = pageCitations(legacy);
    assert.equal(view.incomplete, true);
    assert.equal(Boolean(view.claims[0]?.incomplete_citations), slug !== "bad-scope");
    assert.equal(view.claims[0]?.status, "verified");
    assert.deepEqual(view.usage.get(original + "\u0000"), ["supplementary"]);
    assert.equal(view.sources.length, 2);
    assert.deepEqual(legacy, snapshot);
  }
  for (const filters of [{}, { project: "ProjectA" }]) {
    const result = search(ro, title, { filters });
    assert.deepEqual(result.pages.filter(p => p.retrieval_signals.source_title).map(p => p.slug), ["valid"]);
    assert.deepEqual(sourcePages(ro, { source_id: original, filters }).pages.map(p => p.slug), ["valid"]);
  }
});

test("keep case-insensitive title matching, literal punctuation and exact page aliases on old databases", async () => {
  const edition = 'Ops 100% _ "Release"';
  const name = "《" + edition + "》";
  const guide = (await addText(config, store, "Confirm a tagged rollout", edition, "document")).source_id;
  store.finishItems("sources", [guide]);
  publish(page("old-guide", guide), page("alias", other, { aliases: [edition] }));
  const db = store.connect();
  try {
    db.exec("ALTER TABLE pages DROP COLUMN applicability_json; DROP TABLE context_directory; DROP INDEX idx_sources_title");
  } finally { db.close(); }
  const ro = new Store(config);
  for (const query of [name.toLowerCase(), edition, edition.toUpperCase()]) {
    const r = search(ro, query);
    assert.equal(r.sources[0]?.source_id, guide);
    assert.equal(r.pages[0]?.slug, "alias");
    assert.equal(r.pages.find(p => p.slug === "old-guide")?.retrieval_signals.source_title, "claim");
  }
});

test("explicit source navigation reaches past all ranking limits, in both directions, without changing search", () => {
  const slugs = Array.from({ length: 122 }, (_, n) => "evidence-" + String(n).padStart(3, "0"));
  for (let i = 0; i < slugs.length; i += 10) publish(...slugs.slice(i, i + 10).map(key => page(key)));
  const first = sourcePages(store, { source_id: original, limit: 30 });
  assert.equal(first.total, 122);
  assert.equal(first.previous_cursor, null);
  const seen = [...first.pages];
  let current = first;
  for (let i = 1; i <= 4; i++) {
    assert.ok(current.next_cursor);
    const next = sourcePages(store, { source_id: original, limit: 30, cursor: current.next_cursor });
    assert.equal(next.offset, i * 30);
    assert.deepEqual(sourcePages(store, { source_id: original, limit: 30, cursor: next.previous_cursor }), current);
    seen.push(...next.pages);
    current = next;
  }
  assert.equal(current.next_cursor, null);
  assert.equal(current.pages.length, 2);
  assert.deepEqual(seen.map(p => p.slug).sort(), slugs);
  assert.ok(seen.every(p => p.role === "claim" && !("body" in p)));
  assert.equal(search(store, title, { limit: 3 }).pages.length, 3);
});

test("explicit source navigation uses one original within the visible scope, separating conditions and reading", async () => {
  const twin = (await addText(config, store, "Different source with identical title.", title, "document")).source_id;
  const sources = [ref(other), ref(original)];
  publish(
    page("claim-only"), page("reading", other, { sources }), page("different", twin),
    page("expired", original, { retention: "ephemeral", retention_until: "2000-01-01T00:00:00Z" }),
    page("personal", original, { memory_scope: "personal" }),
    page("body", original, { validity_scope: "ProjectA prod", body: "Version v2 in prose." }),
    page("conflicting-env", original, { validity_scope: "ProjectA pre-prod v2" }),
    page("other-version", original, { validity_scope: "ProjectA prod v20" }),
    page("condition", other, { sources, applicability: {
      version: 1, subjects: [], actions: [], excluded_subjects: [], excluded_actions: [], environments: ["prod"],
      conditions: ["Production only"], required: false, requires: [], supersedes: [], conflicts: [], evidence: [ref(original)],
    } }),
  );
  const filters = { scope: "workspace", project: "ProjectA", environment: "prod", version: "v2" };
  const r = sourcePages(store, { source_id: original, filters });
  assert.deepEqual(r.pages.map(p => [p.slug, p.role]), [["body", "claim"], ["claim-only", "claim"], ["condition", "applicability"]]);
  assert.deepEqual(sourcePages(store, { source_id: twin }).pages.map(p => p.slug), ["different"]);
  assert.equal(sourcePages(store, { source_id: original, filters: { ...filters, status: "disputed" } }).total, 0);
  assert.equal(sourcePages(store, { source_id: original, filters: { since: "2100-01-01" } }).total, 0);
});

test("the source cursor cannot move to another document, workspace, filter, limit or generation", () => {
  publish(page("begin"), page("end"), page("other-one", other), page("other-two", other));
  const req = { source_id: original, limit: 1 };
  const { generation, next_cursor: cursor } = sourcePages(store, req);
  assert.ok(generation && cursor);
  for (const change of [
    { source_id: other }, { limit: 2 }, { filters: { project: "ProjectA" } },
    { generation: "another" }, { cursor: "0.invalid" }, { cursor: "999" + cursor.slice(1) },
  ]) assert.throws(() => sourcePages(store, { ...req, cursor, ...change }));
  const alias = new Store({ ...config, _brain_home: join(root, "other") });
  mkdirSync(join(root, "other", "state"), { recursive: true });
  const db = store.connect();
  try { db.prepare("VACUUM INTO ?").run(alias.path); }
  finally { db.close(); }
  assert.equal(sourcePages(alias, req).generation, generation);
  assert.throws(() => sourcePages(alias, { ...req, cursor }), /更新/);
  publish(page("third"));
  assert.throws(() => sourcePages(store, { ...req, cursor }), /更新/);
  assert.throws(() => sourcePages(store, { ...req, generation }), /更新/);
  assert.equal(sourcePages(store, req).total, 3);
});

test("an expiry or a repair without a new generation invalidates the list instead of shifting its offset", () => {
  publish(page("first"), page("second"), page("third"));
  const req = { source_id: original, limit: 1 };
  const initial = sourcePages(store, req);
  const db = store.connect();
  try {
    db.prepare("UPDATE pages SET retention='ephemeral', retention_until=? WHERE slug='first'").run("2000-01-01T00:00:00Z");
    assert.throws(() => sourcePages(store, { ...req, cursor: initial.next_cursor }), /更新/);
    const changed = sourcePages(store, req);
    assert.equal(changed.generation, initial.generation);
    assert.equal(changed.total, 2);
    db.prepare("UPDATE claims SET superseded_at=? WHERE page_slug='second'").run(new Date().toISOString());
    assert.throws(() => sourcePages(store, { ...req, cursor: changed.next_cursor }), /更新/);
    assert.deepEqual(sourcePages(store, req).pages.map(p => p.slug), ["third"]);
  } finally { db.close(); }
});

test("a restored source or event with changed content cannot continue the old list", () => {
  const event = "evt-0123456789abcdef01234567";
  const add = (id: string) => store.enqueueEvent({
    id, event_type: "prompt", cwd: root, priority: 1, created_at: new Date().toISOString(),
    payload: { text: "Check the target before continuing" },
  });
  assert.ok(add(event));
  publish(page("one"), page("two"), page("event-one", event), page("event-two", event));
  const db = store.connect();
  try {
    for (const source_id of [original, event]) {
      const req = { source_id, limit: 1 };
      const first = sourcePages(store, req);
      assert.equal(first.total, 2);
      const follow = { ...req, cursor: first.next_cursor, generation: first.generation };
      assert.equal(sourcePages(store, follow).offset, 1);
      if (source_id === original) db.prepare("UPDATE sources SET content_hash=? WHERE id=?").run("a".repeat(64), original);
      else db.prepare("UPDATE events SET payload_json=? WHERE id=?").run('{"text":"changed"}', event);
      assert.throws(() => sourcePages(store, follow), /更新/);
    }
    assert.ok(add(original));
    assert.throws(() => sourcePages(store, { source_id: original }), /编号重复/);
  } finally { db.close(); }
});

test("reject malformed parameters, duplicated and unsupported constraints instead of dropping them", () => {
  for (const values of [
    ["--limit", "31"], ["--project", "A", "--project", "B"], ["--filter", "prod"],
    ["--cursor"], ["--limit", "NaN"], ["--limit", "0"], ["--generation", ""], ["--environment", "--no-record"],
    ["--project", ""], ["--connection", "team"], ["--library", "personal"],
    ["--workspace", "first", "--filter_workspace", "second"], ["--version", "v1", "--version-filter", "v2"],
  ]) assert.throws(() => sourcePages(store, sourcePageArguments([original, ...values])));
  for (const p of ["library=team", "environment=prod&environment=test", "scope=", "limit=1&limit=5", "include_ephemeral=true", "cursor="]) {
    assert.throws(() => sourcePages(store, sourcePageParameters(original, new URLSearchParams(p))));
  }
  for (const args of [{ source_id: null }, { cursor: 1 }, { limit: null }, { filters: { typo: "prod" } }, { offset: 20 }, { source_id: "unknown" }]) {
    assert.throws(() => sourcePages(store, { source_id: original, ...args }));
  }
});

test("never substitute local citation titles for personal or explicitly shared data", () => {
  publish(page("local"));
  const req = { source_id: original };
  assert.equal(sourcePages(store, req).total, 1);
  for (const args of [{ connection: "x" }, { library: "" }, { connection: "x", library: "y" }]) {
    assert.throws(() => sourcePages(store, { ...req, ...args }), /远端/);
  }
  writeFileSync(join(config._brain_home, "remote-bindings.json"), JSON.stringify({ personal: { connection: "x", library: "y" } }), { mode: 0o600 });
  assert.throws(() => sourcePages(store, req), /远端/);
});

test("ambiguous project names require a selection in citation navigation too", () => {
  const make = (key: string, id: string) => page(key, original, { applicability: {
    version: 1, subjects: [{ id, aliases: ["目录"] }], actions: [], excluded_subjects: [], excluded_actions: [],
    environments: [], conditions: [], required: true, requires: [], supersedes: [], conflicts: [], evidence: [ref(original)],
  } });
  const one = "repo:example.invalid/one/directory", two = "repo:example.invalid/two/directory";
  publish(make("one", one), make("two", two));
  const run = (project: string) => sourcePages(store, { source_id: original, filters: { project } });
  assert.throws(() => run("目录"), /不唯一/);
  assert.deepEqual(run(one).pages.map(p => p.slug), ["one"]);
  assert.deepEqual(run(two).pages.map(p => p.slug), ["two"]);
});

test("installed CLI and MCP walk the same read-only source list without recording a keyword search", () => {
  publish(page("alpha"), page("omega"));
  const runtime = fileURLToPath(new URL("../../../src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs", import.meta.url));
  const invoke = (args: string[], input = "") => {
    const p = spawnSync(process.execPath, [runtime, "--brain-home", config._brain_home, ...args], {
      env: { ...process.env, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0" }, input, cwd: root, encoding: "utf8",
    });
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(p.stdout);
  };
  const cli = invoke(["context", "citations", original, "--limit", "1", "--environment", "prod", "--version-filter", "v2"]);
  assert.equal(cli.total, 2);
  assert.equal(cli.pages.length, 1);
  const next = invoke(["mcp"], JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "business_wiki_list_source_pages", arguments: { source_id: original, cursor: cli.next_cursor,
      limit: 1, filters: { version: "v2", environment: "prod" }, generation: cli.generation },
  } }) + "\n").result.structuredContent;
  assert.notEqual(next.pages[0].slug, cli.pages[0].slug);
  assert.equal(next.next_cursor, null);
  assert.equal(next.total, 2);
  const db = store.connect();
  try { assert.equal(db.prepare("SELECT COUNT(*) n FROM query_log").get()?.n, 0); }
  finally { db.close(); }
});
