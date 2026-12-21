import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import type { WikiPage } from "../src/contracts.js";
import { addText } from "../src/ingest.js";
import { comparePage, revisionHint } from "../src/page-revisions.js";
import { Publisher } from "../src/publisher.js";
import { Store } from "../src/store.js";

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "wiki-edition-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cfg = loadConfig(String(initializeWorkspace(root, { rootsMode: "none" }).brain_home));
  const store = new Store(cfg, { readOnly: false });
  store.initialize();
  const publisher = new Publisher(cfg, store);
  async function page(text: string, scope: string): Promise<WikiPage> {
    const src = await addText(cfg, store, text, scope, "note");
    const ref = { source_id: src.source_id, locator: "chars:0-" + text.length };
    return {
      slug: "release",
      title: "Schedule",
      summary: text,
      validity_scope: scope,
      body: "PRIVATE_BODY " + text,
      page_type: "reference",
      status: "provisional",
      memory_scope: "workspace",
      retention: "durable",
      retention_until: "",
      tags: [],
      aliases: [],
      links: [],
      confidence: 0.7,
      sources: [ref],
      claims: [{ text, status: "provisional", confidence: 0.7, evidence: [ref] }],
    };
  }
  function publish(p: WikiPage) {
    publisher.publish({ decision: "publish", risk: "low", pages: [p], issues: [], reason: "test" }, "test");
    return store.getState("current_generation")!;
  }
  const first = await page("Old scope with an earlier date.", "2025");
  const next = await page("New scope with a later date.", "2026");
  const origin = publish(first);
  const hint = () => store.readSnapshot((v) => revisionHint(v, v.wikiPage(first.slug)!));
  const compare = (generation = store.getState("current_generation")!) => comparePage(store, first.slug, generation);
  const sql = (query: string, ...args: string[]) => {
    const db = store.connect();
    try {
      db.prepare(query).run(...args);
    } finally {
      db.close();
    }
  };
  return { store, origin, first, next, publish, hint, compare, sql };
}

test("compares only the latest distinct ancestor and skips unrelated publications", async (t) => {
  const { first, next, origin, publish, hint, compare, store } = await setup(t);
  assert.equal(hint(), "none");
  const changed = publish({ ...next, status: "verified", claims: [{ ...next.claims[0]!, status: "verified" }] });
  const gen = publish({ ...next, slug: "other", title: "Another topic" });
  assert.notEqual(gen, changed);
  assert.equal(hint(), "available");
  assert.throws(() => compare(changed), /已经更新/);
  assert.throws(() => compare(""), /已经更新/);
  const d = compare();
  assert.equal(d.state, "available");
  if (d.state !== "available") return;
  assert.equal(d.previous.at, store.generationInfo(origin)?.published_at);
  assert.equal(d.current.at, store.generationInfo(changed)?.published_at);
  assert.deepEqual(d.previous.claims, first.claims);
  assert.deepEqual(d.current.sources, next.sources);
  assert.equal(d.scope_changed, true);
  assert.equal(d.body_changed, true);
  assert.ok(!JSON.stringify(d).includes("PRIVATE_BODY"));
  assert.equal(store.getState("current_generation"), gen);
  assert.throws(() => publish(first), /verified claim/);
});

test("unchanged text with different evidence still matters, unchanged claims stay out of the diff", async (t) => {
  const { first, next, compare, publish } = await setup(t);
  publish({ ...next, claims: [{ ...next.claims[0]!, text: first.claims[0]!.text }] });
  const d = compare();
  assert.equal(d.state, "available");
  if (d.state !== "available") return;
  assert.deepEqual(d.current.claims[0]?.evidence, next.sources);
  assert.deepEqual(d.previous.claims[0]?.evidence, first.sources);
  publish({ ...next, claims: d.current.claims, validity_scope: "2027" });
  const scope = compare();
  assert.equal(scope.state, "available");
  if (scope.state !== "available") return;
  assert.deepEqual(scope.previous.claims, []);
  assert.deepEqual(scope.current.sources, []);
  assert.equal(scope.scope_changed, true);
});

test("rotated, cyclic and damaged histories cannot replace or break the live page", async (t) => {
  const { publish, next, sql, compare, origin, store, hint } = await setup(t);
  const gen = publish(next);
  sql("UPDATE generations SET parent_id=? WHERE id=?", gen, gen);
  assert.equal(hint(), "unavailable");
  sql("UPDATE generations SET parent_id=? WHERE id=?", origin, gen);
  sql("UPDATE generations SET status='metadata-only' WHERE id=?", origin);
  assert.equal(compare().state, "unavailable");
  sql("UPDATE generations SET status='published' WHERE id=?", origin);
  sql(
    "UPDATE page_objects SET page_json=json_set(page_json,'$.title','changed') WHERE content_hash IN (SELECT content_hash FROM generation_page_map WHERE generation_id=?)",
    origin,
  );
  assert.equal(compare().state, "unavailable");
  assert.deepEqual(store.wikiPage(next.slug)?.claims, next.claims);
});

test("cannot expose evidence that is no longer available in the selected library", async (t) => {
  const { publish, next, first, compare, sql } = await setup(t);
  publish(next);
  sql("DELETE FROM sources WHERE id=?", first.sources[0]!.source_id);
  const response = compare();
  assert.equal(response.state, "unavailable");
  assert.ok(!JSON.stringify(response).includes(first.summary));
});

test("a change of memory scope prevents reading the old edition", async (t) => {
  const { publish, next, compare } = await setup(t);
  publish({ ...next, memory_scope: "personal" });
  assert.equal(compare().state, "unavailable");
});

test("the previous edition can live in the legacy per-generation table", async (t) => {
  const { publish, next, origin, compare, sql } = await setup(t);
  publish(next);
  sql(
    `INSERT INTO page_versions(slug,generation_id,content_hash,page_json,created_at)
    SELECT m.slug,m.generation_id,m.content_hash,p.page_json,p.created_at
    FROM generation_page_map m JOIN page_objects p USING(slug,content_hash) WHERE m.generation_id=?`,
    origin,
  );
  sql("DELETE FROM generation_page_map WHERE generation_id=?", origin);
  assert.equal(compare().state, "available");
});

test("a comparison stays in its read snapshot during publication and rejects a stale follow-up", async (t) => {
  const { store, publish, first, next, compare } = await setup(t);
  const gen = publish(next);
  const stable = store.readSnapshot((view) => {
    assert.equal(view.getState("current_generation"), gen);
    publish({ ...next, validity_scope: "2027" });
    return comparePage(view, first.slug, gen);
  });
  assert.equal(stable.state, "available");
  if (stable.state !== "available") return;
  assert.equal(stable.current.validity_scope, "2026");
  assert.equal(stable.previous.validity_scope, "2025");
  assert.throws(() => compare(gen), /已经更新/);
  const latest = compare();
  assert.equal(latest.state, "available");
  if (latest.state === "available") assert.equal(latest.current.validity_scope, "2027");
});

test("temporary pages and their retained older editions stay out of comparison", async (t) => {
  const { publish, next, hint, compare } = await setup(t);
  publish({ ...next, retention: "ephemeral", retention_until: "2038-01-01T00:00:00+00:00" });
  assert.equal(hint(), "none");
  assert.equal(compare().state, "none");
  publish({ ...next, validity_scope: "independent edition" });
  assert.equal(compare().state, "unavailable");
});
